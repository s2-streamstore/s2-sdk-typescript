---
"@s2-dev/resumable-stream": major
---

**Breaking:** `@s2-dev/resumable-stream/tanstack-ai` now targets TanStack AI 1.x (`@tanstack/ai ^1.15.0`) and plugs into its built-in resumable streams instead of replacing them.

- New `s2Stream(request, options)`: an S2 durability adapter for `toServerSentEventsResponse(stream, { durability: { adapter } })` and `resumeServerSentEventsResponse({ adapter })`. Each run is one S2 stream, written by a single fenced producer. Use TanStack's stock clients, such as `fetchServerSentEvents`, which reconnect with `Last-Event-ID` and join runs on their own.
- New `cancelRun(runId, options)` ends a run from any server, even one that has not started yet. With the `abortController` option, the producer then aborts with TanStack's `RUN_CANCEL_REASON`, which stops the model.
- A producer heartbeats while the model is quiet. If it dies without closing its run, readers end the run with a `RUN_ERROR` after `leaseMs`, exactly once.
- Live threads: with `s2Stream(request, { thread })` a run is also listed on its thread, which runs one run at a time; `s2Thread` serves the whole thread live, and `threadConnection` from `./tanstack-ai/client` follows it with `useChat({ live: true })`, so every tab or device sees each prompt and reply as it happens. With `fromStart`, a new tab starts with the transcript.
- Removed: `createResumableChat` and `readStoredChunks` from `./tanstack-ai`, and `createConnection` from `./tanstack-ai/client`. `@tanstack/ai-client` is now `^1.6.0`.
