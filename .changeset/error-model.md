---
"@s2-dev/streamstore": minor
"@s2-dev/streamstore-patterns": patch
"@s2-dev/resumable-stream": patch
---

Introduce dedicated typed error classes extending `S2Error` (`ServerError`, `SeqNumMismatchError`, `FencingTokenMismatchError`, `ReadUnwrittenError`, `ValidationError`, `ConnectError`, `ConnectionLostError`, `TimeoutError`, `ProtocolError`, `ClientClosedError`, `SessionClosedError`, `AbortedError`, `IndefiniteAppendError`) along with public `isRetryable()`, `hasNoSideEffects()`, and `rootCause()` methods on `S2Error`, `knownCode()` and `hasErrorCode()` on `ServerError`, full server error-code classification, and diagnostic operation/basin/stream/attempt context in error messages.

**Breaking:**
- `S2Error` no longer carries `status`, `code`, `data`, or `origin`; only `ServerError` exposes `status`, `code`, and `serverMessage`.
- `RangeNotSatisfiableError` has been renamed to `ReadUnwrittenError` (with required `tail`), and HTTP 416 responses without a valid `tail` now surface as a plain `ServerError`.
- `AppendIndefiniteFailureError` has been renamed to `IndefiniteAppendError` and no longer copies `status` or `code` from `finalAttemptError`.
- `SeqNumMismatchError.expectedSeqNum` has been renamed to `assignableSeqNum`, and `FencingTokenMismatchError.expectedFencingToken` has been renamed to `currentFencingToken`. Both leave `code` undefined and preserve the raw response body in `serverMessage`.
- SDK-originated errors use typed classes (`ConnectError`, `ConnectionLostError`, `TimeoutError`, `ProtocolError`, `ValidationError`, `ClientClosedError`, `SessionClosedError`, `AbortedError`) instead of synthetic HTTP status codes or error codes.
- `SessionClosedError` exposes `failure` (also set as `cause`), and `Producer.submit()` after failure now rejects with `SessionClosedError` wrapping the failure (use `err.rootCause()` to inspect the underlying error).
- Final retry exhaustion preserves the last attempt's error directly with attempt context in `message` instead of replacing it with a synthetic "Max attempts exhausted" error.
