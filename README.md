# IronAV2 WebCodecs Demo (`ironav2.github.io`)

Live browser video player decoding a copyright-free (CC0 Public Domain) video encoded with **[IronAV2](https://github.com/miolini/ironav2)** — a clean-room AV2 video codec written in **100% pure LLVM 23 IR & MLIR**.

## Architecture

- **`ironav2.wasm` (20 KB)**: Standalone WebAssembly (`wasm32-unknown-unknown` + `simd128`) AV2 3-plane YUV 4:2:0 decoder compiled directly from IronAV2's pure LLVM 23 IR & MLIR modules (`make wasm`) with zero C/C++/Rust/libc/WASI dependencies.
- **`ironav2-webcodec.js`**: Standards-compliant W3C WebCodecs `IronAV2VideoDecoder` (`isConfigSupported`, `configure`, `decode(EncodedVideoChunk)`, `flush`, `reset`, `close`) outputting native browser `VideoFrame` objects (with automatic `ImageData` fallback).
- **`streams/*.iv2`**: Native 1080p real camera footage (zero resizing) transcoded by IronAV2's pure LLVM IR + MLIR AV2 MSAC + Level-Map TXB encoder:
  - `streams/street.iv2` (`1920×1080 @ 60 fps`, 108 frames, `41.8 MB`, `7.66×` compression)
  - `streams/dogs.iv2` (`1920×1080 @ 50 fps`, 80 frames, `~46 MB`, `5.38×` compression)
  - `streams/stones.iv2` (`1920×1080 @ 24 fps`, 60 frames, `28.0 MB`, `6.35×` compression)
  - `streams/water.iv2` (`1080×1920 @ 30 fps`, 75 frames, `22.7 MB`, `9.82×` compression)
- **`index.html` / `styles.css` / `app.js`**: Interactive WebCodecs video player with timeline scrubbing, frame stepping, CDEF + PC-Wiener loop filter toggle, playback speed selector, and live AV2 OBU telemetry.

## Run Locally

```bash
python3 -m http.server 8088
# Open http://localhost:8088
```

## License

BSD 2-Clause License. See [`LICENSE`](LICENSE).
