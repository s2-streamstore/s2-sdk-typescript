---
"@s2-dev/resumable-stream": patch
---

`@s2-dev/resumable-stream/tanstack-ai/client` now ends each send with exactly one terminal chunk: a reconnect that gets HTTP 204 after `RUN_FINISHED` no longer adds a second, synthetic one, and a later turn that finished during reconnect backoff still gets one, so its `sendMessage()` resolves. In both client helpers, an error thrown into the subscription iterator now propagates instead of being swallowed or triggering a reconnect.
