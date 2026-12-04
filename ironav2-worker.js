/**
 * IronAV2 Dedicated WebAssembly SIMD128 Decode Worker
 * Receives a pre-compiled WebAssembly.Module once, decodes arbitrary-resolution
 * AV2 OBU frames off the main thread, and transfers zero-copy ImageBitmaps back.
 */

let wasm = null;
let memory = null;
let wPtr = 0;
let hPtr = 0;
let inPtr = 0;
let inCap = 0;
let rgbaPtr = 0;
let rgbaCap = 0;

function ensureBuffers(neededIn, neededRgba) {
  if (neededIn <= inCap && neededRgba <= rgbaCap && wPtr !== 0) {
    return;
  }
  const nextIn = Math.max(neededIn, inCap, 256 * 1024);
  const nextRgba = Math.max(neededRgba, rgbaCap, 640 * 360 * 4);

  wasm.ironav2_wasm_reset_io();
  wPtr = wasm.ironav2_wasm_alloc(4);
  hPtr = wasm.ironav2_wasm_alloc(4);
  inPtr = wasm.ironav2_wasm_alloc(nextIn);
  rgbaPtr = wasm.ironav2_wasm_alloc(nextRgba);

  if (!inPtr || !rgbaPtr) {
    throw new RangeError(`WASM OOM allocating ${nextIn} B + ${nextRgba} B`);
  }
  inCap = nextIn;
  rgbaCap = nextRgba;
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

      ensureBuffers(payload.byteLength, rgbaCap);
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
      const neededRgba = pw * ph * 4;
      if (neededRgba > rgbaCap) {
        ensureBuffers(payload.byteLength, neededRgba);
        new Uint8Array(memory.buffer).set(payload, inPtr);
      }

      const t0 = performance.now();
      const rc = triPlane
        ? wasm.ironav2_wasm_decode_yuv420_rgba(inPtr, rgbaPtr, wPtr, hPtr, msg.applyCdefLr ? 1 : 0)
        : wasm.ironav2_wasm_decode_obu_rgba(inPtr, payload.byteLength, rgbaPtr, wPtr, hPtr, msg.applyCdefLr ? 1 : 0);
      const decodeMs = performance.now() - t0;

      if (rc !== 0) {
        throw new Error(`WASM decode error ${rc}`);
      }

      const v32 = new Int32Array(memory.buffer);
      const width = v32[wPtr >> 2];
      const height = v32[hPtr >> 2];
      const rgbaSrc = new Uint8ClampedArray(memory.buffer, rgbaPtr, width * height * 4);
      const rgbaCopy = new Uint8ClampedArray(width * height * 4);
      rgbaCopy.set(rgbaSrc);

      if (typeof createImageBitmap === 'function' && typeof ImageData === 'function') {
        const bitmap = await createImageBitmap(new ImageData(rgbaCopy, width, height));
        self.postMessage(
          { type: 'frame', jobId: msg.jobId, frameIdx: msg.frameIdx, width, height, decodeMs, bitmap },
          [bitmap],
        );
      } else {
        self.postMessage(
          { type: 'frame', jobId: msg.jobId, frameIdx: msg.frameIdx, width, height, decodeMs, rgbaBuffer: rgbaCopy.buffer },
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
