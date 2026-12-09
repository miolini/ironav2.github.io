# IronAV2 WebCodecs Demo (`ironav2.github.io`)

Browser video player for **[IronAV2](https://github.com/miolini/ironav2)**, the fastest AV2 codec, written in 100% pure LLVM 23 IR and MLIR.

## Architecture

- **`ironav2.wasm` (372 KB, `+simd128 -O3`)**: Standalone WebAssembly (`wasm32-unknown-unknown` + `simd128`) bit-exact IronAV2 ISOBMFF MP4 (`av02`) decoder compiled directly from IronAV2's pure LLVM 23 IR & MLIR modules (`make wasm`) with 4-slot O(1) DPB, B-pyramid superframes, OPFL, CDEF, Wiener loop restoration, SIMD128 transforms & MC, branchless SIMD 4-ary MSAC, and zero C/C++/Rust/libc/WASI dependencies.
- **`ironav2-gpu-renderer.js`**: Active browser GPU YUV420 shader renderer in strict priority order: **WebGPU → WebGL2 → WebGL → Canvas2D**.
- **`ironav2-webcodec.js` & `ironav2-worker.js`**: Dedicated WebAssembly SIMD128 worker pool & W3C WebCodecs `IronAV2VideoDecoder`.
- **`streams/*.mp4`**: 18 IronAV2 M181 `av02` ISOBMFF MP4 bitstreams at 100% original resolution across 3 bitrate tiers (`50 kbit/s`, `500 kbit/s`, `5000 kbit/s`):
  - `street` (`1920×1080 @ 60 fps`)
  - `dogs` (`1920×1080 @ 50 fps`)
  - `horse` (`3840×2160 @ 60 fps` 4K)
  - `stones` (`1920×1080 @ 24 fps`)
  - `water` (`2560×1440 @ 30 fps` 1440p)
  - `night_city` (`3840×2160 @ 60 fps` 4K)
- **`index.html` / `styles.css` / `app.js`**: Interactive WebCodecs AV2 gallery with live bitrate switching (`50k` / `500k` / `5M`), timeline scrubbing, fullscreen, and real-time GPU & decode telemetry.

## Run Locally

```bash
python3 -m http.server 8088
# Open http://localhost:8088
```

## License

BSD 4-Clause License (Attribution Required). Any use or distribution must credit the author: *"This product includes IronAV2 software developed by Artem Andreenko (miolini)."* See [`LICENSE`](LICENSE).
