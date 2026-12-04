import {
  IronAV2VideoDecoder,
  parseAv2Stream,
} from './ironav2-webcodec.js?v=4';

const theater = document.getElementById('theater');
const canvas = document.getElementById('video-canvas');
const ctx = canvas.getContext('2d');
const statusOverlay = document.getElementById('status-overlay');
const fpsBadge = document.getElementById('fps-badge');
const scrubber = document.getElementById('scrubber');
const timeDisplay = document.getElementById('time-display');
const statPill = document.getElementById('stat-pill');
const btnPlay = document.getElementById('btn-play');
const btnFullscreen = document.getElementById('btn-fullscreen');
const toggleCdef = document.getElementById('toggle-cdef');
const fileOpen = document.getElementById('file-open');
const cards = [...document.querySelectorAll('.card')];

const streamCache = new Map();
let container = null;
let decoder = null;
let currentFrameIdx = 0;
let isPlaying = false;
let rafId = 0;
let playAnchorMs = 0;
let playAnchorFrame = 0;
let activeLoadToken = 0;
let idleTimer = 0;
let frameTimes = [];

function formatTime(frameIdx, fps) {
  const sec = frameIdx / Math.max(1, fps);
  const mins = Math.floor(sec / 60);
  const rem = (sec % 60).toFixed(1).padStart(4, '0');
  return `${String(mins).padStart(2, '0')}:${rem}`;
}

function renderVideoFrame(frame) {
  if (canvas.width !== frame.codedWidth || canvas.height !== frame.codedHeight) {
    canvas.width = frame.codedWidth;
    canvas.height = frame.codedHeight;
    if (container && container.width === 0) {
      container.width = frame.codedWidth;
      container.height = frame.codedHeight;
    }
  }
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
  timeDisplay.textContent = `${formatTime(clamped, container.fps)} / ${formatTime(container.frameCount, container.fps)}`;
  const ms = decoder.lastDecodeMs;
  const now = performance.now();
  frameTimes.push(now);
  while (frameTimes.length > 1 && now - frameTimes[0] > 1000) {
    frameTimes.shift();
  }
  const spanMs = frameTimes.length > 1 ? now - frameTimes[0] : 0;
  const liveFps = spanMs > 50 ? ((frameTimes.length - 1) * 1000) / spanMs : 1000 / Math.max(0.1, ms);
  fpsBadge.textContent = `${liveFps.toFixed(1)} fps • ${ms.toFixed(1)} ms`;
  statPill.textContent = `${container.width}×${container.height} • target ${container.fps}fps`;
}

function tick(now) {
  if (!isPlaying || !container) return;
  const elapsedSec = (now - playAnchorMs) / 1000;
  const targetFrame =
    (playAnchorFrame + Math.floor(elapsedSec * container.fps)) %
    container.frameCount;
  if (targetFrame !== currentFrameIdx) {
    decodeAndPresent(targetFrame);
  }
  rafId = requestAnimationFrame(tick);
}

function setPlaying(nextPlaying) {
  isPlaying = nextPlaying;
  btnPlay.textContent = isPlaying ? '❚❚' : '▶';
  if (isPlaying) {
    frameTimes = [];
    playAnchorMs = performance.now();
    playAnchorFrame = currentFrameIdx;
    rafId = requestAnimationFrame(tick);
    bumpIdle();
  } else {
    cancelAnimationFrame(rafId);
    theater.classList.remove('idle');
    clearTimeout(idleTimer);
    if (decoder && decoder.lastDecodeMs > 0) {
      fpsBadge.textContent = `Paused • ${decoder.lastDecodeMs.toFixed(1)} ms`;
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
  container = parsed;

  if (container.width > 0 && container.height > 0) {
    canvas.width = container.width;
    canvas.height = container.height;
  }
  scrubber.max = String(Math.max(0, container.frameCount - 1));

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
    wasmUrl: './ironav2.wasm?v=4',
    applyCdefLr: toggleCdef.checked,
  });

  if (token !== activeLoadToken) return;

  statusOverlay.classList.add('hidden');
  scrubber.disabled = container.frameCount <= 1;
  btnPlay.disabled = container.frameCount <= 1;

  decodeAndPresent(0);
  if (container.frameCount > 1) {
    setPlaying(true);
  }
}

async function loadStream(url, title) {
  const token = ++activeLoadToken;
  setPlaying(false);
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
  decodeAndPresent(Number(scrubber.value));
});

toggleCdef.addEventListener('change', () => {
  if (decoder) {
    decoder.applyCdefLr = toggleCdef.checked;
    if (!isPlaying) decodeAndPresent(currentFrameIdx);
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
    decodeAndPresent(currentFrameIdx - 1);
  } else if (e.key === 'ArrowRight') {
    e.preventDefault();
    setPlaying(false);
    decodeAndPresent(currentFrameIdx + 1);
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
