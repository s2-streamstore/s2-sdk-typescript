---
"@s2-dev/streamstore": minor
---

Add `onRetry` to `RetryConfig`. The SDK calls it with a `RetryEvent` (the error, the attempt number, the delay, and the operation, basin and stream) each time a unary call, read session, append session or producer is about to wait and retry. It is not called for the final error, nor when a session moves off a draining server without using its retry budget.
