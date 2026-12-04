/**
 * IronAV2 Universal WebCodecs VideoDecoder (Pure LLVM 23 IR + MLIR -> wasm32+simd128)
 *
 * Generic, resolution-agnostic W3C WebCodecs VideoDecoder backed by IronAV2's
 * standalone WebAssembly SIMD128 decoder (ironav2.wasm) with dynamic WASM
 * memory growth (supports arbitrary W x H from 64x64 up to 4K+).
 *
 * Supports:
 *   - 3-plane YUV 4:2:0 AV2 OBU frames (packed [u64 ly][u64 lu][u64 lv][Y][U][V])
 *   - Raw single-plane AV2 .obu bitstreams (OBU_TD / OBU_SEQ_HDR / OBU_FRAME)
 *   - W3C EncodedVideoChunk, Uint8Array, ArrayBuffer, or { data, timestamp, duration }
 *   - Native W3C VideoFrame output (with automatic ImageData fallback)
 */

export class IronAV2VideoDecoder {
  #output;
  #error;
  #state = 'unconfigured';
  #decodeQueueSize = 0;
  #wasm = null;
  #memory = null;
  #inPtr = 0;
  #inCap = 0;
  #rgbaPtr = 0;
  #rgbaCap = 0;
  #wPtr = 0;
  #hPtr = 0;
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
    const codec = String(config?.codec ?? '').toLowerCase();
    const supported =
      codec.startsWith('av02') || codec === 'av2' || codec === 'ironav2';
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

    const initW = Number(config.codedWidth ?? 0);
    const initH = Number(config.codedHeight ?? 0);
    const neededRgba = initW > 0 && initH > 0 ? initW * initH * 4 : 640 * 360 * 4;
    this.#ensureBuffers(Math.max(512 * 1024, Math.ceil(neededRgba / 2)), neededRgba);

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
    } catch (err) {
      this.#state = 'closed';
      const wrapped = new Error(`Failed to initialize IronAV2 WASM: ${err.message}`, { cause: err });
      this.#error(wrapped);
      throw wrapped;
    }
  }

  #ensureBuffers(neededIn, neededRgba) {
    if (neededIn <= this.#inCap && neededRgba <= this.#rgbaCap && this.#wPtr !== 0) {
      return;
    }
    const nextIn = Math.max(neededIn, this.#inCap, 256 * 1024);
    const nextRgba = Math.max(neededRgba, this.#rgbaCap, 640 * 360 * 4);

    this.#wasm.ironav2_wasm_reset_io();
    this.#wPtr = this.#wasm.ironav2_wasm_alloc(4);
    this.#hPtr = this.#wasm.ironav2_wasm_alloc(4);
    this.#inPtr = this.#wasm.ironav2_wasm_alloc(nextIn);
    this.#rgbaPtr = this.#wasm.ironav2_wasm_alloc(nextRgba);

    if (!this.#inPtr || !this.#rgbaPtr) {
      throw new RangeError(
        `WASM out of memory allocating ${nextIn} B input + ${nextRgba} B RGBA output`,
      );
    }
    this.#inCap = nextIn;
    this.#rgbaCap = nextRgba;
  }

  #isYuv420TriPlane(payload) {
    if (payload.byteLength <= 24) return false;
    const dv = new DataView(payload.buffer, payload.byteOffset, 24);
    const ly = Number(dv.getBigUint64(0, true));
    const lu = Number(dv.getBigUint64(8, true));
    const lv = Number(dv.getBigUint64(16, true));
    return ly > 0 && lu > 0 && lv > 0 && 24 + ly + lu + lv === payload.byteLength;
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
      } else if (chunk instanceof ArrayBuffer) {
        payload = new Uint8Array(chunk);
      } else if (typeof chunk.copyTo === 'function') {
        payload = new Uint8Array(chunk.byteLength);
        chunk.copyTo(payload);
      } else if (chunk.data instanceof Uint8Array) {
        payload = chunk.data;
      } else {
        throw new TypeError('Unsupported EncodedVideoChunk payload');
      }

      const isTriPlane = this.#isYuv420TriPlane(payload);

      // Ensure input buffer fits payload, then probe exact AV2 OBU resolution
      this.#ensureBuffers(payload.byteLength, this.#rgbaCap);
      new Uint8Array(this.#memory.buffer).set(payload, this.#inPtr);

      const probePtr = isTriPlane ? this.#inPtr + 24 : this.#inPtr;
      const probeLen = isTriPlane
        ? Number(new DataView(payload.buffer, payload.byteOffset, 8).getBigUint64(0, true))
        : payload.byteLength;

      const probeRc = this.#wasm.ironav2_wasm_probe_obu(probePtr, probeLen, this.#wPtr, this.#hPtr);
      if (probeRc !== 0) {
        throw new Error('Failed to parse AV2 OBU_SEQUENCE_HEADER');
      }

      const probeView = new Int32Array(this.#memory.buffer);
      const probedW = probeView[this.#wPtr >> 2];
      const probedH = probeView[this.#hPtr >> 2];
      const neededRgba = probedW * probedH * 4;

      // Dynamically grow RGBA buffer if this video is higher resolution than previous frames
      if (neededRgba > this.#rgbaCap) {
        this.#ensureBuffers(payload.byteLength, neededRgba);
        new Uint8Array(this.#memory.buffer).set(payload, this.#inPtr);
      }

      const t0 = performance.now();
      const rc = isTriPlane
        ? this.#wasm.ironav2_wasm_decode_yuv420_rgba(
            this.#inPtr,
            this.#rgbaPtr,
            this.#wPtr,
            this.#hPtr,
            this.#applyCdefLr,
          )
        : this.#wasm.ironav2_wasm_decode_obu_rgba(
            this.#inPtr,
            payload.byteLength,
            this.#rgbaPtr,
            this.#wPtr,
            this.#hPtr,
            this.#applyCdefLr,
          );
      this.#lastDecodeMs = performance.now() - t0;

      if (rc !== 0) {
        throw new Error(`IronAV2 WASM decoder returned error code ${rc}`);
      }

      // Re-read memory.buffer in case internal scratch allocation grew WASM memory
      const view32 = new Int32Array(this.#memory.buffer);
      const width = view32[this.#wPtr >> 2];
      const height = view32[this.#hPtr >> 2];
      const rgbaBytes = new Uint8ClampedArray(this.#memory.buffer, this.#rgbaPtr, width * height * 4);

      const timestamp = Number(chunk.timestamp ?? 0);
      const duration = Number(chunk.duration ?? 0);

      let frame = null;
      if (typeof globalThis.VideoFrame === 'function') {
        try {
          const copy = new Uint8Array(width * height * 4);
          copy.set(rgbaBytes);
          frame = new VideoFrame(copy, {
            format: 'RGBA',
            codedWidth: width,
            codedHeight: height,
            timestamp,
            duration,
          });
        } catch {
          frame = null;
        }
      }
      if (!frame) {
        const clamped = new Uint8ClampedArray(width * height * 4);
        clamped.set(rgbaBytes);
        frame = {
          codedWidth: width,
          codedHeight: height,
          timestamp,
          duration,
          imageData: new ImageData(clamped, width, height),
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
 * Parse an IronAV2 .iv2 multi-frame container or wrap a raw .obu single-frame file.
 */
export function parseAv2Stream(buffer) {
  const bytes = new Uint8Array(buffer);
  if (bytes.byteLength >= 20) {
    const magic = new TextDecoder('ascii').decode(bytes.subarray(0, 3));
    const ver = bytes[3];
    if (magic === 'IV2' && (ver === 1 || ver === 2 || ver === 3)) {
      const view = new DataView(buffer);
      const width = view.getUint32(4, true);
      const height = view.getUint32(8, true);
      const fps = view.getUint32(12, true);
      const frameCount = view.getUint32(16, true);
      const frames = [];
      const frameTypes = [];
      let offset = 20;
      for (let i = 0; i < frameCount; i += 1) {
        const byteLen = view.getUint32(offset, true);
        offset += 4;
        if (ver === 2) {
          frameTypes.push(bytes[offset]);
          frames.push(new Uint8Array(buffer, offset + 1, byteLen - 1));
        } else if (ver === 3) {
          frameTypes.push(bytes[offset] & 1);
          frames.push(new Uint8Array(buffer, offset, byteLen));
        } else {
          frameTypes.push(0);
          frames.push(new Uint8Array(buffer, offset, byteLen));
        }
        offset += byteLen;
      }
      return {
        version: ver,
        isInter: ver === 2 || ver === 3,
        isQuadtree: ver === 3,
        width,
        height,
        fps,
        frameCount,
        totalBytes: buffer.byteLength,
        frames,
        frameTypes,
      };
    }
  }
  // Detect ISOBMFF MP4 (av02 + av2C): 'ftyp' at byte offset 4
  if (
    bytes.byteLength >= 12 &&
    bytes[4] === 0x66 &&
    bytes[5] === 0x74 &&
    bytes[6] === 0x79 &&
    bytes[7] === 0x70
  ) {
    return {
      version: 15,
      isAv2Mp4: true,
      isInter: true,
      width: 0,
      height: 0,
      fps: 30,
      frameCount: 0,
      totalBytes: buffer.byteLength,
      rawBuffer: buffer,
      frames: [],
      frameTypes: [],
    };
  }
  // Universal fallback: treat raw .obu bitstream as a 1-frame AV2 stream (resolution auto-probed)
  return {
    version: 0,
    isInter: false,
    width: 0,
    height: 0,
    fps: 30,
    frameCount: 1,
    totalBytes: buffer.byteLength,
    frames: [bytes],
    frameTypes: [0],
  };
}

export const parseIv2Container = parseAv2Stream;

/**
 * Multi-Core Web Worker Pool backed by IronAV2's 22 KB wasm32+simd128 decoder.
 * Compiles ironav2.wasm once and distributes frames across up to 8 CPU cores
 * with zero-copy ImageBitmap transfers (no SharedArrayBuffer / COOP-COEP needed).
 */
export class IronAV2WorkerPool {
  #workers = [];
  #idle = [];
  #queue = [];
  #pinnedQueue = [];
  #pending = new Map();
  #nextJobId = 1;
  #ready = false;

  get workerCount() {
    return this.#workers.length;
  }

  async init({ wasmUrl = './ironav2.wasm?v=6', workerUrl = './ironav2-worker.js?v=6', maxWorkers = 8 } = {}) {
    if (this.#ready) return;

    const resp = await fetch(wasmUrl, { signal: AbortSignal.timeout(15_000) });
    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status} loading ${wasmUrl}`);
    }
    let wasmModule;
    if (typeof WebAssembly.compileStreaming === 'function') {
      try {
        wasmModule = await WebAssembly.compileStreaming(resp.clone());
      } catch {
        wasmModule = await WebAssembly.compile(await resp.arrayBuffer());
      }
    } else {
      wasmModule = await WebAssembly.compile(await resp.arrayBuffer());
    }

    const cores = Math.min(maxWorkers, Math.max(2, Number(navigator.hardwareConcurrency) || 4));
    const readyPromises = [];

    for (let i = 0; i < cores; i += 1) {
      const worker = new Worker(workerUrl, { type: 'module' });
      const { promise, resolve, reject } = Promise.withResolvers();
      readyPromises.push(promise);

      worker.onmessage = (event) => {
        const msg = event.data;
        if (msg.type === 'ready') {
          this.#idle.push(worker);
          resolve();
          return;
        }
        const entry = this.#pending.get(msg.jobId);
        this.#pending.delete(msg.jobId);
        this.#idle.push(worker);
        this.#pump();

        if (!entry) {
          msg.bitmap?.close?.();
          return;
        }
        if (msg.type === 'error') {
          entry.reject(new Error(msg.message));
        } else {
          entry.resolve(msg);
        }
      };

      worker.onerror = (err) => {
        reject(new Error(`Worker error: ${err.message}`));
      };

      worker.postMessage({ type: 'init', wasmModule });
      this.#workers.push(worker);
    }

    await Promise.all(readyPromises);
    this.#ready = true;
  }

  openMp4(buffer) {
    const { promise, resolve, reject } = Promise.withResolvers();
    const jobId = this.#nextJobId++;
    const job = { kind: 'open_mp4', jobId, buffer, resolve, reject };
    this.#pinnedQueue.push(job);
    this.#pump();
    return promise;
  }

  decodeMp4Frame(frameIdx, outputMode = 'yuv420') {
    const { promise, resolve, reject } = Promise.withResolvers();
    const jobId = this.#nextJobId++;
    const job = { kind: 'decode_mp4_frame', jobId, frameIdx, outputMode, resolve, reject };
    this.#pinnedQueue.push(job);
    this.#pump();
    return promise;
  }

  decodeFrame(frameIdx, frameBytes, applyCdefLr = false, outputMode = 'yuv420', options = {}) {
    const { promise, resolve, reject } = Promise.withResolvers();
    const jobId = this.#nextJobId++;
    const isInter = Boolean(options.isInter);
    const isQuadtree = Boolean(options.isQuadtree);
    const frameType = Number(options.frameType ?? 0);
    const width = Number(options.width ?? 0);
    const height = Number(options.height ?? 0);
    const job = { jobId, frameIdx, frameBytes, applyCdefLr, outputMode, isInter, isQuadtree, frameType, width, height, resolve, reject };
    if (isInter) {
      this.#pinnedQueue.push(job);
    } else {
      this.#queue.push(job);
    }
    this.#pump();
    return promise;
  }

  #dispatch(worker, job) {
    this.#pending.set(job.jobId, { resolve: job.resolve, reject: job.reject });
    if (job.kind === 'open_mp4') {
      const copy = new Uint8Array(job.buffer.byteLength);
      copy.set(new Uint8Array(job.buffer));
      worker.postMessage(
        {
          type: 'open_mp4',
          jobId: job.jobId,
          buffer: copy.buffer,
        },
        [copy.buffer],
      );
      return;
    }
    if (job.kind === 'decode_mp4_frame') {
      worker.postMessage({
        type: 'decode_mp4_frame',
        jobId: job.jobId,
        frameIdx: job.frameIdx,
        outputMode: job.outputMode,
      });
      return;
    }
    const copy = new Uint8Array(job.frameBytes.byteLength);
    copy.set(job.frameBytes);
    worker.postMessage(
      {
        type: 'decode',
        jobId: job.jobId,
        frameIdx: job.frameIdx,
        buffer: copy.buffer,
        applyCdefLr: job.applyCdefLr,
        outputMode: job.outputMode,
        isInter: job.isInter,
        isQuadtree: job.isQuadtree,
        frameType: job.frameType,
        width: job.width,
        height: job.height,
      },
      [copy.buffer],
    );
  }

  #pump() {
    // Dispatch stateful Inter (I+P) frames strictly in-order on worker 0
    if (this.#pinnedQueue.length > 0 && this.#workers.length > 0) {
      const w0 = this.#workers[0];
      const idx0 = this.#idle.indexOf(w0);
      if (idx0 !== -1) {
        this.#idle.splice(idx0, 1);
        const job = this.#pinnedQueue.shift();
        this.#dispatch(w0, job);
      }
    }
    // Dispatch independent Intra frames across all remaining idle workers
    while (this.#idle.length > 0 && this.#queue.length > 0) {
      const worker = this.#idle.shift();
      const job = this.#queue.shift();
      this.#dispatch(worker, job);
    }
  }

  clearQueue() {
    for (const job of this.#queue) {
      job.reject(new DOMException('Aborted', 'AbortError'));
    }
    for (const job of this.#pinnedQueue) {
      job.reject(new DOMException('Aborted', 'AbortError'));
    }
    this.#queue.length = 0;
    this.#pinnedQueue.length = 0;
  }

  close() {
    this.clearQueue();
    for (const worker of this.#workers) {
      worker.terminate();
    }
    this.#workers.length = 0;
    this.#idle.length = 0;
    this.#pending.clear();
    this.#ready = false;
  }
}
