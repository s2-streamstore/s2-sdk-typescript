---
"@s2-dev/resumable-stream": patch
---

Cancel idle generic stream producers (`createNewResumableStream` / `resumableStream`) and release `waitUntil` when `stopStream` fences the stream, and pass the watcher's `AbortSignal` to stop-watcher `checkTail` and `read` polls so in-flight polls abort immediately when persistence finishes.
