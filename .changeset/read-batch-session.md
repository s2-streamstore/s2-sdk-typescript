---
"@s2-dev/streamstore": minor
---

Add `S2Stream.readBatchSession()` and the `ReadBatchSession` interface for streaming whole non-empty `ReadBatch`es over both the `fetch` (SSE) and `s2s` (HTTP/2) transports.

- Yields each server-delivered batch with its `records` and optional `tail`, skipping empty heartbeats while updating `nextReadPosition()`, `lastObservedTail()`, `isCaughtUp()`, and `caughtUp()`.
- Shares the pull-driven retry, resume, drain handoff, abort/cancellation, and `count`/`bytes`/`untilTimestamp`/`waitSecs` stop-condition machinery with `ReadSession`.
