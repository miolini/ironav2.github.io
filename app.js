import {
  IronAV2WorkerPool,
  parseAv2Stream,
} from './ironav2-webcodec.js?v=9';
import { createIronAV2GpuRenderer } from './ironav2-gpu-renderer.js?v=9';

const theater = document.getElementById('theater');
const canvas = document.getElementById('video-canvas');
const statusOverlay = document.getElementById('status-overlay');
const fpsBadge = document.getElementById('fps-badge');
const scrubber = document.getElementById('scrubber');
const timeDisplay = document.getElementById('time-display');
const statPill = document.getElementById('stat-pill');
const btnPlay = document.getElementById('btn-play');
const btnFullscreen = document.getElementById('btn-fullscreen');
const toggleCdef = document.getElementById('toggle-cdef');
const toggle60fps = document.getElementById('toggle-60fps');
const fileOpen = document.getElementById('file-open');
const cards = [...document.querySelectorAll('.card')];

const streamCache = new Map();
const pool = new IronAV2WorkerPool();
let poolReady = false;
let gpuRenderer = null;

let container = null;
let currentFrameIdx = 0;
let isPlaying = false;
let rafId = 0;
let playAnchorMs = 0;
let playAnchorFrame = 0;
let lastRenderMs = 0;
let activeLoadToken = 0;
let streamEpoch = 0;
let idleTimer = 0;
let frameTimes = [];
let lastDecodeMs = 0;

// Lookahead ring buffer of pre-decoded GPU-ready ImageBitmaps
const readyFrames = new Map();
const inFlight = new Set();

function targetFps() {
  if (!container) return 60;
  return toggle60fps?.checked ? 60 : container.fps;
}

function formatBitrate(totalBytes, frameCount, fps) {
  const durationSec = Math.max(0.001, frameCount / Math.max(1, fps));
  const bps = (totalBytes * 8) / durationSec;
  if (bps >= 1_000_000) {
    return `${(bps / 1_000_000).toFixed(1)} Mbps`;
  }
  return `${(bps / 1_000).toFixed(0)} kbps`;
}

function formatTime(frameIdx, fps) {
  const sec = frameIdx / Math.max(1, fps);
  const mins = Math.floor(sec / 60);
  const rem = (sec % 60).toFixed(1).padStart(4, '0');
  return `${String(mins).padStart(2, '0')}:${rem}`;
}

function flushLookahead() {
  streamEpoch += 1;
  pool.clearQueue();
  for (const item of readyFrames.values()) {
    item.bitmap?.close?.();
  }
  readyFrames.clear();
  inFlight.clear();
}

function scheduleLookahead(startIdx) {
  if (!container || !poolReady) return;
  const depth = Math.min(container.frameCount, Math.max(8, pool.workerCount * 2));
  const epoch = streamEpoch;
  const applyCdef = toggleCdef.checked;

  for (let offset = 0; offset < depth; offset += 1) {
    const idx = (startIdx + offset) % container.frameCount;
    if (readyFrames.has(idx) || inFlight.has(idx)) continue;

    inFlight.add(idx);
    const outputMode = gpuRenderer?.isGpu ? 'yuv420' : 'rgba';
    pool
      .decodeFrame(idx, container.frames[idx], applyCdef, outputMode)
      .then((res) => {
        inFlight.delete(idx);
        if (epoch !== streamEpoch) {
          res.bitmap?.close?.();
          return;
        }
        const prev = readyFrames.get(idx);
        prev?.bitmap?.close?.();
        readyFrames.set(idx, res);
      })
      .catch((err) => {
        inFlight.delete(idx);
        if (err?.name === 'AbortError' || epoch !== streamEpoch) return;
        statusOverlay.textContent = `Decoder error: ${err.message}`;
        statusOverlay.classList.remove('hidden');
      });
  }
}

function presentItem(item) {
  if (container && container.width === 0) {
    container.width = item.width;
    container.height = item.height;
  }

  if (item.format === 'yuv420' && gpuRenderer?.isGpu) {
    gpuRenderer.renderYuv420(
      new Uint8Array(item.yBuffer),
      new Uint8Array(item.uBuffer),
      new Uint8Array(item.vBuffer),
      item.width,
      item.height,
    );
  } else if (item.bitmap && gpuRenderer?.renderBitmap) {
    gpuRenderer.renderBitmap(item.bitmap, item.width, item.height);
  } else if (item.rgbaBuffer && gpuRenderer?.renderRgba) {
    gpuRenderer.renderRgba(item.rgbaBuffer, item.width, item.height);
  }

  currentFrameIdx = item.frameIdx;
  lastDecodeMs = item.decodeMs;
  const fps = targetFps();
  scrubber.value = String(currentFrameIdx);
  timeDisplay.textContent = `${formatTime(currentFrameIdx, fps)} / ${formatTime(container.frameCount, fps)}`;

  const now = performance.now();
  frameTimes.push(now);
  while (frameTimes.length > 1 && now - frameTimes[0] > 1000) {
    frameTimes.shift();
  }
  const spanMs = frameTimes.length > 1 ? now - frameTimes[0] : 0;
  const liveFps = spanMs > 80 ? ((frameTimes.length - 1) * 1000) / spanMs : fps;
  const bitrate = formatBitrate(container.totalBytes, container.frameCount, container.fps);
  const backend = gpuRenderer?.backend ?? 'CPU';
  fpsBadge.textContent = `${backend} • ${liveFps.toFixed(1)} fps • ${pool.workerCount}W • ${lastDecodeMs.toFixed(1)} ms`;
  statPill.textContent = `${container.width}×${container.height} • ${container.totalBytes.toLocaleString()} B • ${bitrate}`;
}

async function decodeSingleImmediate(idx) {
  if (!container || !poolReady) return;
  const clamped = ((idx % container.frameCount) + container.frameCount) % container.frameCount;
  const cached = readyFrames.get(clamped);
  if (cached) {
    readyFrames.delete(clamped);
    presentItem(cached);
    scheduleLookahead((clamped + 1) % container.frameCount);
    return;
  }
  const epoch = streamEpoch;
  try {
    const outputMode = gpuRenderer?.isGpu ? 'yuv420' : 'rgba';
    const res = await pool.decodeFrame(clamped, container.frames[clamped], toggleCdef.checked, outputMode);
    if (epoch !== streamEpoch) {
      res.bitmap?.close?.();
      return;
    }
    presentItem(res);
    scheduleLookahead((clamped + 1) % container.frameCount);
  } catch (err) {
    if (err?.name !== 'AbortError') {
      statusOverlay.textContent = `Decoder error: ${err.message}`;
      statusOverlay.classList.remove('hidden');
    }
  }
}

function tick(now) {
  if (!isPlaying || !container) return;
  const fps = targetFps();
  let desired;
  if (fps >= 59) {
    // VSync-locked 60 fps pacing (avoids 16.4ms < 16.67ms half-rate drops on 60Hz displays)
    if (now - lastRenderMs < 14.5) {
      rafId = requestAnimationFrame(tick);
      return;
    }
    desired = (currentFrameIdx + 1) % container.frameCount;
  } else {
    const elapsedSec = (now - playAnchorMs) / 1000;
    desired =
      (playAnchorFrame + Math.floor(elapsedSec * fps)) % container.frameCount;
  }

  if (desired !== currentFrameIdx) {
    const item = readyFrames.get(desired);
    if (item) {
      readyFrames.delete(desired);
      lastRenderMs = now;
      presentItem(item);
      scheduleLookahead((desired + 1) % container.frameCount);
    } else {
      scheduleLookahead(desired);
    }
  }
  rafId = requestAnimationFrame(tick);
}

function setPlaying(nextPlaying) {
  isPlaying = nextPlaying;
  btnPlay.textContent = isPlaying ? '❚❚' : '▶';
  if (isPlaying) {
    frameTimes = [];
    playAnchorMs = performance.now();
    lastRenderMs = playAnchorMs;
    playAnchorFrame = currentFrameIdx;
    scheduleLookahead((currentFrameIdx + 1) % container.frameCount);
    rafId = requestAnimationFrame(tick);
    bumpIdle();
  } else {
    cancelAnimationFrame(rafId);
    theater.classList.remove('idle');
    clearTimeout(idleTimer);
    if (lastDecodeMs > 0) {
      fpsBadge.textContent = `Paused • ${pool.workerCount}W • ${lastDecodeMs.toFixed(1)} ms`;
    }
  }
}

function bumpIdle() {
  theater.classList.remove('idle');
  clearTimeout(idleTimer);
  if (isPlaying) {
    idleTimer = setTimeout(() => theater.classList.add('idle'), 2200);
  }
}

async function toggleFullscreen() {
  const fsEl = document.fullscreenElement || document.webkitFullscreenElement;
  if (fsEl) {
    if (document.exitFullscreen) await document.exitFullscreen();
    else if (document.webkitExitFullscreen) document.webkitExitFullscreen();
  } else {
    if (theater.requestFullscreen) await theater.requestFullscreen();
    else if (theater.webkitRequestFullscreen) theater.webkitRequestFullscreen();
  }
}

function syncFullscreenIcon() {
  const isFs = Boolean(document.fullscreenElement || document.webkitFullscreenElement);
  btnFullscreen.textContent = isFs ? '✕' : '⛶';
  btnFullscreen.title = isFs ? 'Exit Fullscreen (Esc)' : 'Fullscreen (F)';
}

async function activateParsedStream(parsed, token) {
  if (token !== activeLoadToken) return;
  flushLookahead();
  container = parsed;

  if (!gpuRenderer) {
    gpuRenderer = await createIronAV2GpuRenderer(canvas);
  }

  if (!poolReady) {
    await pool.init({
      wasmUrl: './ironav2.wasm?v=9',
      workerUrl: './ironav2-worker.js?v=9',
      maxWorkers: 12,
    });
    poolReady = true;
  }

  if (token !== activeLoadToken) return;

  if (container.width > 0 && container.height > 0) {
    canvas.width = container.width;
    canvas.height = container.height;
  }
  scrubber.max = String(Math.max(0, container.frameCount - 1));

  // Pre-buffer initial parallel wave across all workers so playback starts at a locked 60 fps
  const primeCount = Math.min(container.frameCount, Math.max(4, pool.workerCount));
  statusOverlay.textContent = `Priming ${pool.workerCount} WASM workers…`;
  scheduleLookahead(0);
  await new Promise((resolve) => {
    const check = () => {
      if (token !== activeLoadToken || readyFrames.size >= primeCount) {
        resolve();
      } else {
        setTimeout(check, 8);
      }
    };
    check();
  });
  if (token !== activeLoadToken) return;

  statusOverlay.classList.add('hidden');
  scrubber.disabled = container.frameCount <= 1;
  btnPlay.disabled = container.frameCount <= 1;

  await decodeSingleImmediate(0);
  if (token !== activeLoadToken) return;

  if (container.frameCount > 1) {
    setPlaying(true);
  }
}

async function loadStream(url, title) {
  const token = ++activeLoadToken;
  setPlaying(false);
  flushLookahead();
  statusOverlay.textContent = `Loading ${title}…`;
  statusOverlay.classList.remove('hidden');
  scrubber.disabled = true;
  btnPlay.disabled = true;

  try {
    let parsed = streamCache.get(url);
    if (!parsed) {
      const resp = await fetch(url, { signal: AbortSignal.timeout(60_000) });
      if (!resp.ok) {
        throw new Error(`HTTP ${resp.status} fetching ${url}`);
      }
      const buf = await resp.arrayBuffer();
      parsed = parseAv2Stream(buf);
      streamCache.set(url, parsed);
    }
    await activateParsedStream(parsed, token);
  } catch (err) {
    if (token !== activeLoadToken) return;
    statusOverlay.textContent = `Failed to load ${title}: ${err.message}`;
    statusOverlay.classList.remove('hidden');
  }
}

// Controls & interactions
btnPlay.addEventListener('click', () => setPlaying(!isPlaying));
canvas.addEventListener('click', () => setPlaying(!isPlaying));
canvas.addEventListener('dblclick', () => toggleFullscreen());
btnFullscreen.addEventListener('click', () => toggleFullscreen());
document.addEventListener('fullscreenchange', syncFullscreenIcon);
document.addEventListener('webkitfullscreenchange', syncFullscreenIcon);
theater.addEventListener('pointermove', bumpIdle);

scrubber.addEventListener('input', () => {
  setPlaying(false);
  flushLookahead();
  decodeSingleImmediate(Number(scrubber.value));
});

toggleCdef.addEventListener('change', () => {
  flushLookahead();
  if (isPlaying) {
    scheduleLookahead(currentFrameIdx);
  } else {
    decodeSingleImmediate(currentFrameIdx);
  }
});

toggle60fps?.addEventListener('change', () => {
  if (isPlaying) {
    frameTimes = [];
    playAnchorMs = performance.now();
    playAnchorFrame = currentFrameIdx;
  }
});

document.addEventListener('keydown', (e) => {
  if (e.target instanceof HTMLInputElement) return;
  if (e.code === 'Space') {
    e.preventDefault();
    setPlaying(!isPlaying);
  } else if (e.key === 'f' || e.key === 'F') {
    e.preventDefault();
    toggleFullscreen();
  } else if (e.key === 'ArrowLeft') {
    e.preventDefault();
    setPlaying(false);
    flushLookahead();
    decodeSingleImmediate(currentFrameIdx - 1);
  } else if (e.key === 'ArrowRight') {
    e.preventDefault();
    setPlaying(false);
    flushLookahead();
    decodeSingleImmediate(currentFrameIdx + 1);
  }
});

for (const card of cards) {
  card.addEventListener('click', () => {
    for (const other of cards) {
      const isCurrent = other === card;
      other.classList.toggle('active', isCurrent);
      other.setAttribute('aria-selected', String(isCurrent));
    }
    loadStream(card.dataset.src, card.dataset.title);
  });
}

if (fileOpen) {
  fileOpen.addEventListener('change', async () => {
    const file = fileOpen.files?.[0];
    if (!file) return;
    const token = ++activeLoadToken;
    setPlaying(false);
    flushLookahead();
    statusOverlay.textContent = `Opening ${file.name}…`;
    statusOverlay.classList.remove('hidden');
    try {
      const buf = await file.arrayBuffer();
      const parsed = parseAv2Stream(buf);
      await activateParsedStream(parsed, token);
    } catch (err) {
      statusOverlay.textContent = `Failed to open ${file.name}: ${err.message}`;
      statusOverlay.classList.remove('hidden');
    }
  });
}

if (cards[0]) {
  loadStream(cards[0].dataset.src, cards[0].dataset.title);
}
