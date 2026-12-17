---
"@s2-dev/resumable-stream": patch
---

Avoid emitting a duplicate synthetic `RUN_FINISHED` chunk in `@s2-dev/resumable-stream/tanstack-ai/client` when a reconnect attempt receives HTTP 204 after a terminal chunk was already yielded, and move `yield` outside JSON-parse `try`/`catch` blocks in SSE client iterators.
