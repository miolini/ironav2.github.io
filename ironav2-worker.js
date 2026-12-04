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

    if (msg.type === 'decode') {
      const payload = new Uint8Array(msg.buffer);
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
