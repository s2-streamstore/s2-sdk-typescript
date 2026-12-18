---
"@s2-dev/resumable-stream": patch
---

In `@s2-dev/resumable-stream/anthropic/client`, an error thrown into the `subscribe()` iterator now propagates instead of being swallowed or triggering a reconnect.
