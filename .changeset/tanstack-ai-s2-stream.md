---
"@s2-dev/resumable-stream": major
---

**Breaking:** `@s2-dev/resumable-stream/tanstack-ai` now targets TanStack AI 1.x (`@tanstack/ai ^1.15.0`) and plugs into its built-in resumable streams instead of replacing them.

- New `s2Stream(request, options)`: an S2 durability adapter for `toServerSentEventsResponse(stream, { durability: { adapter } })` and `resumeServerSentEventsResponse({ adapter })`. Each run is one S2 stream, written by a single fenced producer. Use TanStack's stock clients, such as `fetchServerSentEvents`, which reconnect with `Last-Event-ID` and join runs on their own.
- New `cancelRun(runId, options)` for TanStack's `cancelUrl`: it stops a run from any server, even one that has not started yet. The producer aborts its `abortController` with TanStack's `RUN_CANCEL_REASON`, and TanStack ends the run with its `RUN_ERROR`.
- A producer heartbeats while the model is quiet. If it dies without closing its run, the first read that finds nothing stored for `leaseMs` ends the run exactly once.
- Removed: `createResumableChat` and `readStoredChunks` from `./tanstack-ai`, and the `./tanstack-ai/client` entry point (`createConnection`); use TanStack's stock clients. The `@tanstack/ai-client` peer dependency is gone.
