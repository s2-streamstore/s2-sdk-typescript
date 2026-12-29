# @s2-dev/streamstore

## 0.37.1

### Patch Changes

- 0269c64: Switch string-only unary and `fetch` session appends to `application/protobuf` when JSON escaping would expand the serialized request body past S2's 2 MiB HTTP body limit, avoiding non-retryable 413 failures on escape-heavy batches.
- a674557: Keep packing a `Producer`'s partial batch while a single-flight transport (`fetch`) has an earlier batch pending, rather than sealing small batches on `lingerMillis` while blocked, and dispatch the expired partial batch as soon as earlier batches are acknowledged.
- 36cffac: Reject unrecognized keys, non-config built-in objects, invalid field types, and `null` for `createStreamOnAppend`/`createStreamOnRead` on create/ensure across stream and basin management configs (`streams.create`/`ensure`/`reconfigure`, `basins.create`/`ensure`/`reconfigure`) with `ValidationError`, validate decoded config responses while omitting unknown server fields so `getConfig()` output round-trips cleanly, and enforce compile-time exhaustiveness between OpenAPI and SDK config codecs.
- 69663bd: Reject unrecognized keys in `streamConfig` (including nested `deleteOnEmpty` and `timestamping` objects) eagerly with `ValidationError` during handle construction instead of silently dropping them when encoding the `s2-stream-config` header, and omit unknown server fields when decoding `StreamConfig` responses so `getConfig()` output continues to round-trip safely.
- a674557: Add opt-in monotonic timing callbacks (`TimingConfig` with `onAppend` and `onRead`, configurable on `S2`, `S2Basin`, and `S2Stream` via `timing` options or `.withTiming()`), avoiding timing clock reads when unset or suppressed via `null`.

## 0.37.0

### Minor Changes

- 7c22942: **Breaking:** Remove the internal `@hey-api/openapi-ts` `Client` type from the package root exports and public TypeScript declarations, make `.client` private on `S2AccessTokens`, `S2Metrics`, and `S2NetworkPolicies` (matching `S2Basins`, `S2Streams`, `S2Locations`, `S2Basin`, `S2Stream`, and `S2`), and make the constructors of `S2AccessTokens`, `S2Basins`, `S2Locations`, `S2Metrics`, `S2NetworkPolicies`, `S2Streams`, and `S2Stream` private (obtain instances from `S2` and `S2Basin`).
  
  Regenerate the internal OpenAPI client with `@hey-api/openapi-ts@0.99.0`, updating `generated/core/params.gen.ts` for CVE-2026-48819 (`GHSA-hhx9-57xq-r5rw`; `@s2-dev/streamstore` never calls `buildClientParams`, so earlier releases were not affected). Pre-request `TypeError`s on unary calls (such as invalid headers or a foreign `AbortSignal`) now fail fast as non-retryable `ProtocolError` instead of retrying as `ConnectionLostError`.

### Patch Changes

- 7dbd83e: Cancel shared HTTP/2 connection attempts on `AbortSignal` once all waiting calls abort, and force-close idle or stalled HTTP/2 connections instead of hanging during `stream.close()` (fixing hangs on Bun 1.4.x after cancelling a read session and releasing stalled sockets so the process can exit).
- 255a2d5: Replace `@protobuf-ts/runtime` with `@bufbuild/protobuf` for internal protobuf encoding and decoding.
  
  Bundlers and resolvers must support `package.json` `exports` for `@bufbuild/protobuf/codegenv2` (for example, Parcel 2 requires `"@parcel/resolver-default": { "packageExports": true }`).

## 0.36.5

### Patch Changes

- 7bb0acf: Add `withAccessToken()` on `S2`, `S2Basin`, and `S2Stream`, plus an optional `accessToken` option on `s2.basin()` and `basin.stream()`, to derive handles with a different access token while sharing the parent client's connection pool and `close()` lifecycle.
- 681dfcb: Add client ergonomics improvements:
  
  - Add `S2Endpoints.single(endpoint)` to configure one direct endpoint for both account and basin requests (sending `s2-basin`, useful for single-host deployments such as `s2-lite`).
  - Report a clearer `ValidationError` when an endpoint includes a path (explaining to pass the origin only because the SDK adds `/v1`), without echoing the input.
  - Implement `Disposable` (`[Symbol.dispose]()`) on `S2`, delegating to `close()` so short-lived clients can use `using`.
- e40901e: Fix browser bundling with esbuild (and eliminate Vite/webpack warnings about `node:http2`) and preserve Node built-in resolution when bundling the CommonJS entry with webpack by loading Node built-ins (`node:http2`, `node:zlib`, `node:http`, `node:https`, `node:stream`) through a shared helper that prefers `process.getBuiltinModule` and keeps native `import()` in CommonJS output.
- e442c5b: Fix `TS2320` declaration conflicts on `AcksStream`, `ReadSession`, `ReadBatchSession`, and internal stream types when `ReadableStream` already declares async iteration (TypeScript 6/7 DOM types, TypeScript 5 with `dom.asynciterable`, or `@types/node` without `dom`), so published `.d.ts` files typecheck cleanly with `skipLibCheck: false` across TypeScript 5.0–7.0. Also declare `values()` on `ReadSession` and `ReadBatchSession` when omitted from DOM libs and implement `[Symbol.asyncDispose]()` on fallback stream iterators.

## 0.36.4

### Patch Changes

- db2344f: Require Bun 1.4.0 or newer for HTTP/2 (`s2s`) transport, matching `engines.bun`. Unsupported Bun versions below 1.4.0 now always use `fetch` for unary calls and default to `fetch` for sessions instead of using `node:http2`, avoiding Bun 1.3.11–1.3.14 HTTP/2 bugs (silent EOF on blackholed keep-alive timeouts and incorrect GOAWAY `lastStreamID`).
- 0943037: Fix HTTP/2 freezes on Bun before 1.5.0. Since 0.34.0, a read session there stopped for 20 seconds after about every 10 MiB, and a long append session could stall for 5 seconds and then store some appends twice. Unary calls could also time out when a response was larger than a configured `http2.initialStreamWindowSize`. On those Bun versions, each session now uses its own connection.

## 0.36.3

### Patch Changes

- b0467d0: Closing a read session that has already failed or been aborted now succeeds, whether by leaving its `for await` loop with `break` or `return`, or by calling `cancel()` on the session or its reader. Since 0.34.0 this threw `AbortedError` after an abort, which could replace the caller's own error in a `finally` block. Reading still reports the failure.

  In browsers without native stream iteration, calling `next()` or `return()` on a session iterator that has already finished no longer throws.

- b6aaf39: Fix `await stream.close()` never settling when it is the last thing a Node script does over the s2s transport: Node exited with code 13 ("unsettled top-level await") because the HTTP/2 connection being closed did not keep the event loop alive.

## 0.36.2

### Patch Changes

- f375d9a: Retry an append whose acknowledgement timed out on a new HTTP/2 connection, so a pooled connection that died while idle no longer uses up every attempt.
- 5869a5b: An HTTP/2 connection reused after being idle is now pinged once the keep-alive interval has passed since it went idle, or at once if it already has. Before, a connection that died while idle could go unnoticed for up to another whole interval.
- c5b80a7: Fix reads, retries and producer close, and recognize new error codes:

  - HTTP/2 reads no longer end as if complete when the connection is lost after a `GOAWAY`.
  - A unary call that times out over HTTP/2 retries on a new connection.
  - A blocked event loop no longer times out an append whose acknowledgement has already arrived.
  - An established connection lost with `EHOSTUNREACH` or `ENETUNREACH` is no longer reported as having no side effects.
  - `Producer.close()` writes submissions that already had capacity instead of rejecting them.
  - `knownCode()` recognizes `basin_export_conflict`, `basin_import_pending` and `export_not_found`.

## 0.36.1

### Patch Changes

- 4e9c818: Expose `reconnects()` on `ReadSession` and `ReadBatchSession` to count underlying stream reconnections after the initial connection. Use it in `@s2-dev/resumable-stream` to verify the opening claim fence (or stream incarnation in `session` mode) on read-session reconnects so delete-and-recreate cannot leak records from a new incarnation or hang at its tail, and anchor `readLastFence` backward scans to explicit `seqNum` windows so concurrent trims or appends cannot cause `tailOffset` drift or overflow.
- 1d0e42c: On Node.js and Bun 1.3.11+, send unary calls to HTTPS endpoints over the client's HTTP/2 connections, shared with sessions, instead of opening an HTTP/1.1 connection per concurrent request through fetch. The SDK uses fetch when a server does not offer HTTP/2 or `globalThis.fetch` has been replaced. Add a client-level `forceTransport` option (`"fetch"` or `"s2s"`) that applies to unary calls and sessions.

## 0.36.0

### Minor Changes

- da766a0: **Breaking:** Create a producer with `await stream.producer(options)` and import `Producer` as a type. The producer owns its append session. Its batcher, reader, writer, pump, and underlying session are private. Use `producer.readable` and `producer.writable` for Web Streams.

  Rename `lingerDurationMillis` to `lingerMillis` on producers and batchers. Append sessions now use only `maxUnackedBytes` for backpressure. Remove `maxInflightBatches` and choose a byte limit if the 5 MiB default is unsuitable.

  Upgrade both packages together. `@s2-dev/resumable-stream` requires `@s2-dev/streamstore` `^0.36.0`. Its own `lingerDuration` option is unchanged.

### Patch Changes

- 2bdf3b8: Reject incomplete compressed reads and missing response bodies. Limit non-streaming responses to 8 MiB and error bodies to 1 MiB.

  Drain accepted producer submissions on close, respect batch backpressure, and release HTTP/2 requests promptly during shutdown and reconnects.

  Validate the 253-byte stream name limit, reject dot segments in stream names and access token IDs, and report invalid retention policies, encryption keys, and location responses as SDK errors.

- b9b7f90: Honor the connection timeout through TLS for compressed requests on Node.js. Appends can safely retry failed handshakes.

  Reject empty and dot-segment network policy IDs, prevent deriving handles from closed streams, and include the basin and stream in producer setup errors.

- 8d8ddf1: Recognize the `unprocessed` server error code (HTTP 503) as retryable with no side effects, allowing non-idempotent operations (including appends and append sessions under `appendRetryPolicy: "noSideEffects"`) to retry safely.

## 0.35.0

### Minor Changes

- c9f0041: **Breaking:**

  - Access `session.readable`, `session.acks()`, or `producer.readable` before submitting writes to receive every acknowledgment. Writers that only use tickets no longer buffer a second copy of each acknowledgment.
  - Canceling the reader now closes the session or producer and waits for accepted writes to finish instead of aborting immediately, and rejects if a drained write fails (including `producer.readable.cancel()`, which previously swallowed close errors). To stop immediately, abort the writable or the session's signal.

  Aborting with no pending work now closes cleanly.

- 92e7d75: Use `session.state()` or `producer.state()` to inspect status, pending bytes, pending and acknowledged counts, and the last acknowledged batch. Producers count records, including those in a partial batch.

  **Breaking:** Replace `lastAckedPosition()` and `failureCause()` with `state().lastAck` and `state().failure`. Custom append sessions must implement `state()`. Await `producer.submit()` before closing to ensure acceptance. Pending submissions that have reserved space but have yet to pass validation now reject on close.

  Producer tickets and `producer.readable` now return a `RecordAck` in place of `IndexedAppendAck`. Use `ack.seqNum` and `ack.batch` in place of `ack.seqNum()` and `ack.batchAppendAck()`. The record's index is `ack.seqNum - ack.batch.start.seqNum`. Upgrade `@s2-dev/resumable-stream` alongside the SDK.

- fa8ce07: Add `AppendSession.flush()` and support `flush({ signal })` on append sessions and producers. Canceling a wait leaves accepted appends running.

  **Breaking:** Custom `AppendSession` implementations must implement `flush()`. Direct `Producer.flush()` and `Producer.close()` now cover accepted records only. Await `writer.write()` before flushing or use `writer.close()` to drain queued writes.

- 165d34c: Open a producer with `await stream.producer(options)`. Producers now count partial batches toward `maxUnackedBytes` and admit waiting records in order. The default for producers and append sessions increases from 3 MiB to 5 MiB.

  **Breaking:** Rename `maxInflightBytes` to `maxUnackedBytes` on append sessions. Producers require room for at least two maximum-sized batches. For a 1 MiB limit, set `maxBatchBytes` to 512 KiB or less. Each producer needs its own append session. Invalid fencing tokens now fail when the batcher is created.

- 39637ba: Use `batchRecords(records, options)` to split an iterable into append batches, or `BatchAccumulator` to build one batch at a time. When a record would exceed both the batch size and the safe sequence number range, the batcher now emits the previous batch before reporting the error.

  **Breaking:** Replace `BatchTransform` with `Batcher`, `BatchTransformOptions` with `BatcherOptions`, `BatchOutput` with `AppendInput`, and `producer.batchTransform` with `producer.batcher`. For automatic batching and appending, use `await stream.producer(options)`.

  Upgrade the two packages together. `@s2-dev/resumable-stream` now uses `stream.producer()` and requires `@s2-dev/streamstore` 0.35.0 or later.

### Patch Changes

- 2a13b23: Give each pending HTTP/2 append a full timeout once it becomes the oldest batch awaiting acknowledgment. Slow response headers or earlier batches could cause unnecessary retries and duplicate writes.
- a99e10e: Pass `{ signal }` to `submit()` on an append session or producer to cancel a pending submission before acceptance. Pass `{ signal }` to `ticket.ack()` to stop waiting without interrupting the append. You can await the same ticket again.
- e691526: Report Bun's `ConnectionRefused` fetch error as `ConnectError` so a refused connection can be retried under `noSideEffects`.
- abef9e3: Release HTTP/2 append requests after 90 seconds without pending batches or when the server ends an idle response. The session stays open and sends the next batch on a fresh request.
- b7846f9: With `appendRetryPolicy: "noSideEffects"`, HTTP/2 append sessions now retry all pending batches after a retryable error such as `rate_limited` or `hot_server` confirms that none were appended. Previously, the session could fail when a later batch had no `matchSeqNum`.

## 0.34.0

### Minor Changes

- 241d36e: Use `S2.fromEnv()` to create a client from `S2_ACCESS_TOKEN` and optional endpoint settings.

  **Breaking:** Invalid client settings now throw `ValidationError` at construction. Set both endpoints together with the same scheme and no path. A trailing slash keeps `/v1`. Only a basin endpoint can start with `{basin}.`, and only direct endpoints receive the `s2-basin` header.

- 40df35c: Add `S2.close()` to abort active calls and sessions and release client connections. Requests after close fail with `ClientClosedError`. Each client now owns its HTTP/2 pool. Connections carry up to 50 sessions and close after 90 seconds idle.

  **Breaking:** The SDK copies inputs when you submit them and computes batch sizes from the records. Changing buffers or settings afterward no longer changes pending requests. The default HTTP/2 connection window now fits up to 50 stream windows. A smaller configured window limits how many sessions share a connection.

- 7fac092: Check append acknowledgements against the batch and the previous acknowledgement. Inconsistent positions fail the call or session with `ProtocolError` and leave the last valid acknowledgement intact.

  Fix requests in Next.js Edge routes and allow fetch read sessions to be cancelled in Next.js.

  **Breaking:** Record, position, and read timestamps now use integer milliseconds. Replace `new Date()` with `Date.now()` for these inputs and remove `.getTime()` from these outputs. Use a `Date` for token expiry and a `Date` or integer Unix seconds for metrics. Invalid numbers now raise `ValidationError` instead of being rounded or clamped. Omit read count and byte limits for an unbounded read.

- c7d9a9a: **Breaking:** declare Node.js 20 and Bun 1.4.0 as the oldest supported versions in `engines`. Installing on an older Node.js now warns, and fails when the package manager enforces engines (`engine-strict`). Bun does not check `engines`, so the SDK still installs on an older Bun, where `fetch` can resend a request after a dropped connection and store an append twice.
- 7c8c640: Introduce dedicated typed error classes extending `S2Error` (`ServerError`, `SeqNumMismatchError`, `FencingTokenMismatchError`, `ReadUnwrittenError`, `ValidationError`, `ConnectError`, `ConnectionLostError`, `TimeoutError`, `ProtocolError`, `ClientClosedError`, `SessionClosedError`, `AbortedError`, `IndefiniteAppendError`) along with public `isRetryable()`, `hasNoSideEffects()`, and `rootCause()` methods on `S2Error`, `knownCode()` and `hasErrorCode()` on `ServerError`, full server error-code classification, and diagnostic operation/basin/stream/attempt context in error messages.

  **Breaking:**

  - `S2Error` no longer carries `status`, `code`, `data`, or `origin`; only `ServerError` exposes `status`, `code`, and `serverMessage`.
  - `RangeNotSatisfiableError` has been renamed to `ReadUnwrittenError` (with required `tail`), and HTTP 416 responses without a valid `tail` now surface as a plain `ServerError`.
  - `AppendIndefiniteFailureError` has been renamed to `IndefiniteAppendError` and no longer copies `status` or `code` from `finalAttemptError`.
  - `SeqNumMismatchError.expectedSeqNum` has been renamed to `assignableSeqNum`, and `FencingTokenMismatchError.expectedFencingToken` has been renamed to `currentFencingToken`. Both leave `code` undefined and preserve the raw response body in `serverMessage`.
  - SDK-originated errors use typed classes (`ConnectError`, `ConnectionLostError`, `TimeoutError`, `ProtocolError`, `ValidationError`, `ClientClosedError`, `SessionClosedError`, `AbortedError`) instead of synthetic HTTP status codes or error codes.
  - `SessionClosedError` exposes `failure` (also set as `cause`), and `Producer.submit()` after failure now rejects with `SessionClosedError` wrapping the failure (use `err.rootCause()` to inspect the underlying error).
  - Final retry exhaustion preserves the last attempt's error directly with attempt context in `message` instead of replacing it with a synthetic "Max attempts exhausted" error.

- 9cca3ed: **Breaking:** Handle new server variants with `{ unknown: "original_tag" }` when reading metrics, retention policies, network settings, and token scopes. Update exhaustive checks to handle this case. Sending an unknown variant throws `ValidationError` before the request. New string values pass through unchanged.
- 4c913c0: **Breaking:** Deleting a missing basin, stream, or network policy and revoking a missing access token now succeed when the service reports that exact resource as missing. Other errors still propagate.

  All four `listAll` methods accept `startAfter`. Lists reject empty pages that claim more results. Iteration rejects a repeated or decreasing cursor before yielding the page. This also applies to the exported `paginate` helper.

  Management requests send `s2-attempt` on each try. Stream and basin reconfiguration accept `deleteOnEmpty.minAgeSecs: null` to restore the default.

  Use the exported `StreamReconfiguration` type for changes to a stream or a basin’s default stream configuration.

- d210f47: Add `S2Stream.readBatchSession()` and the `ReadBatchSession` interface for streaming whole non-empty `ReadBatch`es over both the `fetch` (SSE) and `s2s` (HTTP/2) transports.

  - Yields each server-delivered batch with its `records` and optional `tail`, skipping empty heartbeats while updating `nextReadPosition()`, `lastObservedTail()`, `isCaughtUp()`, and `caughtUp()`.
  - Shares the pull-driven retry, resume, drain handoff, abort/cancellation, and `count`/`bytes`/`untilTimestamp`/`waitSecs` stop-condition machinery with `ReadSession`.

- 9523041: Read through the current tail with `untilCaughtUp()`, then keep reading on the same session. Use `nextSeqNum()` and `isOpen()` to inspect progress. Reads can opt into `retryPolicy: "unbounded"`.

  **Breaking:** Read sessions send the first request on the first pull. Handle server errors during iteration. Specify at most one start position. Invalid batches fail with `ProtocolError` before any record is delivered.

- 65d54a2: Configure create-on-first-use `streamConfig` on the stream handle instead of individual operations, and defer encryption key length validation to the server:

  - Configure create-on-first-use `streamConfig` on the stream handle via `basin.stream(name, { streamConfig })` (`StreamOptions.streamConfig`) or `S2Stream.withStreamConfig(streamConfig)`. Applied only if a request auto-creates the stream; unset fields inherit the basin's default stream configuration, and the config is ignored if the stream already exists.
  - Send `s2-stream-config` as compact printable-ASCII JSON on `checkTail()`, unary `append()`/`read()`, `appendSession()`, `readSession()`, and `Producer` sessions (including retries and reconnects), omitting it when unset. `checkTail()` never sends `s2-encryption-key`.
  - Eagerly validate and deep-snapshot `streamConfig` at handle construction/configuration (rejecting invalid whole-second durations and unrecognized `retentionPolicy` variants, while passing open string enums through by wire name).
  - Defer non-empty encryption key length validation to the server in `EncryptionKey.from()`, rejecting only empty keys and invalid standard padded base64 since the required key length depends on the stream's cipher.

  **Breaking:**

  - Removed per-call `streamConfig` from `AppendInput` (and `AppendInput.create()` options), `ReadInput`, and `AppendSessionOptions`. Configure `streamConfig` on the stream handle instead via `basin.stream(name, { streamConfig })` or `stream.withStreamConfig(streamConfig)`.
  - Removed the 44-character upper-bound rejection in `EncryptionKey.from()`; key length validation is now left to the server.

- 43cf2b5: Apply `compression` to unary requests and sessions on Node.js and Bun. Allow HTTP/2 frames up to 2.5 MiB.

  **Breaking:** Unexpected encodings and malformed frames now fail with `ProtocolError` without retrying. Redirects and other HTTP errors use `ServerError`. Both extend `S2Error`.

### Patch Changes

- 7ff8ccf: - Surface classified `S2Error` responses (including `RangeNotSatisfiableError` on 416 with a valid `tail`, `SeqNumMismatchError`/`FencingTokenMismatchError` on 412 with a valid mismatch payload, and plain `S2Error` fallbacks otherwise) for HTTP/2 error responses with empty, multi-chunk, compressed, or stalled bodies on both read and append sessions.
  - Honor `retry-after-ms` (capped at 60 s) on retrying append sessions, retire pooled connections on `hot_server`, and reject invalid terminal frame statuses or non-200 `2xx` session handshakes as non-retryable protocol errors.
  - Track explicit `[DONE]` events on SSE read sessions and retry unexpected stream endings as connection-lost errors on both `s2s` and `fetch` transports when a live read session has no stop option (`count`, `bytes`, `until`, or `wait`) or when an SSE stream closes before `[DONE]`, across both `readSession` and `readBatchSession`.
- 7b2e34b: Preserve leading U+FEFF characters when reading strings over HTTP/2, including at record boundaries inside multipart payloads.
- 5ba7965: Track `ReadSession` resume position and observed tail per delivered record instead of eagerly advancing them when batches are buffered in the background. `nextReadPosition()` now always reflects the next undelivered record, and reconnects on both `fetch` and `s2s` transports resume strictly after the last delivered record without skipping or duplicating buffered data.
- 9e5df4b: Export `isCommandRecord`, `MIN_RECORD_BYTES`, and `MAX_FENCING_TOKEN_BYTES`. Allow `meteredBytes` to measure an append batch. Keep server error details out of debug logs and response excerpts out of JSON parse errors. Redact access tokens when printing or serializing the settings returned by `S2Environment.parse()`.
- f85c613: Send `s2-attempt` on appends, tail checks, and metrics requests. Append sessions restart the count after an acknowledgment.
- 707ef23: Retry HTTP/2 `RST_STREAM` and `GOAWAY` failures on S2S read and append sessions and classify unprocessed streams as side-effect-free:

  - Prevent `S2SReadSession` from silently ending as a clean EOF on peer `RST_STREAM` or premature stream close; surface retryable errors so `RetryReadSession` resumes from the last delivered position.
  - Classify `ERR_HTTP2_STREAM_ERROR`, `ERR_HTTP2_SESSION_ERROR`, and `ERR_HTTP2_GOAWAY_SESSION` as retryable SDK connection errors, with `hasNoSideEffects() === true` for `NGHTTP2_REFUSED_STREAM` and streams above a peer `GOAWAY` `lastStreamID`.

- def83b3: Enforce `requestTimeoutMillis` per attempt on all unary API calls (stream `append`, `read`, `checkTail`, and account/basin/stream/access-token/network-policy/location/metrics operations):

  - Bound each unary attempt with `requestTimeoutMillis` (default 5000ms) combined with any caller `AbortSignal`, cleaning up timers and abort listeners when the attempt settles.
  - Extend the per-attempt deadline by `waitSecs` on long-poll unary `read()` calls.
  - Report expired deadlines as retryable `S2Error` (`status: 408`, `code: "REQUEST_TIMEOUT"`, `origin: "sdk"`), which retries per the retry configuration and respects `appendRetryPolicy: "noSideEffects"` on appends.
  - Only retry non-idempotent creation calls (`accessTokens.issue()` and `networkPolicies.create()`) on errors guaranteed to have no side effects, so timed-out creations are not retried into duplicate-ID conflicts.

## 0.33.1

### Patch Changes

- 816c54b: Honor the `retry-after-ms` response header when retrying unary calls.
- d1c0276: Never follow HTTP redirects. A 3xx response now fails with an `S2Error` on every transport. Before, `fetch` followed it and forwarded headers such as `s2-encryption-key` to the redirect target, and an `s2s` read session ended as if it had finished.
- 780e279: `new S2()` now throws an `S2Error` if the access token is empty, ends with whitespace, or contains control characters such as a trailing newline. Before, the client was created and every request failed, and an invalid header value could echo the token in the error message.
- 2c694e7: Validate basin names (`BasinNameStr`) consistently across `S2Basin`, `basins.create`, `basins.getConfig`, `basins.delete`, `basins.ensure`, `basins.reconfigure`, `metrics.basin`, and `metrics.stream` before making any request.

## 0.33.0

### Minor Changes

- 2eaa828: Aborting `Producer.writable` now aborts the underlying `AppendSession` immediately, including while a write or batch submission is blocked on backpressure. Queued batches waiting for session capacity are rejected with `SESSION_CLOSED` instead of being appended once capacity frees up, and in-flight retries are cancelled rather than stalling teardown.

  Non-abort `Producer` failures (such as a `BatchTransform` error during `flush()`) also close the underlying session right away so capacity-parked batches reject without appending while already-accepted batches still settle.

  Aborting `AppendSession.writable` while a `write()` is blocked on capacity now aborts the session immediately instead of waiting for capacity to release.

  **Breaking:** aborting `Producer.writable` now matches `AppendSession.writable.abort()`:

  - In-flight batches already sent to the server are cancelled and their tickets reject with `ABORTED` (carrying the abort reason as `cause`) instead of draining to an ack.
  - `writer.abort(reason)` resolves once teardown completes instead of rejecting, so `ReadableStream.pipeTo(producer.writable)` preserves the upstream source error (note: per the Streams standard, `pipeTo` waits for an already in-flight `write()` before calling `abort`; pass an `AbortSignal` to `stream.appendSession()` to cancel mid-write under sustained backpressure).
  - `Producer.close()` after `writer.abort(reason)` rejects with an `S2Error` with code `ABORTED` (status 499, `cause: reason`) instead of rethrowing the raw reason or wrapping it as status 500.

### Patch Changes

- 4aa08b5: Fix transient DNS retry classification on Bun and protobuf decode error wrapping on unary fetch calls:

  - Classify `EAI_AGAIN` as a retryable, side-effect-free connection error so transient DNS resolver failures on Bun are retried instead of failing immediately with status 0.
  - Wrap protobuf decoding errors on HTTP 200 unary `read()` and `append()` responses in a non-retryable `S2Error` (with code `INVALID_RESPONSE` and the decode error as `cause`) instead of throwing raw protobuf-ts exceptions.

- 596676e: Fix session recovery, read delivery, and hand-built append input validation bugs:

  - Reset abandoned s2s HTTP/2 append streams during retry recovery so a stalled server on a failed attempt cannot hold a connection pool slot open and hang `S2Stream.close()`.
  - Validate hand-built `AppendInput` batches (batch size/count limits, record `timestamp` and `meteredBytes`, `fencingToken`, and `matchSeqNum`) in `S2Stream.append()` and `AppendSession.submit()` before queueing or encoding, rejecting invalid inputs with `S2Error` while leaving open sessions usable.
  - Drain already-buffered records in `ReadSession` before surfacing a terminal transport error (while still dropping buffered records immediately on abort), so reconnecting from `nextReadPosition()` after a failed read session does not skip records that were already fetched.
  - Reset the `ReadSession` retry budget on empty heartbeat batches so long-lived tail-following reads on quiet streams survive non-consecutive transient errors.

## 0.32.2

### Patch Changes

- 6ead3ad: Expose `privateDnsName` on `AwsPrivateNet`: the hostname to use as the account endpoint so that account requests also go over PrivateLink.

## 0.32.1

### Patch Changes

- acf260b: Expose `privateNet` on `LocationInfo`: the account's private networking details in a location, such as the AWS PrivateLink endpoint service name. It is absent until the account has a basin in the location.

## 0.32.0

### Minor Changes

- 9be5680: Add network policies (`s2.networkPolicies`, and `networkPolicy` when issuing access tokens) and the `token-activity` account metric set, which returns the new `record` metrics.

## 0.31.0

### Minor Changes

- 45b3f9c: Append sessions honour their `signal` on both transports. An abort fails the session with code `ABORTED`, without retrying: `appendSession()` rejects if the signal has already aborted, and otherwise appends that may have reached the server do. Before, an s2s session reconnected and kept acking appends.

  A failed append session gives its error only to appends that may have reached the server. Appends it never sent, and later `submit()` calls, reject with code `SESSION_CLOSED`, as after `close()`. That error's `cause` is the session's error, and its `hasNoSideEffects()` is true. Before, a batch never sent could be reported as `AppendIndefiniteFailureError`.

  A `Producer` record's `ack()` now shows whether it may have been sent: such a record settles with its batch's outcome, and any other rejects with `SESSION_CLOSED`. `Producer.submit()`, `flush()` and `close()` on a failed `Producer` still throw the session's error.

  Retries treat a batch as possibly applied only once it may have reached the server, so `appendRetryPolicy: "noSideEffects"` can now retry on fetch where it gave up.

  **Breaking:** after an append session fails, appends it never sent, later `submit()` calls and unsent `Producer` records reject with code `SESSION_CLOSED`, not the session's error. Get that from the error's `cause` or `failureCause()`, then open a new session.

  **Note:** on fetch, an already-aborted signal used to fail the first append's `ack()`. Now `appendSession()` rejects, as `readSession()` does.

  **Note:** when a `Producer` fails for a reason other than its session, such as `writable.abort()`, records already sent settle with their batch's outcome rather than rejecting at once. A custom `AppendSession` used with a `Producer` must settle every ticket it returns.

- 9b50fe3: **Breaking:** Drop Deno support. Deno is no longer detected as a distinct runtime, and its `node:http2` and `Request` workarounds have been removed.
- 8830ba8: `S2Stream.close()` ends the sessions opened from the handle and then settles, the same way on both transports. Read sessions end with an `S2Error` with code `ABORTED`, as when their `signal` aborts, and append sessions close as `AppendSession.close()` does. Previously, with a session open, `close()` never settled on s2s when the handle was the endpoint's last user, and otherwise resolved at once while its sessions kept running.

  **Breaking:** sessions no longer outlive the handle they were opened from. Finish reading and appending before closing the handle.

### Patch Changes

- 45b3f9c: s2s append sessions write batches in the order they were submitted. With compression on, a batch large enough to compress could be written after a smaller one submitted after it, which reordered records on the stream and failed the session.

  Append sessions send a batch as soon as it is submitted, rather than holding it until earlier batches are acked, so s2s pipelines appends. Under `appendRetryPolicy: "noSideEffects"`, a session can therefore give up more often when appends without `matchSeqNum` are pipelined: once a later batch may have reached the server, a failed earlier one is not retried.

  When an s2s append timed out while its HTTP/2 stream was still opening, the abandoned attempt could still write it once the stream opened, so the retry appended it twice, even under `appendRetryPolicy: "noSideEffects"` (#364).

  An append session whose transport fails an append by throwing now fails with that error, rather than hanging with no error.

  Batches submitted while others wait for capacity keep their order. Before, a small batch could be enqueued ahead of a larger one submitted before it. A batch larger than `maxInflightBytes` is sent once the session is empty, and fails, rather than waiting forever.

  A batch submitted just as `close()` is called no longer leaves its `ack()` pending forever.

- 88b49d9: `Producer.close()` now appends records written to `producer.writable` before it was called, and waits for their acks, as it does for records from `submit()`. Previously, records still queued in the writable were dropped while `close()` resolved successfully, including when closing through `await using` or `readable.cancel()`. `Producer.flush()` likewise now covers records written to the writable before it was called; previously it resolved without waiting for writes still queued in the stream.

  Records submitted after `close()` is called, and records written to the writable after a direct `close()` call, now fail with an `S2Error` "Producer is closed", or with the Producer's earlier error if it had already failed. Once a direct `close()` completes, the writable errors with that same error, so a pipe into it ends instead of waiting for its next record, and a later `writer.close()` rejects.

- 90ba29e: When the fetch transport fails to load its protobuf codec (used for bytes records and `as: "bytes"` reads), it now fails at once with "Failed to load the protobuf codec: …" and the import error as `cause`. Before, an import error worded like a failed fetch, such as Safari's "Load failed", was retried as a `NETWORK_ERROR`.
- 8830ba8: Read sessions honour their `signal` the same way on both transports: once it aborts, before `readSession()`, during setup or while waiting at the tail, the session ends with an `S2Error` with code `ABORTED` (status 499) and is not retried. Previously an s2s read session missed an abort that came before its HTTP/2 stream was set up, so a session following the tail waited forever, and a later abort ended it quietly (`done: true`). One-shot requests whose `signal` aborts before the response arrives now fail with this same error too, whatever reason `abort()` was given and including `AbortSignal.timeout()`. Before, they carried no code, or had status 0 when aborted with a reason.

  **Note:** on s2s, the default transport on Node, a `for await` loop over a read session now throws this error when the session's signal aborts, instead of ending. Catch `ABORTED` where you abort. Leaving the loop with `break` or `return` right after calling `abort()` still ends it quietly.

- e34e4f7: `AppendInput.create` rejects a record whose `meteredBytes` is not a non-negative integer, or whose `timestamp` is not a valid `Date` or a non-negative number of milliseconds up to `Number.MAX_SAFE_INTEGER`. Before, a hand-built record with a missing or `NaN` `meteredBytes` let an append session send only one batch at a time from then on, and an invalid timestamp was dropped on the fetch transport and threw a non-`S2Error` on s2s. A `null` timestamp still means no timestamp, now on s2s as well as fetch.

  `Producer.submit` rejects such a record on its own, rather than letting it fail the batch it would join. `BatchTransform` rejects it when it is written, rather than when its batch flushes, and sizes records by their `meteredBytes` instead of measuring each one again. An append session rejects a hand-built `AppendInput` whose `meteredBytes` is not a non-negative integer.

  s2s sessions build request paths without a double slash when the endpoint ends with `/`, such as `https://host/v1/`.

  Errors a fetch read session gets from the server have `origin: "server"` instead of `"sdk"`. Basin and stream management calls that fail with a plain-text body use that text as the error message, as account calls and appends already did, instead of the HTTP status text.

  Disposing a read session (`await using`, or `[Symbol.asyncDispose]()`) while a reader holds it ends the session, failing that reader's pending read with `ABORTED`. Before, it threw "ReadableStream is locked" and left the session open.

  `EncryptionKey.from` rejects a string key that is not standard, padded base64 with an `EncryptionKeyFormatError`, whose message does not include the key.

## 0.30.0

### Minor Changes

- e206abf: `accessTokens.listAll()` no longer accepts `includeDeleted`. Access tokens are never pending deletion, so the option had no effect, and it was being forwarded to the API as an undocumented `include_deleted` query parameter.

  **Breaking:** Remove `includeDeleted` from `ListAllAccessTokensInput`. Drop the option from any `accessTokens.listAll()` calls.

### Patch Changes

- f046126: Bound append retries by `requestTimeoutMillis` when a request stalls. Previously, after an ack timeout, the retry layer waited for the stalled request to settle before reconnecting, so `ticket.ack()` and `close()` could hang for minutes (or indefinitely) on a black-holed connection. Transport append sessions now cancel in-flight requests on close instead of waiting for them.
- a1949f1: Append sessions now fail with `AppendIndefiniteFailureError` when retries run out on a server error like `rate_limited` after an earlier attempt may have taken effect, as documented. Previously the "Max attempts exhausted" error dropped the server origin, so it was never wrapped.
- a8391af: Detect dead HTTP/2 connections in the s2s transport. Pooled connections with open streams are now pinged every 20s and destroyed if a ping goes unanswered for 10s, so sessions on a black-holed connection fail and reconnect instead of stalling until TCP gives up, and the pool stops reusing the dead connection.
- 25b01cb: `S2Stream.close()` no longer rejects when called while session transport creation is in flight and that creation fails. The error is still surfaced by the `readSession()` or `appendSession()` call that started it.
- 5e0ee53: `AppendRecord` factories now reject `NaN`, infinite, negative, or invalid-`Date` timestamps with a clear `S2Error`, instead of failing later during s2s serialization. Fractional millisecond timestamps are floored on the s2s transport, as they already were over fetch.

## 0.29.0

### Minor Changes

- 57b6941: Support the `estimated-billable-usage` account metric set and the `usd` metric unit.

## 0.28.0

### Minor Changes

- 570302c: Expose `storageClasses` and `defaultStorageClass` on location responses.

  **Breaking:** Remove the `StorageClass` type export and use `string` for storage-class names. Replace imports of `StorageClass` with `string`, and discover available values with `s2.locations.list()`. Omission and null reset behavior are unchanged.

### Patch Changes

- 4661d78: Preserve uncertainty across append retries. If an earlier attempt may have taken effect and the final attempt fails with an error that would otherwise report `hasNoSideEffects() === true`, unary appends and append sessions now fail with `AppendIndefiniteFailureError`, which exposes the final attempt's error as `finalAttemptError` (and `cause`) while reporting `hasNoSideEffects() === false` for the whole append.

## 0.27.0

### Minor Changes

- c330568: Add `streamConfig` to `AppendInput`, `ReadInput`, and `AppendSessionOptions`. It is sent as the `s2-stream-config` header and applied, over the basin's default stream configuration, only when the append or read auto-creates the stream; it is ignored if the stream already exists. Sessions resend it on every connect.

### Patch Changes

- 5a05d56: Validate stream names (1-512 bytes) and access token IDs (1-96 bytes) client-side in `streams.create`, `streams.ensure`, `basin.stream()` and `accessTokens.issue`, rejecting NUL bytes with an `S2Error` before any request is sent. Documents that stream names, access token IDs, and the `prefix` / `startAfter` list filters must not contain NUL bytes.

## 0.26.1

### Patch Changes

- 1f40121: Act on s2s reconnect advice once per minute, keep terminal `server_draining` reconnects outside the ordinary retry budget, and drop draining connections from the pool. Read sessions now anchor a timestamp or tail-relative start to the tail of an empty batch, so a reconnect resumes from the caught-up position instead of re-evaluating the original start against a newer tail.
- c9d10b9: Forward `clamp` on s2s read sessions. The HTTP/2 transport built its read query by hand and dropped the flag, so `readSession({ start: { clamp: true } })` returned 416 for a start beyond the tail under s2s while clamping under fetch.

## 0.26.0

### Minor Changes

- 1e5a6f5: Add a durable, non-terminal `Producer.flush()` boundary.

### Patch Changes

- 76ecd32: Defer loading the protobuf codec until a binary stream operation uses it.

## 0.25.1

### Patch Changes

- 7f39883: Prevent S2S read cancellation from enqueuing into a closed stream controller when HTTP/2 closes with a partial frame.
- 62f8761: Retry appends on undici connect timeouts (`UND_ERR_CONNECT_TIMEOUT`) under the `noSideEffects` retry policy. A connect timeout occurs before the TCP handshake completes, so no request bytes are sent and no mutation can occur — it is now classified as having no side effects, matching `ECONNREFUSED`.

## 0.25.0

### Minor Changes

- 5fb540d: Add `isCaughtUp()` and `caughtUp()` on read sessions to signal when reads reach the tail.

### Patch Changes

- 5fb540d: Extract caught-up tracking into a reusable transport-neutral component.
- ef1f949: - Test suite: allow correctness test reads to outlive prolonged append outages and cleanly cancelling concurrent work on failure
  - Normalize undici network failures so interrupted requests and response streams participate in SDK retry handling
- 5fb540d: Update s2-specs and regenerate the generated types.

## 0.24.3

### Patch Changes

- 46abdc9: Re-enable the HTTP/2 (s2s) transport on Bun >= 1.3.11, where Bun's `node:http2` connection-level flow control is fixed (oven-sh/bun#26917). Older Bun versions keep the fetch transport fallback.
- 5cba2c2: Enable the HTTP/2 (s2s) transport on Deno >= 2.7.5. Buffers response body chunks until headers arrive, working around Deno's `node:http2` emitting `data` before `response`; older Deno versions keep the fetch transport fallback.
- 51e38a7: Pool HTTP/2 connections in the s2s transport: all streams targeting the same endpoint now share one connection, opened lazily on the first request, instead of one connection per `S2Stream` handle. Each connection carries up to 100 concurrent requests; beyond that, additional connections are opened. Connections are closed when the last stream handle using the endpoint is closed.

## 0.24.2

### Patch Changes

- 2149094: Change the default account endpoint from `aws.s2.dev` to `a.s2.dev`. The previous endpoint continues to work, so existing configurations are unaffected.
- 825cb7d: Fix `streams.create()` to return `StreamInfo` (with `name`, `createdAt`, `deletedAt`) and normalize date fields to `Date` objects, matching `list()` and `ensure()`. It was previously typed as `{ config }` and left dates as raw strings.
- 7cf9eb0: Make append-session bookkeeping O(1) per ack instead of O(queue depth): replace array `shift()` with an amortized O(1) FIFO queue (inflight batches, capacity waiters, pending acks), and drain new submissions from a dedicated queue instead of rescanning the full inflight queue every pump cycle.
- 19a3e23: Fix read-session cancellation being silently dropped: `RetryReadSession.cancel` called `cancel()` on the inner transport stream, which is always locked by the retry pump's reader, so it rejected with `ERR_INVALID_STATE` (swallowed) and the underlying HTTP/2 stream stayed open. A live tail kept receiving server heartbeats indefinitely, which made a subsequent `S2Stream.close()` hang forever in the graceful HTTP/2 session close. Cancellation now goes through the pump's reader, so the transport stream and its HTTP/2 stream are torn down and `close()` completes.
- 8287128: Report a clear protocol error when the S2S transport receives a compressed frame for an algorithm that was never negotiated, instead of the misleading "zlib module has not been loaded".

## 0.24.1

### Patch Changes

- c543af5: fix: abort during an in-flight append no longer corrupts capacity accounting (#203)
- df2daab: - Treat browser TypeError("network error") as retryable SDK network error.
  - Make fetch read-session cleanup tolerate reader.cancel() failures instead of leaking raw errors.
  - Defensively retry if a transport read stream throws directly.
  - Increase fetch SSE inactivity watchdog from 20s to 25s.
  - Remove misleading stale-timeout debug log & add some additional context to other logs
  - Add regression tests and patch changeset.
- 1adac12: fix: metrics `basin()`/`stream()` no longer send path params in the query string (#235)

  Both methods spread `...args` into the request `query`, so `basin` (and `stream`) were
  serialized into the URL query string in addition to the path. They now pass `path` and
  `query` explicitly — only `{ basin }` / `{ basin, stream }` in the path and only
  `set/start/end/interval` in the query — matching the OpenAPI spec and the Go and Python SDKs.

- 0acd383: fix: `S2Stream.read()` no longer ignores the `count`/`bytes` budget when filtering command records (#231)

  When called with `ignoreCommandRecords: true`, the unary `read()` previously looped and
  re-issued a full read request (with the original `count`/`bytes`) for every command-only
  batch, amplifying a single `count: 1` request into many requests. It now performs exactly
  one request and filters command records out of that single batch client-side, matching the
  Rust, Go, and Python SDKs.

  The returned batch may be empty when every record in it was a command record. Use
  `readSession()` to transparently keep reading until data records are found — the streaming
  session already tracks the remaining budget correctly across reconnects.

## 0.24.0

### Minor Changes

- 5c0ed79: - refactor!: BasinScope now Location, and is free string instead of enum

  - feat: adds `location` related RPCs

  Breaking changes:

  - CreateBasinInput.scope replaced by location
  - EnsureBasinInput.scope replaced by location
  - BasinInfo.scope replaced by location
  - root export BasinScope removed and replaced by LocationName
  - generated API.BasinScope no longer exists because the spec no longer has it

## 0.23.0

### Minor Changes

- cdc822c: - Add stream encryption support to `@s2-dev/streamstore`, including
  `EncryptionKey`, `EncryptionAlgorithm`, and `EncryptionKeyInput`,
  per-stream encryption keys via `basin.stream({ encryptionKey })` and
  - `stream.withEncryptionKey()`, and basin-level `streamCipher`
    configuration.

### Patch Changes

- e17c444: Treat truncated fetch SSE reads as retryable errors instead of silently ending the read session.

## 0.22.10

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

## 0.22.9

### Patch Changes

- af0ea65: bugfix: BatchTransform.flush() error propagation

## 0.22.8

### Patch Changes

- bd3390f: Add Deno support (for fetch transports)

## 0.22.7

### Patch Changes

- 843b6e4: Changes error message for 416 (#158)

## 0.22.6

### Patch Changes

- 9f28893: - Improves decision tree for when to retry failed appends under `noSideEffects` policy
  - Fixes a bug regarding duplicated acks after append session recovery
- 12f0903: Bug fixes:

  - Fix `Producer.close()` to be idempotent, preventing TypeError on concurrent calls (#90)
  - Freeze and unexport `Redacted` prototype to prevent secret leakage (#91)
  - Re-check closed state after async transport creation in `readSession`/`appendSession` (#96)
  - Check all pipelined entries for idempotency under `noSideEffects` retry policy (#135)
  - Fix `BatchTransform` cancel hook, 0ms linger, controller init, and safe async flush (#136)
  - Use `AppendInput.create` in `SerializingAppendSession.write` for correct `meteredBytes` (#137)
  - Await pending ack handlers before exiting `Producer.runPump` (#138)
  - Prevent transport leak by caching creation promise in `S2Stream.getTransport` (#140)
  - Use exact matching in `isConnectionError` to prevent false positives (#141)
  - Clean up goaway and abort listeners in `S2SReadSession` to prevent memory leaks (#142)
  - Validate numeric inputs in `AppendRecord.trim` and `AppendInput.create` (#143)
  - Fix `EventStream` falsy value drops, missing return after done, and no-colon SSE parsing (#144)
  - Count connection failures toward `maxAttempts` in `RetryAppendSession` (#150)
  - Recompute `meteredBytes` after injecting dedupe headers (#151)
  - Add type guard before `in` operator to handle non-object error responses (#154)

## 0.22.5

### Patch Changes

- d9a5707: bug fixes for #115, #114, #117, #116, #119, #118, #120

## 0.22.4

### Patch Changes

- 013dd0a: fix: exclude bun from http2 autodetection

## 0.22.3

### Patch Changes

- fd5d960: fix: ignore command records

## 0.22.2

### Patch Changes

- 792b99a: - Promote connectionTimeoutMillis and requestTimeoutMillis to top-level client options
  - Deprecate timeout settings under retry config (backwards-compatible)
  - Reduce default connection timeout from 5s to 3s
  - Change basins.listAll() and streams.listAll() to accept includeDeleted in options object instead of as first positional argument
  - Rename delay config options to clarify they apply to base delay

## 0.22.1

### Patch Changes

- 0105c3a: Bugfixes

## 0.22.0

### Minor Changes

- 1c13db6: Minor fix to handle 416 explicitly in s2s read session

## 0.21.0

### Minor Changes

- 0d76a27: Adds a higher level Producer API which provides a per-record submit and ack interface (while using a configurable batcher over an append session)
  - API standardization around append session, in particular by introducing a BatchSubmitTicket type
    - `submit(batch)` returns `Promise<BatchSubmitTicket>`
      - this promise resolves only once a batch has been enqueued for submission in the session, and thus has received a deterministic ordering
      - users can separately await the Promise<AppendAck> returned by `BatchSubmitTicket.ack()` to block on durability
  - Switches to use of protobuf content-type for unary data plane requests when appending or reading binary records
    - base64 is still used for SSE read sessions
  - Allows explicit closing of an S2Stream, triggering cleanup of shared transport
  - Introduces a consolidated, documented SDK type layer including `AppendRecord` factories and `AppendInput.create(...)` validation
  - Improves transport/mapping internals: dedicated case-conversion utilities, centralized mappers, and protobuf support for bytes paths
  - Expanded docs/examples and test coverage (including retry/session and correctness-focused tests)

### Upgrade Notes

- Public types are now SDK-native (camelCase + Date): many previously re-exported generated (wire) types are replaced by new SDK types in `packages/streamstore/src/types.ts`
- Wire-format types moved behind API: instead of importing lots of snake_case types directly, use `import type { API } from "@s2-dev/streamstore"`
- Client endpoint config changed: use `S2ClientOptions.endpoints` / `S2Endpoints` (and `S2Environment.parse()` was added for env var config)
- Retry config renamed/changed: `retryBackoffDurationMillis` is removed; replaced with `minDelayMillis`/`maxDelayMillis` (exponential backoff) and new `connectionTimeoutMillis` (S2S transport only)
- Stream append API changed:
  - `S2Stream.append(records, { match_seq_num, fencing_token })` → `S2Stream.append(input: AppendInput)` with camelCase fields
  - New validation helpers/constants: `AppendRecord.string/bytes(...)`, `AppendInput.create(...)`
  - String headers are no longer `Record<string,string>`; use tuple arrays (`ReadonlyArray<[string,string]>`)
- Append session API changed:
  - `AppendSession.submit(...)` no longer returns `AppendAck` directly; it returns a `BatchSubmitTicket` and you await `ticket.ack()` to get the durable `AppendAck`
  - `AppendSession.writable` now accepts `AppendInput` (not `AppendArgs`)
- Metrics API timestamps changed: start/end inputs accept Date or milliseconds; timeseries points in responses are now `[Date, number]` (not epoch seconds)
- BatchTransform renamed/reshaped: `BatchTransformArgs` → `BatchTransformOptions`, `fencing_token`/`match_seq_num` → camelCase, and the transform output is now an `AppendInput` (not `{ records, ... }`)

## 0.20.0

### Minor Changes

- 49e851c: Fix error messages to contain more info

## 0.19.5

### Patch Changes

- 40ec9ce: Fix liveness timer issue for fetch-transport read session

## 0.19.4

### Patch Changes

- 12aca9c: Revert fix for fetch read session timeouts

## 0.19.3

### Patch Changes

- 7ccd6ce: Fix timeout logic for resumable read sessions with fetch transport

## 0.19.2

### Patch Changes

- dc6919c: Fixes bug around base64 encoding of binary append records when batches include mixed string/byte records

## 0.19.1

### Patch Changes

- 9ea91b5: Use static node:http2 import, and ignore from bundlers

## 0.19.0

### Minor Changes

- f79de6a: Gate node http/2 package for web bundling
