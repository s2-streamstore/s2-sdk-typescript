---
"@s2-dev/streamstore": minor
"@s2-dev/resumable-stream": patch
---

Read through the current tail with `untilCaughtUp()`, then keep reading on the same session. Use `nextSeqNum()` and `isOpen()` to inspect progress. Reads can opt into `retryPolicy: "unbounded"`.

**Breaking:** Read sessions send the first request on the first pull. Handle server errors during iteration. Specify at most one start position. Invalid batches fail with `ProtocolError` before any record is delivered.
