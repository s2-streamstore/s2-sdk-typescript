---
"@s2-dev/resumable-stream": patch
---

Fix `stop()` and takeover leaving `makeResumable` persistence (and its `waitUntil` promise) hanging when the source is a stalled plain `AsyncIterable`. To cancel the upstream request itself, pass a `(signal) => ...` factory and forward the signal.
