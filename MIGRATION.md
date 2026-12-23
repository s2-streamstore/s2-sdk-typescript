# Migrating `@s2-dev/streamstore`

This guide covers upgrading from 0.25 or later to the latest release. See the [changelog](packages/streamstore/CHANGELOG.md) for every change.

Requires Node.js 20+ or Bun 1.4+. Deno is no longer supported.

## Changes TypeScript won't catch

| Change | What to do |
|---|---|
| Endpoints can't include a path. `new S2()` throws for `https://host/v1`. | Pass the origin only. The SDK adds `/v1`. |
| Each `S2` client owns its connections. | Share one client instead of creating one per request. Call `s2.close()` when finished. |
| `readSession()` sends its first request on the first read. | Handle errors around the loop, not only around `await readSession()`. |
| Aborting a read's `signal` makes its loop throw `AbortedError`. | Catch it where you abort. |
| `stream.close()` ends sessions opened from that handle. | Finish reading and appending first. |
| Canceling an ack reader drains accepted writes instead of aborting. | Abort the writable or the signal to stop at once. |
| Deleting a missing resource succeeds. | Don't rely on a not-found error. |

## Renames and removals

| Before | After |
|---|---|
| `new Producer(new BatchTransform(options), session)` | `await stream.producer(options)` |
| `BatchTransform`, `BatchTransformOptions` | `Batcher`, `BatcherOptions` |
| `lingerDurationMillis` | `lingerMillis` |
| `maxInflightBytes` | `maxUnackedBytes` |
| `maxInflightBatches` | Removed. Use `maxUnackedBytes`. |
| `lastAckedPosition()`, `failureCause()` | `state().lastAck`, `state().failure` |
| Producer `ack.seqNum()`, `ack.batchAppendAck()` | `ack.seqNum`, `ack.batch` |
| Per-call `streamConfig` | `basin.stream(name, { streamConfig })` |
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
- `maxUnackedBytes` must be at least 1 MiB and twice `maxBatchBytes`.
- Await `submit()` or `writer.write()` before `flush()` or `close()`. Use `writer.close()` to drain queued writes.
- Access `readable` or `acks()` before writing if you need every acknowledgement.

## Timestamps

Record, position and read timestamps are integer milliseconds, not `Date`.

```ts
AppendRecord.string({ body: "hello", timestamp: Date.now() });
```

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

Use `isRetryable()`, `hasNoSideEffects()` and `rootCause()` on any `S2Error`.

## Duplicate appends

The default `appendRetryPolicy: "all"` can append a batch twice if a request fails after the server applied it. Set `matchSeqNum`, or use `"noSideEffects"`, if duplicates would be harmful.
