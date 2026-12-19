---
"@s2-dev/resumable-stream": major
---

Bring all `@s2-dev/resumable-stream` entry points into full compliance with the protocol specification (`SPEC.md`).

- **Safe claims across all integrations:** Recognize claims whose acknowledgment was lost instead of treating the self-token retry conflict as another writer; resend ambiguous claims once and throw if still unresolved; re-observe on concurrent conflicts or mid-claim deletion; reclaim expired streams (including trim-only streams) over S2's retained fencing token.
- **Writer liveness, stop cancellation, and foreign-record resilience:** Idle writers across generic, chat, and TanStack AI integrations now poll for remote stops/takeovers with abortable requests, cancel idle sources immediately on `stopStream` / `stop` / `cancelRun`, heartbeat every `leaseDurationMs / 3` so live idle writers are not reaped, and skip interleaved foreign trim/cancel records without failing the generation. Generic `stopStream` is now conditional on the active generation's claim token (no-op when idle or missing).
- **Demand-driven readers, reaping, and read retries:** Unify single-generation readers on a pull-based state machine (`{ highWaterMark: 0 }`) with `AbortSignal` cancellation, unbounded read retries, strict claim/contiguity verification, and automatic reaping of abandoned generations after `leaseDurationMs`.
- **Server-assigned timestamps & bare conflict recovery:** Never set client timestamps on S2 fence records; reconcile bare `412` conflicts (such as silent `POST` retries under `fetch`) by reading stored records back before failing.
- **Session incarnation cursors:** Chat `session` mode SSE `id:` cursors now encode `<incarnation>:<nextSeqNum>` so reconnects after delete-and-recreate automatically restart from `0` instead of skipping into a new incarnation.
- **Breaking:**
  - Remove the `createResumableStream` and `readableStreamToAsyncIterable` exports from `@s2-dev/resumable-stream`; use `createResumableStreamContext` instead (eliminating the per-call `S2` client leak).
  - Rename `S2StreamOptions.leaseMs` to `leaseDurationMs` in `@s2-dev/resumable-stream/tanstack-ai` so all integrations share one option name.
  - Change `SubscribeOptions.url` callback argument in `@s2-dev/resumable-stream/anthropic/client` from `number | undefined` to `string | undefined` for opaque incarnation cursors.
