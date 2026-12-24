---
"@s2-dev/streamstore": patch
---

Fix browser bundling with esbuild (and eliminate Vite/webpack warnings about `node:http2`) and preserve Node built-in resolution when bundling the CommonJS entry with webpack by loading Node built-ins (`node:http2`, `node:zlib`, `node:http`, `node:https`, `node:stream`) through a shared helper that prefers `process.getBuiltinModule` and keeps native `import()` in CommonJS output.
