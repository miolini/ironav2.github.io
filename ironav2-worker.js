/**
 * IronAV2 Dedicated WebAssembly SIMD128 Decode Worker
 * Supports two output paths:
 *   - 'yuv420' (Active GPU path for WebGPU / WebGL2 / WebGL): decodes tight 8-bit
 *     Y, U, V planes (3.1 MB at 1080p vs 8.3 MB RGBA, zero CPU YUV->RGB!) and
 *     transfers [yBuf, uBuf, vBuf] zero-copy to the GPU shader on main thread.
 *   - 'rgba'   (Canvas2D fallback or raw single-plane .obu): decodes RGBA8888.
 */

let wasm = null;
let memory = null;
let wPtr = 0;
let hPtr = 0;
let inPtr = 0;
let inCap = 0;
let outPtr = 0;
let outCap = 0;
let qtW = 0;
let qtH = 0;
let qtYPtr = 0;
let qtUPtr = 0;
let qtVPtr = 0;
let av2Mp4W = 0;
let av2Mp4H = 0;
let av2Mp4YPtr = 0;
let av2Mp4UPtr = 0;
let av2Mp4VPtr = 0;

function ensureBuffers(neededIn, neededOut) {
  if (neededIn <= inCap && neededOut <= outCap && wPtr !== 0) {
    return;
  }
  const nextIn = Math.max(neededIn, inCap, 256 * 1024);
  const nextOut = Math.max(neededOut, outCap, 640 * 360 * 4);

  wasm.ironav2_wasm_reset_io();
  wPtr = wasm.ironav2_wasm_alloc(4);
  hPtr = wasm.ironav2_wasm_alloc(4);
  inPtr = wasm.ironav2_wasm_alloc(nextIn);
  outPtr = wasm.ironav2_wasm_alloc(nextOut);

  if (!inPtr || !outPtr) {
    throw new RangeError(`WASM OOM allocating ${nextIn} B + ${nextOut} B`);
  }
  inCap = nextIn;
  outCap = nextOut;
}

function isYuv420TriPlane(payload) {
  if (payload.byteLength <= 24) return false;
  const dv = new DataView(payload.buffer, payload.byteOffset, 24);
  const ly = Number(dv.getBigUint64(0, true));
  const lu = Number(dv.getBigUint64(8, true));
  const lv = Number(dv.getBigUint64(16, true));
  return ly > 0 && lu > 0 && lv > 0 && 24 + ly + lu + lv === payload.byteLength;
}

self.onmessage = async (event) => {
  const msg = event.data;
  try {
    if (msg.type === 'init') {
      const instance = await WebAssembly.instantiate(msg.wasmModule, {});
      wasm = instance.exports;
      memory = instance.exports.memory;
      self.postMessage({ type: 'ready' });
      return;
    }

    if (msg.type === 'open_mp4') {
      const mp4Bytes = new Uint8Array(msg.buffer);
      wasm.ironav2_wasm_reset_io();
      wPtr = 0;
      hPtr = 0;
      inPtr = 0;
      inCap = 0;
      outPtr = 0;
      outCap = 0;
      qtYPtr = 0;

      const mp4Ptr = wasm.ironav2_wasm_alloc(mp4Bytes.byteLength);
      const infoPtr = wasm.ironav2_wasm_alloc(20);
      if (!mp4Ptr || !infoPtr) {
        throw new RangeError(`WASM OOM allocating ${mp4Bytes.byteLength} B for av02 MP4`);
      }
      new Uint8Array(memory.buffer, mp4Ptr, mp4Bytes.byteLength).set(mp4Bytes);
      const nf = wasm.ironav2_wasm_av2_mp4_open(mp4Ptr, mp4Bytes.byteLength, infoPtr);
      if (nf <= 0) {
        throw new Error(`Invalid AVM/AV2 av02 MP4 (rc=${nf})`);
      }
      const info = new Int32Array(memory.buffer, infoPtr, 5);
      const width = info[0];
      const height = info[1];
      const timescale = info[2];
      const duration = Math.max(1, info[3]);
      const frameCount = info[4];
      const ySz = width * height;
      const uvW = (width + 1) >> 1;
      const uvH = (height + 1) >> 1;
      const uvSz = uvW * uvH;
      av2Mp4YPtr = wasm.ironav2_wasm_alloc(ySz);
      av2Mp4UPtr = wasm.ironav2_wasm_alloc(uvSz);
      av2Mp4VPtr = wasm.ironav2_wasm_alloc(uvSz);
      if (!av2Mp4YPtr || !av2Mp4UPtr || !av2Mp4VPtr) {
        throw new RangeError(`WASM OOM allocating ${width}x${height} YUV420 output planes`);
      }
      av2Mp4W = width;
      av2Mp4H = height;
      const fps = Math.max(1, Math.round((timescale * frameCount) / duration));
      self.postMessage({
        type: 'mp4_opened',
        jobId: msg.jobId,
        width,
        height,
        fps,
        fpsNum: timescale,
        fpsDen: duration,
        frameCount,
      });
      return;
    }

    if (msg.type === 'decode_mp4_frame') {
      const width = av2Mp4W;
      const height = av2Mp4H;
      const ySz = width * height;
      const uvW = (width + 1) >> 1;
      const uvH = (height + 1) >> 1;
      const uvSz = uvW * uvH;

      const t0 = performance.now();
      const rc = wasm.ironav2_wasm_av2_mp4_decode_frame(
        msg.frameIdx,
        av2Mp4YPtr,
        av2Mp4UPtr,
        av2Mp4VPtr,
      );
      const decodeMs = performance.now() - t0;
      if (rc !== 0) {
        throw new Error(`AVM v15.0.0 WASM decode error ${rc} at frame ${msg.frameIdx}`);
      }

      const mem = new Uint8Array(memory.buffer);
      if (msg.outputMode === 'yuv420') {
        const yCopy = new Uint8Array(ySz);
        const uCopy = new Uint8Array(uvSz);
        const vCopy = new Uint8Array(uvSz);
        yCopy.set(mem.subarray(av2Mp4YPtr, av2Mp4YPtr + ySz));
        uCopy.set(mem.subarray(av2Mp4UPtr, av2Mp4UPtr + uvSz));
        vCopy.set(mem.subarray(av2Mp4VPtr, av2Mp4VPtr + uvSz));
        self.postMessage(
          {
            type: 'frame',
            format: 'yuv420',
            jobId: msg.jobId,
            frameIdx: msg.frameIdx,
            width,
            height,
            decodeMs,
            yBuffer: yCopy.buffer,
            uBuffer: uCopy.buffer,
            vBuffer: vCopy.buffer,
          },
          [yCopy.buffer, uCopy.buffer, vCopy.buffer],
        );
        return;
      }

      const rgba = new Uint8ClampedArray(ySz * 4);
      for (let y = 0; y < height; y += 1) {
        const cRow = (y >> 1) * uvW;
        const yRow = y * width;
        for (let x = 0; x < width; x += 1) {
          const c = mem[av2Mp4YPtr + yRow + x] - 16;
          const d = mem[av2Mp4UPtr + cRow + (x >> 1)] - 128;
          const e = mem[av2Mp4VPtr + cRow + (x >> 1)] - 128;
          const o = (yRow + x) * 4;
          rgba[o] = (298 * c + 409 * e + 128) >> 8;
          rgba[o + 1] = (298 * c - 100 * d - 208 * e + 128) >> 8;
          rgba[o + 2] = (298 * c + 516 * d + 128) >> 8;
          rgba[o + 3] = 255;
        }
      }
      if (typeof createImageBitmap === 'function' && typeof ImageData === 'function') {
        const bitmap = await createImageBitmap(new ImageData(rgba, width, height));
        self.postMessage(
          { type: 'frame', format: 'bitmap', jobId: msg.jobId, frameIdx: msg.frameIdx, width, height, decodeMs, bitmap },
          [bitmap],
        );
      } else {
        self.postMessage(
          { type: 'frame', format: 'rgba', jobId: msg.jobId, frameIdx: msg.frameIdx, width, height, decodeMs, rgbaBuffer: rgba.buffer },
          [rgba.buffer],
        );
      }
      return;
    }

    if (msg.type === 'decode') {
      const payload = new Uint8Array(msg.buffer);
      const isQuadtree = Boolean(msg.isQuadtree);
      const isInter = Boolean(msg.isInter);
      const frameType = Number(msg.frameType ?? 0);

      if (isQuadtree && typeof wasm.ironav2_wasm_decode_qt_frame_planes === 'function') {
        const width = Number(msg.width);
        const height = Number(msg.height);
        const ySz = width * height;
        const cSz = ySz >> 2;
        if (
          qtYPtr === 0 ||
          width !== qtW ||
          height !== qtH ||
          (frameType === 0 && payload.byteLength > inCap)
        ) {
          const nextIn = Math.max(payload.byteLength, 2 * 1024 * 1024);
          wasm.ironav2_wasm_reset_io();
          wPtr = wasm.ironav2_wasm_alloc(4);
          hPtr = wasm.ironav2_wasm_alloc(4);
          inPtr = wasm.ironav2_wasm_alloc(nextIn);
          qtYPtr = wasm.ironav2_wasm_alloc(ySz);
          qtUPtr = wasm.ironav2_wasm_alloc(cSz);
          qtVPtr = wasm.ironav2_wasm_alloc(cSz);
          if (!inPtr || !qtYPtr || !qtUPtr || !qtVPtr) {
            throw new RangeError(`WASM OOM allocating ${width}x${height} quadtree buffers`);
          }
          inCap = nextIn;
          outPtr = 0;
          outCap = 0;
          qtW = width;
          qtH = height;
        }

        new Uint8Array(memory.buffer).set(payload, inPtr);
        const t0 = performance.now();
        const rc = wasm.ironav2_wasm_decode_qt_frame_planes(
          inPtr,
          payload.byteLength,
          width,
          height,
          qtYPtr,
          qtUPtr,
          qtVPtr,
        );
        const decodeMs = performance.now() - t0;
        if (rc !== 0) {
          throw new Error(`WASM quadtree decode error ${rc}`);
        }

        const mem = new Uint8Array(memory.buffer);
        if (msg.outputMode === 'yuv420') {
          const yCopy = new Uint8Array(ySz);
          const uCopy = new Uint8Array(cSz);
          const vCopy = new Uint8Array(cSz);
          yCopy.set(mem.subarray(qtYPtr, qtYPtr + ySz));
          uCopy.set(mem.subarray(qtUPtr, qtUPtr + cSz));
          vCopy.set(mem.subarray(qtVPtr, qtVPtr + cSz));
          self.postMessage(
            {
              type: 'frame',
              format: 'yuv420',
              jobId: msg.jobId,
              frameIdx: msg.frameIdx,
              width,
              height,
              decodeMs,
              yBuffer: yCopy.buffer,
              uBuffer: uCopy.buffer,
              vBuffer: vCopy.buffer,
            },
            [yCopy.buffer, uCopy.buffer, vCopy.buffer],
          );
          return;
        }

        const rgba = new Uint8ClampedArray(ySz * 4);
        const cw = width >> 1;
        for (let y = 0; y < height; y += 1) {
          const cRow = (y >> 1) * cw;
          const yRow = y * width;
          for (let x = 0; x < width; x += 1) {
            const c = mem[qtYPtr + yRow + x] - 16;
            const d = mem[qtUPtr + cRow + (x >> 1)] - 128;
            const e = mem[qtVPtr + cRow + (x >> 1)] - 128;
            const o = (yRow + x) * 4;
            rgba[o] = (298 * c + 409 * e + 128) >> 8;
            rgba[o + 1] = (298 * c - 100 * d - 208 * e + 128) >> 8;
            rgba[o + 2] = (298 * c + 516 * d + 128) >> 8;
            rgba[o + 3] = 255;
          }
        }
        if (typeof createImageBitmap === 'function' && typeof ImageData === 'function') {
          const bitmap = await createImageBitmap(new ImageData(rgba, width, height));
          self.postMessage(
            { type: 'frame', format: 'bitmap', jobId: msg.jobId, frameIdx: msg.frameIdx, width, height, decodeMs, bitmap },
            [bitmap],
          );
        } else {
          self.postMessage(
            { type: 'frame', format: 'rgba', jobId: msg.jobId, frameIdx: msg.frameIdx, width, height, decodeMs, rgbaBuffer: rgba.buffer },
            [rgba.buffer],
          );
        }
        return;
      }

      if (isInter && typeof wasm.ironav2_wasm_decode_iv2_frame_planes === 'function') {
        if (frameType === 0) {
          // Keyframe: probe W x H and ensure buffers are big enough for the whole GOP
          ensureBuffers(Math.max(payload.byteLength, 512 * 1024), Math.max(outCap, 1920 * 1080 * 2));
          new Uint8Array(memory.buffer).set(payload, inPtr);
          const probeLen = Number(new DataView(payload.buffer, payload.byteOffset, 8).getBigUint64(0, true));
          if (wasm.ironav2_wasm_probe_obu(inPtr + 24, probeLen, wPtr, hPtr) !== 0) {
            throw new Error('Failed to parse AV2 OBU_SEQUENCE_HEADER');
          }
          const pv = new Int32Array(memory.buffer);
          const pw = pv[wPtr >> 2];
          const ph = pv[hPtr >> 2];
          const neededOut = pw * ph + ((pw * ph) >> 1);
          if (neededOut > outCap) {
            ensureBuffers(Math.max(payload.byteLength, 512 * 1024), neededOut);
            new Uint8Array(memory.buffer).set(payload, inPtr);
          }
        } else {
          // Inter P-frame: reuse persistent reference planes (never reset_io)
          new Uint8Array(memory.buffer).set(payload, inPtr);
        }

        const pv0 = new Int32Array(memory.buffer);
        const curW = frameType === 0 ? pv0[wPtr >> 2] : new DataView(payload.buffer, payload.byteOffset + 24, 8).getUint32(0, true);
        const curH = frameType === 0 ? pv0[hPtr >> 2] : new DataView(payload.buffer, payload.byteOffset + 24, 8).getUint32(4, true);
        const yLen = curW * curH;
        const cLen = yLen >> 2;
        const yPtr = outPtr;
        const uPtr = outPtr + yLen;
        const vPtr = uPtr + cLen;

        const t0 = performance.now();
        const rc = wasm.ironav2_wasm_decode_iv2_frame_planes(
          inPtr,
          frameType,
          yPtr,
          uPtr,
          vPtr,
          wPtr,
          hPtr,
          msg.applyCdefLr ? 1 : 0,
        );
        const decodeMs = performance.now() - t0;
        if (rc !== 0) {
          throw new Error(`WASM inter decode error ${rc} (type=${frameType})`);
        }

        const v32 = new Int32Array(memory.buffer);
        const width = v32[wPtr >> 2];
        const height = v32[hPtr >> 2];
        const ySz = width * height;
        const cSz = ySz >> 2;
        const mem = new Uint8Array(memory.buffer);

        if (msg.outputMode === 'yuv420') {
          const yCopy = new Uint8Array(ySz);
          const uCopy = new Uint8Array(cSz);
          const vCopy = new Uint8Array(cSz);
          yCopy.set(mem.subarray(outPtr, outPtr + ySz));
          uCopy.set(mem.subarray(outPtr + ySz, outPtr + ySz + cSz));
          vCopy.set(mem.subarray(outPtr + ySz + cSz, outPtr + ySz + cSz * 2));
          self.postMessage(
            {
              type: 'frame',
              format: 'yuv420',
              jobId: msg.jobId,
              frameIdx: msg.frameIdx,
              width,
              height,
              decodeMs,
              yBuffer: yCopy.buffer,
              uBuffer: uCopy.buffer,
              vBuffer: vCopy.buffer,
            },
            [yCopy.buffer, uCopy.buffer, vCopy.buffer],
          );
          return;
        }

        // Canvas2D fallback: BT.601 YUV420 -> RGBA
        const rgba = new Uint8ClampedArray(ySz * 4);
        const yOff = outPtr;
        const uOff = outPtr + ySz;
        const vOff = uOff + cSz;
        const cw = width >> 1;
        for (let y = 0; y < height; y += 1) {
          const cRow = (y >> 1) * cw;
          const yRow = y * width;
          for (let x = 0; x < width; x += 1) {
            const c = mem[yOff + yRow + x] - 16;
            const d = mem[uOff + cRow + (x >> 1)] - 128;
            const e = mem[vOff + cRow + (x >> 1)] - 128;
            const o = (yRow + x) * 4;
            rgba[o] = (298 * c + 409 * e + 128) >> 8;
            rgba[o + 1] = (298 * c - 100 * d - 208 * e + 128) >> 8;
            rgba[o + 2] = (298 * c + 516 * d + 128) >> 8;
            rgba[o + 3] = 255;
          }
        }
        if (typeof createImageBitmap === 'function' && typeof ImageData === 'function') {
          const bitmap = await createImageBitmap(new ImageData(rgba, width, height));
          self.postMessage(
            { type: 'frame', format: 'bitmap', jobId: msg.jobId, frameIdx: msg.frameIdx, width, height, decodeMs, bitmap },
            [bitmap],
          );
        } else {
          self.postMessage(
            { type: 'frame', format: 'rgba', jobId: msg.jobId, frameIdx: msg.frameIdx, width, height, decodeMs, rgbaBuffer: rgba.buffer },
            [rgba.buffer],
          );
        }
        return;
      }

      const triPlane = isYuv420TriPlane(payload);
      const useGpuYuv = msg.outputMode === 'yuv420' && triPlane && typeof wasm.ironav2_wasm_decode_yuv420_planes === 'function';

      ensureBuffers(payload.byteLength, outCap);
      new Uint8Array(memory.buffer).set(payload, inPtr);

      const probePtr = triPlane ? inPtr + 24 : inPtr;
      const probeLen = triPlane
        ? Number(new DataView(payload.buffer, payload.byteOffset, 8).getBigUint64(0, true))
        : payload.byteLength;

      if (wasm.ironav2_wasm_probe_obu(probePtr, probeLen, wPtr, hPtr) !== 0) {
        throw new Error('Failed to parse AV2 OBU_SEQUENCE_HEADER');
      }

      const pv = new Int32Array(memory.buffer);
      const pw = pv[wPtr >> 2];
      const ph = pv[hPtr >> 2];
      const yLen = pw * ph;
      const cLen = yLen >> 2;
      const neededOut = useGpuYuv ? yLen + cLen * 2 : yLen * 4;
      if (neededOut > outCap) {
        ensureBuffers(payload.byteLength, neededOut);
        new Uint8Array(memory.buffer).set(payload, inPtr);
      }

      const t0 = performance.now();
      let rc;
      if (useGpuYuv) {
        const yPtr = outPtr;
        const uPtr = outPtr + yLen;
        const vPtr = uPtr + cLen;
        rc = wasm.ironav2_wasm_decode_yuv420_planes(
          inPtr,
          yPtr,
          uPtr,
          vPtr,
          wPtr,
          hPtr,
          msg.applyCdefLr ? 1 : 0,
        );
      } else if (triPlane) {
        rc = wasm.ironav2_wasm_decode_yuv420_rgba(
          inPtr,
          outPtr,
          wPtr,
          hPtr,
          msg.applyCdefLr ? 1 : 0,
        );
      } else {
        rc = wasm.ironav2_wasm_decode_obu_rgba(
          inPtr,
          payload.byteLength,
          outPtr,
          wPtr,
          hPtr,
          msg.applyCdefLr ? 1 : 0,
        );
      }
      const decodeMs = performance.now() - t0;

      if (rc !== 0) {
        throw new Error(`WASM decode error ${rc}`);
      }

      const v32 = new Int32Array(memory.buffer);
      const width = v32[wPtr >> 2];
      const height = v32[hPtr >> 2];

      if (useGpuYuv) {
        const ySz = width * height;
        const cSz = ySz >> 2;
        const yCopy = new Uint8Array(ySz);
        const uCopy = new Uint8Array(cSz);
        const vCopy = new Uint8Array(cSz);
        const mem = new Uint8Array(memory.buffer);
        yCopy.set(mem.subarray(outPtr, outPtr + ySz));
        uCopy.set(mem.subarray(outPtr + ySz, outPtr + ySz + cSz));
        vCopy.set(mem.subarray(outPtr + ySz + cSz, outPtr + ySz + cSz * 2));
        self.postMessage(
          {
            type: 'frame',
            format: 'yuv420',
            jobId: msg.jobId,
            frameIdx: msg.frameIdx,
            width,
            height,
            decodeMs,
            yBuffer: yCopy.buffer,
            uBuffer: uCopy.buffer,
            vBuffer: vCopy.buffer,
          },
          [yCopy.buffer, uCopy.buffer, vCopy.buffer],
        );
        return;
      }

      const rgbaSrc = new Uint8ClampedArray(memory.buffer, outPtr, width * height * 4);
      const rgbaCopy = new Uint8ClampedArray(width * height * 4);
      rgbaCopy.set(rgbaSrc);

      if (typeof createImageBitmap === 'function' && typeof ImageData === 'function') {
        const bitmap = await createImageBitmap(new ImageData(rgbaCopy, width, height));
        self.postMessage(
          { type: 'frame', format: 'bitmap', jobId: msg.jobId, frameIdx: msg.frameIdx, width, height, decodeMs, bitmap },
          [bitmap],
        );
      } else {
        self.postMessage(
          { type: 'frame', format: 'rgba', jobId: msg.jobId, frameIdx: msg.frameIdx, width, height, decodeMs, rgbaBuffer: rgbaCopy.buffer },
          [rgbaCopy.buffer],
        );
      }
    }
  } catch (err) {
    self.postMessage({
      type: 'error',
      jobId: msg.jobId,
      frameIdx: msg.frameIdx,
      message: err?.message ?? String(err),
    });
  }
};
