---
"@s2-dev/resumable-stream": major
---

Make stream claims safe across all integrations.

- **Lost claim acknowledgments:** Recognize a claim whose acknowledgment was lost instead of misinterpreting the retry's self-token conflict as another writer. Previously, the generic API skipped running its source or tailed an empty stream, and chat adapters returned `409` (or, with `requestId`, rejoined an unwritten generation).
- **Ambiguous claim outcomes:** When a claim fails without a definite outcome, resend the same conditional append once to settle it, and throw if the retry also fails ambiguously.
- **Reclaiming expired streams:** Streams whose records have expired (including trim-only streams) can now be claimed again at the tail over S2's retained fencing token—immediately after a terminal fence, or after `leaseDurationMs` for an abandoned generation. `createResumableStreamContext` now accepts `leaseDurationMs` (default `60000`), matching chat adapters. Lazy readers fail with an expiration error instead of reading into a subsequent generation.
- **Claim races and deletions:** Claims now re-observe and retry on concurrent conflicts or mid-claim stream deletion instead of failing immediately. A `session` chat whose latest generation ended before a trailing trim is now claimable immediately instead of returning `409` indefinitely.
- **Server-assigned timestamps:** Claims no longer set client-side record timestamps.
- **Bare conflict recovery:** `persistToS2` now verifies stored records and recovers even when a conflict arrives unwrapped (for example, after a silent `POST` retry by Bun's `fetch`).
- **Breaking:** Remove the `createResumableStream` and `readableStreamToAsyncIterable` exports; use `createResumableStreamContext` instead. This eliminates the per-call `S2` client and its leak when a returned stream went unread.
