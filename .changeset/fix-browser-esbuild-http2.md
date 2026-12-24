---
"@s2-dev/streamstore": patch
---

Fix browser bundling with esbuild (and eliminate Vite/webpack warnings about `node:http2`) by using an indirect module specifier for the lazy `node:http2` import in the HTTP/2 connection pool.
