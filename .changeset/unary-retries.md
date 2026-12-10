---
"@s2-dev/streamstore": minor
---

Unary calls now time out and count their attempts.

- Each attempt of a unary call fails with `TimeoutError` when the server takes longer than `requestTimeoutMillis` to respond, and is retried like any other retryable error. A `read()` with `wait` gets `requestTimeoutMillis` plus the wait.
- Every unary request sends an `s2-attempt` header.
- `read()` accepts `retryPolicy: "unbounded"`.
- `S2.close()` ends unary calls in flight, and calls waiting to retry, with `AbortedError`.
- **Breaking:** `accessTokens.issue()` and `networkPolicies.create()` are no longer retried after an error that may have taken effect, such as a `500` or a lost connection.
