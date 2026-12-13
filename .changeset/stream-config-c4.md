---
"@s2-dev/streamstore": minor
---

Align stream handle `streamConfig` and `encryptionKey` behavior with `s2-specs` clause `C4`:

- Configure create-on-first-use `streamConfig` on the stream handle via `basin.stream(name, { streamConfig })` (`StreamOptions.streamConfig`) or `S2Stream.withStreamConfig(streamConfig)`.
- Send `s2-stream-config` as compact printable-ASCII JSON on `checkTail()`, unary `append()`/`read()`, `appendSession()`, `readSession()`, and `Producer` sessions (including retries and reconnects), omitting it when unset and never sending `s2-encryption-key` on `checkTail()`.
- Eagerly validate and deep-snapshot `streamConfig` at handle construction/configuration (rejecting invalid whole-second durations per `D5` and unrecognized `retentionPolicy` variants per `F2`, while passing open string enums through by wire name).
- Defer non-empty encryption key length validation to the server in `EncryptionKey.from()`, rejecting only empty keys and invalid standard padded base64.

**Breaking:**

- Removed per-call `streamConfig` from `AppendInput` (and `AppendInput.create()` options), `ReadInput`, and `AppendSessionOptions`. Configure `streamConfig` on the stream handle instead via `basin.stream(name, { streamConfig })` or `stream.withStreamConfig(streamConfig)`.
- Removed the 44-character upper-bound rejection in `EncryptionKey.from()` (key length validation now happens on the server per `C4`).
