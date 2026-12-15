---
"@s2-dev/streamstore": minor
---

Apply `compression` to unary requests and sessions on Node.js and Bun. Allow HTTP/2 frames up to 2.5 MiB.

**Breaking:** Unexpected encodings and malformed frames now fail with `ProtocolError` without retrying. Redirects and other HTTP errors use `ServerError`. Both extend `S2Error`.
