---
"@s2-dev/streamstore": patch
---

- Surface classified `S2Error` responses (including `RangeNotSatisfiableError` on 416 and `SeqNumMismatchError`/`FencingTokenMismatchError` on 412) for HTTP/2 error responses with empty or multi-chunk bodies on both read and append sessions, instead of hanging until timeout or dropping error details.
- Track explicit `[DONE]` events on SSE read sessions and retry unexpected stream endings as connection-lost errors on both `s2s` and `fetch` transports when a live read session has no stop option (`count`, `bytes`, `until`, or `wait`) or when an SSE stream closes before `[DONE]`, across both `readSession` and `readBatchSession`.
