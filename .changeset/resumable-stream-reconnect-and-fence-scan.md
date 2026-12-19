---
"@s2-dev/streamstore": patch
"@s2-dev/resumable-stream": patch
---

Expose `reconnects()` on `ReadSession` and `ReadBatchSession` to count underlying stream reconnections after the initial connection. Use it in `@s2-dev/resumable-stream` to verify the opening claim fence (or stream incarnation in `session` mode) on read-session reconnects so delete-and-recreate cannot leak records from a new incarnation or hang at its tail, and anchor `readLastFence` backward scans to explicit `seqNum` windows so concurrent trims or appends cannot cause `tailOffset` drift or overflow.
