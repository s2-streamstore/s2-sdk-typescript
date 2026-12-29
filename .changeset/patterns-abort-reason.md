---
"@s2-dev/streamstore-patterns": patch
---

Fulfill `SerializingAppendSession` sink `abort(reason)` while forwarding the caller's abort reason and cancelling in-flight underlying writes (so `pipeTo({ signal })` preserves the signal's reason instead of rejecting with `AbortedError`).
