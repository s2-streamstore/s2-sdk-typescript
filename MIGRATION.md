# Migrating `@s2-dev/streamstore`

This guide covers upgrading from 0.25 or later to the latest release. See the [changelog](packages/streamstore/CHANGELOG.md) for every change.

Requires Node.js 20+ or Bun 1.4+. Deno is no longer supported.

## Behavior changes

| Change | What to do |
|---|---|
| Endpoints can't include a path. `new S2()` throws for `https://host/v1`. | Pass the origin only. The SDK adds `/v1`. |
| Each `S2` client owns its connections. | Share one client instead of creating one per request. Call `s2.close()` when finished. |
| `readSession()` sends its first request on the first read. | Handle errors around the loop, not only around `await readSession()`. |
| Aborting a read's `signal` makes its loop throw `AbortedError`. | Catch it where you abort. |
| `stream.close()` ends sessions opened from that handle. | Finish reading and appending first. |
| Canceling an ack reader drains accepted writes instead of aborting. | Abort the writable or the signal to stop at once. |
| Deleting a missing resource succeeds. | Don't rely on a not-found error. |
| Invalid inputs throw `ValidationError` before any request, instead of being rounded or clamped. | Omit `count` and `bytes` for an unbounded read. `count: 0` throws. |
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
- Access `readable` or `acks()` before writing if you need every acknowledgement.

## Reading

Errors such as a missing stream surface from the loop, and so does aborting the `signal`:

```ts
const session = await stream.readSession({ start: { from: { seqNum: 0 } } }, { signal });
try {
	for await (const record of session) {
		// ...
	}
} catch (error) {
	if (!(error instanceof AbortedError)) throw error;
}
```

To read up to the current tail and stop, iterate `session.untilCaughtUp()` instead of breaking on `isCaughtUp()`.

## Timestamps

Record, position and read timestamps are integer milliseconds, not `Date`.

```ts
AppendRecord.string({ body: "hello", timestamp: Date.now() });

for await (const record of session) {
	console.log(new Date(record.timestamp).toISOString());
}
```

This applies to values you read too: `record.timestamp`, and the `timestamp` of a tail or an acknowledged position. Remove `.getTime()` and wrap in `new Date()` where you need a `Date`.

TypeScript reports each of these. In plain JavaScript, passing a `Date` throws `ValidationError`.

`createdAt` and `deletedAt` on basins and streams, and `expiresAt` on tokens, are still `Date`.

Token expiry takes a `Date`. Metrics ranges take a `Date` or integer Unix seconds.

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

`S2Error` no longer has `origin`. An error that didn't come from the server is any `S2Error` that isn't a `ServerError`.

`SeqNumMismatchError` and `FencingTokenMismatchError` have no `code`. Match on the class.

```ts
// Before
if (error.code === "ABORTED") return "aborted";
if (error.origin === "sdk") return "client";
if (error.status === 404) return "not-found";

// After
if (error instanceof AbortedError) return "aborted";
if (!(error instanceof ServerError)) return "client";
if (error.status === 404) return "not-found";
```

Use `isRetryable()`, `hasNoSideEffects()` and `rootCause()` on any `S2Error`.

## Duplicate appends

The default `appendRetryPolicy: "all"` can append a batch twice if a request fails after the server applied it. Set `matchSeqNum`, or use `"noSideEffects"`, if duplicates would be harmful.
