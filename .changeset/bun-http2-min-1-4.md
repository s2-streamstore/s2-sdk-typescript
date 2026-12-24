---
"@s2-dev/streamstore": patch
---

Require Bun 1.4.0 or newer for default HTTP/2 (`s2s`) transport, matching `engines.bun`. Unsupported Bun versions below 1.4.0 now default to `fetch` instead of using `node:http2`, avoiding Bun 1.3.11–1.3.14 HTTP/2 bugs (silent EOF on blackholed keep-alive timeouts and incorrect GOAWAY `lastStreamID`).
