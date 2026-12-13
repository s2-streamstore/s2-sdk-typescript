---
"@s2-dev/streamstore": minor
---

Configure create-on-first-use `streamConfig` on the stream handle instead of individual operations, and defer encryption key length validation to the server:

- Configure create-on-first-use `streamConfig` on the stream handle via `basin.stream(name, { streamConfig })` (`StreamOptions.streamConfig`) or `S2Stream.withStreamConfig(streamConfig)`. Applied only if a request auto-creates the stream; unset fields inherit the basin's default stream configuration, and the config is ignored if the stream already exists.
- Send `s2-stream-config` as compact printable-ASCII JSON on `checkTail()`, unary `append()`/`read()`, `appendSession()`, `readSession()`, and `Producer` sessions (including retries and reconnects), omitting it when unset. `checkTail()` never sends `s2-encryption-key`.
- Eagerly validate and deep-snapshot `streamConfig` at handle construction/configuration (rejecting invalid whole-second durations and unrecognized `retentionPolicy` variants, while passing open string enums through by wire name).
- Defer non-empty encryption key length validation to the server in `EncryptionKey.from()`, rejecting only empty keys and invalid standard padded base64 since the required key length depends on the stream's cipher.

**Breaking:**

- Removed per-call `streamConfig` from `AppendInput` (and `AppendInput.create()` options), `ReadInput`, and `AppendSessionOptions`. Configure `streamConfig` on the stream handle instead via `basin.stream(name, { streamConfig })` or `stream.withStreamConfig(streamConfig)`.
- Removed the 44-character upper-bound rejection in `EncryptionKey.from()`; key length validation is now left to the server.
