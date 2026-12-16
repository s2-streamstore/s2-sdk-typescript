---
"@s2-dev/streamstore": patch
---

Recognize the `unprocessed` server error code (HTTP 503) as retryable with no side effects, allowing non-idempotent operations (including appends and append sessions under `appendRetryPolicy: "noSideEffects"`) to retry safely.
