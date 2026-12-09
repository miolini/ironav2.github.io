/**
 * IronAV2 Active Browser GPU Renderer
 * Probes hardware GPU backends in strict priority order:
 *   1. WebGPU  (WGSL BT.601 YUV420 -> RGB fragment shader, 3x r8unorm textures)
 *   2. WebGL2  (GLSL ES 3.00 YUV420 -> RGB shader, 3x R8 textures)
 *   3. WebGL   (GLSL ES 1.00 YUV420 -> RGB shader, 3x LUMINANCE textures)
 *   4. Canvas2D fallback (CPU RGBA)
 */

const WGSL_YUV420_SHADER = /* wgsl */ `
struct VSOut {
  @builtin(position) pos: vec4f,
  @location(0) uv: vec2f,
};

@vertex
fn vs_main(@builtin(vertex_index) vid: u32) -> VSOut {
  var positions = array<vec2f, 3>(
    vec2f(-1.0, -1.0),
    vec2f( 3.0, -1.0),
    vec2f(-1.0,  3.0)
  );
  var uvs = array<vec2f, 3>(
    vec2f(0.0, 1.0),
    vec2f(2.0, 1.0),
    vec2f(0.0, -1.0)
  );
  var out: VSOut;
  out.pos = vec4f(positions[vid], 0.0, 1.0);
  out.uv = uvs[vid];
  return out;
}

@group(0) @binding(0) var samp: sampler;
@group(0) @binding(1) var texY: texture_2d<f32>;
@group(0) @binding(2) var texU: texture_2d<f32>;
@group(0) @binding(3) var texV: texture_2d<f32>;

@fragment
fn fs_main(in: VSOut) -> @location(0) vec4f {
  let dim = vec2f(textureDimensions(texY));
  let invDim = 1.0 / dim;
  // 5-tap Catmull-Rom bicubic luma sampling (crisp upscaling for 50k/500k streams)
  let samplePos = in.uv * dim;
  let tc1 = floor(samplePos - 0.5) + 0.5;
  let f = samplePos - tc1;
  let f2 = f * f;
  let f3 = f2 * f;
  let w0 = f2 - 0.5 * (f3 + f);
  let w1 = 1.5 * f3 - 2.5 * f2 + 1.0;
  let w3 = 0.5 * (f3 - f2);
  let w2 = 1.0 - w0 - w1 - w3;
  let w12 = w1 + w2;
  let off12 = w2 / max(w12, vec2f(1e-5));
  let tc0 = (tc1 - 1.0) * invDim;
  let tc3 = (tc1 + 2.0) * invDim;
  let tc12 = (tc1 + off12) * invDim;
  var ySum = 0.0;
  var wSum = 0.0;
  let wt0 = w12.x * w0.y;
  let wt1 = w0.x * w12.y;
  let wt2 = w12.x * w12.y;
  let wt3 = w3.x * w12.y;
  let wt4 = w12.x * w3.y;
  ySum += textureSample(texY, samp, vec2f(tc12.x, tc0.y)).r * wt0; wSum += wt0;
  ySum += textureSample(texY, samp, vec2f(tc0.x, tc12.y)).r * wt1; wSum += wt1;
  ySum += textureSample(texY, samp, vec2f(tc12.x, tc12.y)).r * wt2; wSum += wt2;
  ySum += textureSample(texY, samp, vec2f(tc3.x, tc12.y)).r * wt3; wSum += wt3;
  ySum += textureSample(texY, samp, vec2f(tc12.x, tc3.y)).r * wt4; wSum += wt4;
  let y = clamp(ySum / max(wSum, 1e-5), 0.0, 1.0);
  let u = textureSample(texU, samp, in.uv).r - 0.5019608;
  let v = textureSample(texV, samp, in.uv).r - 0.5019608;
  let c = (y - 0.0627451) * 1.1643836;
  let r = clamp(c + 1.5960268 * v, 0.0, 1.0);
  let g = clamp(c - 0.3917623 * u - 0.8129676 * v, 0.0, 1.0);
  let b = clamp(c + 2.0172321 * u, 0.0, 1.0);
  return vec4f(r, g, b, 1.0);
}
`;

class WebGPURenderer {
  backend = 'WebGPU';
  isGpu = true;
  #canvas;
  #device;
  #context;
  #format;
  #pipeline;
  #sampler;
  #texY = null;
  #texU = null;
  #texV = null;
  #bindGroup = null;
  #w = 0;
  #h = 0;
  #padBuf = null;

  constructor(canvas, device, context, format) {
    this.#canvas = canvas;
    this.#device = device;
    this.#context = context;
    this.#format = format;

    const module = device.createShaderModule({ code: WGSL_YUV420_SHADER });
    this.#pipeline = device.createRenderPipeline({
      layout: 'auto',
      vertex: { module, entryPoint: 'vs_main' },
      fragment: {
        module,
        entryPoint: 'fs_main',
        targets: [{ format }],
      },
      primitive: { topology: 'triangle-list' },
    });

    this.#sampler = device.createSampler({
      magFilter: 'linear',
      minFilter: 'linear',
      addressModeU: 'clamp-to-edge',
      addressModeV: 'clamp-to-edge',
    });
  }

  #ensureTextures(w, h) {
    if (this.#w === w && this.#h === h && this.#bindGroup) return;
    this.#texY?.destroy();
    this.#texU?.destroy();
    this.#texV?.destroy();
    this.#w = w;
    this.#h = h;
    const outScale = w < 1280 ? Math.ceil(1280 / w) : 1;
    this.#canvas.width = Math.min(1920, w * outScale);
    this.#canvas.height = Math.min(1080, h * outScale);
    this.#context.configure({
      device: this.#device,
      format: this.#format,
      alphaMode: 'opaque',
    });

    const cw = Math.max(1, w >> 1);
    const ch = Math.max(1, h >> 1);
    const usage = GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST;
    this.#texY = this.#device.createTexture({ size: [w, h], format: 'r8unorm', usage });
    this.#texU = this.#device.createTexture({ size: [cw, ch], format: 'r8unorm', usage });
    this.#texV = this.#device.createTexture({ size: [cw, ch], format: 'r8unorm', usage });

    this.#bindGroup = this.#device.createBindGroup({
      layout: this.#pipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: this.#sampler },
        { binding: 1, resource: this.#texY.createView() },
        { binding: 2, resource: this.#texU.createView() },
        { binding: 3, resource: this.#texV.createView() },
      ],
    });
  }

  #writePlane(texture, data, w, h) {
    const align = 256;
    if (w % align === 0 || h <= 1) {
      this.#device.queue.writeTexture(
        { texture },
        data,
        { bytesPerRow: w, rowsPerImage: h },
        [w, h],
      );
      return;
    }
    const stride = Math.ceil(w / align) * align;
    const needed = stride * h;
    if (!this.#padBuf || this.#padBuf.byteLength < needed) {
      this.#padBuf = new Uint8Array(needed);
    }
    for (let row = 0; row < h; row += 1) {
      this.#padBuf.set(data.subarray(row * w, (row + 1) * w), row * stride);
    }
    this.#device.queue.writeTexture(
      { texture },
      this.#padBuf.subarray(0, needed),
      { bytesPerRow: stride, rowsPerImage: h },
      [w, h],
    );
  }

  renderYuv420(yU8, uU8, vU8, width, height) {
    this.#ensureTextures(width, height);
    const cw = width >> 1;
    const ch = height >> 1;
    this.#writePlane(this.#texY, yU8, width, height);
    this.#writePlane(this.#texU, uU8, cw, ch);
    this.#writePlane(this.#texV, vU8, cw, ch);

    const encoder = this.#device.createCommandEncoder();
    const pass = encoder.beginRenderPass({
      colorAttachments: [
        {
          view: this.#context.getCurrentTexture().createView(),
          loadOp: 'clear',
          storeOp: 'store',
          clearValue: { r: 0, g: 0, b: 0, a: 1 },
        },
      ],
    });
    pass.setPipeline(this.#pipeline);
    pass.setBindGroup(0, this.#bindGroup);
    pass.draw(3);
    pass.end();
    this.#device.queue.submit([encoder.finish()]);
  }

  destroy() {
    this.#texY?.destroy();
    this.#texU?.destroy();
    this.#texV?.destroy();
  }
}

class WebGLRenderer {
  isGpu = true;
  #canvas;
  #gl;
  #isWebGL2;
  #program;
  #texY;
  #texU;
  #texV;
  #w = 0;
  #h = 0;

  constructor(canvas, gl, isWebGL2) {
    this.backend = isWebGL2 ? 'WebGL2' : 'WebGL';
    this.#canvas = canvas;
    this.#gl = gl;
    this.#isWebGL2 = isWebGL2;

    const vsSrc = isWebGL2
      ? `#version 300 es
         in vec2 aPos;
         out vec2 vUv;
         void main() {
           vUv = vec2(aPos.x * 0.5 + 0.5, 0.5 - aPos.y * 0.5);
           gl_Position = vec4(aPos, 0.0, 1.0);
         }`
      : `attribute vec2 aPos;
         varying vec2 vUv;
         void main() {
           vUv = vec2(aPos.x * 0.5 + 0.5, 0.5 - aPos.y * 0.5);
           gl_Position = vec4(aPos, 0.0, 1.0);
         }`;

    const fsSrc = isWebGL2
      ? `#version 300 es
         precision highp float;
         in vec2 vUv;
         uniform sampler2D uY, uU, uV;
         out vec4 outColor;
         float sampleCatmullRom(sampler2D tex, vec2 uv) {
           vec2 dim = vec2(textureSize(tex, 0));
           vec2 invDim = 1.0 / dim;
           vec2 sp = uv * dim;
           vec2 tc1 = floor(sp - 0.5) + 0.5;
           vec2 f = sp - tc1;
           vec2 f2 = f * f;
           vec2 f3 = f2 * f;
           vec2 w0 = f2 - 0.5 * (f3 + f);
           vec2 w1 = 1.5 * f3 - 2.5 * f2 + 1.0;
           vec2 w3 = 0.5 * (f3 - f2);
           vec2 w2 = 1.0 - w0 - w1 - w3;
           vec2 w12 = w1 + w2;
           vec2 off12 = w2 / max(w12, vec2(1e-5));
           vec2 tc0 = (tc1 - 1.0) * invDim;
           vec2 tc3 = (tc1 + 2.0) * invDim;
           vec2 tc12 = (tc1 + off12) * invDim;
           float wt0 = w12.x * w0.y;
           float wt1 = w0.x * w12.y;
           float wt2 = w12.x * w12.y;
           float wt3 = w3.x * w12.y;
           float wt4 = w12.x * w3.y;
           float s = texture(tex, vec2(tc12.x, tc0.y)).r * wt0
                   + texture(tex, vec2(tc0.x, tc12.y)).r * wt1
                   + texture(tex, vec2(tc12.x, tc12.y)).r * wt2
                   + texture(tex, vec2(tc3.x, tc12.y)).r * wt3
                   + texture(tex, vec2(tc12.x, tc3.y)).r * wt4;
           return clamp(s / max(wt0 + wt1 + wt2 + wt3 + wt4, 1e-5), 0.0, 1.0);
         }
         void main() {
           float y = sampleCatmullRom(uY, vUv);
           float u = texture(uU, vUv).r - 0.5019608;
           float v = texture(uV, vUv).r - 0.5019608;
           float c = (y - 0.0627451) * 1.1643836;
           outColor = vec4(
             clamp(c + 1.5960268 * v, 0.0, 1.0),
             clamp(c - 0.3917623 * u - 0.8129676 * v, 0.0, 1.0),
             clamp(c + 2.0172321 * u, 0.0, 1.0),
             1.0
           );
         }`
      : `precision mediump float;
         varying vec2 vUv;
         uniform sampler2D uY, uU, uV;
         void main() {
           float y = texture2D(uY, vUv).r;
           float u = texture2D(uU, vUv).r - 0.5019608;
           float v = texture2D(uV, vUv).r - 0.5019608;
           float c = (y - 0.0627451) * 1.1643836;
           gl_FragColor = vec4(
             clamp(c + 1.5960268 * v, 0.0, 1.0),
             clamp(c - 0.3917623 * u - 0.8129676 * v, 0.0, 1.0),
             clamp(c + 2.0172321 * u, 0.0, 1.0),
             1.0
           );
         }`;

    const vs = this.#compile(gl.VERTEX_SHADER, vsSrc);
    const fs = this.#compile(gl.FRAGMENT_SHADER, fsSrc);
    const prog = gl.createProgram();
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      throw new Error(gl.getProgramInfoLog(prog) || 'WebGL program link failed');
    }
    this.#program = prog;
    gl.useProgram(prog);

    const vbo = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
    gl.bufferData(
      gl.ARRAY_BUFFER,
      new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]),
      gl.STATIC_DRAW,
    );
    const loc = gl.getAttribLocation(prog, 'aPos');
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);

    this.#texY = this.#createTex(0, 'uY');
    this.#texU = this.#createTex(1, 'uU');
    this.#texV = this.#createTex(2, 'uV');
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
  }

  #compile(type, src) {
    const gl = this.#gl;
    const sh = gl.createShader(type);
    gl.shaderSource(sh, src);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
      throw new Error(gl.getShaderInfoLog(sh) || 'WebGL shader compile failed');
    }
    return sh;
  }

  #createTex(unit, uniformName) {
    const gl = this.#gl;
    const tex = gl.createTexture();
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.uniform1i(gl.getUniformLocation(this.#program, uniformName), unit);
    return tex;
  }

  #upload(unit, tex, data, w, h, realloc) {
    const gl = this.#gl;
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    const internalFmt = this.#isWebGL2 ? gl.R8 : gl.LUMINANCE;
    const fmt = this.#isWebGL2 ? gl.RED : gl.LUMINANCE;
    if (realloc) {
      gl.texImage2D(gl.TEXTURE_2D, 0, internalFmt, w, h, 0, fmt, gl.UNSIGNED_BYTE, data);
    } else {
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, w, h, fmt, gl.UNSIGNED_BYTE, data);
    }
  }

  renderYuv420(yU8, uU8, vU8, width, height) {
    const gl = this.#gl;
    const realloc = this.#w !== width || this.#h !== height;
    if (realloc) {
      this.#w = width;
      this.#h = height;
      const outScale = width < 1280 ? Math.ceil(1280 / width) : 1;
      const outW = Math.min(1920, width * outScale);
      const outH = Math.min(1080, height * outScale);
      this.#canvas.width = outW;
      this.#canvas.height = outH;
      gl.viewport(0, 0, outW, outH);
    }
    const cw = width >> 1;
    const ch = height >> 1;
    this.#upload(0, this.#texY, yU8, width, height, realloc);
    this.#upload(1, this.#texU, uU8, cw, ch, realloc);
    this.#upload(2, this.#texV, vU8, cw, ch, realloc);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }

  destroy() {
    const gl = this.#gl;
    gl.deleteTexture(this.#texY);
    gl.deleteTexture(this.#texU);
    gl.deleteTexture(this.#texV);
    gl.deleteProgram(this.#program);
  }
}

class Canvas2DRenderer {
  backend = 'Canvas2D';
  isGpu = false;
  #canvas;
  #ctx;

  constructor(canvas) {
    this.#canvas = canvas;
    this.#ctx = canvas.getContext('2d', { alpha: false, desynchronized: true });
  }

  renderBitmap(bitmap, width, height) {
    if (this.#canvas.width !== width || this.#canvas.height !== height) {
      this.#canvas.width = width;
      this.#canvas.height = height;
    }
    this.#ctx.drawImage(bitmap, 0, 0, width, height);
    bitmap.close();
  }

  renderRgba(rgbaBuffer, width, height) {
    if (this.#canvas.width !== width || this.#canvas.height !== height) {
      this.#canvas.width = width;
      this.#canvas.height = height;
    }
    this.#ctx.putImageData(new ImageData(new Uint8ClampedArray(rgbaBuffer), width, height), 0, 0);
  }

  destroy() {}
}

/**
 * Probe and initialize the best available GPU renderer in strict order:
 *   1. WebGPU -> 2. WebGL2 -> 3. WebGL -> 4. Canvas2D
 */
export async function createIronAV2GpuRenderer(canvas) {
  // 1. WebGPU
  if (typeof navigator !== 'undefined' && navigator.gpu) {
    try {
      const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
      if (adapter) {
        const device = await adapter.requestDevice();
        const context = canvas.getContext('webgpu');
        if (context) {
          const format = navigator.gpu.getPreferredCanvasFormat();
          return new WebGPURenderer(canvas, device, context, format);
        }
      }
    } catch {
      // Fall through to WebGL2
    }
  }

  // 2. WebGL2
  try {
    const gl2 = canvas.getContext('webgl2', {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      powerPreference: 'high-performance',
      desynchronized: true,
    });
    if (gl2) {
      return new WebGLRenderer(canvas, gl2, true);
    }
  } catch {
    // Fall through to WebGL
  }

  // 3. WebGL (1.0)
  try {
    const gl1 =
      canvas.getContext('webgl', {
        alpha: false,
        antialias: false,
        depth: false,
        stencil: false,
        powerPreference: 'high-performance',
      }) || canvas.getContext('experimental-webgl');
    if (gl1) {
      return new WebGLRenderer(canvas, gl1, false);
    }
  } catch {
    // Fall through to Canvas2D
  }

  // 4. Canvas2D fallback
  return new Canvas2DRenderer(canvas);
}
