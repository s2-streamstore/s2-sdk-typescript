---
"@s2-dev/streamstore": patch
---

- Surface classified `S2Error` responses (including `RangeNotSatisfiableError` on 416 with a valid `tail`, `SeqNumMismatchError`/`FencingTokenMismatchError` on 412 with a valid mismatch payload, and plain `S2Error` fallbacks otherwise) for HTTP/2 error responses with empty, multi-chunk, compressed, or stalled bodies on both read and append sessions.
- Honor `retry-after-ms` (capped at 60 s) on retrying append sessions, retire pooled connections on `hot_server`, and reject invalid terminal frame statuses or non-200 `2xx` session handshakes as non-retryable protocol errors.
- Track explicit `[DONE]` events on SSE read sessions and retry unexpected stream endings as connection-lost errors on both `s2s` and `fetch` transports when a live read session has no stop option (`count`, `bytes`, `until`, or `wait`) or when an SSE stream closes before `[DONE]`, across both `readSession` and `readBatchSession`.
