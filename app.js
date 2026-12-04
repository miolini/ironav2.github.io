import {
  IronAV2VideoDecoder,
  parseIv2Container,
  inspectIronAv2Frame,
} from './ironav2-webcodec.js';

const canvas = document.getElementById('video-canvas');
const ctx = canvas.getContext('2d');
const statusOverlay = document.getElementById('status-overlay');
const scrubber = document.getElementById('scrubber');
const timeCurrent = document.getElementById('time-current');
const timeTotal = document.getElementById('time-total');
const btnPlay = document.getElementById('btn-play');
const btnPrev = document.getElementById('btn-prev');
const btnNext = document.getElementById('btn-next');
const btnRestart = document.getElementById('btn-restart');
const toggleCdef = document.getElementById('toggle-cdef');
const selectSpeed = document.getElementById('select-speed');
const clipButtons = [...document.querySelectorAll('.clip-btn')];

const mApi = document.getElementById('m-api');
const mRes = document.getElementById('m-res');
const mFrame = document.getElementById('m-frame');
const mMs = document.getElementById('m-ms');
const mFps = document.getElementById('m-fps');
const mSize = document.getElementById('m-size');
const mRatio = document.getElementById('m-ratio');
const obuDetails = document.getElementById('obu-details');

let container = null;
let decoder = null;
let currentFrameIdx = 0;
let isPlaying = false;
let rafId = 0;
let playAnchorMs = 0;
let playAnchorFrame = 0;
let playbackSpeed = 1.0;

function formatTime(frameIdx, fps) {
  const sec = frameIdx / Math.max(1, fps);
  const mins = Math.floor(sec / 60);
  const rem = (sec % 60).toFixed(1).padStart(4, '0');
  return `${String(mins).padStart(2, '0')}:${rem}`;
}

function renderVideoFrame(frame) {
  if (typeof globalThis.VideoFrame === 'function' && frame instanceof VideoFrame) {
    ctx.drawImage(frame, 0, 0, canvas.width, canvas.height);
    frame.close();
  } else if (frame.imageData) {
    ctx.putImageData(frame.imageData, 0, 0);
  }
}

function decodeAndPresent(idx) {
  if (!container || !decoder) return;
  const clamped = ((idx % container.frameCount) + container.frameCount) % container.frameCount;
  currentFrameIdx = clamped;
  const frameBytes = container.frames[clamped];

  const chunkInit = {
    type: 'key',
    timestamp: Math.round((clamped * 1_000_000) / container.fps),
    duration: Math.round(1_000_000 / container.fps),
    data: frameBytes,
  };

  const chunk =
    typeof globalThis.EncodedVideoChunk === 'function'
      ? new EncodedVideoChunk(chunkInit)
      : chunkInit;

  decoder.decode(chunk);

  scrubber.value = String(clamped);
  timeCurrent.textContent = formatTime(clamped, container.fps);
  mFrame.textContent = `${clamped + 1} / ${container.frameCount}`;

  const ms = decoder.lastDecodeMs;
  mMs.textContent = `${ms.toFixed(2)} ms`;
  mFps.textContent = `${(1000 / Math.max(0.01, ms)).toFixed(1)} fps`;

  const info = inspectIronAv2Frame(frameBytes);
  obuDetails.textContent = [
    `Frame #${clamped + 1} (KEY_FRAME • MSAC + Level-Map TXB)`,
    `  Y plane OBU : ${info.yBytes.toLocaleString()} B  (${container.width}x${container.height})`,
    `  U plane OBU : ${info.uBytes.toLocaleString()} B  (${container.width >> 1}x${container.height >> 1})`,
    `  V plane OBU : ${info.vBytes.toLocaleString()} B  (${container.width >> 1}x${container.height >> 1})`,
    `  Total frame : ${info.totalBytes.toLocaleString()} B  |  First OBU type: ${info.firstObuType} (TD)`,
  ].join('\n');
}

function tick(now) {
  if (!isPlaying || !container) return;
  const elapsedSec = (now - playAnchorMs) / 1000;
  const targetFrame =
    (playAnchorFrame + Math.floor(elapsedSec * container.fps * playbackSpeed)) %
    container.frameCount;
  if (targetFrame !== currentFrameIdx) {
    decodeAndPresent(targetFrame);
  }
  rafId = requestAnimationFrame(tick);
}

function setPlaying(nextPlaying) {
  isPlaying = nextPlaying;
  btnPlay.textContent = isPlaying ? 'Pause' : 'Play';
  if (isPlaying) {
    playAnchorMs = performance.now();
    playAnchorFrame = currentFrameIdx;
    rafId = requestAnimationFrame(tick);
  } else {
    cancelAnimationFrame(rafId);
  }
}

const streamCache = new Map();
let activeLoadToken = 0;

async function loadStream(url, label) {
  const token = ++activeLoadToken;
  setPlaying(false);
  statusOverlay.textContent = `Loading ${label}…`;
  statusOverlay.classList.remove('hidden');

  for (const el of [scrubber, btnPlay, btnPrev, btnNext, btnRestart]) {
    el.disabled = true;
  }

  try {
    let parsed = streamCache.get(url);
    if (!parsed) {
      const resp = await fetch(url, { signal: AbortSignal.timeout(45_000) });
      if (!resp.ok) {
        throw new Error(`HTTP ${resp.status} fetching ${url}`);
      }
      const buf = await resp.arrayBuffer();
      parsed = parseIv2Container(buf);
      streamCache.set(url, parsed);
    }

    if (token !== activeLoadToken) return;
    container = parsed;

    canvas.width = container.width;
    canvas.height = container.height;
    scrubber.max = String(container.frameCount - 1);
    timeTotal.textContent = formatTime(container.frameCount, container.fps);
    mRes.textContent = `${container.width} × ${container.height} @ ${container.fps} fps`;
    mSize.textContent = `${(container.totalBytes / (1024 * 1024)).toFixed(2)} MB`;

    const rawBytes = container.frameCount * container.width * container.height * 1.5;
    mRatio.textContent = `${(rawBytes / container.totalBytes).toFixed(2)}×`;

    if (!decoder) {
      decoder = new IronAV2VideoDecoder({
        output: renderVideoFrame,
        error: (err) => {
          statusOverlay.textContent = `Decoder error: ${err.message}`;
          statusOverlay.classList.remove('hidden');
        },
      });
    }

    await decoder.configure({
      codec: 'av02.0.04M.08',
      codedWidth: container.width,
      codedHeight: container.height,
      wasmUrl: './ironav2.wasm',
      applyCdefLr: toggleCdef.checked,
    });

    if (token !== activeLoadToken) return;

    statusOverlay.classList.add('hidden');
    for (const el of [scrubber, btnPlay, btnPrev, btnNext, btnRestart]) {
      el.disabled = false;
    }

    decodeAndPresent(0);
    setPlaying(true);
  } catch (err) {
    if (token !== activeLoadToken) return;
    statusOverlay.textContent = `Failed to load ${label}: ${err.message}`;
    statusOverlay.classList.remove('hidden');
  }
}

async function init() {
  mApi.textContent =
    typeof globalThis.VideoFrame === 'function' ? 'W3C VideoFrame' : 'Canvas ImageData';

  for (const btn of clipButtons) {
    btn.addEventListener('click', () => {
      for (const other of clipButtons) {
        const isCurrent = other === btn;
        other.classList.toggle('active', isCurrent);
        other.setAttribute('aria-selected', String(isCurrent));
      }
      loadStream(btn.dataset.src, btn.dataset.label);
    });
  }

  const first = clipButtons[0];
  if (first) {
    await loadStream(first.dataset.src, first.dataset.label);
  }
}

btnPlay.addEventListener('click', () => setPlaying(!isPlaying));
btnPrev.addEventListener('click', () => {
  setPlaying(false);
  decodeAndPresent(currentFrameIdx - 1);
});
btnNext.addEventListener('click', () => {
  setPlaying(false);
  decodeAndPresent(currentFrameIdx + 1);
});
btnRestart.addEventListener('click', () => {
  decodeAndPresent(0);
  if (!isPlaying) setPlaying(true);
});
scrubber.addEventListener('input', () => {
  setPlaying(false);
  decodeAndPresent(Number(scrubber.value));
});
toggleCdef.addEventListener('change', () => {
  if (decoder) {
    decoder.applyCdefLr = toggleCdef.checked;
    if (!isPlaying) decodeAndPresent(currentFrameIdx);
  }
});
selectSpeed.addEventListener('change', () => {
  playbackSpeed = Number(selectSpeed.value);
  if (isPlaying) {
    playAnchorMs = performance.now();
    playAnchorFrame = currentFrameIdx;
  }
});

init();
