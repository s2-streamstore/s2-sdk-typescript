---
"@s2-dev/streamstore": minor
"@s2-dev/streamstore-patterns": patch
"@s2-dev/resumable-stream": patch
---

Errors are now told apart by class instead of by `status`, `code` and `origin` on `S2Error`.

**Breaking:**

- `S2Error` is now only the base class. It no longer has `status`, `code`, `origin` or `data`, and no longer takes an options object.
- Every non-2xx response throws `ServerError`, which has `status` and `code`. `SeqNumMismatchError`, `FencingTokenMismatchError` and `ReadUnwrittenError` extend it.
- SDK failures throw `ValidationError`, `ConnectError`, `ConnectionLostError`, `TimeoutError`, `ProtocolError`, `ClientClosedError`, `SessionClosedError` or `AbortedError`. Check with `instanceof` instead of codes such as `"ABORTED"` or `"SESSION_CLOSED"`.
- `RangeNotSatisfiableError` is replaced by `ReadUnwrittenError`, which is thrown only when the response carries the stream's `tail`.
- `AppendIndefiniteFailureError` is replaced by `IndefiniteAppendError`. It exposes the last attempt's error as `finalAttemptError` and no longer copies its `status` or `code`.
- `FencingTokenMismatchError.expectedFencingToken` is renamed to `currentFencingToken`, and `SeqNumMismatchError.expectedSeqNum` to `assignableSeqNum`.
- When retries run out, the call fails with the last attempt's own error instead of a "Max attempts exhausted" error.

Every error has `isRetryable()`, `hasNoSideEffects()` and `rootCause()`. `SessionClosedError.failure` is the error that closed the session, if any.
