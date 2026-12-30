# @s2-dev/streamstore

TypeScript SDK for [S2](https://s2.dev), a serverless data store for streams.

This package is the core client for S2's [REST API](https://s2.dev/docs/rest/protocol), providing an ergonomic interface for appending to streams and reading data from them.

## Installation

```bash
npm install @s2-dev/streamstore
```

Upgrading from an older version? See the [migration guide](https://github.com/s2-streamstore/s2-sdk-typescript/blob/main/MIGRATION.md).

## Quick start

Set `S2_ACCESS_TOKEN` to a token from the [S2 console](https://s2.dev/dashboard) and `S2_BASIN` to the name of an existing basin.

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

> Tip: snippets look for `S2_ACCESS_TOKEN`, `S2_BASIN`, and `S2_STREAM` so you can run them with `npx tsx examples/<file>.ts`.

## Client observability & gateway ergonomics

- **Custom `User-Agent` suffix**: pass `userAgentSuffix` on `new S2({ ... })` or derive handles via `.withUserAgentSuffix(suffix | null)` on `S2`, `S2Basin`, and `S2Stream`.
- **Response observer**: pass `onResponse` on `new S2({ ... })` or `.withOnResponse(callback | null)` to observe `{ operation, basin, stream, attempt, status, requestId }` synchronously when HTTP response headers arrive.
- **Request IDs on errors**: `ServerError.requestId` (and subclasses `SeqNumMismatchError`, `FencingTokenMismatchError`, `ReadUnwrittenError`) exposes the server's `x-request-id` response header when present.
- **Response size cap**: pass `maxResponseBytes` (up to `MAX_RESPONSE_BYTES`, 8 MiB) on `new S2({ ... })` to bound buffered unary responses (`ResponseTooLargeError`, a `ProtocolError` subclass) without capping streaming read sessions.

## More documentation

- Full SDK overview and additional examples: see the root repo README at <https://github.com/s2-streamstore/s2-sdk-typescript>.
- S2 service docs: <https://s2.dev/docs>.
