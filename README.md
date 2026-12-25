<div align="center">
  <p>
    <!-- Light mode logo -->
    <a href="https://s2.dev#gh-light-mode-only">
      <img src="https://raw.githubusercontent.com/s2-streamstore/s2-sdk-rust/main/assets/s2-black.png" height="60">
    </a>
    <!-- Dark mode logo -->
    <a href="https://s2.dev#gh-dark-mode-only">
      <img src="https://raw.githubusercontent.com/s2-streamstore/s2-sdk-rust/main/assets/s2-white.png" height="60">
    </a>
  </p>

  <h1>TypeScript SDK for S2</h1>

  <p>
    <!-- npm -->
    <a href="https://www.npmjs.com/package/@s2-dev/streamstore"><img src="https://img.shields.io/npm/v/@s2-dev/streamstore.svg" alt="npm version" /></a>
    <!-- Discord (chat) -->
    <a href="https://discord.gg/vTCs7kMkAf"><img src="https://img.shields.io/discord/1209937852528599092?logo=discord" /></a>
  </p>
</div>

This repo contains the official TypeScript SDK for [S2](https://s2.dev), a serverless data store for streams, built on the service's [REST API](https://s2.dev/docs/rest/protocol).

S2 is a managed service that provides unlimited, durable streams.

Streams can be appended to, with all new records added to the tail of the stream. You can read from any portion of a stream – indexing by record sequence number, or timestamp – and follow updates live.

See it in action on the [playground](https://s2.dev/playground).

**Quick links:**
- Runnable [examples](https://github.com/s2-streamstore/s2-sdk-typescript/tree/main/examples) directory
- Patterns [package](packages/patterns)
- Resumable stream [package](packages/resumable-stream)
- SDK [documentation](https://s2-streamstore.github.io/s2-sdk-typescript/)
- S2 REST API [documentation](https://s2.dev/docs/rest/protocol)

> **Note:** The repository for releases prior to 0.16.x can be found at this [link](https://github.com/s2-streamstore/s2-sdk-typescript-old).

## Install

```bash
npm install @s2-dev/streamstore
```

Supported runtimes: Node.js 20 or newer, Bun 1.4.0 or newer, browsers and Cloudflare Workers. Older Bun still installs the SDK, but its `fetch` can resend a request after a dropped connection, which can store an append twice.

Upgrading from an older version? See the [migration guide](MIGRATION.md).

## Quick start

Want to get up and running? Head to the [S2 dashboard](https://s2.dev/dashboard) to sign-up and grab an access key, and create a new "basin" from the UI.

Then define the following environment variables respectively:
```bash
export S2_ACCESS_TOKEN="<token>"
export S2_BASIN="<basin>"
```

From there, you can run the following snippet (or any of the other [examples](https://github.com/s2-streamstore/s2-sdk-typescript/tree/main/examples)).

<!-- snippet:start quick-start -->
```ts
import { AppendInput, AppendRecord, S2 } from "@s2-dev/streamstore";

const basinName = process.env.S2_BASIN ?? "my-existing-basin";
const streamName = process.env.S2_STREAM ?? `quick-start-${Date.now()}`;

const s2 = S2.fromEnv();

// Create a basin (namespace) client for basin-level operations.
const basin = s2.basin(basinName);

// Make a new stream within the basin, using the default configuration.
const streamResponse = await basin.streams.create({ stream: streamName });
console.dir(streamResponse, { depth: null });

// Create a stream client on our new stream.
const stream = basin.stream(streamName);

// Make a single append call.
const append = stream.append(
	// `append` expects an input batch of one or many records.
	AppendInput.create([
		// Records can use a string encoding...
		AppendRecord.string({
			body: "Hello from the docs snippet!",
			headers: [["content-type", "text/plain"]],
		}),
		// ...or contain raw binary data.
		AppendRecord.bytes({
			body: new TextEncoder().encode("Bytes payload"),
		}),
	]),
);

// When the promise resolves, the data is fully durable and present on the stream.
const ack = await append;
console.log(
	`Appended records ${ack.start.seqNum} through ${ack.end.seqNum} (exclusive).`,
);
console.dir(ack, { depth: null });

// Read the two records back as binary.
const batch = await stream.read(
	{
		start: { from: { seqNum: ack.start.seqNum } },
		stop: { limits: { count: 2 } },
	},
	{ as: "bytes" },
);

for (const record of batch.records) {
	console.dir(record, { depth: null });
	console.log("decoded body: %s", new TextDecoder().decode(record.body));
}
```
<!-- snippet:end quick-start -->

`S2.fromEnv()` reads `S2_ACCESS_TOKEN`. To use custom endpoints, set both `S2_ACCOUNT_ENDPOINT` and `S2_BASIN_ENDPOINT` with the same scheme and no path. `new S2({ accessToken })` ignores environment variables. For a single-host deployment such as `s2-lite`, pass `endpoints: S2Endpoints.single("http://localhost:8080")`.

## Development

Run examples:

```bash
export S2_ACCESS_TOKEN="<token>"
export S2_BASIN="<basin>"
export S2_STREAM="<stream>" # optional per example
npx tsx examples/<example>.ts
```

Run tests:

```bash
git submodule update --init
bun run test
```

The SDK also ships with a basic browser example, to experiment with using the SDK directly from the web.

```bash
bun run --cwd packages/streamstore example:browser
```

## Using S2

S2 SDKs, including this TypeScript one, provide high-level abstractions and conveniences over the core [REST API](https://s2.dev/docs/rest/protocol).

### Account and basin operations

The account and basin APIs allow for CRUD ops on basins (namespaces of streams), streams, granular access tokens, and more.

### Data plane (stream) operations

The core SDK verbs are around appending data to streams, reading data from them.

See the examples and documentation for more details.

The following snippets assume an open `stream` from the quick start. If you've called `stream.close()`, get a new handle with `basin.stream(streamName)`.

#### Appends

The atomic unit of append is an `AppendInput`, which contains a batch of `AppendRecord`s and some optional additional parameters.

Records contain a body and optional headers. Each appended record gets a sequence number and an integer timestamp in milliseconds. Use `Date.now()` to supply the current time. Sequence numbers and timestamps must be nonnegative safe integers.

The SDK checks each acknowledgement against the submitted batch. If the server returns inconsistent positions, the call or session fails with `ProtocolError` and the last valid acknowledgement stays available.


<!-- snippet:start data-plane-unary -->
```ts
// Append a mixed batch: string + bytes with headers.
console.log("Appending two records (string + bytes).");
const mixedAck = await stream.append(
	AppendInput.create([
		AppendRecord.string({
			body: "string payload",
			headers: [
				["record-type", "example"],
				["user-id", "123"],
			],
		}),
		AppendRecord.bytes({
			body: new TextEncoder().encode("bytes payload"),
			headers: [[new Uint8Array([1, 2, 3]), new Uint8Array([4, 5, 6])]],
		}),
	]),
);
console.dir(mixedAck, { depth: null });
```
<!-- snippet:end data-plane-unary -->

### Append sessions (ordered, stateful appends)

Use an `AppendSession` when you want higher throughput and ordering guarantees:
- It is stateful and enforces that the order you submit batches becomes the order on the stream.
- It supports pipelining submissions while still preserving ordering (especially with the `s2s` transport).

<!-- snippet:start data-plane-append-session -->
```ts
console.log("Opening appendSession with maxUnackedBytes=1MiB.");
const appendSession = await stream.appendSession({
	maxUnackedBytes: 1024 * 1024,
});

const startSeq = mixedAck.end.seqNum;
// Submit an append batch.
// This returns a promise that resolves into a `BatchSubmitTicket` once the session has
// capacity to send it.
const append1 = await appendSession.submit(
	AppendInput.create([
		AppendRecord.string({ body: "session record A" }),
		AppendRecord.string({ body: "session record B" }),
	]),
);
const append2 = await appendSession.submit(
	AppendInput.create([AppendRecord.string({ body: "session record C" })]),
);

// The tickets can be used to wait for the append to become durable (acknowledged by S2).
console.dir(await append1.ack(), { depth: null });
console.dir(await append2.ack(), { depth: null });

console.log("Closing append session to flush outstanding batches.");
await appendSession.close();
```
<!-- snippet:end data-plane-append-session -->

### Producer 

Streams can support up to 200 appended batches per second (per single stream), but tens of MiB/second.

For throughput, you typically want fewer, but larger batches.

`stream.producer()` batches records and owns its append session. Both producers and append sessions default to 5 MiB of unacknowledged records. Set `maxUnackedBytes` to change this limit. A producer needs room for at least two maximum-sized batches. The `lingerMillis` option sets how long a partial batch waits for more records when idle (5 ms by default).

On single-flight transports (`fetch`), a producer keeps packing an expired partial batch until earlier batches are acknowledged, including when `lingerMillis` is `0` (use `maxBatchRecords: 1` for single-record batches). Larger batches mean more records share one atomic outcome, and on slow uplinks they can make `requestTimeoutMillis` more likely to trigger, so lower `maxBatchBytes` when needed. Don't rely on producer batch boundaries around fencing changes: call `await producer.flush()` after submitting a `fence` command before opening a producer with the new fencing token.

Records count toward the limit as soon as the producer accepts them, including records waiting for a batch to fill. When capacity runs out, submissions wait in order until acknowledgments free space. Closing the producer rejects submissions still waiting for capacity and drains accepted records.

<!-- snippet:start producer-core -->
```ts
const producer = await stream.producer({
	lingerMillis: 25,
	maxBatchRecords: 200,
});

const tickets = [];
for (let i = 0; i < 10; i += 1) {
	const ticket = await producer.submit(
		AppendRecord.string({
			body: `record-${i}`,
		}),
	);
	tickets.push(ticket);
}

const acks = await Promise.all(tickets.map((ticket) => ticket.ack()));
for (const ack of acks) {
	console.log("Record durable at seqNum:", ack.seqNum);
}

// Read the fourth record back using its sequence number.
const record3 = await stream.read({
	start: { from: { seqNum: acks[3]!.seqNum } },
	stop: { limits: { count: 1 } },
});
console.dir(record3, { depth: null });

await producer.close();
await stream.close();
```
<!-- snippet:end producer-core -->

Calling `await ticket.ack()` on a producer ticket returns a `RecordAck` with the record’s `seqNum` and the full batch acknowledgment in `batch`. The same values are available through `producer.readable`.

Use `producer.state()` to see the status, pending bytes, pending and acknowledged record counts, and the last acknowledged batch. `session.state()` counts batches. If `status` is `"failed"`, `failure` holds the error from `close()`.

Both append sessions and producers accept an optional `AbortSignal` for each submission and acknowledgment wait.

To try this with the producer above, insert the snippet before `await producer.close()`.

```ts
const record = AppendRecord.string({ body: "one more record" });
const signal = AbortSignal.timeout(1_000);
const ticket = await producer.submit(record, { signal });
const recordAck = await ticket.ack({ signal: AbortSignal.timeout(5_000) });
```

If you cancel `submit()` before acceptance, the SDK rejects it with `AbortedError` and skips the record or batch. After acceptance, that signal has no effect. Canceling `ticket.ack()` stops only that wait. Call `ticket.ack()` again to get the outcome.

Use `await producer.flush()` to send a partial batch and wait for all accepted records to become durable. `await session.flush()` waits for accepted batches on an append session. Both keep the session open. Pass `{ signal }` to cancel just the wait.

Await `submit()` or `writer.write()` to ensure a record is accepted before you flush or close. Direct `flush()` and `close()` exclude writes still queued in the writable. Use `writer.close()` to drain the queue and close.

### Timing callbacks

Pass `timing` on `new S2(...)`, `basin(...)`, `stream(...)`, or derive a handle with `.withTiming(...)` to observe monotonic `performance.now()` timestamps for acknowledged appends (`onAppend`) and decoded non-empty read batches (`onRead`) without mutating records or wire types. Derived handles inherit unset callbacks, replace set ones, and suppress inheritance with `null` (avoiding timing clock reads).

Callbacks run synchronously inline—keep them fast and non-blocking; thrown errors and rejected promises are ignored. Timestamps are comparable within a single JavaScript realm or worker.

```ts
const observed = stream.withTiming({
	onAppend: (ev) => {
		const wireMs = ev.ackedAt - ev.sentAt;
		if (ev.operation === "producer") {
			for (const rec of ev.records) {
				console.log({ seqNum: rec.seqNum, packMs: ev.submittedAt - rec.acceptedAt, wireMs });
			}
		} else {
			console.log({ operation: ev.operation, sendAttempts: ev.sendAttempts, wireMs });
		}
	},
	onRead: (ev) => {
		console.log({ ranges: ev.seqNumRanges, attempt: ev.attempt, receivedAt: ev.receivedAt });
	},
});

await observed.append(AppendInput.create([AppendRecord.string({ body: "hello" })]));
```

### Standalone batching

Use `batchRecords` to split an iterable into `AppendInput` batches as you consume it. Each batch respects both the record count and the metered byte limit.

```ts
import { AppendRecord, batchRecords } from "@s2-dev/streamstore";

const records = ["first", "second"].map((body) => AppendRecord.string({ body }));
for (const batch of batchRecords(records, { maxBatchRecords: 100 })) {
	await stream.append(batch);
}
```

For manual control, call `batch.tryPush(record)` on a `new BatchAccumulator(options)`. If it returns `false`, take the current batch with `batch.take()` and retry the same record. Call `take()` once more at the end for any remaining records. Invalid records throw and leave the batch intact.

For a Web Stream of records, use `records.pipeThrough(new Batcher(options))`. The first record starts a timer so partial batches can be emitted while the stream stays open. The default wait is 5 ms.

### Read sessions

Read operations, similarly, can be done via individual `read` calls, via `readSession` (yielding individual records), or via `readBatchSession` (yielding whole non-empty `ReadBatch`es as delivered by the server).

Use a session whenever you want:
- to read more than a single response batch (responses larger than 1 MiB),
- to keep a session open and tail for new data (omit stop criteria).

<!-- snippet:start read-session-core -->
```ts
const readSession = await stream.readSession({
	start: { from: { tailOffset: 10 }, clamp: true },
	stop: { waitSecs: 10 },
});

for await (const record of readSession) {
	console.log(record.seqNum, record.body);
}
```
<!-- snippet:end read-session-core -->

The first read starts the request. Handle server errors in the loop. To read through the reported tail and keep the session open, iterate `readSession.untilCaughtUp()`. You can break early and resume on the same session. `nextSeqNum()` gives the next position when known, and `isOpen()` tells you whether the session is still open.

### Ending sessions

To stop a read session early, break out of its loop, or abort the `signal` passed to `readSession()` or `readBatchSession()`. Reading from an aborted session throws `AbortedError`, but closing it doesn't.

If you use `ticket.ack()`, you can leave the acknowledgment stream untouched. To receive every acknowledgment on a stream, access `session.acks()`, `session.readable`, or `producer.readable` before the first write. Only acknowledgments that arrive after that first access are buffered.

Canceling the acknowledgment reader closes the session or producer and waits for accepted writes to finish. To stop immediately, abort the writable or the `signal` passed to `appendSession()`. An idle session closes cleanly. With pending work, appends that may have reached the server reject with `AbortedError`. Unsent and later appends reject with `SessionClosedError`, as do unsent `Producer` records. Inspect `session.state().failure` or the error’s `failure` to find the cause.

`stream.close()` ends every session opened from that handle, then releases its connection: read sessions throw `AbortedError`, and append sessions finish their inflight appends, as `appendSession.close()` does.

Call `s2.close()` (or `using s2 = new S2(...)`) to abort active requests and sessions, including append sessions
that are still draining. It returns immediately. Later requests on the client
or any of its handles fail with `ClientClosedError`. To finish pending writes,
await `appendSession.close()` or `producer.close()` first. If you write through
`producer.writable`, await `writer.close()` instead: `producer.close()` does not
wait for writes still queued there.

The SDK copies inputs when you call a method or write to a stream. You can reuse
buffers immediately, even when an append is waiting for capacity or retrying.

## Client configuration

### Retries and append retry policy

<!-- snippet:start client-config -->
```ts
import { S2, S2Environment, ServerError } from "@s2-dev/streamstore";

const accessToken = process.env.S2_ACCESS_TOKEN;
if (!accessToken) {
	throw new Error("Set S2_ACCESS_TOKEN to configure the SDK.");
}

const basinName = process.env.S2_BASIN;
if (!basinName) {
	throw new Error("Set S2_BASIN so we know which basin to inspect.");
}

const streamName = process.env.S2_STREAM ?? "docs/client-config";

// Global retry config applies to every stream/append/read session created via this client.
const s2 = new S2({
	...S2Environment.parse(),
	accessToken,
	retry: {
		maxAttempts: 3,
		minBaseDelayMillis: 100,
		maxBaseDelayMillis: 500,
		appendRetryPolicy: "all",
		requestTimeoutMillis: 5_000,
	},
});

const basin = s2.basin(basinName);
await basin.streams.create({ stream: streamName }).catch((error: unknown) => {
	if (!(error instanceof ServerError && error.status === 409)) {
		throw error;
	}
});

const stream = basin.stream(streamName);
const tail = await stream.checkTail();
console.log("Tail info:");
console.dir(tail, { depth: null });
```
<!-- snippet:end client-config -->

- `appendRetryPolicy: "noSideEffects"` retries transient failures only when the SDK knows the attempt could not have appended any pending records. For example, after `rate_limited`, `hot_server`, or `unprocessed`, the SDK can retry every unacknowledged batch, even without `matchSeqNum`.
- `appendRetryPolicy: "all"` (the default) also retries transient failures when records might already have been appended. Use `matchSeqNum` to prevent duplicate appends.

Browsers can resend a request on a reused connection independently of the SDK’s retry policy. Use `matchSeqNum` when duplicate appends would be harmful.

### Compression

On Node.js and Bun, set `compression` to `"gzip"` or `"zstd"` on the client. The default is `"none"`. The SDK compresses request bodies and session messages of at least 1 KiB when this reduces their size. Zstd requires a runtime with built-in zstd support.

The SDK limits non-streaming responses to 8 MiB and error bodies to 1 MiB. On Node.js, the SDK reads compressed responses itself, over HTTP/2 or through the built-in HTTP client, so it can check for incomplete responses before decoding them.

Browsers manage response compression themselves. Leave `compression` unset in browsers.

### Transports

On Node.js and Bun 1.4+, sessions use `s2s` (S2’s binary streaming protocol over HTTP/2), and unary calls to HTTPS endpoints use HTTP/2—falling back to `fetch` when a server does not offer HTTP/2 or `globalThis.fetch` has been replaced (such as by a mock or instrumentation). Sessions and unary calls share pooled connections on Node.js and Bun 1.5+; on Bun 1.4.x, each active session uses its own connection. Browsers, Cloudflare Workers, and older Bun versions use `fetch`.

Set `forceTransport` (`"fetch"` or `"s2s"`) on the client—or on a stream for its sessions—to override automatic selection (unary calls always use `fetch` on runtimes without HTTP/2 support):

<!-- snippet:start force-transport -->
```ts
// Override the automatic transport detection to force the fetch transport.
const stream = basin.stream(streamName, {
	forceTransport: "fetch",
});
```
<!-- snippet:end force-transport -->

To speed up large reads over high-latency links, raise the client's `http2` flow-control windows, as in [this example](examples/h2-flow-control.ts).

## Patterns

For higher-level, more opinionated building blocks (typed append/read sessions, framing, dedupe helpers), see the [patterns](packages/patterns/README.md) package.

## Resumable streams

For resumable streaming backed by S2 (a drop-in replacement for Vercel's `resumable-stream`, plus AI SDK, Anthropic, and TanStack AI adapters), see the [resumable-stream](packages/resumable-stream/README.md) package.

## Feedback

We use [Github Issues](https://github.com/s2-streamstore/s2-sdk-typescript/issues) to
track feature requests and issues with the SDK. If you wish to provide feedback,
report a bug or request a feature, feel free to open a Github issue.

## Reach out to us

Join our [Discord](https://discord.gg/vTCs7kMkAf) server. We would love to hear
from you.

You can also email us at [hi@s2.dev](mailto:hi@s2.dev).
