# Migrating `@s2-dev/streamstore`

This guide covers upgrading from 0.25 or later to the latest release. See the [changelog](packages/streamstore/CHANGELOG.md) for every change.

Requires Node.js 20+ or Bun 1.4+. Deno is no longer supported.

## Behavior changes

| Change | What to do |
|---|---|
| Custom `endpoints` must set both `account` and `basin` with the same scheme and no path. `new S2()` throws for `https://host/v1`. | Pass both origins only, or use `S2Endpoints.single("http://localhost:8080")` for a single-host server such as S2 Lite. The SDK adds `/v1`. |
| `new S2()` validates `accessToken` (must be non-empty, valid in an HTTP header, with no trailing whitespace). | Trim tokens and pass a non-empty placeholder for unauthenticated servers such as S2 Lite. |
| Each `S2` client owns its connections, including HTTP/2 pools used by sessions and HTTPS unary calls on Node.js and Bun. | Share one client instead of creating one per request. Call `s2.close()` (or use `using`) when finished. |
| `readSession()` sends its first request on the first read. | Handle errors around the loop, not only around `await readSession()`, and don't treat `await readSession()` resolving as connected. |
| Aborting a read's `signal` makes its loop throw `AbortedError`. | Catch it where you abort. |
| `stream.close()` ends sessions opened from that handle. | Finish reading and appending first. |
| Canceling an ack reader drains accepted writes instead of aborting. | Abort the writable or the signal to stop at once. |
| Deleting a missing resource succeeds. | Don't rely on a not-found error. |
| Invalid inputs throw `ValidationError` before any request, instead of being rounded or clamped. | Pass whole numbers in range (`count: 2.7` and `waitSecs: -1` used to be accepted) and valid basin and stream names. For an unbounded read session, omit `count` and `bytes`. |
| Retention policies, metrics, network settings and token scopes can be `{ unknown: "tag" }`. | Add a case for it to exhaustive checks. |

## Renames and removals

| Before | After |
|---|---|
| `new Producer(new BatchTransform(options), session)` | `await stream.producer(options)` |
| `BatchTransform`, `BatchTransformOptions` | `Batcher`, `BatcherOptions` |
| `lingerDurationMillis` | `lingerMillis` |
| `maxInflightBytes` | `maxUnackedBytes` |
| `maxInflightBatches` | Removed. Use `maxUnackedBytes`. |
| `lastAckedPosition()`, `failureCause()` | `state().lastAck`, `state().failure` |
| `IndexedAppendAck` | `RecordAck` |
| Producer `ack.seqNum()`, `ack.batchAppendAck()` | `ack.seqNum`, `ack.batch` |
| Per-call `streamConfig` | `basin.stream(name, { streamConfig })` or `stream.withStreamConfig(streamConfig)` |
| `StorageClass` type | `string` |
| `includeDeleted` on `accessTokens.listAll()` | Removed |
| `Client` type export and `.client` on `S2AccessTokens`, `S2Metrics`, `S2NetworkPolicies` | Removed (internal implementation detail). Stub `globalThis.fetch` in tests instead of calling `.client.setConfig({ fetch })`. |
| Direct `new S2AccessTokens()`, `new S2Basins()`, `new S2Locations()`, `new S2Metrics()`, `new S2NetworkPolicies()`, `new S2Streams()`, `new S2Stream()` | Private constructors. Obtain instances from `S2` and `S2Basin`. |

## Producers

```ts
// Before
const session = await stream.appendSession({ maxInflightBytes: 4 * 1024 * 1024 });
const producer = new Producer(
	new BatchTransform({ lingerDurationMillis: 20 }),
	session,
);

// After
const producer = await stream.producer({
	lingerMillis: 20,
	maxUnackedBytes: 4 * 1024 * 1024,
});
```

- The producer owns its append session, so closing the producer is enough.
- `Producer` is exported as a type only. Use `import type { Producer }`.
- `maxUnackedBytes` must be at least 1 MiB and twice `maxBatchBytes`. For a 1 MiB limit, set `maxBatchBytes` to 512 KiB or less.
- Await `submit()` or `writer.write()` before `flush()` or `close()`. Use `writer.close()` to drain queued writes.
- Access `readable` or `acks()` before writing if you need every acknowledgement. Writers that only use tickets no longer need to drain `readable` to avoid buffering.

## Reading

Errors such as a missing stream surface from the loop, and so does aborting the `signal`. If the signal has already aborted, `readSession()` itself throws, so keep both in the `try`:

```ts
try {
	const session = await stream.readSession({ start: { from: { seqNum: 0 } } }, { signal });
	for await (const record of session) {
		// ...
	}
} catch (error) {
	if (!(error instanceof AbortedError)) throw error;
}
```

Because `readSession()` does not send a request until iteration starts, `await readSession()` resolving no longer means the server accepted the read. Wait until the loop delivers a record (or observe `session.caughtUp()` while iterating, handling rejection) before clearing reconnect or error state.

To read up to the current tail, iterate `session.untilCaughtUp()` instead of breaking on `isCaughtUp()`, which can wait forever on an empty stream. Unlike `break`, it leaves the session open, so cancel it when you're done:

```ts
for await (const record of session.untilCaughtUp()) {
	// ...
}
await session.cancel();
```

## Timestamps

Record, position and read timestamps are integer milliseconds, not `Date`.

```ts
AppendRecord.string({ body: "hello", timestamp: Date.now() });

for await (const record of session) {
	console.log(new Date(record.timestamp).toISOString());
}
```

This applies to values you read too: `record.timestamp`, and the `timestamp` of a tail or an acknowledged position. Remove `.getTime()` and wrap in `new Date()` where you need a `Date`.

TypeScript reports `.getTime()` calls, comparisons with a `Date` and `Date` inputs. It doesn't report `JSON.stringify(record)`, `String(record.timestamp)` or template literals, which now produce milliseconds instead of a date string. In plain JavaScript, passing a `Date` throws `ValidationError`.

`createdAt` and `deletedAt` on basins and streams, and `expiresAt` on tokens, are still `Date`.

Token expiry takes a `Date`. Metrics ranges take a `Date` or integer Unix seconds. Numbers used to be milliseconds; TypeScript doesn't report these, but they now throw `ValidationError`.

## Errors

Check error classes instead of synthetic codes. Only `ServerError` and its subclasses have `status`, `code` and `serverMessage`.

| Before | After |
|---|---|
| `RangeNotSatisfiableError` | `ReadUnwrittenError` |
| `AppendIndefiniteFailureError` | `IndefiniteAppendError` |
| `SeqNumMismatchError.expectedSeqNum` | `assignableSeqNum` |
| `FencingTokenMismatchError.expectedFencingToken` | `currentFencingToken` |
| Code `ABORTED` | `AbortedError` |
| Code `SESSION_CLOSED` | `SessionClosedError` (see `failure`) |
| Code `REQUEST_TIMEOUT` | `TimeoutError` |

`S2Error` no longer has `origin`. `SessionClosedError` and `IndefiniteAppendError` can wrap a `ServerError`, so check the class of `rootCause()` to tell whether the server caused the failure.

`SeqNumMismatchError` and `FencingTokenMismatchError` have no `code`. Match on the class.

```ts
// Before
if (error.code === "ABORTED") return "aborted";
if (error.origin === "sdk") return "client";
if (error.status === 404) return "not-found";

// After
if (!(error instanceof S2Error)) throw error;
const root = error.rootCause();
if (root instanceof AbortedError) return "aborted";
if (!(root instanceof ServerError)) return "client";
if (root.status === 404) return "not-found";
```

Use `isRetryable()`, `hasNoSideEffects()` and `rootCause()` on any `S2Error`. To decide whether to retry, call the first two on the error you caught, not on its root cause. On `ServerError`, you can match recognized server codes with `hasErrorCode("stream_not_found")`.

In tests and mocks, `new S2Error()` now takes `(message, options?)` instead of an options object; use `new ServerError({ status, message, code })` for server errors. Exhausted retries report the last attempt's error (wrapped in `IndefiniteAppendError` when an earlier append attempt may have succeeded and the final one had no side effects), with `after N attempts` in `message`, instead of a `"Max attempts (N) exhausted"` error.

## Duplicate appends

The default `appendRetryPolicy: "all"` can append a batch twice if a request fails after the server applied it. Set `matchSeqNum`, or use `"noSideEffects"`, if duplicates would be harmful.
