# Migrating to the spec-conformant SDK

This release makes `@s2-dev/streamstore` follow the shared [S2 SDK specification](https://github.com/s2-streamstore/s2-specs/blob/main/sdk/spec.md), so that it behaves like the Python, Go and Rust SDKs. Many of the changes are breaking. Most show up as TypeScript errors when you upgrade; the ones that do not are listed first.

## Changes the compiler will not catch

- **Unary calls time out.** Each attempt fails with `TimeoutError` after `requestTimeoutMillis` (5 s by default) and is retried. Before, a unary call could wait forever.
- **Numbers are rejected, not rounded.** A fraction, a negative value, `NaN`, or an integer above `Number.MAX_SAFE_INTEGER` fails with `ValidationError` before any request. Read `count` and `bytes` must be at least 1.
- **Deletes succeed when the resource is gone.** `basins.delete()`, `streams.delete()`, `accessTokens.revoke()` and `networkPolicies.delete()` resolve instead of failing with a `404`.
- **`accessTokens.issue()` and `networkPolicies.create()` are not retried** after an error that may have taken effect, such as a `500` or a lost connection.
- **The last error is the one you get.** When retries run out, the call fails with the last attempt's own error. There is no "Max attempts exhausted" error.
- **Error messages have a prefix**, such as `checkTail (basin "my-basin", stream "my-stream") failed after 3 attempts: try again`. Do not match on `error.message`.
- **Read sessions send nothing until you read.** `readSession()` resolves without a request, so an error such as a missing stream surfaces from the first read, not from `readSession()`.
- **A read session with no stop condition never ends on its own.** If the response ends, the session retries.
- **Append sessions send nothing until the first `submit()`.** An invalid batch is rejected by `submit()` and the session stays open.
- **Inputs are copied.** Changing a record, a `Uint8Array` or an options object after passing it to the SDK has no effect.
- **Endpoints are strict.** `account` and `basin` must be given together, and an endpoint with a path, query string or user info fails when the client is constructed.

## Errors

`S2Error` is now only a base class. It has no `status`, `code` or `origin`. Tell errors apart with `instanceof`.

| Before | After |
|---|---|
| `error.status`, `error.code` on `S2Error` | `ServerError` has `status` and `code` |
| `error.code === "ABORTED"` | `error instanceof AbortedError` |
| `error.code === "SESSION_CLOSED"` | `error instanceof SessionClosedError`; `error.failure` is the cause |
| `RangeNotSatisfiableError` | `ReadUnwrittenError`, with `tail` |
| `AppendIndefiniteFailureError` | `IndefiniteAppendError`, with `finalAttemptError` |
| `FencingTokenMismatchError.expectedFencingToken` | `currentFencingToken` |
| `SeqNumMismatchError.expectedSeqNum` | `assignableSeqNum` |

Other classes: `ValidationError`, `ConnectError`, `ConnectionLostError`, `TimeoutError`, `ProtocolError`, `ClientClosedError`.

```ts
// Before
try {
	await basin.streams.create({ stream: "my-stream" });
} catch (error) {
	if (!(error instanceof S2Error && error.status === 409)) throw error;
}

// After
try {
	await basin.streams.create({ stream: "my-stream" });
} catch (error) {
	if (!(error instanceof ServerError && error.status === 409)) throw error;
}
```

Every error has `isRetryable()`, `hasNoSideEffects()` and `rootCause()`. Use `hasNoSideEffects()` to decide whether an append is safe to send again.

## Timestamps

Record and position timestamps are numbers of milliseconds since the Unix epoch, not `Date`.

```ts
// Before
const when: Date = record.timestamp;
AppendRecord.string({ body: "x", timestamp: new Date() });

// After
const when = new Date(record.timestamp);
AppendRecord.string({ body: "x", timestamp: Date.now() });
```

The same applies to `start.from.timestamp`, `stop.untilTimestamp`, and `timestamp` in an `AppendAck` or a tail.

Metrics `start` and `end` go the other way: they take a `Date` only. Access token `expiresAt` takes a `Date` or an RFC 3339 string. Neither accepts a number.

## Producer

A producer owns its append session. Create one from the stream.

```ts
// Before
const producer = new Producer(
	new BatchTransform({ lingerDurationMillis: 25 }),
	await stream.appendSession({ maxInflightBytes: 4 * 1024 * 1024 }),
);
const ticket = await producer.submit(record);
const ack = await ticket.ack();
console.log(ack.seqNum());

// After
const producer = await stream.producer({
	lingerDurationMillis: 25,
	maxUnackedBytes: 4 * 1024 * 1024,
});
const ticket = await producer.submit(record);
const ack = await ticket.ack();
console.log(ack.seqNum);
```

- `maxUnackedBytes` must be at least twice `maxBatchBytes`.
- `producer.appendSession` and `producer.pump` are gone.
- `producer.flush()` waits for everything submitted so far.

## Append sessions

| Before | After |
|---|---|
| `maxInflightBytes` | `maxUnackedBytes` |
| `maxInflightBatches` | removed |
| `session.lastAckedPosition()` | `session.state().lastAck` |
| `session.failureCause()` | `session.state().failure` |

`session.state()` returns one snapshot with `status` (`"open"`, `"closing"`, `"closed"` or `"failed"`), `failure` (set when `status` is `"failed"`), `unackedBytes`, `unackedBatches`, `ackedBatches` and `lastAck`. `producer.state()` is the same with `unackedRecords` and `ackedRecords`. `session.flush()` waits for everything submitted so far.

## Batching

`BatchTransform` is now `Batcher`, and `BatchTransformOptions` is `BatcherOptions`. `BatchOutput` is gone; batches are `AppendInput`.

```ts
// Before
records.pipeThrough(new BatchTransform({ maxBatchRecords: 100 }));

// After
records.pipeThrough(new Batcher({ maxBatchRecords: 100 }));
```

- `Batcher` waits for each batch to be read before it takes more records. Before, batches queued up without a reader.
- `Batcher` is not a `TransformStream` subclass any more. It has `readable` and `writable`, so `pipeThrough()` still works, but `instanceof TransformStream` is false.
- `Batcher.flush()` is removed.
- To batch without a timer, use `BatchAccumulator` (one record at a time) or `batchRecords(records, options)` (an iterable).

## Read sessions

| Before | After |
|---|---|
| `session.nextReadPosition()` | `session.nextSeqNum`, a number |
| `session.lastObservedTail()` | `session.lastObservedTail` |
| `session.isCaughtUp()` | `session.isCaughtUp` |
| `await session.caughtUp()` | `for await (const record of session.untilCaughtUp())` |

```ts
// Before: read, and find out when the reader reached the tail
const session = await stream.readSession({ start: { from: { seqNum: 0 } } });
void session.caughtUp().then(() => console.log("caught up"));
for await (const record of session) handle(record);

// After: read up to the tail, then keep following
const session = await stream.readSession({ start: { from: { seqNum: 0 } } });
for await (const record of session.untilCaughtUp()) handle(record);
console.log("caught up");
for await (const record of session) handle(record);
```

- A slow reader now slows the server down. The session no longer reads ahead into memory.
- To keep a tailing session alive through long outages, pass `retryPolicy: "unbounded"`.
- `CaughtUpTracker`, `CaughtUpBatch` and `CaughtUpBoundary` are no longer exported.

## Kinds the SDK does not know

`RetentionPolicy`, `Metric`, `ResourceSet`, `PrivateNet`, `PrivateNetPolicy` and `PublicNetPolicy` can hold `{ unknown: string }`, which names a kind added after this SDK version. Narrow before reading a branch.

```ts
// Before
const age = config.retentionPolicy?.ageSecs;

// After
const policy = config.retentionPolicy;
const age = policy && "ageSecs" in policy ? policy.ageSecs : undefined;
```

Enum values the server returns, such as the timestamping mode, are typed as the known values or any other string. Passing a `{ unknown }` value back to the SDK fails with `ValidationError`.

## Client

- `S2.fromEnv()` creates a client from `S2_ACCESS_TOKEN`, `S2_ACCOUNT_ENDPOINT` and `S2_BASIN_ENDPOINT`.
- `await s2.close()` ends every open session and call with `AbortedError`. After it, `basin()` and `stream()` throw `ClientClosedError`.
- `new S2()` checks its settings: `maxAttempts` must be an integer of at least 1, and both timeouts must be greater than 0.
