import { expect, it } from "vitest";
import * as Proto from "../generated/proto/s2.js";
import {
	AppendInput,
	AppendRecord,
	BatchAccumulator,
	type ReadInput,
	S2,
} from "../index.js";
import type { AppendAttemptEvents } from "../lib/append-core.js";
import { Producer } from "../producer.js";
import { cleanupAfterEach, serveHttp1, withinDeadline } from "./helpers.js";

const cleanup = cleanupAfterEach();

/**
 * A server that fails the first request of each kind with a retryable error
 * after calling `onFirst`, and records what every request sent.
 */
async function serve(onFirst: () => void) {
	const seen = new Map<string, string[]>();
	const server = await serveHttp1(async (req, res) => {
		const chunks: Buffer[] = [];
		for await (const chunk of req) chunks.push(chunk);
		const kind = `${req.method} ${req.url?.split("?")[0]}`;
		const sent = seen.get(kind) ?? [];
		seen.set(kind, sent);
		sent.push(`${req.url} ${Buffer.concat(chunks).toString("base64")}`);
		res.setHeader("content-type", "application/json");
		if (sent.length === 1) {
			onFirst();
			res.writeHead(503);
			res.end(JSON.stringify({ code: "unavailable", message: "try again" }));
		} else if (kind.endsWith("/records") && req.method === "POST") {
			const position = { seqNum: 1n, timestamp: 1n };
			res.writeHead(200, { "content-type": "application/protobuf" });
			res.end(
				Proto.AppendAck.toBinary({
					start: { seqNum: 0n, timestamp: 1n },
					end: position,
					tail: position,
				}),
			);
		} else {
			res.writeHead(200);
			res.end(
				JSON.stringify(
					kind.endsWith("/records")
						? { records: [], tail: { seq_num: 9, timestamp: 1 } }
						: { name: "my-basin", state: "active", scope: "aws:us-east-1" },
				),
			);
		}
	});
	cleanup(server.close);
	const s2 = new S2({
		accessToken: "token",
		endpoints: { account: server.origin, basin: server.origin },
		retry: { maxAttempts: 2, minBaseDelayMillis: 1, maxBaseDelayMillis: 2 },
	});
	cleanup(() => s2.close());
	return { s2, seen };
}

// spec: r1 C10
it("sends what the caller passed, whatever the caller changes afterwards", async () => {
	const body = new Uint8Array([1, 2, 3]);
	const headerValue = new Uint8Array([4]);
	const records = [AppendRecord.bytes({ body, headers: [["k", headerValue]] })];
	const mutableRecords = records as AppendRecord[];
	const config = { defaultStreamConfig: { retentionPolicy: { ageSecs: 60 } } };
	const read = {
		start: { from: { seqNum: 9 } },
		stop: { limits: { count: 5 } },
	};
	const change = () => {
		body.fill(9);
		headerValue.fill(9);
		mutableRecords.push(AppendRecord.string({ body: "extra" }));
		config.defaultStreamConfig.retentionPolicy.ageSecs = 1;
		read.start.from.seqNum = 0;
		read.stop.limits.count = 1;
	};
	const { s2, seen } = await serve(change);
	const stream = s2.basin("my-basin").stream("s", { forceTransport: "fetch" });
	const restore = () => {
		body.set([1, 2, 3]);
		headerValue.set([4]);
		mutableRecords.length = 1;
		config.defaultStreamConfig.retentionPolicy.ageSecs = 60;
		read.start.from.seqNum = 9;
		read.stop.limits.count = 5;
	};

	// Each call's first attempt fails, and its retry sends the same request.
	await withinDeadline(stream.append(AppendInput.create(records)));
	const unaryAppend = seen.get("POST /v1/streams/s/records")!;
	expect(unaryAppend[1]).toBe(unaryAppend[0]);
	seen.clear();
	restore();

	const session = await stream.appendSession();
	const ticket = await session.submit(AppendInput.create(records));
	await withinDeadline(ticket.ack());
	await session.close();
	expect(seen.get("POST /v1/streams/s/records")).toEqual(unaryAppend);
	seen.clear();
	restore();

	// A producer holds the record while it lingers, before any request.
	const producer = await stream.producer({ lingerDurationMillis: 20 });
	const recordTicket = await producer.submit(records[0]!);
	await withinDeadline(recordTicket.ack());
	await producer.close();
	expect(seen.get("POST /v1/streams/s/records")).toEqual(unaryAppend);
	restore();

	const accumulator = new BatchAccumulator();
	accumulator.push(records[0]!);
	body.fill(9);
	expect(accumulator.take()!.records[0]!.body).toEqual(
		new Uint8Array([1, 2, 3]),
	);

	restore();
	await withinDeadline(s2.basins.create({ basin: "my-basin", config }));
	const created = seen.get("POST /v1/basins")!;
	expect(created[1]).toBe(created[0]);
	expect(
		Buffer.from(created[0]!.split(" ")[1]!, "base64").toString(),
	).toContain('"age":60');

	restore();
	await withinDeadline(stream.read(read as ReadInput));
	const reads = seen.get("GET /v1/streams/s/records")!;
	expect(reads[1]).toBe(reads[0]);
	expect(reads[0]).toContain("seq_num=9");
});

// spec: r1 C10
it("sends a record as it was when submit() began waiting for capacity", async () => {
	const sent: Uint8Array[] = [];
	let events!: AppendAttemptEvents;
	const producer = new Producer(
		(_attempt, attemptEvents) => {
			events = attemptEvents;
			return {
				singleBatch: false,
				send(batch, onSent) {
					onSent();
					const input = batch.body as AppendInput;
					sent.push(input.records[0]!.body as Uint8Array);
				},
				finish() {},
				end() {},
			};
		},
		{
			maxUnackedBytes: 1 << 20,
			maxBatchBytes: 1 << 19,
			lingerDurationMillis: 0,
		},
	);
	const record = (fill: number) =>
		AppendRecord.bytes({ body: new Uint8Array(400_000).fill(fill) });
	await producer.submit(record(1));
	await producer.submit(record(2));
	const waiting = record(3);
	const accepted = producer.submit(waiting);
	(waiting.body as Uint8Array).fill(9);

	events.onOpen();
	const position = (seqNum: number) => ({ seqNum, timestamp: 1 });
	for (const seqNum of [0, 1, 2]) {
		await withinDeadline(
			(async () => {
				while (sent.length <= seqNum) {
					await new Promise((resolve) => setTimeout(resolve, 1));
				}
			})(),
		);
		events.onAck(
			{
				start: position(seqNum),
				end: position(seqNum + 1),
				tail: position(seqNum + 1),
			},
			false,
		);
	}
	await withinDeadline(accepted);
	await withinDeadline(producer.close());
	expect(sent.map((body) => body[0])).toEqual([1, 2, 3]);
});
