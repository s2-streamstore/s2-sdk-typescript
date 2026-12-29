# @s2-dev/resumable-stream

## 6.0.4

### Patch Changes

- dd69dd1: Defer opening the live S2 read session until first pull in `resumeStream`, `resumeExistingStream`, and `resumableStream` rejoin (SPEC R10), so discarding an unread stream leaks no open session or handle (a generation that expires between probe and first pull fails with `StreamExpiredError` on first pull). Fix first-pull error classification in `openGenerationSession` so non-missing S2 errors propagate instead of turning into `StreamExpiredError`, and add a best-effort `FinalizationRegistry` backstop for idle streams abandoned between pulls without `cancel()`.
- 109690a: Fail closed with `StreamExpiredError` when an active `stop-` fence's opening claim cannot be read during replay (SPEC R7/D1).

## 6.0.3

### Patch Changes

- 6adb595: Fix `stop()` and takeover leaving `makeResumable` persistence (and its `waitUntil` promise) hanging when the source is a stalled plain `AsyncIterable`. To cancel the upstream request itself, pass a `(signal) => ...` factory and forward the signal.

## 6.0.2

### Patch Changes

- 7c22942: Allow `@s2-dev/streamstore` `^0.37.0` alongside `^0.36.0` in `peerDependencies`.
- 01267ee: Update `eventsource-parser` dependency from `^3.0.8` to `^3.1.1`.

## 6.0.1

### Patch Changes

- 5869a5b: TanStack AI: reading a run whose earlier records were removed by retention or a trim now fails as an unknown or expired run, instead of replaying only the records that are left.

## 6.0.0

### Major Changes

- fab31c4: Bring all `@s2-dev/resumable-stream` entry points into full compliance with the protocol specification (`SPEC.md`).

  - **Safe claims across all integrations:** Recognize claims whose acknowledgment was lost instead of treating the self-token retry conflict as another writer; resend ambiguous claims once and throw if still unresolved; re-observe on concurrent conflicts or mid-claim deletion; reclaim expired streams (including trim-only streams) over S2's retained fencing token.
  - **Writer liveness, stop cancellation, and foreign-record resilience:** Idle writers across generic, chat, and TanStack AI integrations now poll for remote stops/takeovers with abortable requests, cancel idle sources immediately on `stopStream` / `stop` / `cancelRun`, heartbeat every `leaseDurationMs / 3` so live idle writers are not reaped, and skip interleaved foreign trim/cancel records without failing the generation. Generic `stopStream` is now conditional on the active generation's claim token (no-op when idle or missing).
  - **Demand-driven readers, reaping, and read retries:** Unify single-generation readers on a pull-based state machine (`{ highWaterMark: 0 }`) with `AbortSignal` cancellation, unbounded read retries, strict claim/contiguity verification, and automatic reaping of abandoned generations after `leaseDurationMs`.
  - **Server-assigned timestamps & bare conflict recovery:** Never set client timestamps on S2 fence records; reconcile bare `412` conflicts (such as silent `POST` retries under `fetch`) by reading stored records back before failing.
  - **Session incarnation cursors:** Chat `session` mode SSE `id:` cursors now encode `<incarnation>:<nextSeqNum>` so reconnects after delete-and-recreate automatically restart from `0` instead of skipping into a new incarnation.
  - **Breaking:**
    - Remove the `createResumableStream` and `readableStreamToAsyncIterable` exports from `@s2-dev/resumable-stream`; use `createResumableStreamContext` instead (eliminating the per-call `S2` client leak).
    - Rename `S2StreamOptions.leaseMs` to `leaseDurationMs` in `@s2-dev/resumable-stream/tanstack-ai` so all integrations share one option name.
    - Change `SubscribeOptions.url` callback argument in `@s2-dev/resumable-stream/anthropic/client` from `number | undefined` to `string | undefined` for opaque incarnation cursors.

- 02bf4aa: **Breaking:** `@s2-dev/resumable-stream/tanstack-ai` now targets TanStack AI 1.x (`@tanstack/ai ^1.15.0`) and plugs into its built-in resumable streams instead of replacing them.

  - New `s2Stream(request, options)`: an S2 durability adapter for `toServerSentEventsResponse(stream, { durability: { adapter } })` and `resumeServerSentEventsResponse({ adapter })`. Each run is one S2 stream, written by a single fenced producer. Use TanStack's stock clients, such as `fetchServerSentEvents`, which reconnect with `Last-Event-ID` and join runs on their own.
  - New `cancelRun(runId, options)` for TanStack's `cancelUrl`: it stops a run from any server, even one that has not started yet. The producer aborts its `abortController` with TanStack's `RUN_CANCEL_REASON`, and TanStack ends the run with its `RUN_ERROR`.
  - A producer heartbeats while the model is quiet. If it dies without closing its run, the first read that finds nothing stored for `leaseMs` ends the run exactly once.
  - Removed: `createResumableChat` and `readStoredChunks` from `./tanstack-ai`, and the `./tanstack-ai/client` entry point (`createConnection`); use TanStack's stock clients. The `@tanstack/ai-client` peer dependency is gone.

### Minor Changes

- 43fdc52: Fix: `resumableStream` and `resumeStream` now reject on S2 errors (such as authentication, missing basin, network, and 5xx errors) instead of logging them and returning `null`, so a route no longer answers an outage with HTTP 204. `null` from these methods now means only an expected stream state (already completed, or stream not found), matching `hasExistingStream`, `resumeExistingStream`, and the chat adapters. `createNewResumableStream` still returns `null` on S2 errors, because the AI SDK does not await `consumeSseStream`; it now reports them to `onPersistError` (default `console.error`).

### Patch Changes

- 02bf4aa: In `@s2-dev/resumable-stream/anthropic/client`, an error thrown into the `subscribe()` iterator now propagates instead of being swallowed or triggering a reconnect.
- c04e961: In `shared` chats, a claim and the trim of older generations are one atomic append, so a failed trim can't leave the stream fenced without a writer, and each turn saves a round trip.
- 34f9ba7: Treat `stream_deletion_pending` (HTTP 409) as a missing stream on read probes (`hasExistingStream`, `resumeExistingStream`, `resumeStream`, `chat.replay`, `readStoredChunks`) instead of throwing while explicit or retention-triggered stream deletion completes.
- c77d877: Recover when a connection drops after S2 stores an append but before its reply arrives, including on the terminal fence, instead of ending the generation with an error or leaving readers waiting for a terminal fence. Only appends the SDK reports as indefinite are recovered; a definite sequence-number mismatch still fails.
- b81cd59: Return HTTP 200 response headers immediately from `chat.replay()` in `single-use` and `shared` modes when a generation is active, instead of blocking before sending headers until the first data chunk arrives.
- 4e9c818: Expose `reconnects()` on `ReadSession` and `ReadBatchSession` to count underlying stream reconnections after the initial connection. Use it in `@s2-dev/resumable-stream` to verify the opening claim fence (or stream incarnation in `session` mode) on read-session reconnects so delete-and-recreate cannot leak records from a new incarnation or hang at its tail, and anchor `readLastFence` backward scans to explicit `seqNum` windows so concurrent trims or appends cannot cause `tailOffset` drift or overflow.

## 5.0.0

### Major Changes

- da766a0: **Breaking:** Create a producer with `await stream.producer(options)` and import `Producer` as a type. The producer owns its append session. Its batcher, reader, writer, pump, and underlying session are private. Use `producer.readable` and `producer.writable` for Web Streams.

  Rename `lingerDurationMillis` to `lingerMillis` on producers and batchers. Append sessions now use only `maxUnackedBytes` for backpressure. Remove `maxInflightBatches` and choose a byte limit if the 5 MiB default is unsuitable.

  Upgrade both packages together. `@s2-dev/resumable-stream` requires `@s2-dev/streamstore` `^0.36.0`. Its own `lingerDuration` option is unchanged.

## 4.1.0

### Minor Changes

- 39637ba: Use `batchRecords(records, options)` to split an iterable into append batches, or `BatchAccumulator` to build one batch at a time. When a record would exceed both the batch size and the safe sequence number range, the batcher now emits the previous batch before reporting the error.

  **Breaking:** Replace `BatchTransform` with `Batcher`, `BatchTransformOptions` with `BatcherOptions`, `BatchOutput` with `AppendInput`, and `producer.batchTransform` with `producer.batcher`. For automatic batching and appending, use `await stream.producer(options)`.

  Upgrade the two packages together. `@s2-dev/resumable-stream` now uses `stream.producer()` and requires `@s2-dev/streamstore` 0.35.0 or later.

### Patch Changes

- 92e7d75: Use `session.state()` or `producer.state()` to inspect status, pending bytes, pending and acknowledged counts, and the last acknowledged batch. Producers count records, including those in a partial batch.

  **Breaking:** Replace `lastAckedPosition()` and `failureCause()` with `state().lastAck` and `state().failure`. Custom append sessions must implement `state()`. Await `producer.submit()` before closing to ensure acceptance. Pending submissions that have reserved space but have yet to pass validation now reject on close.

  Producer tickets and `producer.readable` now return a `RecordAck` in place of `IndexedAppendAck`. Use `ack.seqNum` and `ack.batch` in place of `ack.seqNum()` and `ack.batchAppendAck()`. The record's index is `ack.seqNum - ack.batch.start.seqNum`. Upgrade `@s2-dev/resumable-stream` alongside the SDK.

## 4.0.0

### Major Changes

- 7b2e34b: Vercel `resumable-stream` parity, automatic > 1 MiB payload chunking, chat stop, abortable sources, request rejoin, and durability fixes.

  - Automatic chunking and reassembly for payloads exceeding S2's 1 MiB record limit (such as 10 MiB+ tool outputs or files) across both `@s2-dev/resumable-stream` and all chat adapters (`./aisdk`, `./anthropic`, `./tanstack-ai`).
  - Vercel `resumable-stream` API parity on `createResumableStreamContext`: added `createNewResumableStream` (streaming directly to S2 without buffering an unread tee branch for AI SDK's `consumeSseStream`), `resumeExistingStream`, `hasExistingStream`, `skipCharacters` support, explicit config (`accessToken`, `basin`, `endpoints`, `compression`, `s2`, `onPersistError`), shared S2 client pooling, and `close()`.
  - `chat.stop(streamName)` ends the active generation; readers get the adapter's stop events (`{ type: "abort" }` for AI SDK).
  - `makeResumable` accepts `(signal) => source` (and `ReadableStream` sources), called after the claim; `signal` aborts on stop or takeover.
  - `requestId`: a retry rejoins the active generation instead of getting 409.
  - `ResumableChatConfig` accepts `onPersistError`, `compression`, or an existing `s2` client, and `Chat` exposes `close()`.
  - `readStoredChunks` exported from `./aisdk` and `./tanstack-ai` to read stored chunks with multipart reassembly and safe replay cursors.
  - `session` mode honors `leaseDurationMs`, so a crashed writer no longer locks the stream.
  - Tail-first fence lookups and generation-start encoding in terminal fences keep idle replays, stops, and shared-mode claims O(1) without scanning large previous payloads.
  - Fix shared and session takeovers so they respect intervening writes. Reconnected readers stay within the original generation, and interrupted session clients receive an error before the next turn.
  - Finish AI SDK responses and replays with the `[DONE]` event. A server-side stop cancels an idle `ReadableStream` source even while a read is pending.
  - Fix: TanStack stop finishes the persisted active runs, including when called from another server instance.
  - Fix: disconnecting an idle SSE reader releases its S2 subscription without stopping generation.
  - Fix: concurrent Anthropic example requests cannot append duplicate user turns before claiming a generation.
  - Fix: `createResumableStream` and `createNewResumableStream` write a terminal error fence when `makeStream()` throws, and default background persistence failures to `console.error` instead of silently swallowing them behind `debugLog`.
  - Fix: `subscribe` (`./anthropic/client`) and `createConnection` (`./tanstack-ai/client`) surface errors thrown by user-supplied `url`/`headers` factories instead of retrying forever, and TanStack AI `subscribe()` yields a synthetic `RUN_FINISHED` on a clean empty 200 SSE response.
  - Fix: chunks over 1 MiB hung the response and replays.
  - Fix: readers hung when persistence failed.
  - Fix: trims could truncate a lagging reader.
  - Fix: replay of long `session` streams slowed down as they grew.
  - Fix: a `fromSeqNum` past the tail failed instead of replaying from the start.
  - **Breaking:** `resumableStream` / `createResumableStream` no longer call `.tee()` — they write directly to S2 and return a lazy `pull()`-based S2 tail reader (matching `createNewResumableStream`).
  - **Breaking:** default `leaseDurationMs` on chat adapters increased from `5000` to `60000`, and default `lingerDuration` on `createResumableStreamContext` lowered from `500` to `50`.
  - **Breaking:** `waitUntil` is a required `createResumableChat` config field (`fn | null`), no longer a `makeResumable` option, and `createResumableStreamContext` requires it as Vercel's does. `delivery: "replay"` no longer holds the POST open when `waitUntil` is absent; pass `null` on long-running servers.
  - **Breaking:** the `waitUntil` promise no longer rejects; use `onPersistError`.
  - **Breaking:** requires `@s2-dev/streamstore` >= 0.34.0.

### Patch Changes

- 7fac092: Check append acknowledgements against the batch and the previous acknowledgement. Inconsistent positions fail the call or session with `ProtocolError` and leave the last valid acknowledgement intact.

  Fix requests in Next.js Edge routes and allow fetch read sessions to be cancelled in Next.js.

  **Breaking:** Record, position, and read timestamps now use integer milliseconds. Replace `new Date()` with `Date.now()` for these inputs and remove `.getTime()` from these outputs. Use a `Date` for token expiry and a `Date` or integer Unix seconds for metrics. Invalid numbers now raise `ValidationError` instead of being rounded or clamped. Omit read count and byte limits for an unbounded read.

- 7c8c640: Introduce dedicated typed error classes extending `S2Error` (`ServerError`, `SeqNumMismatchError`, `FencingTokenMismatchError`, `ReadUnwrittenError`, `ValidationError`, `ConnectError`, `ConnectionLostError`, `TimeoutError`, `ProtocolError`, `ClientClosedError`, `SessionClosedError`, `AbortedError`, `IndefiniteAppendError`) along with public `isRetryable()`, `hasNoSideEffects()`, and `rootCause()` methods on `S2Error`, `knownCode()` and `hasErrorCode()` on `ServerError`, full server error-code classification, and diagnostic operation/basin/stream/attempt context in error messages.

  **Breaking:**

  - `S2Error` no longer carries `status`, `code`, `data`, or `origin`; only `ServerError` exposes `status`, `code`, and `serverMessage`.
  - `RangeNotSatisfiableError` has been renamed to `ReadUnwrittenError` (with required `tail`), and HTTP 416 responses without a valid `tail` now surface as a plain `ServerError`.
  - `AppendIndefiniteFailureError` has been renamed to `IndefiniteAppendError` and no longer copies `status` or `code` from `finalAttemptError`.
  - `SeqNumMismatchError.expectedSeqNum` has been renamed to `assignableSeqNum`, and `FencingTokenMismatchError.expectedFencingToken` has been renamed to `currentFencingToken`. Both leave `code` undefined and preserve the raw response body in `serverMessage`.
  - SDK-originated errors use typed classes (`ConnectError`, `ConnectionLostError`, `TimeoutError`, `ProtocolError`, `ValidationError`, `ClientClosedError`, `SessionClosedError`, `AbortedError`) instead of synthetic HTTP status codes or error codes.
  - `SessionClosedError` exposes `failure` (also set as `cause`), and `Producer.submit()` after failure now rejects with `SessionClosedError` wrapping the failure (use `err.rootCause()` to inspect the underlying error).
  - Final retry exhaustion preserves the last attempt's error directly with attempt context in `message` instead of replacing it with a synthetic "Max attempts exhausted" error.

- 9523041: Read through the current tail with `untilCaughtUp()`, then keep reading on the same session. Use `nextSeqNum()` and `isOpen()` to inspect progress. Reads can opt into `retryPolicy: "unbounded"`.

  **Breaking:** Read sessions send the first request on the first pull. Handle server errors during iteration. Specify at most one start position. Invalid batches fail with `ProtocolError` before any record is delivered.

## 3.0.2

### Patch Changes

- 19a3e23: Fix HTTP/2 connection leaks in the chat adapter: `makeResumable` and `replay` created `S2Stream` handles that were never closed, leaking one persistent HTTP/2 session per streaming request in Node. Handles are now closed when the SSE response body completes, errors, or is cancelled; on claim failure; and before the 202 replay-delivery response. The streaming path also reuses the claim handle instead of opening a second connection, and `replay`'s SSE wrapper now propagates early termination to the underlying reader so read sessions are disposed on client cancel.
- 038a23c: Fix client `cancel()` hanging when the persistence branch of the teed stream stops iterating early. `readableStreamToAsyncIterable` now fire-and-forget cancels its reader before releasing the lock, so the abandoned teed branch is released and the sibling branch's `cancel()` resolves.
- f323626: TanStack AI `subscribe()` now fails fast on permanent HTTP errors (4xx other than 408/429) when `reconnectBackoffMs` is configured, matching `subscribeSse`. Previously it retried forever on 401/403/404, busy-looping until the caller aborted instead of surfacing the error.

## 3.0.1

### Patch Changes

- a478434: fix: `persistToS2` now actually invokes `onSeqNumMismatch` (#248)

  The per-record `instanceof SeqNumMismatchError` check was unreachable — `Producer.submit()`
  wraps a pump failure in a generic `S2Error`, so the callback never fired. The genuine
  `SeqNumMismatchError` surfaces from `producer.close()`, so the handling now runs after the
  producer is closed: when the persist failure is (or contains) a `SeqNumMismatchError` and an
  `onSeqNumMismatch` callback was provided, it's invoked and treated as an expected
  fenced/concurrent-writer condition instead of being thrown. Callers without the callback are
  unaffected (the failure still throws).

- 6019944: fix: SSE reconnect now fails fast on permanent HTTP errors instead of retrying forever (#232)

  The auto-reconnect loop in `subscribeSse` retried on every fetch error, so a permanent
  failure (401/403/404) was retried indefinitely. `fetchOk` now throws an `HttpError`
  carrying the status, and the loop surfaces permanent errors (4xx other than 408/429)
  to the caller instead of reconnecting. Transient errors (network failures, 408, 429, 5xx)
  are still retried.

- f3ec15a: fix: SSE subscriptions reconnect on mid-stream errors instead of crashing (#249)

  `subscribeSse` only wrapped the `fetchOk` call in try/catch, not the `for await`
  over `pipeSseFrames`. When the response body errored mid-iteration, the throw
  escaped before the reconnection logic could run, so the subscription crashed with
  no recovery. The loop is now wrapped: it reconnects from the last cursor when
  `reconnectBackoffMs` is set and rethrows when reconnect is disabled, matching the
  TanStack `subscribeChunks` path. This restores behavior dropped in #241.

- b4499c6: fix: TanStack AI chat no longer hangs when the replay endpoint returns HTTP 204 (#250)

  `subscribeChunks` returned an empty stream on a 204/no-body replay response, so
  TanStack's subscription loop ended without a terminal chunk and `streamResponse()`
  hung forever on `processingComplete`. It now yields a synthetic `RUN_FINISHED` so
  the subscription terminates cleanly. This restores the behavior dropped in #241.

## 3.0.0

### Major Changes

- 6c4686a: Simplify the resumable-stream integrations.

## 2.1.0

### Minor Changes

- 27806e1: Add TanStack AI helpers for S2-backed session replay:

  - `@s2-dev/resumable-stream/tanstack-ai` exposes `createResumableChat` for TanStack `StreamChunk` streams.
  - `@s2-dev/resumable-stream/tanstack-ai/client` exposes `createConnection` for TanStack `useChat`.
  - Session mode stores TanStack stream chunks in S2, claims new turns from the stream tail, and supports replay cursor resume.

## 2.0.1

### Patch Changes

- 62698b8: Update readme

## 2.0.0

### Major Changes

- 7ea2cea: - `makeResumable` now returns the `UIMessageChunk` stream as SSE directly in the response body (previously returned JSON `{ stream, fromSeqNum }`). The source is teed: one branch streams to the client, the other persists to S2.

  - `replay` no longer accepts a `fromSeqNum` argument.
  - `createS2Transport` and `S2TransportConfig` are removed. Use `new DefaultChatTransport({ api })` from `ai`; the default reconnect URL (`${api}/${chatId}/stream`) matches `chat.replay(...)`. Customize via `prepareReconnectToStreamRequest` if needed.
  - Error chunks no longer forward upstream error messages by default (previously leaked `err.message` directly). A new `ResumableChatConfig.onError?: (error: unknown) => string` lets callers opt into sanitized forwarding. Default emits the generic `"An error occurred."`.
  - Shared-mode streams now use a sliding liveness lease: if an active generation hasn't written any record (fence, data, or trim) for `leaseDurationMs` (default 5 seconds), a new claim takes it over. Long-running generations that keep streaming are unaffected. The lease slides forward with every record, so `leaseDurationMs` is the maximum tolerated _pause within_ a generation, not total generation duration. Previously, an abandoned non-terminal fence locked the stream forever.
  - Environment variable `S2_LINGER_DURATION` renamed to `S2_LINGER_DURATION_MS`. Default dropped from 5000ms to 500ms on the generic `createResumableStreamContext` path. The AI SDK path already defaults to 50ms.
  - Single-use streams now write a trim after the terminal fence at end-of-generation. Combined with `delete-on-empty` on the basin/stream config, completed single-use streams self-GC rather than piling up under the retention policy. Without `delete-on-empty`, the stream is still emptied by the trim and will expire under the retention policy as before.
  - Single-use opening fences are appended with `matchSeqNum: 0`, so a re-claim of the same stream name rejects with `409` even after the trim has propagated. The stream's tail seqnum stays above 0 until s2 GCs the stream entirely, which blocks accidental re-use of the same name.
  - Peer range for `ai` raised from `>=4.0.0` to `>=5.0.0`.

  Migration:

  ```ts
  // before
  const transport = createS2Transport({
    api: "/api/chat",
    reconnectApi: "/api/chat/stream",
  });

  // after
  import { DefaultChatTransport } from "ai";
  const transport = new DefaultChatTransport({ api: "/api/chat" });
  ```

  The server-side `chat.makeResumable(...)` and `chat.replay(...)` call sites are unchanged (both still return a `Response`), but the GET reconnect route should be moved to `/api/chat/[id]/stream` to match `DefaultChatTransport`'s default shape.

## 1.10.3

### Patch Changes

- 2d9d79c: misc bugfixes:
  - Enforce 1 MiB minimum for maxInflightBytes (#129)
  - Allow canSetUserAgentHeader in non-browser runtimes (#131)
  - Respect backpressure in EventStream pull() (#161)
  - Stop retry sessions promptly on cancel and abort (#162)
  - Preserve non-plain objects in case conversion (#163)
  - Skip command-only batches when ignoreCommandRecords enabled (#164)
  - Propagate original Producer.close() errors instead of TypeError (#165)
  - Cancel fetch transport iterators on early termination (#166)
  - Reject endpoints with query strings or hash fragments (#167, #178)
  - Fail blocked submits fast when close() races backpressure (#177)
  - Wake idle RetryAppendSession pumps on abort() (#179)
  - Release reader locks and cancel upstream on deserialize errors (#180)
  - Validate S2S frame length to prevent parser desync (#182)
  - Normalize deleteOnEmpty.minAgeSecs during reconfigure (#183)
  - Allow iterator return()/throw() after stream exhaustion (#184)
  - Fall back to manual S2S iterator when native async iteration throws (#184)
  - Drop oversized framed records without crashing FrameAssembler (#192)
  - Reject NaN and non-finite batch configuration values (#193)
  - resumeStream returns null on session creation failure (#194)
  - Validate fencing token length in AppendRecord.fence() (#195)
  - Exclude path params from reconfigure request body (#196)
  - Export BatchSubmitTicket as value, not type-only (#197)

## 1.10.2

### Patch Changes

- cb14923: feat: add AI SDK durability support

## 1.10.1

### Patch Changes

- 362c138: Migrate internals to streamstore v2 SDK APIs and add endpoint support for s2-lite.
