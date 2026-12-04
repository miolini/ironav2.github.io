/**
 * IronAV2 WebCodecs VideoDecoder (Pure LLVM 23 IR + MLIR -> WebAssembly SIMD128)
 *
 * Implements the W3C WebCodecs VideoDecoder API backed by IronAV2's 20 KB
 * standalone wasm32+simd128 decoder (ironav2.wasm) with zero C/C++/Rust glue.
 */

export class IronAV2VideoDecoder {
  #output;
  #error;
  #state = 'unconfigured';
  #decodeQueueSize = 0;
  #wasm = null;
  #memory = null;
  #inPtr = 0;
  #rgbaPtr = 0;
  #wPtr = 0;
  #hPtr = 0;
  #inCap = 512 * 1024;
  #rgbaCap = 960 * 540 * 4;
  #applyCdefLr = 1;
  #readyPromise = null;
  #lastDecodeMs = 0;

  constructor(init) {
    if (!init || typeof init.output !== 'function' || typeof init.error !== 'function') {
      throw new TypeError('IronAV2VideoDecoder requires { output, error } callbacks');
    }
    this.#output = init.output;
    this.#error = init.error;
  }

  get state() {
    return this.#state;
  }

  get decodeQueueSize() {
    return this.#decodeQueueSize;
  }

  get lastDecodeMs() {
    return this.#lastDecodeMs;
  }

  set applyCdefLr(enabled) {
    this.#applyCdefLr = enabled ? 1 : 0;
  }

  static async isConfigSupported(config) {
    const codec = String(config?.codec ?? '');
    const supported = codec.startsWith('av02') || codec === 'ironav2';
    return {
      supported,
      config: structuredClone(config),
    };
  }

  async configure(config) {
    if (this.#state === 'closed') {
      throw new DOMException('Cannot configure a closed VideoDecoder', 'InvalidStateError');
    }
    const { supported } = await IronAV2VideoDecoder.isConfigSupported(config);
    if (!supported) {
      throw new DOMException(`Unsupported codec: ${config?.codec}`, 'NotSupportedError');
    }

    const wasmUrl = config.wasmUrl ?? './ironav2.wasm';
    this.#applyCdefLr = config.applyCdefLr === false ? 0 : 1;

    if (!this.#wasm) {
      this.#readyPromise = this.#loadWasm(wasmUrl);
    }
    await this.#readyPromise;
    this.#state = 'configured';
  }

  async #loadWasm(wasmUrl) {
    try {
      let instance;
      const response = await fetch(wasmUrl, { signal: AbortSignal.timeout(15_000) });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status} loading ${wasmUrl}`);
      }
      if (typeof WebAssembly.instantiateStreaming === 'function') {
        try {
          const result = await WebAssembly.instantiateStreaming(response.clone(), {});
          instance = result.instance;
        } catch {
          const bytes = await response.arrayBuffer();
          const result = await WebAssembly.instantiate(bytes, {});
          instance = result.instance;
        }
      } else {
        const bytes = await response.arrayBuffer();
        const result = await WebAssembly.instantiate(bytes, {});
        instance = result.instance;
      }

      this.#wasm = instance.exports;
      this.#memory = instance.exports.memory;
      this.#wasm.ironav2_wasm_reset_io();
      this.#inPtr = this.#wasm.ironav2_wasm_alloc(this.#inCap);
      this.#rgbaPtr = this.#wasm.ironav2_wasm_alloc(this.#rgbaCap);
      this.#wPtr = this.#wasm.ironav2_wasm_alloc(4);
      this.#hPtr = this.#wasm.ironav2_wasm_alloc(4);
    } catch (err) {
      this.#state = 'closed';
      const wrapped = new Error(`Failed to initialize IronAV2 WASM: ${err.message}`, { cause: err });
      this.#error(wrapped);
      throw wrapped;
    }
  }

  decode(chunk) {
    if (this.#state !== 'configured') {
      throw new DOMException('VideoDecoder must be configured before decode()', 'InvalidStateError');
    }
    this.#decodeQueueSize += 1;

    try {
      let payload;
      if (chunk instanceof Uint8Array) {
        payload = chunk;
      } else if (typeof chunk.copyTo === 'function') {
        payload = new Uint8Array(chunk.byteLength);
        chunk.copyTo(payload);
      } else if (chunk.data instanceof Uint8Array) {
        payload = chunk.data;
      } else {
        throw new TypeError('Unsupported EncodedVideoChunk payload');
      }

      if (payload.byteLength > this.#inCap) {
        throw new RangeError(`Frame payload (${payload.byteLength} B) exceeds WASM input buffer`);
      }

      const memU8 = new Uint8Array(this.#memory.buffer);
      memU8.set(payload, this.#inPtr);

      const t0 = performance.now();
      const rc = this.#wasm.ironav2_wasm_decode_yuv420_rgba(
        this.#inPtr,
        this.#rgbaPtr,
        this.#wPtr,
        this.#hPtr,
        this.#applyCdefLr,
      );
      this.#lastDecodeMs = performance.now() - t0;

      if (rc !== 0) {
        throw new Error(`IronAV2 WASM decoder returned error code ${rc}`);
      }

      const view32 = new Int32Array(this.#memory.buffer);
      const width = view32[this.#wPtr >> 2];
      const height = view32[this.#hPtr >> 2];
      const rgbaLen = width * height * 4;
      const rgbaBytes = new Uint8ClampedArray(this.#memory.buffer, this.#rgbaPtr, rgbaLen);

      const timestamp = Number(chunk.timestamp ?? 0);
      const duration = Number(chunk.duration ?? 0);

      // Prefer native W3C WebCodecs VideoFrame when available, with ImageData fallback
      let frame;
      if (typeof globalThis.VideoFrame === 'function') {
        frame = new VideoFrame(new Uint8Array(rgbaBytes), {
          format: 'RGBA',
          codedWidth: width,
          codedHeight: height,
          timestamp,
          duration,
        });
      } else {
        const imageData = new ImageData(new Uint8ClampedArray(rgbaBytes), width, height);
        frame = {
          codedWidth: width,
          codedHeight: height,
          timestamp,
          duration,
          imageData,
          close() {},
        };
      }

      this.#decodeQueueSize = Math.max(0, this.#decodeQueueSize - 1);
      this.#output(frame);
    } catch (err) {
      this.#decodeQueueSize = Math.max(0, this.#decodeQueueSize - 1);
      this.#error(err);
    }
  }

  async flush() {
    if (this.#state === 'closed') {
      throw new DOMException('VideoDecoder is closed', 'InvalidStateError');
    }
    return undefined;
  }

  reset() {
    if (this.#state === 'closed') {
      throw new DOMException('VideoDecoder is closed', 'InvalidStateError');
    }
    this.#decodeQueueSize = 0;
    this.#state = 'unconfigured';
  }

  close() {
    this.#decodeQueueSize = 0;
    this.#state = 'closed';
  }
}

/**
 * Parse an IronAV2 .iv2 multi-frame container:
 *   [4B "IV2\x01"][u32 width][u32 height][u32 fps][u32 frameCount]
 *   Repeated frameCount times: [u32 byteLen][AV2 3-plane YUV420 OBU payload]
 */
export function parseIv2Container(buffer) {
  const view = new DataView(buffer);
  const magic = new TextDecoder('ascii').decode(new Uint8Array(buffer, 0, 3));
  const version = view.getUint8(3);
  if (magic !== 'IV2' || version !== 1) {
    throw new Error(`Invalid .iv2 container header (magic=${magic}, version=${version})`);
  }
  const width = view.getUint32(4, true);
  const height = view.getUint32(8, true);
  const fps = view.getUint32(12, true);
  const frameCount = view.getUint32(16, true);

  const frames = [];
  let offset = 20;
  for (let i = 0; i < frameCount; i += 1) {
    const byteLen = view.getUint32(offset, true);
    offset += 4;
    frames.push(new Uint8Array(buffer, offset, byteLen));
    offset += byteLen;
  }

  return { width, height, fps, frameCount, totalBytes: buffer.byteLength, frames };
}

/**
 * Inspect the 3-plane Y/U/V OBU payload sizes of a single IronAV2 frame.
 */
export function inspectIronAv2Frame(frameBytes) {
  const dv = new DataView(frameBytes.buffer, frameBytes.byteOffset, frameBytes.byteLength);
  const yBytes = Number(dv.getBigUint64(0, true));
  const uBytes = Number(dv.getBigUint64(8, true));
  const vBytes = Number(dv.getBigUint64(16, true));
  const firstObuType = (frameBytes[24] >> 3) & 0x0f;
  return { yBytes, uBytes, vBytes, totalBytes: frameBytes.byteLength, firstObuType };
}
