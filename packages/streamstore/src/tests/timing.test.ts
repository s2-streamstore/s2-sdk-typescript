import {
	connect,
	createServer as createNetServer,
	type Socket,
} from "node:net";
import createDebug from "debug";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Batcher } from "../batching.js";
import {
	AbortedError,
	ClientClosedError,
	ConnectionLostError,
	ProtocolError,
	ServerError,
	ValidationError,
} from "../error.js";
import * as Proto from "../generated/proto/s2.js";
import {
	AppendInput,
	AppendRecord,
	type AppendTimingEvent,
	type ReadTimingEvent,
	S2,
	S2Basin,
	S2Endpoints,
	type TimingConfig,
} from "../index.js";
import * as Redacted from "../lib/redacted.js";
import { type AppendResult, err, ok, okClose } from "../lib/result.js";
import {
	RetryAppendSession,
	RetryReadBatchSession,
	RetryReadSession,
} from "../lib/retry.js";
import {
	refillsHttp2StreamsLate,
	supportsHttp2,
} from "../lib/stream/runtime.js";
import { frameMessage } from "../lib/stream/transport/s2s/framing.js";
import type {
	TransportAppendSession,
	TransportReadEvent,
	TransportReadSession,
} from "../lib/stream/types.js";
import { ProducerImpl } from "../producer.js";
import { meteredBytes } from "../utils.js";
import {
	cleanupAfterEach,
	encodeProto,
	s2sAckFrame,
	serveHttp2,
	withinDeadline,
} from "./helpers.js";

const cleanup = cleanupAfterEach();

afterEach(() => {
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

const pos = (seqNum: number, timestamp = 1) => ({ seqNum, timestamp });
const jsonAck = (start: number, end: number, ts = 1) =>
	Response.json({
		start: { seq_num: start, timestamp: ts },
		end: { seq_num: end, timestamp: ts },
		tail: { seq_num: end, timestamp: ts },
	});
const rec = (
	seq_num: number,
	body = `r${seq_num}`,
	headers?: [string, string][],
) => ({
	seq_num,
	timestamp: seq_num + 1,
	body,
	...(headers ? { headers } : {}),
});
const batchEvent = (
	records: ReturnType<typeof rec>[],
	tailSeq: number,
): TransportReadEvent<"string"> => ({
	ok: true,
	batch: { records, tail: { seq_num: tailSeq, timestamp: tailSeq } },
});

function makeMockReadTransport(
	events: TransportReadEvent<"string">[],
): TransportReadSession<"string"> {
	let idx = 0;
	const stream = new ReadableStream<TransportReadEvent<"string">>(
		{
			pull(controller) {
				if (idx < events.length) controller.enqueue(events[idx++]!);
				else controller.close();
			},
		},
		{ highWaterMark: 0 },
	);
	return Object.assign(stream, {
		lastObservedTail: () => undefined,
		async [Symbol.asyncDispose]() {
			await stream.cancel();
		},
	}) as unknown as TransportReadSession<"string">;
}

// spec: r1 C2, C10, C12, C13, A10, R11
it("validates, snapshots, inherits, replaces, and suppresses timing configs", async () => {
	const base = new S2({
		accessToken: "test-token",
		forceTransport: "fetch",
		retry: { maxAttempts: 1 },
	});
	const baseBasin = base.basin("test-basin");
	const baseStream = baseBasin.stream("events");
	cleanup(async () => base.close());

	for (const bad of [
		null,
		"nope",
		123,
		[],
		{ onAppend: "bad" },
		{ onRead: 42 },
		{ on_append: () => {} },
		{ onApend: () => {} },
	]) {
		const timing = bad as TimingConfig;
		expect(() => new S2({ accessToken: "t", timing })).toThrow(ValidationError);
		expect(() => base.withTiming(timing)).toThrow(ValidationError);
		expect(() => baseBasin.withTiming(timing)).toThrow(ValidationError);
		expect(() => baseStream.withTiming(timing)).toThrow(ValidationError);
		expect(() => base.basin("test-basin", { timing })).toThrow(ValidationError);
		expect(() => baseBasin.stream("events", { timing })).toThrow(
			ValidationError,
		);
		expect(
			() =>
				new S2Basin("test-basin", {
					accessToken: Redacted.make("t"),
					baseUrl: "https://test-basin.b.s2.dev/v1",
					includeBasinHeader: false,
					timing,
				}),
		).toThrow(ValidationError);
	}

	// Required argument on withTiming rejects explicit undefined.
	expect(() => base.withTiming(undefined as unknown as TimingConfig)).toThrow(
		ValidationError,
	);
	expect(() =>
		baseBasin.withTiming(undefined as unknown as TimingConfig),
	).toThrow(ValidationError);
	expect(() =>
		baseStream.withTiming(undefined as unknown as TimingConfig),
	).toThrow(ValidationError);

	// ValidationError takes precedence over ClientClosedError on closed streams (C12).
	const closedStream = baseBasin.stream("closed-stream");
	await closedStream.close();
	expect(() =>
		closedStream.withTiming({ onAppend: "bad" as unknown as null }),
	).toThrow(ValidationError);
	expect(() => closedStream.withTiming({})).toThrow(ClientClosedError);

	vi.stubGlobal(
		"fetch",
		async (input: Request | string, init?: RequestInit) => {
			const req = input instanceof Request ? input : new Request(input, init);
			if (req.method === "POST") return jsonAck(0, 1);
			return Response.json({
				records: [rec(0, "hi")],
				tail: { seq_num: 1, timestamp: 1 },
			});
		},
	);

	// Public S2Basin constructor snapshots timing eagerly (C10).
	const log: string[] = [];
	const mutableTiming: { onAppend?: () => void } = {
		onAppend: () => log.push("basin-ctor:orig"),
	};
	const directBasin = new S2Basin("test-basin", {
		accessToken: Redacted.make("test-token"),
		baseUrl: "https://test-basin.b.s2.dev/v1",
		includeBasinHeader: false,
		forceTransport: "fetch",
		retryConfig: { maxAttempts: 1 },
		timing: mutableTiming,
	});
	mutableTiming.onAppend = () => log.push("basin-ctor:mutated");

	const root = new S2({
		accessToken: "test-token",
		forceTransport: "fetch",
		retry: { maxAttempts: 1 },
		timing: {
			onAppend: () => log.push("root:append"),
			onRead: () => log.push("root:read"),
		},
	});
	cleanup(async () => root.close());

	const inherited = root
		.withAccessToken("token-2")
		.basin("test-basin")
		.stream("events");
	const replaced = inherited.withTiming({
		onAppend: () => log.push("replaced:append"),
	});
	const suppressedAppend = replaced.withTiming({ onAppend: null });
	const fullyDisabled = suppressedAppend.withTiming({ onRead: null });

	const batch = AppendInput.create([AppendRecord.string({ body: "x" })]);
	await directBasin.stream("events").append(batch);
	await inherited.append(batch);
	await inherited.read({ start: { from: { seqNum: 0 } } });
	await replaced.append(batch);
	await replaced.read({ start: { from: { seqNum: 0 } } });
	await suppressedAppend.append(batch);
	await suppressedAppend.read({ start: { from: { seqNum: 0 } } });

	expect(log).toEqual([
		"basin-ctor:orig",
		"root:append",
		"root:read",
		"replaced:append",
		"root:read",
		"root:read",
	]);

	// Disabled handle reads no timing clocks on unary append() or read().
	const nowSpy = vi.spyOn(performance, "now");
	await fullyDisabled.append(batch);
	await fullyDisabled.read({ start: { from: { seqNum: 0 } } });
	expect(nowSpy).not.toHaveBeenCalled();
	nowSpy.mockRestore();
});

// spec: r1 T11, E8, A10
it("isolates observer throws, rejected promises, tampered .catch, and stateful .then getters", async () => {
	vi.stubGlobal("fetch", async () => jsonAck(0, 1));
	const batch = AppendInput.create([AppendRecord.string({ body: "x" })]);
	const s2 = new S2({
		accessToken: "test-token",
		forceTransport: "fetch",
		retry: { maxAttempts: 1 },
	});
	cleanup(async () => s2.close());
	const baseStream = s2.basin("test-basin").stream("faults");

	const unhandled: unknown[] = [];
	const onUnhandled = (reason: unknown) => unhandled.push(reason);
	process.on("unhandledRejection", onUnhandled);
	try {
		const observers: Array<() => unknown> = [
			() => {
				throw new Error("sync throw");
			},
			() => Promise.reject(new Error("ordinary reject")),
			() => {
				const p = Promise.reject(new Error("tampered catch"));
				Object.defineProperty(p, "catch", {
					value: () => {
						throw new Error("catch threw");
					},
				});
				return p;
			},
			() => {
				let reads = 0;
				return {
					get then() {
						reads += 1;
						if (reads > 1) throw new Error("read then twice");
						return (_res: unknown, rej: (e: unknown) => void) =>
							rej(new Error("thenable reject"));
					},
				};
			},
			() => {
				throw {
					[Symbol.for("nodejs.util.inspect.custom")]() {
						throw new Error("inspect threw");
					},
				};
			},
		];
		const prevDebug = createDebug.disable();
		createDebug.enable("s2:timing");
		try {
			for (const observer of observers) {
				const observed = baseStream.withTiming({
					onAppend: observer as () => void,
				});
				const ack = await observed.append(batch);
				expect(ack.start.seqNum).toBe(0);
			}
		} finally {
			createDebug.enable(prevDebug);
		}
		await new Promise((r) => setTimeout(r, 0));
		expect(unhandled).toEqual([]);
	} finally {
		process.off("unhandledRejection", onUnhandled);
	}
});

// spec: r1 A10, R11
it("emits unary append() and read() timing across retries, sparse batches, late timeouts, and callback aborts", async () => {
	vi.useFakeTimers();
	let appendCalls = 0;
	let readCalls = 0;
	let releaseLateAttempt1!: () => void;

	vi.stubGlobal(
		"fetch",
		async (input: Request | string, init?: RequestInit) => {
			const req = input instanceof Request ? input : new Request(input, init);
			if (req.method === "POST") {
				appendCalls += 1;
				if (appendCalls === 1) {
					await new Promise((r) => setTimeout(r, 15));
					return Response.json(
						{ code: "unavailable", message: "try again" },
						{ status: 503 },
					);
				}
				if (appendCalls === 2) {
					await new Promise((r) => setTimeout(r, 25));
					return jsonAck(10, 12, 100);
				}
				if (appendCalls === 3) {
					return Response.json(
						{ code: "invalid", message: "bad" },
						{ status: 400 },
					);
				}
				if (appendCalls === 4) {
					// Ignores signal so attempt 1 resolves AFTER attempt 2 has won.
					await new Promise<void>((resolve) => {
						releaseLateAttempt1 = resolve;
					});
					return jsonAck(20, 22);
				}
				await new Promise((r) => setTimeout(r, 15));
				return jsonAck(22, 24);
			}

			readCalls += 1;
			if (readCalls === 1) {
				return Response.json(
					{ code: "unavailable", message: "retry" },
					{ status: 503 },
				);
			}
			if (readCalls === 2) {
				return Response.json({
					records: [rec(10, "a"), rec(12, "bc"), rec(13, "d")],
					tail: { seq_num: 14, timestamp: 14 },
				});
			}
			if (readCalls === 3) {
				return Response.json({
					records: [],
					tail: { seq_num: 14, timestamp: 14 },
				});
			}
			if (readCalls === 4) {
				return Response.json({
					records: [rec(0, "a"), rec(1, "f", [["", "fence"]]), rec(2, "b")],
					tail: { seq_num: 3, timestamp: 3 },
				});
			}
			if (readCalls === 5) {
				return Response.json({
					records: [
						{ seq_num: Number.MAX_SAFE_INTEGER, timestamp: 1, body: "max" },
					],
				});
			}
			if (readCalls === 6) {
				const proto = encodeProto(Proto.ReadBatchSchema, {
					records: [
						{
							seqNum: BigInt(Number.MAX_SAFE_INTEGER),
							timestamp: 1n,
							body: new Uint8Array([1]),
						},
					],
				});
				return new Response(Buffer.from(proto), {
					status: 200,
					headers: { "content-type": "application/protobuf" },
				});
			}
			if (readCalls === 7) {
				return Response.json({
					records: [{ seq_num: 0, timestamp: 1, body: "a", headers: [["k"]] }],
				});
			}
			return Response.json({
				records: [
					{ seq_num: 0, timestamp: 1, body: "a", headers: [["k", 42]] },
				],
			});
		},
	);

	const appendEvents: AppendTimingEvent[] = [];
	const readEvents: ReadTimingEvent[] = [];
	const appendAc = new AbortController();
	const readAc = new AbortController();
	const s2 = new S2({
		accessToken: "test-token",
		forceTransport: "fetch",
		requestTimeoutMillis: 40,
		retry: { maxAttempts: 3, minBaseDelayMillis: 10, maxBaseDelayMillis: 10 },
		timing: {
			onAppend: (ev) => {
				appendEvents.push(ev);
				(ev.ack.start as { seqNum: number }).seqNum = 9999;
				if (appendEvents.length === 2) appendAc.abort(new Error("post-commit"));
			},
			onRead: (ev) => {
				readEvents.push(ev);
				if (readEvents.length === 2) readAc.abort(new Error("post-commit"));
			},
		},
	});
	cleanup(async () => s2.close());
	const stream = s2.basin("test-basin").stream("orders");
	const input = AppendInput.create([
		AppendRecord.string({ body: "one" }),
		AppendRecord.string({ body: "two" }),
	]);

	// 1. Retried append + ack isolation + no extra fields on returned ack.
	const p1 = stream.append(input);
	await vi.runAllTimersAsync();
	const ack1 = await p1;
	expect(ack1.start.seqNum).toBe(10);
	expect(Object.keys(ack1).sort()).toEqual(["end", "start", "tail"]);
	expect(appendEvents).toHaveLength(1);
	expect(appendEvents[0]).toMatchObject({
		operation: "append",
		basin: "test-basin",
		stream: "orders",
		meteredBytes: input.meteredBytes,
		numRecords: 2,
		sendAttempts: 2,
	});
	expect(appendEvents[0]!.records).toBeUndefined();
	expect(appendEvents[0]!.submittedAt).toBe(appendEvents[0]!.acceptedAt);
	expect(appendEvents[0]!.firstSentAt).toBeLessThan(appendEvents[0]!.sentAt);
	expect(appendEvents[0]!.ackedAt - appendEvents[0]!.sentAt).toBe(25);

	// 2. Terminal failure must not invoke onAppend.
	await expect(stream.append(input)).rejects.toThrow(ServerError);
	expect(appendEvents).toHaveLength(1);

	// 3. Late timed-out attempt + post-commit callback abort -> fires once for winner.
	const randomSpy = vi.spyOn(Math, "random").mockReturnValue(0);
	try {
		const p2 = stream.append(input, { signal: appendAc.signal });
		await vi.advanceTimersByTimeAsync(100);
		const ack2 = await p2;
		expect(ack2.start.seqNum).toBe(22);
		releaseLateAttempt1();
		await vi.advanceTimersByTimeAsync(10);
		expect(appendEvents).toHaveLength(2);
		expect(appendEvents[1]!.sendAttempts).toBe(2);
		expect(appendEvents[1]!.ackedAt - appendEvents[1]!.sentAt).toBe(15);
	} finally {
		randomSpy.mockRestore();
	}

	// 4. Retried sparse read + empty read skipped + ignoreCommandRecords + post-commit abort.
	const rp1 = stream.read({ start: { from: { seqNum: 10 } } });
	await vi.runAllTimersAsync();
	const batch1 = await rp1;
	expect(Object.keys(batch1).sort()).toEqual(["records", "tail"]);
	expect(readEvents[0]).toMatchObject({
		operation: "read",
		basin: "test-basin",
		stream: "orders",
		seqNumRanges: [
			{ start: 10, end: 11 },
			{ start: 12, end: 14 },
		],
		numRecords: 3,
		meteredBytes: meteredBytes(batch1),
		attempt: 2,
	});

	const empty = await stream.read({ start: { from: { seqNum: 14 } } });
	expect(empty.records).toHaveLength(0);
	expect(readEvents).toHaveLength(1);

	const filtered = await stream.read(
		{ start: { from: { seqNum: 0 } }, ignoreCommandRecords: true },
		{ signal: readAc.signal },
	);
	expect(filtered.records.map((r) => r.seqNum)).toEqual([0, 2]);
	expect(readEvents).toHaveLength(2);
	expect(readEvents[1]!.seqNumRanges).toEqual([
		{ start: 0, end: 1 },
		{ start: 2, end: 3 },
	]);
	expect(readEvents[1]!.numRecords).toBe(2);

	// 5. Unary read rejects records whose successor seq_num + 1 exceeds MAX_SAFE_INTEGER (R3, R11)
	//    and rejects malformed headers with ProtocolError before timing observation (E1, R11).
	await expect(
		stream.read({ start: { from: { seqNum: Number.MAX_SAFE_INTEGER } } }),
	).rejects.toMatchObject({
		name: "ProtocolError",
		message: expect.stringContaining("seq_num"),
	});
	await expect(
		stream.read(
			{ start: { from: { seqNum: Number.MAX_SAFE_INTEGER } } },
			{ as: "bytes" },
		),
	).rejects.toMatchObject({
		name: "ProtocolError",
		message: expect.stringContaining("seq_num"),
	});
	await expect(
		stream.read({ start: { from: { seqNum: 0 } } }),
	).rejects.toBeInstanceOf(ProtocolError);
	await expect(
		stream.read({ start: { from: { seqNum: 0 } } }),
	).rejects.toBeInstanceOf(ProtocolError);
	expect(readEvents).toHaveLength(2);
});

// spec: r1 A10, T11, E8
it("orders AppendSession onAppend after A9 state and before tickets, flush(), and close(), and preserves acks on reentrant abort", async () => {
	vi.useFakeTimers();

	const inFlightResolvers: Array<(result: AppendResult) => void> = [];
	let sendCalls = 0;
	const makeTransport = (): TransportAppendSession => ({
		async close() {
			return okClose();
		},
		submit(_input, onSend) {
			sendCalls += 1;
			onSend();
			if (sendCalls === 2) {
				return Promise.resolve(
					err(new ServerError({ message: "retry", status: 503 })),
				);
			}
			return new Promise<AppendResult>((resolve) =>
				inFlightResolvers.push(resolve),
			);
		},
	});

	const events: AppendTimingEvent[] = [];
	const order: string[] = [];
	const states: Array<{
		status: string;
		ackedBatches: number;
		unackedBatches: number;
	}> = [];
	let session!: RetryAppendSession;
	session = await RetryAppendSession.create(
		async () => makeTransport(),
		{ maxUnackedBytes: 1024 * 1024 },
		{
			maxAttempts: 3,
			minBaseDelayMillis: 30,
			maxBaseDelayMillis: 30,
			requestTimeoutMillis: 10_000,
		},
		"events",
		{
			op: {
				operation: "appendSession",
				basin: "test-basin",
				stream: "events",
				readOnly: false,
			},
			onAppend: (ev) => {
				events.push(ev);
				const st = session.state();
				states.push({
					status: st.status,
					ackedBatches: st.ackedBatches,
					unackedBatches: st.unackedBatches,
				});
				order.push(`cb:${ev.ack.start.seqNum}`);
				if (events.length === 1) throw new Error("boom");
			},
		},
	);

	const b1 = AppendInput.create([
		AppendRecord.string({ body: "a".repeat(700 * 1024) }),
	]);
	const b2 = AppendInput.create([
		AppendRecord.string({ body: "b".repeat(500 * 1024) }),
	]);
	const t1 = await session.submit(b1);
	const t1Ack = t1.ack().then((ack) => {
		order.push(`ticket:${ack.start.seqNum}`);
		return ack;
	});
	const flush1 = session.flush().then(() => order.push("flush:1"));

	await vi.advanceTimersByTimeAsync(10);
	const b2Accept = session.submit(b2);
	await vi.advanceTimersByTimeAsync(40);

	const randomSpy = vi.spyOn(Math, "random").mockReturnValue(0);
	try {
		inFlightResolvers.shift()!(
			ok({ start: pos(0), end: pos(1), tail: pos(1) }),
		);
		await t1Ack;
		await flush1;

		const t2 = await b2Accept;
		const t2Ack = t2.ack().then((ack) => {
			order.push(`ticket:${ack.start.seqNum}`);
			return ack;
		});
		const closing = session.close().then(() => order.push("close"));

		await vi.advanceTimersByTimeAsync(30);
		expect(inFlightResolvers).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(20);
		inFlightResolvers.shift()!(
			ok({ start: pos(1), end: pos(2), tail: pos(2) }),
		);
		await t2Ack;
		await closing;
	} finally {
		randomSpy.mockRestore();
	}

	expect(events).toHaveLength(2);
	expect(events[0]!.submittedAt).toBe(events[0]!.acceptedAt);
	expect(events[0]!.sendAttempts).toBe(1);
	expect(events[1]!.acceptedAt - events[1]!.submittedAt).toBeGreaterThanOrEqual(
		40,
	);
	expect(events[1]!.sendAttempts).toBe(2);
	expect(events[1]!.firstSentAt).toBeLessThan(events[1]!.sentAt);
	expect(events[1]!.ackedAt - events[1]!.sentAt).toBe(20);
	expect(states).toEqual([
		{ status: "open", ackedBatches: 1, unackedBatches: 1 },
		{ status: "closed", ackedBatches: 2, unackedBatches: 0 },
	]);
	expect(order.indexOf("cb:0")).toBeGreaterThanOrEqual(0);
	expect(order.indexOf("cb:0")).toBeLessThan(order.indexOf("ticket:0"));
	expect(order.indexOf("cb:0")).toBeLessThan(order.indexOf("flush:1"));
	expect(order.indexOf("cb:1")).toBeGreaterThanOrEqual(0);
	expect(order.indexOf("cb:1")).toBeLessThan(order.indexOf("ticket:1"));
	expect(order.indexOf("cb:1")).toBeLessThan(order.indexOf("close"));

	// Reentrant abort inside onAppend preserves committed batch 0 on ticket and readable.
	vi.useRealTimers();
	const resolvers: Array<(r: AppendResult) => void> = [];
	const ac = new AbortController();
	const abortEvents: AppendTimingEvent[] = [];
	const abortSession = await RetryAppendSession.create(
		async () => ({
			async close() {
				return okClose();
			},
			submit(_input, onSend) {
				onSend();
				return new Promise<AppendResult>((r) => resolvers.push(r));
			},
		}),
		undefined,
		{ maxAttempts: 1, requestTimeoutMillis: 10_000 },
		"events",
		{
			signal: ac.signal,
			op: { operation: "appendSession", stream: "events", readOnly: false },
			onAppend: (ev) => {
				abortEvents.push(ev);
				ac.abort(new Error("stop after first ack"));
			},
		},
	);
	const readableAcks: number[] = [];
	const readerDone = (async () => {
		try {
			for await (const ack of abortSession.readable)
				readableAcks.push(ack.start.seqNum);
		} catch {
			// Expected abort error for batch 2.
		}
	})();
	const at1 = await abortSession.submit(
		AppendInput.create([AppendRecord.string({ body: "first" })]),
	);
	const at2 = await abortSession.submit(
		AppendInput.create([AppendRecord.string({ body: "second" })]),
	);
	resolvers[0]!(ok({ start: pos(0), end: pos(1), tail: pos(1) }));
	expect((await at1.ack()).start.seqNum).toBe(0);
	await expect(at2.ack()).rejects.toThrow();
	await readerDone;
	// Session failed pending batch 2, so subsequent flush() must still reject (A7).
	await expect(abortSession.flush()).rejects.toBeInstanceOf(AbortedError);
	await expect(abortSession.close()).rejects.toBeInstanceOf(AbortedError);
	expect(abortEvents).toHaveLength(1);
	expect(readableAcks).toEqual([0]);

	// Reentrant flush() called inside onAppend on the final batch settles after covered tickets (A7, A10).
	const flushOrder: string[] = [];
	let flushResolver!: (result: AppendResult) => void;
	let markFlushSent!: () => void;
	const flushSent = new Promise<void>((r) => {
		markFlushSent = r;
	});
	let flushSess!: RetryAppendSession;
	let reentrantFlush!: Promise<void>;
	flushSess = await RetryAppendSession.create(
		async () => ({
			async close() {
				return okClose();
			},
			submit(_input, onSend) {
				onSend();
				return new Promise<AppendResult>((r) => {
					flushResolver = r;
					markFlushSent();
				});
			},
		}),
		undefined,
		{ maxAttempts: 1, requestTimeoutMillis: 10_000 },
		"events",
		{
			op: { operation: "appendSession", stream: "events", readOnly: false },
			onAppend: () => {
				flushOrder.push("cb");
				reentrantFlush = flushSess.flush().then(() => {
					flushOrder.push("flush");
				});
			},
		},
	);
	const ft = await flushSess.submit(
		AppendInput.create([AppendRecord.string({ body: "only" })]),
	);
	const ftDone = ft.ack().then(() => {
		flushOrder.push("ticket");
	});
	await flushSent;
	flushResolver(ok({ start: pos(0), end: pos(1), tail: pos(1) }));
	await Promise.all([ftDone, reentrantFlush]);
	await flushSess.close();
	expect(flushOrder).toEqual(["cb", "ticket", "flush"]);
});

// spec: r1 A5d, A10
it("emits Producer onAppend once per batch and isolates A5d packing from slow observers", async () => {
	vi.useFakeTimers();
	const pending: Array<{
		count: number;
		resolve: (result: AppendResult) => void;
	}> = [];
	const events: AppendTimingEvent[] = [];
	const order: string[] = [];
	const states: Array<{ ackedRecords: number; unackedRecords: number }> = [];
	let producer!: ProducerImpl;
	let t0!: Awaited<ReturnType<ProducerImpl["submit"]>>;
	let ticketRaceDuringCb: unknown;

	const session = await RetryAppendSession.create(
		async () => ({
			singleFlight: true,
			async close() {
				return okClose();
			},
			submit(input, onSend) {
				onSend();
				return new Promise<AppendResult>((resolve) =>
					pending.push({ count: input.records.length, resolve }),
				);
			},
		}),
		undefined,
		{ maxAttempts: 1, requestTimeoutMillis: 10_000 },
		"tokens",
		{
			singleFlight: true,
			op: {
				operation: "producer",
				basin: "demo-basin",
				stream: "tokens",
				readOnly: false,
			},
			onAppend: (ev) => {
				events.push(ev);
				const st = producer.state();
				states.push({
					ackedRecords: st.ackedRecords,
					unackedRecords: st.unackedRecords,
				});
				order.push(`cb:${ev.ack.start.seqNum}`);
				if (ev.ack.start.seqNum === 0) {
					// Ticket must still be unsettled while onAppend is running (A10).
					void Promise.race([t0.ack(), Promise.resolve("pending")]).then(
						(winner) => {
							ticketRaceDuringCb = winner;
						},
					);
					// Slow observer must not inflate batch 2's A5d completion timestamp.
					vi.advanceTimersByTime(100);
				}
			},
		},
	);
	producer = new ProducerImpl(new Batcher({ lingerMillis: 5 }), session);

	t0 = await producer.submit(AppendRecord.string({ body: "w0" }));
	const p0 = t0.ack().then((ack) => {
		order.push(`ticket:${ack.seqNum}`);
		return ack;
	});
	await vi.advanceTimersByTimeAsync(5);
	expect(pending).toHaveLength(1);

	await vi.advanceTimersByTimeAsync(10);
	const t1 = await producer.submit(AppendRecord.string({ body: "w1" }));
	await vi.advanceTimersByTimeAsync(20);
	const t2 = await producer.submit(AppendRecord.string({ body: "w2" }));
	await vi.advanceTimersByTimeAsync(30);
	expect(pending).toHaveLength(1);

	const p1 = t1.ack().then((ack) => {
		order.push(`ticket:${ack.seqNum}`);
		return ack;
	});
	const p2 = t2.ack().then((ack) => {
		order.push(`ticket:${ack.seqNum}`);
		return ack;
	});

	pending.shift()!.resolve(ok({ start: pos(0), end: pos(1), tail: pos(1) }));
	await p0;
	await vi.advanceTimersByTimeAsync(0);
	expect(pending.map((p) => p.count)).toEqual([2]);

	const flushDone = producer.flush().then(() => order.push("flush"));
	await vi.advanceTimersByTimeAsync(12);
	pending.shift()!.resolve(ok({ start: pos(1), end: pos(3), tail: pos(3) }));
	await Promise.all([p1, p2, flushDone]);
	await producer.close();

	expect(events).toHaveLength(2);
	expect(events.every((e) => e.operation === "producer")).toBe(true);
	const ev2 = events[1]!;
	expect(ev2.operation).toBe("producer");
	if (ev2.operation === "producer") {
		expect(ev2.records.map((r) => r.seqNum)).toEqual([1, 2]);
		expect(ev2.records[0]!.acceptedAt).toBe(ev2.records[0]!.submittedAt);
		expect(ev2.records[1]!.acceptedAt).toBe(ev2.records[1]!.submittedAt);
		expect(ev2.submittedAt - ev2.records[0]!.acceptedAt).toBe(50);
		expect(ev2.submittedAt - ev2.records[1]!.acceptedAt).toBe(30);
	}
	expect(ev2.submittedAt).toBe(ev2.acceptedAt);
	expect(ev2.ackedAt - ev2.sentAt).toBe(12);
	expect(states).toEqual([
		{ ackedRecords: 1, unackedRecords: 2 },
		{ ackedRecords: 3, unackedRecords: 0 },
	]);
	expect(order.indexOf("cb:0")).toBe(0);
	expect(ticketRaceDuringCb).toBe("pending");
	expect(order.indexOf("cb:1")).toBeGreaterThan(0);
	expect(order.indexOf("cb:1")).toBeLessThan(order.indexOf("ticket:1"));
	expect(order.indexOf("cb:1")).toBeLessThan(order.indexOf("flush"));
});

// spec: r1 R11, R7, R9, T11, E8
it("emits ReadSession and ReadBatchSession R11 events with sparse ranges, attempt tracking, filtering, and safe reentrant abort", async () => {
	const readEvents: ReadTimingEvent[] = [];
	const states: Array<{
		nextSeqNum: number | undefined;
		isCaughtUp: boolean;
	}> = [];
	let attemptIdx = 0;
	const attempts: TransportReadEvent<"string">[][] = [
		[
			batchEvent([rec(0), rec(1)], 2),
			{ ok: false, error: new ConnectionLostError("drop 1") },
		],
		[
			batchEvent([rec(2), rec(4)], 5),
			batchEvent([rec(5)], 6),
			{ ok: false, error: new ConnectionLostError("drop 2") },
		],
		[batchEvent([], 6), batchEvent([rec(6)], 7)],
	];

	let session!: RetryReadSession<"string">;
	session = await RetryReadSession.create(
		async () => makeMockReadTransport(attempts[attemptIdx++] ?? []),
		{ seq_num: 0, count: 6 },
		{ maxAttempts: 3, minBaseDelayMillis: 0, maxBaseDelayMillis: 0 },
		{
			op: {
				operation: "readSession",
				basin: "test-basin",
				stream: "events",
				readOnly: true,
			},
			onRead: (ev) => {
				readEvents.push(ev);
				states.push({
					nextSeqNum: session.nextSeqNum(),
					isCaughtUp: session.isCaughtUp(),
				});
				if (ev.attempt === 2) throw new Error("observer fault");
			},
		},
	);

	const delivered: number[] = [];
	for await (const r of session) delivered.push(r.seqNum);
	expect(delivered).toEqual([0, 1, 2, 4, 5, 6]);
	expect(readEvents.map((e) => e.attempt)).toEqual([1, 2, 1, 1]);
	expect(readEvents.map((e) => e.seqNumRanges)).toEqual([
		[{ start: 0, end: 2 }],
		[
			{ start: 2, end: 3 },
			{ start: 4, end: 5 },
		],
		[{ start: 5, end: 6 }],
		[{ start: 6, end: 7 }],
	]);
	expect(states[0]).toEqual({ nextSeqNum: 1, isCaughtUp: false });
	expect(states[2]).toEqual({ nextSeqNum: 6, isCaughtUp: true });

	// Exhausted batch sees isOpen() === false inside onRead and ignores abort (R7, R9).
	const exhaustedAc = new AbortController();
	const openStates: boolean[] = [];
	let exhaustedSession!: RetryReadBatchSession<"string">;
	exhaustedSession = await RetryReadBatchSession.create(
		async () => makeMockReadTransport([batchEvent([rec(0), rec(1)], 2)]),
		{ seq_num: 0, count: 2 },
		{ maxAttempts: 1 },
		{
			signal: exhaustedAc.signal,
			op: { operation: "readBatchSession", stream: "events", readOnly: true },
			onRead: () => {
				openStates.push(exhaustedSession.isOpen());
				exhaustedAc.abort(new Error("abort on exhausted"));
			},
		},
	);
	const exhaustedBatches: number[][] = [];
	for await (const b of exhaustedSession) {
		exhaustedBatches.push(b.records.map((r) => r.seqNum));
	}
	expect(openStates).toEqual([false]);
	expect(exhaustedBatches).toEqual([[0, 1]]);
	expect(exhaustedSession.nextSeqNum()).toBe(2);

	// Non-exhausting abort inside onRead still delivers the item counted by nextSeqNum() (R7a).
	for (const kind of ["record", "batch"] as const) {
		const ac = new AbortController();
		const three = [batchEvent([rec(0), rec(1), rec(2)], 3)];
		const opts = {
			signal: ac.signal,
			op: {
				operation: kind === "record" ? "readSession" : "readBatchSession",
				stream: "events",
				readOnly: true,
			},
			onRead: () => ac.abort(new Error("abort mid-batch")),
		};
		const s =
			kind === "record"
				? await RetryReadSession.create(
						async () => makeMockReadTransport(three),
						{ seq_num: 0 },
						{ maxAttempts: 1 },
						opts,
					)
				: await RetryReadBatchSession.create(
						async () => makeMockReadTransport(three),
						{ seq_num: 0 },
						{ maxAttempts: 1 },
						opts,
					);
		const seen: number[] = [];
		await expect(
			(async () => {
				if (kind === "record") {
					for await (const r of s as RetryReadSession<"string">)
						seen.push(r.seqNum);
				} else {
					for await (const b of s as RetryReadBatchSession<"string">)
						seen.push(...b.records.map((r) => r.seqNum));
				}
			})(),
		).rejects.toThrow(AbortedError);
		expect(seen).toEqual(kind === "record" ? [0] : [0, 1, 2]);
		expect(s.nextSeqNum()).toBe(kind === "record" ? 1 : 3);
	}

	// ignoreCommandRecords excludes hidden command records and skips command-only batches.
	const filteredEvents: ReadTimingEvent[] = [];
	const filtered = await RetryReadSession.create(
		async () =>
			makeMockReadTransport([
				batchEvent([rec(0, "d0"), rec(1, "tok", [["", "fence"]]), rec(2)], 3),
				batchEvent([rec(3, "tok2", [["", "fence"]])], 4),
			]),
		{ seq_num: 0, count: 4, ignore_command_records: true },
		{ maxAttempts: 1 },
		{
			op: { operation: "readSession", stream: "events", readOnly: true },
			onRead: (ev) => filteredEvents.push(ev),
		},
	);
	const visible: number[] = [];
	for await (const r of filtered) visible.push(r.seqNum);
	expect(visible).toEqual([0, 2]);
	expect(filteredEvents).toHaveLength(1);
	expect(filteredEvents[0]!.seqNumRanges).toEqual([
		{ start: 0, end: 1 },
		{ start: 2, end: 3 },
	]);
	expect(filteredEvents[0]!.numRecords).toBe(2);
});

// spec: r1 C10, A5d, A10, R11
it("wires public fetch sessions, isolates ack mutation, avoids extra clock reads, and delivers committed readable acks on reentrant abort", async () => {
	vi.useFakeTimers();

	let nextSeq = 0;
	const postReleases: Array<() => void> = [];
	const fetchObservedAt: number[] = [];
	let trackFetchAt = true;
	vi.stubGlobal(
		"fetch",
		async (input: Request | string, init?: RequestInit) => {
			const req = input instanceof Request ? input : new Request(input, init);
			if (req.headers.get("accept") === "text/event-stream") {
				const sse =
					'event: batch\ndata: {"records":[{"seq_num":0,"timestamp":1,"body":"hi"}],"tail":{"seq_num":1,"timestamp":1}}\n\nevent: done\ndata: [DONE]\n\n';
				return new Response(sse, {
					status: 200,
					headers: { "content-type": "text/event-stream" },
				});
			}
			if (trackFetchAt) fetchObservedAt.push(performance.now());
			await new Promise<void>((resolve) => postReleases.push(resolve));
			const start = nextSeq;
			const parsed = (await req.json()) as { records: unknown[] };
			nextSeq += parsed.records.length;
			return jsonAck(start, nextSeq);
		},
	);

	// Getter snapshotting on TimingConfig (C10) + ack mutation isolation.
	const appendEvents: AppendTimingEvent[] = [];
	const readEvents: ReadTimingEvent[] = [];
	let appendReads = 0;
	const timingOpts: TimingConfig = {
		get onAppend() {
			appendReads += 1;
			return appendReads === 1
				? (ev: AppendTimingEvent) => {
						appendEvents.push(ev);
						(ev.ack.start as { seqNum: number }).seqNum = 9999;
					}
				: () => {
						throw new Error("should have been snapshotted");
					};
		},
		onRead: (ev) => readEvents.push(ev),
	};

	const s2 = new S2({
		accessToken: "test-token",
		forceTransport: "fetch",
		retry: { maxAttempts: 1 },
		requestTimeoutMillis: 10_000,
	});
	cleanup(async () => s2.close());
	const stream = s2
		.basin("test-basin")
		.stream("fetch-stream", { timing: timingOpts });
	expect(appendReads).toBe(1);

	// 1. Public fetch AppendSession + ack isolation + sentAt recorded after serialization.
	const origStringify = JSON.stringify;
	const stringifySpy = vi
		.spyOn(JSON, "stringify")
		.mockImplementation((...a) => {
			vi.advanceTimersByTime(3);
			return origStringify(...(a as [unknown]));
		});
	try {
		const session = await stream.appendSession();
		const sTicket = await session.submit(
			AppendInput.create([AppendRecord.string({ body: "s0" })]),
		);
		await vi.advanceTimersByTimeAsync(10);
		postReleases.shift()!();
		const sAck = await sTicket.ack();
		expect(sAck.start.seqNum).toBe(0);
		expect(session.state().lastAck?.start.seqNum).toBe(0);
		// sentAt must match fetch() handoff (after 3ms serialization), not pre-serialization submit.
		expect(appendEvents[0]!.sentAt).toBe(fetchObservedAt[0]);
		expect(appendEvents[0]!.sentAt - appendEvents[0]!.acceptedAt).toBe(3);
		await session.close();
	} finally {
		stringifySpy.mockRestore();
	}

	// 2. Public fetch Producer under maxUnackedBytes backpressure + ack isolation.
	const producer = await stream.producer({
		lingerMillis: 5,
		maxBatchBytes: 512 * 1024,
		maxUnackedBytes: 1024 * 1024,
	});
	const big = "x".repeat(400 * 1024);
	const pt1 = await producer.submit(AppendRecord.string({ body: big }));
	await vi.advanceTimersByTimeAsync(5);
	const pt2 = await producer.submit(AppendRecord.string({ body: big }));
	await vi.advanceTimersByTimeAsync(20);
	const pt3Pending = producer.submit(AppendRecord.string({ body: big }));
	await vi.advanceTimersByTimeAsync(35);

	postReleases.shift()!();
	const pack1 = await pt1.ack();
	expect(pack1.seqNum).toBe(1);
	expect(pack1.batch.start.seqNum).toBe(1);
	const pt3 = await pt3Pending;
	await vi.advanceTimersByTimeAsync(0);
	const closing = producer.close();
	for (let i = 0; i < 4 && postReleases.length > 0; i++) {
		postReleases.shift()!();
		await vi.advanceTimersByTimeAsync(10);
	}
	await closing;
	await Promise.all([pt2.ack(), pt3.ack()]);

	const prodEvents = appendEvents.filter((e) => e.operation === "producer");
	const r3Event = prodEvents.find((e) =>
		e.records.some((r) => r.seqNum === 3),
	)!;
	const r3Rec = r3Event.records.find((r) => r.seqNum === 3)!;
	expect(r3Rec.acceptedAt - r3Rec.submittedAt).toBeGreaterThanOrEqual(35);

	// 3. Public fetch ReadSession & ReadBatchSession (SSE).
	for await (const _ of await stream.readSession({
		start: { from: { seqNum: 0 } },
		stop: { limits: { count: 1 } },
	})) {
		// drain
	}
	for await (const _ of await stream.readBatchSession({
		start: { from: { seqNum: 0 } },
		stop: { limits: { count: 1 } },
	})) {
		// drain
	}
	expect(readEvents.map((e) => e.operation)).toEqual([
		"readSession",
		"readBatchSession",
	]);

	// 3b. Unary plain-fetch append() also records sentAt after serialization.
	const unaryStringifySpy = vi
		.spyOn(JSON, "stringify")
		.mockImplementation((...a) => {
			vi.advanceTimersByTime(4);
			return origStringify(...(a as [unknown]));
		});
	try {
		const unaryPromise = stream.append(
			AppendInput.create([AppendRecord.string({ body: "u0" })]),
		);
		await vi.advanceTimersByTimeAsync(10);
		postReleases.shift()!();
		await unaryPromise;
		const unaryEv = appendEvents.at(-1)!;
		expect(unaryEv.operation).toBe("append");
		expect(unaryEv.sentAt).toBe(fetchObservedAt.at(-1));
		expect(unaryEv.sentAt - unaryEv.acceptedAt).toBe(4);
	} finally {
		unaryStringifySpy.mockRestore();
	}

	// 4. Disabled Producer reads no more clocks than an unconfigured baseline.
	trackFetchAt = false;
	const countClockCalls = async (target: typeof stream) => {
		const spy = vi.spyOn(performance, "now");
		try {
			const p = await target.producer({ lingerMillis: 0 });
			const t = await p.submit(AppendRecord.string({ body: "no-timing" }));
			await vi.advanceTimersByTimeAsync(0);
			postReleases.shift()!();
			await t.ack();
			await p.close();
			return spy.mock.calls.length;
		} finally {
			spy.mockRestore();
		}
	};
	const baselineCalls = await countClockCalls(
		s2.basin("test-basin").stream("unconfigured"),
	);
	const suppressedCalls = await countClockCalls(
		stream.withTiming({ onAppend: null, onRead: null }),
	);
	expect(suppressedCalls).toBe(baselineCalls);

	// 5. Reentrant abort in Producer onAppend preserves all committed records of a multi-record batch on readable,
	//    and rejects reader.closed immediately once the last committed record is delivered.
	const abortEvents: AppendTimingEvent[] = [];
	const prodAbort = new AbortController();
	const aProd = await stream
		.withTiming({
			onAppend: (ev) => {
				abortEvents.push(ev);
				prodAbort.abort(new Error("abort producer on batch 1"));
			},
		})
		.producer(
			{ lingerMillis: 0, maxBatchRecords: 2 },
			{ signal: prodAbort.signal },
		);
	const aReader = aProd.readable.getReader();
	const firstRead = aReader.read();
	const at1a = await aProd.submit(AppendRecord.string({ body: "p0a" }));
	const at1b = await aProd.submit(AppendRecord.string({ body: "p0b" }));
	const at2 = await aProd.submit(AppendRecord.string({ body: "p1" }));
	await vi.advanceTimersByTimeAsync(0);
	postReleases.shift()!();
	const [pAck1a, pAck1b] = await Promise.all([at1a.ack(), at1b.ack()]);
	expect([pAck1a.seqNum, pAck1b.seqNum]).toEqual([nextSeq - 2, nextSeq - 1]);
	await expect(at2.ack()).rejects.toThrow();
	expect((await firstRead).value?.seqNum).toBe(pAck1a.seqNum);
	expect((await aReader.read()).value?.seqNum).toBe(pAck1b.seqNum);
	await expect(aReader.closed).rejects.toBeInstanceOf(AbortedError);
	await expect(aReader.read()).rejects.toBeInstanceOf(AbortedError);
	await expect(aProd.close()).rejects.toBeInstanceOf(AbortedError);
	expect(abortEvents).toHaveLength(1);

	// 5b. Releasing a pending readable reader after pull starts + reentrant abort preserves
	//     the committed ack and settles the replacement reader's closed promise without an extra read.
	const relAbort = new AbortController();
	const rProd = await stream
		.withTiming({
			onAppend: () => relAbort.abort(new Error("abort after releaseLock")),
		})
		.producer(
			{ lingerMillis: 0, maxBatchRecords: 1 },
			{ signal: relAbort.signal },
		);
	const r1 = rProd.readable.getReader();
	const abandonedRead = r1.read().catch(() => {});
	const rt1 = await rProd.submit(AppendRecord.string({ body: "rel0" }));
	const rt2 = await rProd.submit(AppendRecord.string({ body: "rel1" }));
	await vi.advanceTimersByTimeAsync(0);
	r1.releaseLock();
	await abandonedRead;
	postReleases.shift()!();
	const rAck1 = await rt1.ack();
	await expect(rt2.ack()).rejects.toThrow();
	const r2 = rProd.readable.getReader();
	expect((await r2.read()).value?.seqNum).toBe(rAck1.seqNum);
	await expect(r2.closed).rejects.toBeInstanceOf(AbortedError);
	await expect(r2.read()).rejects.toBeInstanceOf(AbortedError);
	await expect(rProd.close()).rejects.toBeInstanceOf(AbortedError);

	// 6. Reentrant Producer.flush() inside onAppend on the final batch settles after covered tickets (A7, A10).
	const pFlushOrder: string[] = [];
	let pReentrantFlush!: Promise<void>;
	let fProd!: Awaited<ReturnType<typeof stream.producer>>;
	fProd = await stream
		.withTiming({
			onAppend: () => {
				pFlushOrder.push("cb");
				pReentrantFlush = fProd.flush().then(() => {
					pFlushOrder.push("flush");
				});
			},
		})
		.producer({ lingerMillis: 0, maxBatchRecords: 1 });
	const pft = await fProd.submit(AppendRecord.string({ body: "f0" }));
	const pftDone = pft.ack().then(() => {
		pFlushOrder.push("ticket");
	});
	await vi.advanceTimersByTimeAsync(0);
	postReleases.shift()!();
	await Promise.all([pftDone, pReentrantFlush]);
	await fProd.close();
	expect(pFlushOrder).toEqual(["cb", "ticket", "flush"]);
});

// spec: r1 C13, A10, R11
describe.skipIf(!supportsHttp2())("timing callbacks over HTTP/2 (s2s)", () => {
	it("excludes pre-send connection failures from sendAttempts on unary append() and s2s AppendSession", async () => {
		const h2Server = await serveHttp2((stream, headers) => {
			if (headers["content-type"] === "s2s/proto") {
				stream.respond({ ":status": 200, "content-type": "s2s/proto" });
				let seq = 0;
				stream.on("data", () => {
					const start = seq;
					seq += 1;
					stream.write(s2sAckFrame(start, seq));
				});
				return;
			}
			stream.on("data", () => {});
			stream.on("end", () => {
				stream.respond({ ":status": 200, "content-type": "application/json" });
				stream.end(
					JSON.stringify({
						start: { seq_num: 0, timestamp: 1 },
						end: { seq_num: 1, timestamp: 1 },
						tail: { seq_num: 1, timestamp: 1 },
					}),
				);
			});
		});
		cleanup(() => h2Server.close());

		const h2Port = Number(new URL(h2Server.origin).port);
		let connections = 0;
		const proxySockets = new Set<Socket>();
		const proxy = createNetServer((clientSocket) => {
			connections += 1;
			if (connections === 1 || connections === 3) {
				clientSocket.destroy();
				return;
			}
			const upstream = connect(h2Port, "127.0.0.1");
			for (const sock of [clientSocket, upstream]) {
				proxySockets.add(sock);
				sock.on("error", () => {});
				sock.on("close", () => proxySockets.delete(sock));
			}
			clientSocket.on("close", () => upstream.destroy());
			upstream.on("close", () => clientSocket.destroy());
			clientSocket.pipe(upstream);
			upstream.pipe(clientSocket);
		});
		const proxyOrigin = await new Promise<string>((resolve) => {
			proxy.listen(0, "127.0.0.1", () => {
				const addr = proxy.address();
				resolve(
					`http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`,
				);
			});
		});
		cleanup(
			() =>
				new Promise<void>((resolve) => {
					for (const sock of proxySockets) sock.destroy();
					proxy.close(() => resolve());
				}),
		);

		const unaryEvents: AppendTimingEvent[] = [];
		const s2Unary = new S2({
			accessToken: "test-token",
			endpoints: S2Endpoints.single(proxyOrigin),
			forceTransport: "s2s",
			retry: { maxAttempts: 3, minBaseDelayMillis: 25, maxBaseDelayMillis: 25 },
			timing: { onAppend: (ev) => unaryEvents.push(ev) },
		});
		cleanup(async () => s2Unary.close());

		await withinDeadline(
			s2Unary
				.basin("test-basin")
				.stream("pre-send-unary")
				.append(AppendInput.create([AppendRecord.string({ body: "u0" })])),
		);
		expect(unaryEvents).toHaveLength(1);
		expect(unaryEvents[0]!.sendAttempts).toBe(1);
		expect(unaryEvents[0]!.firstSentAt).toBe(unaryEvents[0]!.sentAt);
		expect(
			unaryEvents[0]!.firstSentAt - unaryEvents[0]!.acceptedAt,
		).toBeGreaterThanOrEqual(20);

		const sessionEvents: AppendTimingEvent[] = [];
		const s2Session = new S2({
			accessToken: "test-token",
			endpoints: S2Endpoints.single(proxyOrigin),
			forceTransport: "s2s",
			retry: { maxAttempts: 3, minBaseDelayMillis: 25, maxBaseDelayMillis: 25 },
			timing: { onAppend: (ev) => sessionEvents.push(ev) },
		});
		cleanup(async () => s2Session.close());

		const sess = await s2Session
			.basin("test-basin")
			.stream("pre-send-sess")
			.appendSession();
		const ticket = await sess.submit(
			AppendInput.create([AppendRecord.string({ body: "s0" })]),
		);
		await withinDeadline(ticket.ack());
		await sess.close();

		expect(sessionEvents).toHaveLength(1);
		expect(sessionEvents[0]!.sendAttempts).toBe(1);
		expect(sessionEvents[0]!.firstSentAt).toBe(sessionEvents[0]!.sentAt);
		expect(
			sessionEvents[0]!.firstSentAt - sessionEvents[0]!.acceptedAt,
		).toBeGreaterThanOrEqual(20);
	});

	it("correlates same-process Producer and ReadBatchSession E2E timings over s2s", async () => {
		const readFrame = (seqNum: number, body: string) =>
			Buffer.from(
				frameMessage({
					terminal: false,
					body: encodeProto(Proto.ReadBatchSchema, {
						records: [
							{
								seqNum: BigInt(seqNum),
								timestamp: 100n + BigInt(seqNum),
								body: new TextEncoder().encode(body),
							},
						],
						tail: {
							seqNum: BigInt(seqNum + 1),
							timestamp: 100n + BigInt(seqNum),
						},
					}),
				}),
			);
		const heartbeatFrame = (tailSeq: number) =>
			Buffer.from(
				frameMessage({
					terminal: false,
					body: encodeProto(Proto.ReadBatchSchema, {
						records: [],
						tail: { seqNum: BigInt(tailSeq), timestamp: 100n },
					}),
				}),
			);

		let liveReadStream:
			| { write: (buf: Buffer) => void; end: () => void }
			| undefined;
		let seq = 0;

		const server = await serveHttp2((stream, headers) => {
			if (headers[":method"] === "GET" && headers[":path"]?.endsWith("/tail")) {
				stream.respond({ ":status": 200, "content-type": "application/json" });
				stream.end(JSON.stringify({ tail: { seq_num: seq, timestamp: 100 } }));
				return;
			}
			if (headers[":method"] === "GET") {
				stream.respond({ ":status": 200, "content-type": "s2s/proto" });
				stream.write(heartbeatFrame(seq));
				liveReadStream = stream;
				return;
			}
			stream.respond({ ":status": 200, "content-type": "s2s/proto" });
			stream.on("data", () => {
				const start = seq;
				seq += 1;
				liveReadStream?.write(readFrame(start, `msg-${start}`));
				stream.write(s2sAckFrame(start, seq));
			});
		});
		cleanup(() => server.close());

		const appendEvents: AppendTimingEvent[] = [];
		const readEvents: ReadTimingEvent[] = [];
		const s2 = new S2({
			accessToken: "test-token",
			endpoints: S2Endpoints.single(server.origin),
			forceTransport: "s2s",
			retry: { maxAttempts: 1 },
		});
		cleanup(async () => s2.close());

		const baseStream = s2.basin("test-basin").stream("e2e");
		const observed = baseStream.withTiming({
			onAppend: (ev) => appendEvents.push(ev),
			onRead: (ev) => readEvents.push(ev),
		});

		// Derived withTiming stream shares the parent handle's pooled HTTP/2 connection (C13).
		await withinDeadline(baseStream.checkTail());
		await withinDeadline(observed.checkTail());
		expect(server.sessionCount()).toBe(1);

		const reader = await observed.readBatchSession({
			start: { from: { tailOffset: 0 } },
		});
		for await (const _ of reader.untilCaughtUp()) {
			// Wait for initial heartbeat.
		}
		expect(readEvents).toHaveLength(0);

		const producer = await observed.producer({ lingerMillis: 0 });
		const ticket = await producer.submit(
			AppendRecord.string({ body: "msg-0" }),
		);
		await withinDeadline(ticket.ack());

		const iterator = reader[Symbol.asyncIterator]();
		const first = await withinDeadline(iterator.next());
		expect(first.done).toBe(false);
		expect(first.value?.records[0]?.seqNum).toBe(0);

		await producer.close();
		await iterator.return?.();

		expect(server.sessionCount()).toBe(refillsHttp2StreamsLate() ? 3 : 1);
		expect(appendEvents).toHaveLength(1);
		expect(readEvents).toHaveLength(1);
		const a = appendEvents[0]!;
		const r = readEvents[0]!;
		expect(a.operation).toBe("producer");
		expect(r.operation).toBe("readBatchSession");
		if (a.operation === "producer") expect(a.records[0]?.seqNum).toBe(0);
		expect(r.seqNumRanges).toEqual([{ start: 0, end: 1 }]);
		expect(a.submittedAt).toBeLessThanOrEqual(a.acceptedAt);
		expect(a.acceptedAt).toBeLessThanOrEqual(a.firstSentAt);
		expect(a.firstSentAt).toBeLessThanOrEqual(a.sentAt);
		expect(a.sentAt).toBeLessThanOrEqual(a.ackedAt);
		expect(r.receivedAt).toBeGreaterThanOrEqual(a.sentAt);
	});
});
