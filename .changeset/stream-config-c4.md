---
"@s2-dev/streamstore": patch
---

Support `s2-stream-config` on `checkTail()` and stream handles per `s2-specs` C4:

- Add `streamConfig` to `StreamOptions` (`basin.stream(name, { streamConfig })`), `S2Stream.withStreamConfig()`, and `CheckTailOptions` (`stream.checkTail({ streamConfig })`).
- Send `s2-stream-config` as compact JSON on `checkTail()`, unary `append()`/`read()`, and `appendSession()`/`readSession()` (including retries and reconnects), while omitting it when unset and never sending `s2-encryption-key` on `checkTail()`.
- Eagerly validate and deep-snapshot `streamConfig` inputs (rejecting invalid whole-second durations and unrecognized `retentionPolicy` variants before sending requests), and defer non-empty encryption key length validation to the server.
