import { getEventListeners } from "node:events";
import { create, toBinary } from "@bufbuild/protobuf";
import { describe, expect, it } from "vitest";
import * as Proto from "../generated/proto/s2.js";
import { S2 } from "../index.js";
import { encodeToBase64 } from "../lib/base64.js";
import { RetryReadBatchSession } from "../lib/retry.js";
import { frameMessage } from "../lib/stream/transport/s2s/framing.js";
import type {
	ReadRecord as InternalReadRecord,
	SessionTransports,
	StreamAsyncIterator,
	TransportReadEvent,
	TransportReadSession,
} from "../lib/stream/types.js";
import type { ReadBatch } from "../types.js";
import {
	cleanupAfterEach,
	type LocalServer,
	serveHttp1,
	serveHttp2,
	sleep,
	waitFor,
	withinDeadline,
} from "./helpers.js";

const TEST_TIMEOUT_MS = 15_000;
const TRANSPORTS: SessionTransports[] = ["fetch", "s2s"];
const cleanup = cleanupAfterEach();

type WireEvent =
	| {
			kind: "batch";
			records: Array<{
				seqNum: number;
				timestamp?: number;
				body?: string;
				headers?: Array<[string, string]>;
			}>;
			tail?: { seqNum: number; timestamp?: number };
	  }
	| {
			kind: "heartbeat";
			tail: { seqNum: number; timestamp?: number };
	  };

type AttemptPlan = {
	events: WireEvent[];
	outcome: "clean" | "retryable-error" | "hold";
};

function s2sEventFrame(event: WireEvent): Buffer {
	const encoder = new TextEncoder();
	if (event.kind === "heartbeat") {
		return Buffer.from(
			frameMessage({
				terminal: false,
				body: toBinary(
					Proto.ReadBatchSchema,
					create(Proto.ReadBatchSchema, {
						records: [],
						tail: {
							seqNum: BigInt(event.tail.seqNum),
							timestamp: BigInt(
								event.tail.timestamp ?? 1000 + event.tail.seqNum,
							),
						},
					}),
				),
			}),
		);
	}
	return Buffer.from(
		frameMessage({
			terminal: false,
			body: toBinary(
				Proto.ReadBatchSchema,
				create(Proto.ReadBatchSchema, {
					records: event.records.map((rec) => ({
						seqNum: BigInt(rec.seqNum),
						timestamp: BigInt(rec.timestamp ?? 1000 + rec.seqNum),
						headers: (rec.headers ?? []).map(([name, value]) => ({
							name: encoder.encode(name),
							value: encoder.encode(value),
						})),
						body: encoder.encode(rec.body ?? `r-${rec.seqNum}`),
					})),
					...(event.tail !== undefined
						? {
								tail: {
									seqNum: BigInt(event.tail.seqNum),
									timestamp: BigInt(
										event.tail.timestamp ?? 1000 + event.tail.seqNum,
									),
								},
							}
						: {}),
				}),
			),
		}),
	);
}

function s2sTerminalFrame(statusCode: number, body: string): Buffer {
	return Buffer.from(
		frameMessage({
			terminal: true,
			statusCode,
			body: new TextEncoder().encode(body),
		}),
	);
}

function sseEventText(event: WireEvent, base64: boolean): string {
	const encodeStr = (s: string) =>
		base64 ? encodeToBase64(new TextEncoder().encode(s)) : s;

	if (event.kind === "heartbeat") {
		const tail = {
			seq_num: event.tail.seqNum,
			timestamp: event.tail.timestamp ?? 1000 + event.tail.seqNum,
		};
		return `event: ping\ndata: ${JSON.stringify({ timestamp: Date.now(), tail })}\n\n`;
	}

	const payload: {
		records: Array<{
			seq_num: number;
			timestamp: number;
			headers: Array<[string, string]>;
			body: string;
		}>;
		tail?: { seq_num: number; timestamp: number };
	} = {
		records: event.records.map((rec) => ({
			seq_num: rec.seqNum,
			timestamp: rec.timestamp ?? 1000 + rec.seqNum,
			headers: (rec.headers ?? []).map(([name, value]) => [
				encodeStr(name),
				encodeStr(value),
			]),
			body: encodeStr(rec.body ?? `r-${rec.seqNum}`),
		})),
	};
	if (event.tail !== undefined) {
		payload.tail = {
			seq_num: event.tail.seqNum,
			timestamp: event.tail.timestamp ?? 1000 + event.tail.seqNum,
		};
	}
	return `event: batch\ndata: ${JSON.stringify(payload)}\n\n`;
}

async function startBatchReadServer(
	transport: SessionTransports,
	planForRequest: (query: URLSearchParams, attemptIndex: number) => AttemptPlan,
): Promise<LocalServer & { queries: URLSearchParams[] }> {
	const queries: URLSearchParams[] = [];

	if (transport === "s2s") {
		const server = await serveHttp2((stream, headers) => {
			const path = String(headers[":path"] ?? "/");
			const query = new URL(path, "http://localhost").searchParams;
			const attemptIndex = queries.length;
			queries.push(query);

			const plan = planForRequest(query, attemptIndex);
			stream.respond({ ":status": 200 });
			for (const event of plan.events) {
				stream.write(s2sEventFrame(event));
			}
			if (plan.outcome === "retryable-error") {
				stream.end(
					s2sTerminalFrame(
						503,
						JSON.stringify({ code: "unavailable", message: "transient" }),
					),
				);
			} else if (plan.outcome === "clean") {
				stream.end();
			}
		});
		cleanup(server.close);
		return { ...server, queries };
	}

	const server = await serveHttp1((req, res) => {
		const query = new URL(req.url ?? "/", "http://localhost").searchParams;
		const base64 = req.headers["s2-format"] === "base64";
		const attemptIndex = queries.length;
		queries.push(query);

		const plan = planForRequest(query, attemptIndex);
		res.writeHead(200, { "content-type": "text/event-stream" });
		for (const event of plan.events) {
			res.write(sseEventText(event, base64));
		}
		if (plan.outcome === "retryable-error") {
			res.write(
				'event: error\ndata: {"status":503,"code":"unavailable","message":"transient"}\n\n',
			);
			res.end();
		} else if (plan.outcome === "clean") {
			res.write("data: [DONE]\n\n");
			res.end();
		}
	});
	cleanup(server.close);
	return { ...server, queries };
}

function makeStream(origin: string, transport: SessionTransports) {
	const stream = new S2({
		accessToken: "test-token",
		endpoints: { account: origin, basin: origin },
		retry: {
			maxAttempts: 3,
			minBaseDelayMillis: 1,
			maxBaseDelayMillis: 5,
		},
	})
		.basin("test-basin")
		.stream("test-stream", { forceTransport: transport });
	cleanup(() => withinDeadline(stream.close()));
	return stream;
}

describe.each(TRANSPORTS)("ReadBatchSession (%s)", (transport) => {
	it(
		"preserves server batch boundaries, reports batch tails, skips empty heartbeats, and tracks caughtUp",
		async () => {
			const server = await startBatchReadServer(transport, () => ({
				events: [
					{
						kind: "batch",
						records: [{ seqNum: 0 }, { seqNum: 1 }, { seqNum: 2 }],
					},
					{
						kind: "heartbeat",
						tail: { seqNum: 3, timestamp: 1003 },
					},
					{
						kind: "batch",
						records: [{ seqNum: 3 }, { seqNum: 4 }],
						tail: { seqNum: 5, timestamp: 1005 },
					},
				],
				outcome: "clean",
			}));
			const stream = makeStream(server.origin, transport);

			const session = await stream.readBatchSession({
				start: { from: { seqNum: 0 } },
				stop: { limits: { count: 5 } },
			});
			const catchingUp = session.untilCaughtUp()[Symbol.asyncIterator]();

			// Pull-driven: nothing delivered before first pull.
			await sleep(30);
			expect(session.nextReadPosition()).toBeUndefined();
			expect(session.lastObservedTail()).toBeUndefined();
			expect(session.isCaughtUp()).toBe(false);

			const first = await withinDeadline(catchingUp.next());
			expect(first).toMatchObject({
				done: false,
				value: { records: [{ seqNum: 0 }, { seqNum: 1 }, { seqNum: 2 }] },
			});
			expect(first.value!.tail).toBeUndefined();
			expect(session.nextReadPosition()?.seqNum).toBe(3);
			expect(session.lastObservedTail()).toBeUndefined();
			expect(session.isCaughtUp()).toBe(false);

			const heartbeatCaughtUp = session.caughtUp();

			await expect(
				session.untilCaughtUp()[Symbol.asyncIterator]().next(),
			).rejects.toBeInstanceOf(TypeError);
			expect((await withinDeadline(catchingUp.next())).done).toBe(true);
			expect(session.isCaughtUp()).toBe(true);
			expect(session.isOpen()).toBe(true);

			const reader = session.getReader();
			const second = await withinDeadline(reader.read());
			expect(second.done).toBe(false);
			expect(second.value!.records.map((r) => r.seqNum)).toEqual([3, 4]);
			expect(second.value!.tail).toEqual({
				seqNum: 5,
				timestamp: 1005,
			});
			expect(session.nextReadPosition()?.seqNum).toBe(5);
			expect(session.lastObservedTail()).toEqual({
				seqNum: 5,
				timestamp: 1005,
			});
			expect(session.isCaughtUp()).toBe(true);
			await expect(heartbeatCaughtUp).resolves.toEqual({
				seqNum: 3,
				timestamp: 1003,
			});
			await expect(session.caughtUp()).resolves.toEqual({
				seqNum: 5,
				timestamp: 1005,
			});

			const end = await withinDeadline(reader.read());
			expect(end.done).toBe(true);
			reader.releaseLock();
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"resumes mid-stream after retry without duplicates, skips, or empty batches and clears clamp/tail_offset",
		async () => {
			const server = await startBatchReadServer(transport, (query, attempt) => {
				if (attempt === 0) {
					return {
						events: [
							{ kind: "heartbeat", tail: { seqNum: 10, timestamp: 1010 } },
							{
								kind: "batch",
								records: [{ seqNum: 10 }, { seqNum: 11 }],
							},
						],
						outcome: "retryable-error",
					};
				}
				const start = Number(query.get("seq_num") ?? "0");
				return {
					events: [
						{ kind: "heartbeat", tail: { seqNum: start, timestamp: 1012 } },
						{
							kind: "batch",
							records: [
								{ seqNum: start },
								{ seqNum: start + 1 },
								{ seqNum: start + 2 },
							],
							tail: { seqNum: start + 3, timestamp: 1015 },
						},
					],
					outcome: "clean",
				};
			});
			const stream = makeStream(server.origin, transport);

			const session = await stream.readBatchSession({
				start: { from: { tailOffset: 10 }, clamp: true },
				stop: { limits: { count: 5 } },
			});

			const batches: ReadBatch<"string">[] = [];
			for await (const batch of session) {
				expect(batch.records.length).toBeGreaterThan(0);
				batches.push(batch);
			}

			expect(batches.map((b) => b.records.map((r) => r.seqNum))).toEqual([
				[10, 11],
				[12, 13, 14],
			]);
			expect(batches[0]?.tail).toBeUndefined();
			expect(batches[1]?.tail).toEqual({
				seqNum: 15,
				timestamp: 1015,
			});
			expect(session.nextReadPosition()?.seqNum).toBe(15);
			expect(session.isCaughtUp()).toBe(true);

			expect(server.queries).toHaveLength(2);
			expect(server.queries[0]?.get("tail_offset")).toBe("10");
			expect(server.queries[0]?.get("clamp")).toBe("true");
			expect(server.queries[0]?.get("count")).toBe("5");

			expect(server.queries[1]?.get("seq_num")).toBe("12");
			expect(server.queries[1]?.get("count")).toBe("3");
			expect(server.queries[1]?.get("tail_offset")).toBeNull();
			expect(server.queries[1]?.get("clamp")).toBeNull();
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"enforces bytes limit across retries, decodes bytes format, and ends cleanly when limit is exhausted",
		async () => {
			// Each record with 20-byte body + 1 header ("k" -> "v") = 8 + 20 + (2 + 1 + 1) = 32 metered bytes.
			// 2 records = 64 bytes; 4 records = 128 bytes.
			const body20 = "x".repeat(20);
			const server = await startBatchReadServer(
				transport,
				(_query, attempt) => {
					if (attempt === 0) {
						return {
							events: [
								{
									kind: "batch",
									records: [
										{ seqNum: 0, body: body20, headers: [["k", "v"]] },
										{ seqNum: 1, body: body20, headers: [["k", "v"]] },
									],
								},
							],
							outcome: "retryable-error",
						};
					}
					return {
						events: [
							{
								kind: "batch",
								records: [
									{ seqNum: 2, body: body20, headers: [["k", "v"]] },
									{ seqNum: 3, body: body20, headers: [["k", "v"]] },
								],
								tail: { seqNum: 10, timestamp: 1010 },
							},
						],
						// Trailing error after limit-exhausting batch must not cause a failure or reconnect with bytes=0.
						outcome: "retryable-error",
					};
				},
			);
			const stream = makeStream(server.origin, transport);

			const session = await stream.readBatchSession(
				{
					start: { from: { seqNum: 0 } },
					stop: { limits: { bytes: 120 } },
				},
				{ as: "bytes" },
			);

			const batches: ReadBatch<"bytes">[] = [];
			for await (const batch of session) {
				batches.push(batch);
			}

			expect(batches.map((b) => b.records.map((r) => r.seqNum))).toEqual([
				[0, 1],
				[2, 3],
			]);
			const decoder = new TextDecoder();
			expect(batches[0]?.records[0]?.body).toBeInstanceOf(Uint8Array);
			expect(decoder.decode(batches[0]?.records[0]?.body)).toBe(body20);
			expect(
				batches[0]?.records[0]?.headers.map(([k, v]) => [
					decoder.decode(k),
					decoder.decode(v),
				]),
			).toEqual([["k", "v"]]);
			expect(session.isCaughtUp()).toBe(false);

			expect(server.queries).toHaveLength(2);
			expect(server.queries[0]?.get("bytes")).toBe("120");
			expect(server.queries[1]?.get("seq_num")).toBe("2");
			expect(server.queries[1]?.get("bytes")).toBe("56"); // 120 - 64
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"preserves untilTimestamp unchanged across retries and stops cleanly",
		async () => {
			const untilMs = 2000;
			const server = await startBatchReadServer(
				transport,
				(_query, attempt) => {
					if (attempt === 0) {
						return {
							events: [
								{
									kind: "batch",
									records: [{ seqNum: 0, timestamp: 1000 }],
								},
							],
							outcome: "retryable-error",
						};
					}
					return {
						events: [
							{
								kind: "batch",
								records: [{ seqNum: 1, timestamp: 1500 }],
								tail: { seqNum: 2, timestamp: 2500 },
							},
						],
						outcome: "clean",
					};
				},
			);
			const stream = makeStream(server.origin, transport);

			const session = await stream.readBatchSession({
				start: { from: { seqNum: 0 } },
				stop: { untilTimestamp: untilMs },
			});

			const batches: ReadBatch<"string">[] = [];
			for await (const batch of session) {
				batches.push(batch);
			}

			expect(batches.map((b) => b.records.map((r) => r.seqNum))).toEqual([
				[0],
				[1],
			]);
			expect(server.queries).toHaveLength(2);
			expect(server.queries[0]?.get("until")).toBe(String(untilMs));
			expect(server.queries[1]?.get("until")).toBe(String(untilMs));
			expect(server.queries[1]?.get("seq_num")).toBe("1");
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"aborts cleanly, cleans up signal listeners, and allows resuming from nextReadPosition",
		async () => {
			const server = await startBatchReadServer(transport, (query) => {
				const start = Number(query.get("seq_num") ?? "0");
				if (start === 0) {
					return {
						events: [
							{
								kind: "batch",
								records: [{ seqNum: 0 }, { seqNum: 1 }],
								tail: { seqNum: 4, timestamp: 1004 },
							},
						],
						outcome: "hold",
					};
				}
				return {
					events: [
						{
							kind: "batch",
							records: [{ seqNum: 2 }, { seqNum: 3 }],
							tail: { seqNum: 4, timestamp: 1004 },
						},
					],
					outcome: "clean",
				};
			});
			const stream = makeStream(server.origin, transport);

			const controller = new AbortController();
			const session1 = await stream.readBatchSession(
				{ start: { from: { seqNum: 0 } } },
				{ signal: controller.signal },
			);
			expect(getEventListeners(controller.signal, "abort")).toHaveLength(1);

			const reader1 = session1.getReader();
			const b1 = await withinDeadline(reader1.read());
			expect(b1.done).toBe(false);
			expect(b1.value!.records.map((r) => r.seqNum)).toEqual([0, 1]);
			expect(session1.nextReadPosition()?.seqNum).toBe(2);

			const pending = reader1.read();
			controller.abort();
			await expect(withinDeadline(pending)).rejects.toMatchObject({
				name: "AbortedError",
			});
			reader1.releaseLock();

			await waitFor(
				() => getEventListeners(controller.signal, "abort").length === 0,
			);
			await waitFor(() => server.open() === 0);
			expect(server.queries).toHaveLength(1);

			// Resume a new batch session from the exact checkpoint reported by session1.
			const session2 = await stream.readBatchSession({
				start: { from: { seqNum: session1.nextReadPosition()!.seqNum } },
				stop: { limits: { count: 2 } },
			});
			const resumed: number[] = [];
			for await (const batch of session2) {
				resumed.push(...batch.records.map((r) => r.seqNum));
			}
			expect(resumed).toEqual([2, 3]);
			expect(server.queries).toHaveLength(2);
			expect(server.queries[1]?.get("seq_num")).toBe("2");
		},
		TEST_TIMEOUT_MS,
	);
});

class ManualBatchTransport
	extends ReadableStream<TransportReadEvent<"string">>
	implements TransportReadSession<"string">
{
	private readonly queue: Array<TransportReadEvent<"string"> | "close">;
	private readonly notifyRef: { fn?: () => void };

	constructor() {
		const queue: Array<TransportReadEvent<"string"> | "close"> = [];
		const notifyRef: { fn?: () => void } = {};
		super({
			pull: async (controller) => {
				while (queue.length === 0) {
					await new Promise<void>((resolve) => {
						notifyRef.fn = resolve;
					});
				}
				const item = queue.shift()!;
				if (item === "close") {
					controller.close();
				} else {
					controller.enqueue(item);
				}
			},
		});
		this.queue = queue;
		this.notifyRef = notifyRef;
	}

	push(item: TransportReadEvent<"string"> | "close"): void {
		this.queue.push(item);
		const notify = this.notifyRef.fn;
		this.notifyRef.fn = undefined;
		notify?.();
	}

	lastObservedTail() {
		return undefined;
	}

	[Symbol.asyncIterator](): StreamAsyncIterator<TransportReadEvent<"string">> {
		const fn = (ReadableStream.prototype as any)[Symbol.asyncIterator];
		if (typeof fn === "function") return fn.call(this);
		throw new Error("not supported");
	}

	async [Symbol.asyncDispose](): Promise<void> {
		await this.cancel();
	}
}

describe("RetryReadBatchSession edge cases (unit)", () => {
	const dataRecord = (seq_num: number): InternalReadRecord<"string"> => ({
		seq_num,
		timestamp: 1000 + seq_num,
		body: `d-${seq_num}`,
	});
	const fenceRecord = (seq_num: number): InternalReadRecord<"string"> => ({
		seq_num,
		timestamp: 1000 + seq_num,
		body: "tok",
		headers: [["", "fence"]],
	});

	it("never yields empty batches when ignore_command_records filters all records and closes cleanly on count", async () => {
		const transport = new ManualBatchTransport();
		const session = await RetryReadBatchSession.create(
			async () => transport,
			{ ignore_command_records: true, count: 4 },
			{ minBaseDelayMillis: 1, maxBaseDelayMillis: 1, maxAttempts: 1 },
		);

		const caughtUp = session.caughtUp();

		// Batch 1: only command records — must not yield an empty batch, still updates position and caughtUp.
		transport.push({
			ok: true,
			batch: {
				records: [fenceRecord(0), fenceRecord(1)],
				tail: { seq_num: 2, timestamp: 1001 },
			},
		});
		// Batch 2: mixed — yields only data record 2, advances position past trailing command record 3, exhausts count=4.
		transport.push({
			ok: true,
			batch: {
				records: [dataRecord(2), fenceRecord(3)],
				tail: { seq_num: 4, timestamp: 1003 },
			},
		});

		const batches: ReadBatch<"string">[] = [];
		for await (const batch of session) {
			batches.push(batch);
		}

		expect(batches).toHaveLength(1);
		expect(batches[0]?.records.map((r) => r.seqNum)).toEqual([2]);
		expect(batches[0]?.tail?.seqNum).toBe(4);
		expect(session.nextReadPosition()?.seqNum).toBe(4);
		expect(session.isCaughtUp()).toBe(true);
		await expect(caughtUp).resolves.toMatchObject({ seqNum: 2 });
	});

	it("rejects an empty batch without a tail atomically without mutating session state", async () => {
		const transport = new ManualBatchTransport();
		const session = await RetryReadBatchSession.create(
			async () => transport,
			{},
			{ minBaseDelayMillis: 1, maxBaseDelayMillis: 1, maxAttempts: 3 },
		);

		transport.push({
			ok: true,
			batch: {
				records: [dataRecord(0)],
				tail: { seq_num: 1, timestamp: 1000 },
			},
		});
		transport.push({
			ok: true,
			batch: {
				records: [],
			},
		});

		const view = session.untilCaughtUp();
		const first = await view.next();
		await view.return?.();
		expect(first).toMatchObject({
			done: false,
			value: { records: [{ seqNum: 0 }] },
		});
		expect(session.nextReadPosition()?.seqNum).toBe(1);
		expect(session.lastObservedTail()?.seqNum).toBe(1);
		expect(session.isCaughtUp()).toBe(true);

		expect((await session.untilCaughtUp().next()).done).toBe(true);
		const reader = session.getReader();
		await expect(reader.read()).rejects.toMatchObject({
			name: "ProtocolError",
		});
		reader.releaseLock();

		// State from the valid batch before the malformed one is preserved.
		expect(session.nextReadPosition()?.seqNum).toBe(1);
		expect(session.lastObservedTail()?.seqNum).toBe(1);
	});
});
