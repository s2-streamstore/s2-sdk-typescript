---
"@s2-dev/streamstore": patch
---

With `appendRetryPolicy: "noSideEffects"`, HTTP/2 append sessions now retry all pending batches after a retryable error such as `rate_limited` or `hot_server` confirms that none were appended. Previously, the session could fail when a later batch had no `matchSeqNum`.
