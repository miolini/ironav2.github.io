# IronAV2 WebCodecs Demo (`ironav2.github.io`)

Browser video player for **[IronAV2](https://github.com/miolini/ironav2)**, the fastest AV2 codec, written in 100% pure LLVM 23 IR and MLIR.

## Architecture

- **`ironav2.wasm` (232 KB, `+simd128 -O3`)**: Standalone WebAssembly (`wasm32-unknown-unknown` + `simd128`) bit-exact AOMedia AVM `research-v15.0.0` ISOBMFF MP4 (`av02` + `av2C`) decoder compiled directly from IronAV2's pure LLVM 23 IR & MLIR modules (`make wasm`) with widening `SMULL`/`SMLAL` 16-wide SIMD 8-tap MC, branchless SIMD 4-ary MSAC, zero-copy DPB, DC-only/EOB-pruned SIMD 2D IDCT, vectorized AV2 deblocking, and zero C/C++/Rust/libc/WASI dependencies.
- **`ironav2-gpu-renderer.js`**: Active browser GPU YUV420 shader renderer in strict priority order: **WebGPU → WebGL2 → WebGL → Canvas2D**.
- **`ironav2-webcodec.js` & `ironav2-worker.js`**: Dedicated WebAssembly SIMD128 worker pool & W3C WebCodecs `IronAV2VideoDecoder`.
- **`streams/*.mp4`**: 20 real, official AVM v15.0.0 `av02` ISOBMFF MP4 bitstreams at 100% original resolution (never resized) across 4 overall bitrate tiers (`5 kbit/s`, `50 kbit/s`, `500 kbit/s`, `5000 kbit/s`):
  - `street` (`1920×1080 @ 60 fps`)
  - `dogs` (`1920×1080 @ 50 fps`)
  - `horse` (`3840×2160 @ 60 fps` 4K)
  - `stones` (`1920×1080 @ 24 fps`)
  - `water` (`1080×1920 @ 30 fps` portrait)
- **`index.html` / `styles.css` / `app.js`**: Interactive WebCodecs AV2 gallery with live bitrate switching (`5k` / `50k` / `500k` / `5M`), timeline scrubbing, fullscreen, and real-time GPU & decode telemetry.

## Run Locally

```bash
python3 -m http.server 8088
# Open http://localhost:8088
```

## License

BSD 4-Clause License (Attribution Required). Any use or distribution must credit the author: *"This product includes IronAV2 software developed by Artem Andreenko (miolini)."* See [`LICENSE`](LICENSE).
