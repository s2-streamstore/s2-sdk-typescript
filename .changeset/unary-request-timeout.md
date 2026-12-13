---
"@s2-dev/streamstore": patch
---

Enforce `requestTimeoutMillis` per attempt on all unary API calls (stream `append`, `read`, `checkTail`, and account/basin/stream/access-token/network-policy/location/metrics operations):

- Bound each unary attempt with `requestTimeoutMillis` (default 5000ms) combined with any caller `AbortSignal`, cleaning up timers and abort listeners when the attempt settles.
- Extend the per-attempt deadline by `waitSecs` on long-poll unary `read()` calls.
- Report expired deadlines as retryable `S2Error` (`status: 408`, `code: "REQUEST_TIMEOUT"`, `origin: "sdk"`), which retries per the retry configuration and respects `appendRetryPolicy: "noSideEffects"` on appends.
- Only retry non-idempotent creation calls (`accessTokens.issue()` and `networkPolicies.create()`) on errors guaranteed to have no side effects, so timed-out creations are not retried into duplicate-ID conflicts.
