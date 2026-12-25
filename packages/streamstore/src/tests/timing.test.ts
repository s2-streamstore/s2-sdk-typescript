import {
	connect,
	createServer as createNetServer,
	type Socket,
} from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Batcher } from "../batching.js";
import {
	AbortedError,
	ClientClosedError,
	ConnectionLostError,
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
	S2Endpoints,
	type TimingConfig,
} from "../index.js";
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

function makeMockReadTransport(
	events: TransportReadEvent<"string">[],
): TransportReadSession<"string"> {
	let idx = 0;
	const stream = new ReadableStream<TransportReadEvent<"string">>(
		{
			pull(controller) {
				if (idx < events.length) {
					controller.enqueue(events[idx++]!);
				} else {
					controller.close();
				}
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

// spec: r1 C2, C12, C13, A10, R11
it("validates timing configs eagerly, inherits/replaces/suppresses callbacks across derived handles, and avoids reading clocks when disabled", async () => {
	const base = new S2({
		accessToken: "test-token",
		forceTransport: "fetch",
		retry: { maxAttempts: 1 },
	});
	const baseBasin = base.basin("test-basin");
	const baseStream = baseBasin.stream("events");
	cleanup(async () => base.close());

	const invalidConfigs: unknown[] = [
		null,
		"nope",
		123,
		[],
		{ onAppend: "not-a-fn" },
		{ onRead: 42 },
	];
	for (const bad of invalidConfigs) {
		const timing = bad as TimingConfig;
		expect(() => new S2({ accessToken: "t", timing })).toThrow(ValidationError);
		expect(() => base.withTiming(timing)).toThrow(ValidationError);
		expect(() => baseBasin.withTiming(timing)).toThrow(ValidationError);
		expect(() => baseStream.withTiming(timing)).toThrow(ValidationError);
		expect(() => base.basin("test-basin", { timing })).toThrow(ValidationError);
		expect(() => baseBasin.stream("events", { timing })).toThrow(
			ValidationError,
		);
	}

	// ValidationError takes precedence over ClientClosedError on closed stream handles (C12).
	const closedStream = baseBasin.stream("closed-stream");
	await closedStream.close();
	expect(() =>
		closedStream.withTiming({ onAppend: "bad" as unknown as null }),
	).toThrow(ValidationError);
	expect(() => closedStream.withTiming({})).toThrow(ClientClosedError);

	// Mock fetch for append + read across derived handles.
	vi.stubGlobal(
		"fetch",
		async (input: Request | string, init?: RequestInit) => {
			const req = input instanceof Request ? input : new Request(input, init);
			if (req.method === "POST") {
				return Response.json({
					start: { seq_num: 0, timestamp: 1 },
					end: { seq_num: 1, timestamp: 1 },
					tail: { seq_num: 1, timestamp: 1 },
				});
			}
			return Response.json({
				records: [{ seq_num: 0, timestamp: 1, body: "hi" }],
				tail: { seq_num: 1, timestamp: 1 },
			});
		},
	);

	const log: string[] = [];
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

	// Inherited through withAccessToken and basin/stream derivation.
	const inherited = root
		.withAccessToken("token-2")
		.basin("test-basin")
		.stream("events");
	// Replace onAppend only (must NOT chain with root:append); inherit root:read.
	const replaced = inherited.withTiming({
		onAppend: () => log.push("replaced:append"),
	});
	// Suppress onAppend with null; inherit root:read.
	const suppressedAppend = replaced.withTiming({ onAppend: null });
	// Suppress both with null.
	const fullyDisabled = suppressedAppend.withTiming({ onRead: null });

	const batch = AppendInput.create([AppendRecord.string({ body: "x" })]);
	await inherited.append(batch);
	await inherited.read({ start: { from: { seqNum: 0 } } });
	await replaced.append(batch);
	await replaced.read({ start: { from: { seqNum: 0 } } });
	await suppressedAppend.append(batch);
	await suppressedAppend.read({ start: { from: { seqNum: 0 } } });

	expect(log).toEqual([
		"root:append",
		"root:read",
		"replaced:append",
		"root:read",
		"root:read",
	]);

	// Disabled handle must not read performance.now() for timing on append() or read().
	const nowSpy = vi.spyOn(performance, "now");
	await fullyDisabled.append(batch);
	await fullyDisabled.read({ start: { from: { seqNum: 0 } } });
	expect(nowSpy).not.toHaveBeenCalled();
	nowSpy.mockRestore();
});

// spec: r1 A10, R11
it("emits accurate unary append() and read() timing across retries and sparse batches without mutating return values", async () => {
	vi.useFakeTimers();
	let appendCalls = 0;
	let readCalls = 0;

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
					return Response.json({
						start: { seq_num: 10, timestamp: 100 },
						end: { seq_num: 12, timestamp: 101 },
						tail: { seq_num: 12, timestamp: 101 },
					});
				}
				return Response.json(
					{ code: "invalid", message: "bad" },
					{ status: 400 },
				);
			}

			readCalls += 1;
			if (readCalls === 1) {
				return Response.json(
					{ code: "unavailable", message: "retry" },
					{ status: 503 },
				);
			}
			if (readCalls === 2) {
				// Valid sparse batch on attempt 2.
				return Response.json({
					records: [
						{ seq_num: 10, timestamp: 100, body: "a" },
						{ seq_num: 12, timestamp: 101, body: "bc" },
						{ seq_num: 13, timestamp: 102, body: "d" },
					],
					tail: { seq_num: 14, timestamp: 102 },
				});
			}
			// Empty unary batch must not invoke onRead.
			return Response.json({
				records: [],
				tail: { seq_num: 14, timestamp: 102 },
			});
		},
	);

	const appendEvents: AppendTimingEvent[] = [];
	const readEvents: ReadTimingEvent[] = [];
	const s2 = new S2({
		accessToken: "test-token",
		forceTransport: "fetch",
		retry: {
			maxAttempts: 3,
			minBaseDelayMillis: 50,
			maxBaseDelayMillis: 50,
		},
		timing: {
			onAppend: (ev) => {
				appendEvents.push(ev);
				// Mutating the callback's ack copy must not affect the returned ack.
				(ev.ack.start as { seqNum: number }).seqNum = 9999;
			},
			onRead: (ev) => readEvents.push(ev),
		},
	});
	cleanup(async () => s2.close());
	const stream = s2.basin("test-basin").stream("orders");

	const input = AppendInput.create([
		AppendRecord.string({ body: "one" }),
		AppendRecord.string({ body: "two" }),
	]);
	const appendPromise = stream.append(input);
	await vi.runAllTimersAsync();
	const ack = await appendPromise;

	expect(ack.start.seqNum).toBe(10);
	expect(Object.keys(ack).sort()).toEqual(["end", "start", "tail"]);
	expect(appendEvents).toHaveLength(1);
	const aev = appendEvents[0]!;
	expect(aev.operation).toBe("append");
	expect(aev.basin).toBe("test-basin");
	expect(aev.stream).toBe("orders");
	expect(aev.meteredBytes).toBe(input.meteredBytes);
	expect(aev.numRecords).toBe(2);
	expect(aev.records).toBeUndefined();
	expect(aev.sendAttempts).toBe(2);
	expect(aev.submittedAt).toBe(aev.acceptedAt);
	expect(aev.acceptedAt).toBeLessThanOrEqual(aev.firstSentAt);
	expect(aev.firstSentAt).toBeLessThan(aev.sentAt);
	expect(aev.ackedAt - aev.sentAt).toBe(25);

	// Terminal failure must NOT fire onAppend.
	await expect(stream.append(input)).rejects.toThrow(ServerError);
	expect(appendEvents).toHaveLength(1);

	// Unary read retrying once and delivering sparse batch.
	const readPromise = stream.read({ start: { from: { seqNum: 10 } } });
	await vi.runAllTimersAsync();
	const batch = await readPromise;
	expect(Object.keys(batch).sort()).toEqual(["records", "tail"]);
	expect(readEvents).toHaveLength(1);
	expect(readEvents[0]).toMatchObject({
		operation: "read",
		basin: "test-basin",
		stream: "orders",
		seqNumRanges: [
			{ start: 10, end: 11 },
			{ start: 12, end: 14 },
		],
		numRecords: 3,
		meteredBytes: meteredBytes({ records: batch.records }),
		attempt: 2,
	});

	// Empty unary read must NOT fire onRead.
	const emptyBatch = await stream.read({ start: { from: { seqNum: 14 } } });
	expect(emptyBatch.records).toHaveLength(0);
	expect(readEvents).toHaveLength(1);
});

// spec: r1 A10, T11, E8
it("enforces AppendSession A10 ordering against A9 state, tickets, flush(), close(), backpressure, retries, and callback faults", async () => {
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
				// Fail batch 2 on its first sent attempt to exercise sendAttempts = 2.
				return Promise.resolve(
					err(
						new ServerError({
							message: "retry",
							status: 503,
							code: "unavailable",
						}),
					),
				);
			}
			return new Promise<AppendResult>((resolve) => {
				inFlightResolvers.push(resolve);
			});
		},
	});

	const events: AppendTimingEvent[] = [];
	const order: string[] = [];
	const stateAtCallback: Array<{
		status: string;
		ackedBatches: number;
		unackedBatches: number;
	}> = [];
	let session!: RetryAppendSession;
	let throwNext = false;

	session = await RetryAppendSession.create(
		async () => makeTransport(),
		{ maxUnackedBytes: 1024 * 1024 }, // exactly 1 MiB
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
				stateAtCallback.push({
					status: st.status,
					ackedBatches: st.ackedBatches,
					unackedBatches: st.unackedBatches,
				});
				order.push(`cb:${ev.ack.start.seqNum}`);
				if (throwNext) {
					throwNext = false;
					throw new Error("boom in onAppend");
				}
				// Returning a rejected Promise must be ignored without unhandled rejection (E8/T11).
				return Promise.reject(
					new Error("async reject"),
				) as unknown as undefined;
			},
		},
	);

	// Batch 1 fills 700 KiB; Batch 2 (500 KiB) must wait for A4a capacity.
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
	const flush1 = session.flush().then(() => {
		order.push("flush:1");
	});

	// Submit b2 while capacity is full, then advance clock so acceptedAt > submittedAt.
	await vi.advanceTimersByTimeAsync(10);
	const b2Accept = session.submit(b2);
	await vi.advanceTimersByTimeAsync(40);

	// Ack batch 1 (triggers sync throw inside onAppend — must not break settlement).
	// Fix Math.random() = 0 before b2 retries so backoff delay is deterministic (exact 30ms).
	const randomSpy = vi.spyOn(Math, "random").mockReturnValue(0);
	try {
		throwNext = true;
		const pos = (seqNum: number) => ({ seqNum, timestamp: 1 });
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
		const closing = session.close().then(() => {
			order.push("close");
		});

		// Batch 2 failed on attempt 1 (sendCalls === 2) and backs off by exact 30ms.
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
	// Batch 1: immediate acceptance, cb ran before ticket and flush.
	expect(events[0]!.submittedAt).toBe(events[0]!.acceptedAt);
	expect(events[0]!.sendAttempts).toBe(1);
	expect(stateAtCallback[0]).toEqual({
		status: "open",
		ackedBatches: 1,
		// Batch 2 was already admitted into inflight by releaseCapacity before onAppend.
		unackedBatches: 1,
	});

	// Batch 2: waited 40ms for backpressure, retried once after send, status already "closed" during close().
	expect(events[1]!.acceptedAt - events[1]!.submittedAt).toBeGreaterThanOrEqual(
		40,
	);
	expect(events[1]!.sendAttempts).toBe(2);
	expect(events[1]!.firstSentAt).toBeLessThan(events[1]!.sentAt);
	expect(events[1]!.ackedAt - events[1]!.sentAt).toBe(20);
	expect(stateAtCallback[1]).toEqual({
		status: "closed",
		ackedBatches: 2,
		unackedBatches: 0,
	});

	// Callback strictly precedes ticket, flush(), and close() settlement.
	expect(order.indexOf("cb:0")).toBeLessThan(order.indexOf("ticket:0"));
	expect(order.indexOf("cb:0")).toBeLessThan(order.indexOf("flush:1"));
	expect(order.indexOf("cb:1")).toBeLessThan(order.indexOf("ticket:1"));
	expect(order.indexOf("cb:1")).toBeLessThan(order.indexOf("close"));
});

// spec: r1 A10
it("does not undo a committed ack when onAppend aborts the session synchronously", async () => {
	const resolvers: Array<(result: AppendResult) => void> = [];
	const makeTransport = (): TransportAppendSession => ({
		async close() {
			return okClose();
		},
		submit(_input, onSend) {
			onSend();
			return new Promise<AppendResult>((resolve) => resolvers.push(resolve));
		},
	});

	const abortController = new AbortController();
	const events: AppendTimingEvent[] = [];
	const session = await RetryAppendSession.create(
		async () => makeTransport(),
		undefined,
		{ maxAttempts: 1, requestTimeoutMillis: 10_000 },
		"events",
		{
			signal: abortController.signal,
			op: { operation: "appendSession", stream: "events", readOnly: false },
			onAppend: (ev) => {
				events.push(ev);
				abortController.abort(new Error("stop after first ack"));
			},
		},
	);

	const readableAcks: number[] = [];
	const readerDone = (async () => {
		try {
			for await (const ack of session.readable) {
				readableAcks.push(ack.start.seqNum);
			}
		} catch {
			// Expected abort error for batch 2 after batch 1 ack is delivered.
		}
	})();

	const t1 = await session.submit(
		AppendInput.create([AppendRecord.string({ body: "first" })]),
	);
	const t2 = await session.submit(
		AppendInput.create([AppendRecord.string({ body: "second" })]),
	);

	const pos = (seqNum: number) => ({ seqNum, timestamp: 1 });
	resolvers[0]!(ok({ start: pos(0), end: pos(1), tail: pos(1) }));

	const ack1 = await t1.ack();
	expect(ack1.start.seqNum).toBe(0);
	await expect(t2.ack()).rejects.toThrow();
	await readerDone;
	await expect(session.close()).rejects.toThrow();

	expect(events).toHaveLength(1);
	expect(readableAcks).toEqual([0]);
});

// spec: r1 A5d, A10
it("fires onAppend once per Producer batch (never double-firing) and isolates A5d blocked-dispatch packing time", async () => {
	vi.useFakeTimers();

	const pending: Array<{
		count: number;
		resolve: (result: AppendResult) => void;
	}> = [];
	const makeTransport = (): TransportAppendSession => ({
		singleFlight: true,
		async close() {
			return okClose();
		},
		submit(input, onSend) {
			onSend();
			return new Promise<AppendResult>((resolve) => {
				pending.push({ count: input.records.length, resolve });
			});
		},
	});

	const events: AppendTimingEvent[] = [];
	const order: string[] = [];
	let producer!: ProducerImpl;

	const session = await RetryAppendSession.create(
		async () => makeTransport(),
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
				order.push(
					`cb:${ev.ack.start.seqNum}-${ev.ack.end.seqNum}:acked=${producer.state().ackedRecords}:unacked=${producer.state().unackedRecords}`,
				);
				// Advancing the clock inside batch 1's onAppend must NOT inflate batch 2's
				// A5d completion timestamp (sealed via #releaseExpiredBatch() before onAppend runs).
				if (ev.ack.start.seqNum === 0) {
					vi.advanceTimersByTime(100);
				}
			},
		},
	);
	producer = new ProducerImpl(new Batcher({ lingerMillis: 5 }), session);

	const t0 = await producer.submit(AppendRecord.string({ body: "w0" }));
	const p0 = t0.ack().then((ack) => {
		order.push(`ticket:${ack.seqNum}`);
		return ack;
	});

	// Let batch 1 linger (5ms) and dispatch over single-flight fetch.
	await vi.advanceTimersByTimeAsync(5);
	expect(pending).toHaveLength(1);
	expect(pending[0]!.count).toBe(1);

	// While batch 1 is in flight for 60ms, submit w1 and w2 past lingerMillis.
	// Under A5d they pack together into one batch until batch 1 acks.
	await vi.advanceTimersByTimeAsync(10);
	const t1 = await producer.submit(AppendRecord.string({ body: "w1" }));
	await vi.advanceTimersByTimeAsync(20);
	const t2 = await producer.submit(AppendRecord.string({ body: "w2" }));
	await vi.advanceTimersByTimeAsync(30);
	expect(pending).toHaveLength(1); // still blocked; batch 2 kept packing

	const p1 = t1.ack().then((ack) => {
		order.push(`ticket:${ack.seqNum}`);
		return ack;
	});
	const p2 = t2.ack().then((ack) => {
		order.push(`ticket:${ack.seqNum}`);
		return ack;
	});

	// Ack batch 1 -> batch 2 seals immediately via A5d.
	const pos = (seqNum: number) => ({ seqNum, timestamp: 1 });
	pending.shift()!.resolve(ok({ start: pos(0), end: pos(1), tail: pos(1) }));
	await p0;
	await vi.advanceTimersByTimeAsync(0);
	expect(pending).toHaveLength(1);
	expect(pending[0]!.count).toBe(2);

	const flushDone = producer.flush().then(() => order.push("flush"));
	await vi.advanceTimersByTimeAsync(12);
	pending.shift()!.resolve(ok({ start: pos(1), end: pos(3), tail: pos(3) }));
	await Promise.all([p1, p2, flushDone]);
	await producer.close();

	// Exactly 2 logical batch events — never double-fired by owned AppendSession.
	expect(events).toHaveLength(2);
	expect(events.every((e) => e.operation === "producer")).toBe(true);

	const ev2 = events[1]!;
	expect(ev2.basin).toBe("demo-basin");
	expect(ev2.stream).toBe("tokens");
	expect(ev2.numRecords).toBe(2);
	expect(ev2.submittedAt).toBe(ev2.acceptedAt);
	expect(ev2.records).toHaveLength(2);
	expect(ev2.records![0]!.seqNum).toBe(1);
	expect(ev2.records![1]!.seqNum).toBe(2);
	// w1 waited 50ms in A5d packing (20ms + 30ms); w2 waited 30ms.
	expect(ev2.submittedAt - ev2.records![0]!.acceptedAt).toBe(50);
	expect(ev2.submittedAt - ev2.records![1]!.acceptedAt).toBe(30);
	expect(ev2.ackedAt - ev2.sentAt).toBe(12);
	for (const rec of ev2.records!) {
		expect(rec.submittedAt).toBeLessThanOrEqual(rec.acceptedAt);
		expect(rec.acceptedAt).toBeLessThanOrEqual(ev2.submittedAt);
	}

	// Producer A9 state already committed during onAppend, before tickets and flush().
	expect(order[0]).toBe("cb:0-1:acked=1:unacked=2");
	expect(order.indexOf("cb:1-3:acked=3:unacked=0")).toBeLessThan(
		order.indexOf("ticket:1"),
	);
	expect(order.indexOf("cb:1-3:acked=3:unacked=0")).toBeLessThan(
		order.indexOf("flush"),
	);
});

// spec: r1 R11, T11, E8
it("emits ReadSession and ReadBatchSession R11 events once per batch, preserves sparse seqNumRanges, skips heartbeats, and tracks attempt before T5a reset", async () => {
	const readEvents: ReadTimingEvent[] = [];
	const stateAtCallback: Array<{
		nextSeqNum: number | undefined;
		isCaughtUp: boolean;
	}> = [];
	let session!: RetryReadSession<"string">;

	let attemptIdx = 0;
	const attempts: TransportReadEvent<"string">[][] = [
		// Attempt 1: 2-record batch then disconnect.
		[
			{
				ok: true,
				batch: {
					records: [
						{ seq_num: 0, timestamp: 1, body: "r0" },
						{ seq_num: 1, timestamp: 2, body: "r1" },
					],
					tail: { seq_num: 2, timestamp: 2 },
				},
			},
			{ ok: false, error: new ConnectionLostError("dropped") },
		],
		// Attempt 2 (retry): sparse recovery batch [2, 4] (attempt = 2 before T5a reset),
		// then steady batch [5] (attempt = 1 after T5a reset), then disconnect.
		[
			{
				ok: true,
				batch: {
					records: [
						{ seq_num: 2, timestamp: 3, body: "r2" },
						{ seq_num: 4, timestamp: 4, body: "r4" },
					],
					tail: { seq_num: 5, timestamp: 4 },
				},
			},
			{
				ok: true,
				batch: {
					records: [{ seq_num: 5, timestamp: 5, body: "r5" }],
					tail: { seq_num: 6, timestamp: 5 },
				},
			},
			{ ok: false, error: new ConnectionLostError("dropped again") },
		],
		// Attempt 3 (retry): heartbeat arrives first (resets T5a budget without firing onRead!),
		// then batch [6] arrives with attempt = 1.
		[
			{
				ok: true,
				batch: { records: [], tail: { seq_num: 6, timestamp: 5 } },
			},
			{
				ok: true,
				batch: {
					records: [{ seq_num: 6, timestamp: 6, body: "r6" }],
					tail: { seq_num: 7, timestamp: 6 },
				},
			},
		],
	];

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
				stateAtCallback.push({
					nextSeqNum: session.nextSeqNum(),
					isCaughtUp: session.isCaughtUp(),
				});
				// Throwing inside onRead must not fail iteration.
				if (ev.attempt === 2) throw new Error("observer fault");
			},
		},
	);

	const delivered: number[] = [];
	for await (const rec of session) {
		delivered.push(rec.seqNum);
	}

	expect(delivered).toEqual([0, 1, 2, 4, 5, 6]);
	// 4 non-empty batches (never fired twice on multi-record batch, never on heartbeat).
	expect(readEvents).toHaveLength(4);
	expect(readEvents.map((e) => e.operation)).toEqual([
		"readSession",
		"readSession",
		"readSession",
		"readSession",
	]);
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
	expect(readEvents.map((e) => e.numRecords)).toEqual([2, 2, 1, 1]);
	// On batch 1 (2 records), R7 updated for first record (nextSeqNum = 1, not yet caught up to 2).
	expect(stateAtCallback[0]).toEqual({ nextSeqNum: 1, isCaughtUp: false });
	// On single-record caught-up batch [5] with tail 6, R7 is already caught up inside onRead.
	expect(stateAtCallback[2]).toEqual({ nextSeqNum: 6, isCaughtUp: true });

	// ReadBatchSession: exhausted final batch (count: 2) sets isOpen() === false inside onRead
	// before delivery, and aborting inside onRead has no effect (R7, R9, R11).
	const batchEvents: ReadTimingEvent[] = [];
	const batchOpenInsideCb: boolean[] = [];
	const abortController = new AbortController();
	let batchSession!: RetryReadBatchSession<"string">;
	batchSession = await RetryReadBatchSession.create(
		async () =>
			makeMockReadTransport([
				{
					ok: true,
					batch: {
						records: [
							{ seq_num: 0, timestamp: 1, body: "a" },
							{ seq_num: 1, timestamp: 2, body: "b" },
						],
						tail: { seq_num: 2, timestamp: 2 },
					},
				},
			]),
		{ seq_num: 0, count: 2 },
		{ maxAttempts: 1 },
		{
			signal: abortController.signal,
			op: {
				operation: "readBatchSession",
				basin: "test-basin",
				stream: "events",
				readOnly: true,
			},
			onRead: (ev) => {
				batchEvents.push(ev);
				batchOpenInsideCb.push(batchSession.isOpen());
				abortController.abort(new Error("abort on exhausted batch"));
			},
		},
	);

	const batches: number[][] = [];
	for await (const b of batchSession) {
		batches.push(b.records.map((r) => r.seqNum));
	}
	expect(batchEvents).toHaveLength(1);
	expect(batchEvents[0]!.operation).toBe("readBatchSession");
	expect(batchOpenInsideCb).toEqual([false]);
	expect(batches).toEqual([[0, 1]]);
	expect(batchSession.nextSeqNum()).toBe(2);

	// Non-exhausting ReadSession and ReadBatchSession: aborting inside onRead must still deliver
	// the item already counted by nextSeqNum() (R7a), discarding only remaining buffered records.
	const recordAbort = new AbortController();
	const recSession = await RetryReadSession.create(
		async () =>
			makeMockReadTransport([
				{
					ok: true,
					batch: {
						records: [
							{ seq_num: 0, timestamp: 1, body: "a" },
							{ seq_num: 1, timestamp: 2, body: "b" },
							{ seq_num: 2, timestamp: 3, body: "c" },
						],
						tail: { seq_num: 3, timestamp: 3 },
					},
				},
			]),
		{ seq_num: 0 },
		{ maxAttempts: 1 },
		{
			signal: recordAbort.signal,
			op: { operation: "readSession", stream: "events", readOnly: true },
			onRead: () => {
				recordAbort.abort(new Error("abort mid-batch"));
			},
		},
	);
	const recDelivered: number[] = [];
	await expect(
		(async () => {
			for await (const rec of recSession) recDelivered.push(rec.seqNum);
		})(),
	).rejects.toThrow(AbortedError);
	expect(recDelivered).toEqual([0]);
	expect(recSession.nextSeqNum()).toBe(1);

	const batchAbort = new AbortController();
	const nonExhaustBatch = await RetryReadBatchSession.create(
		async () =>
			makeMockReadTransport([
				{
					ok: true,
					batch: {
						records: [
							{ seq_num: 0, timestamp: 1, body: "a" },
							{ seq_num: 1, timestamp: 2, body: "b" },
							{ seq_num: 2, timestamp: 3, body: "c" },
						],
						tail: { seq_num: 3, timestamp: 3 },
					},
				},
			]),
		{ seq_num: 0 },
		{ maxAttempts: 1 },
		{
			signal: batchAbort.signal,
			op: { operation: "readBatchSession", stream: "events", readOnly: true },
			onRead: () => {
				batchAbort.abort(new Error("abort after batch"));
			},
		},
	);
	const batchDelivered: number[][] = [];
	await expect(
		(async () => {
			for await (const b of nonExhaustBatch) {
				batchDelivered.push(b.records.map((r) => r.seqNum));
			}
		})(),
	).rejects.toThrow(AbortedError);
	expect(batchDelivered).toEqual([[0, 1, 2]]);
	expect(nonExhaustBatch.nextSeqNum()).toBe(3);

	// ignoreCommandRecords excludes hidden command records from R11 events and skips command-only batches.
	const filteredEvents: ReadTimingEvent[] = [];
	const filteredSession = await RetryReadSession.create(
		async () =>
			makeMockReadTransport([
				{
					ok: true,
					batch: {
						records: [
							{ seq_num: 0, timestamp: 1, body: "d0" },
							{
								seq_num: 1,
								timestamp: 2,
								body: "tok",
								headers: [["", "fence"]],
							},
							{ seq_num: 2, timestamp: 3, body: "d2" },
						],
						tail: { seq_num: 3, timestamp: 3 },
					},
				},
				{
					ok: true,
					batch: {
						records: [
							{
								seq_num: 3,
								timestamp: 4,
								body: "tok2",
								headers: [["", "fence"]],
							},
						],
						tail: { seq_num: 4, timestamp: 4 },
					},
				},
			]),
		{ seq_num: 0, count: 4, ignore_command_records: true },
		{ maxAttempts: 1 },
		{
			op: { operation: "readSession", stream: "events", readOnly: true },
			onRead: (ev) => filteredEvents.push(ev),
		},
	);
	const visibleSeqs: number[] = [];
	for await (const rec of filteredSession) visibleSeqs.push(rec.seqNum);
	expect(visibleSeqs).toEqual([0, 2]);
	expect(filteredEvents).toHaveLength(1);
	expect(filteredEvents[0]!.seqNumRanges).toEqual([
		{ start: 0, end: 1 },
		{ start: 2, end: 3 },
	]);
	expect(filteredEvents[0]!.numRecords).toBe(2);
});

// spec: r1 A10, R11
it("fires unary onAppend and onRead at most once for the committed winner, ignoring late timed-out attempts and post-commit callback aborts", async () => {
	vi.useFakeTimers();

	// 1. Late timed-out attempt 1 resolves AFTER attempt 2 already won -> only 1 onAppend event.
	let appendAttempt = 0;
	let releaseLateAttempt1!: () => void;
	vi.stubGlobal(
		"fetch",
		async (input: Request | string, init?: RequestInit) => {
			const req = input instanceof Request ? input : new Request(input, init);
			if (req.method === "POST") {
				appendAttempt += 1;
				if (appendAttempt === 1) {
					// Intentionally ignore req.signal to simulate a response arriving right after timeout.
					await new Promise<void>((resolve) => {
						releaseLateAttempt1 = resolve;
					});
					return Response.json({
						start: { seq_num: 0, timestamp: 1 },
						end: { seq_num: 1, timestamp: 1 },
						tail: { seq_num: 1, timestamp: 1 },
					});
				}
				await new Promise((r) => setTimeout(r, 15));
				return Response.json({
					start: { seq_num: 1, timestamp: 2 },
					end: { seq_num: 2, timestamp: 2 },
					tail: { seq_num: 2, timestamp: 2 },
				});
			}
			// Unary read with mixed command record.
			return Response.json({
				records: [
					{ seq_num: 0, timestamp: 1, body: "a" },
					{ seq_num: 1, timestamp: 2, body: "f", headers: [["", "fence"]] },
					{ seq_num: 2, timestamp: 3, body: "b" },
				],
				tail: { seq_num: 3, timestamp: 3 },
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
		retry: {
			maxAttempts: 2,
			minBaseDelayMillis: 10,
			maxBaseDelayMillis: 10,
		},
		timing: {
			onAppend: (ev) => {
				appendEvents.push(ev);
				// Aborting the caller signal inside onAppend must not reject the committed append().
				appendAc.abort(new Error("abort after commit"));
			},
			onRead: (ev) => {
				readEvents.push(ev);
				readAc.abort(new Error("abort after read commit"));
			},
		},
	});
	cleanup(async () => s2.close());
	const stream = s2.basin("test-basin").stream("events");

	const randomSpy = vi.spyOn(Math, "random").mockReturnValue(0);
	try {
		const appendPromise = stream.append(
			AppendInput.create([AppendRecord.string({ body: "hi" })]),
			{ signal: appendAc.signal },
		);
		// Let attempt 1 time out at 40ms, back off 10ms, and attempt 2 finish 15ms later.
		await vi.advanceTimersByTimeAsync(100);
		const ack = await appendPromise;
		expect(ack.start.seqNum).toBe(1);

		// Now release the abandoned attempt 1 response — must NOT fire a second onAppend.
		releaseLateAttempt1();
		await vi.advanceTimersByTimeAsync(10);

		expect(appendEvents).toHaveLength(1);
		expect(appendEvents[0]!.ack.start.seqNum).toBe(1);
		expect(appendEvents[0]!.sendAttempts).toBe(2);
		expect(appendEvents[0]!.ackedAt - appendEvents[0]!.sentAt).toBe(15);
	} finally {
		randomSpy.mockRestore();
	}

	// Unary read: callback abort does not reject the committed read(), and ignoreCommandRecords filters R11.
	const readBatch = await stream.read(
		{ start: { from: { seqNum: 0 } }, ignoreCommandRecords: true },
		{ signal: readAc.signal },
	);
	expect(readBatch.records.map((r) => r.seqNum)).toEqual([0, 2]);
	expect(readEvents).toHaveLength(1);
	expect(readEvents[0]!.seqNumRanges).toEqual([
		{ start: 0, end: 1 },
		{ start: 2, end: 3 },
	]);
	expect(readEvents[0]!.numRecords).toBe(2);
});

// spec: r1 C10, A5d, A10, R11
it("wires public fetch transport sessions (AppendSession, Producer under backpressure + A5d, ReadSession/ReadBatchSession), isolates ack mutation, snapshots getters, and avoids clock calls when disabled", async () => {
	vi.useFakeTimers();

	let nextSeq = 0;
	const postReleases: Array<() => void> = [];
	const fetchObservedAt: number[] = [];
	let recordFetchTime = true;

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
			if (recordFetchTime) fetchObservedAt.push(performance.now());
			await new Promise<void>((resolve) => postReleases.push(resolve));
			const start = nextSeq;
			const parsed = (await req.json()) as { records: unknown[] };
			nextSeq += parsed.records.length;
			return Response.json({
				start: { seq_num: start, timestamp: 1 },
				end: { seq_num: nextSeq, timestamp: 1 },
				tail: { seq_num: nextSeq, timestamp: 1 },
			});
		},
	);

	// Getter snapshotting on TimingConfig (C10).
	const appendEvents: AppendTimingEvent[] = [];
	const readEvents: ReadTimingEvent[] = [];
	let appendReads = 0;
	const timingOpts: TimingConfig = {
		get onAppend() {
			appendReads += 1;
			return appendReads === 1
				? (ev: AppendTimingEvent) => {
						appendEvents.push(ev);
						// Mutating event.ack must not leak into tickets or session state.
						(ev.ack.start as { seqNum: number }).seqNum = 9999;
						// Advancing clock inside onAppend must NOT inflate the next A5d batch's submittedAt.
						if (ev.operation === "producer" && ev.ack.start.seqNum === 9999) {
							vi.advanceTimersByTime(100);
						}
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

	const stream = s2.basin("test-basin").stream("fetch-stream", {
		timing: timingOpts,
	});
	expect(appendReads).toBe(1);

	// 1. Public fetch AppendSession
	const session = await stream.appendSession();
	const sTicket = await session.submit(
		AppendInput.create([AppendRecord.string({ body: "s0" })]),
	);
	await vi.advanceTimersByTimeAsync(0);
	expect(postReleases).toHaveLength(1);
	await vi.advanceTimersByTimeAsync(10);
	postReleases.shift()!();
	const sAck = await sTicket.ack();
	expect(sAck.start.seqNum).toBe(0); // isolated from callback mutation
	expect(session.state().lastAck?.start.seqNum).toBe(0);
	await session.close();

	// 2. Public fetch Producer under maxUnackedBytes backpressure + A5d packing
	const producer = await stream.producer({
		lingerMillis: 5,
		maxBatchBytes: 512 * 1024,
		maxUnackedBytes: 1024 * 1024,
	});
	const big = "x".repeat(400 * 1024);
	// r1 fills 400 KiB -> lingers 5ms -> dispatches over single-flight fetch.
	const pt1 = await producer.submit(AppendRecord.string({ body: big }));
	await vi.advanceTimersByTimeAsync(5);
	expect(postReleases).toHaveLength(1);

	// r2 (400 KiB) accepted immediately while r1 is in flight (packs past linger under A5d).
	const pt2 = await producer.submit(AppendRecord.string({ body: big }));
	await vi.advanceTimersByTimeAsync(20);
	// r3 (400 KiB) exceeds remaining 224 KiB capacity -> blocks on A4a backpressure!
	const pt3Pending = producer.submit(AppendRecord.string({ body: big }));
	await vi.advanceTimersByTimeAsync(35);

	// Ack r1 (triggers A5d release of r2 BEFORE onAppend advances fake clock by 100ms,
	// and releases 400 KiB capacity so r3 is accepted!).
	postReleases.shift()!();
	const pack1 = await pt1.ack();
	expect(pack1.seqNum).toBe(1);
	expect(pack1.batch.start.seqNum).toBe(1); // isolated from callback mutation of event.ack
	const pt3 = await pt3Pending;
	await vi.advanceTimersByTimeAsync(0);

	// Drain r2 and r3.
	const closing = producer.close();
	for (let i = 0; i < 4 && postReleases.length > 0; i++) {
		postReleases.shift()!();
		await vi.advanceTimersByTimeAsync(10);
	}
	await closing;
	const [pack2, pack3] = await Promise.all([pt2.ack(), pt3.ack()]);
	expect([pack2.seqNum, pack3.seqNum]).toEqual([2, 3]);

	const prodEvents = appendEvents.filter((e) => e.operation === "producer");
	expect(prodEvents.length).toBeGreaterThanOrEqual(2);
	// r2 sealed immediately when r1 acked (before onAppend's 100ms fake-clock jump):
	// packing wait is 55ms (20ms + 35ms), NOT 155ms!
	const r2Event = prodEvents.find((e) =>
		e.records?.some((r) => r.seqNum === 2),
	)!;
	const r2Rec = r2Event.records!.find((r) => r.seqNum === 2)!;
	expect(r2Event.submittedAt - r2Rec.acceptedAt).toBe(55);

	// r3 experienced 35ms of A4a backpressure (acceptedAt - submittedAt >= 35).
	const r3Event = prodEvents.find((e) =>
		e.records?.some((r) => r.seqNum === 3),
	)!;
	const r3Rec = r3Event.records!.find((r) => r.seqNum === 3)!;
	expect(r3Rec.acceptedAt - r3Rec.submittedAt).toBeGreaterThanOrEqual(35);

	// Every fetch event's sentAt matched the actual fetch() handoff instant.
	for (const [idx, ev] of appendEvents.entries()) {
		expect(ev.sentAt).toBe(fetchObservedAt[idx]);
	}

	// 3. Public fetch ReadSession & ReadBatchSession (SSE)
	const readSess = await stream.readSession({
		start: { from: { seqNum: 0 } },
		stop: { limits: { count: 1 } },
	});
	for await (const _ of readSess) {
		// drain
	}
	const readBatchSess = await stream.readBatchSession({
		start: { from: { seqNum: 0 } },
		stop: { limits: { count: 1 } },
	});
	for await (const _ of readBatchSess) {
		// drain
	}
	expect(readEvents.map((e) => e.operation)).toEqual([
		"readSession",
		"readBatchSession",
	]);

	// 4. Disabled Producer over fetch must not call performance.now() for timing.
	recordFetchTime = false;
	const disabled = stream.withTiming({ onAppend: null, onRead: null });
	const nowSpy = vi.spyOn(performance, "now");
	const dProd = await disabled.producer({ lingerMillis: 0 });
	const dt = await dProd.submit(AppendRecord.string({ body: "no-timing" }));
	await vi.advanceTimersByTimeAsync(0);
	postReleases.shift()!();
	await dt.ack();
	await dProd.close();
	// Only RetryAppendSession's waitForHead timeout start reads performance.now (1 call); zero A10 calls.
	expect(nowSpy.mock.calls.length).toBe(1);
	nowSpy.mockRestore();

	// 5. Reentrant abort inside Producer's onAppend commits batch 1 without crashing the pump and aborts batch 2.
	const abortEvents: AppendTimingEvent[] = [];
	const prodAbort = new AbortController();
	const abortStream = stream.withTiming({
		onAppend: (ev) => {
			abortEvents.push(ev);
			prodAbort.abort(new Error("abort producer on batch 1"));
		},
	});
	const aProd = await abortStream.producer(
		{ lingerMillis: 0, maxBatchRecords: 1 },
		{ signal: prodAbort.signal },
	);
	const at1 = await aProd.submit(AppendRecord.string({ body: "p0" }));
	const at2 = await aProd.submit(AppendRecord.string({ body: "p1" }));
	await vi.advanceTimersByTimeAsync(0);
	postReleases.shift()!();
	const pAck1 = await at1.ack();
	expect(pAck1.seqNum).toBe(nextSeq - 1);
	await expect(at2.ack()).rejects.toThrow();
	await expect(aProd.close()).rejects.toThrow();
	expect(abortEvents).toHaveLength(1);
	expect(abortEvents[0]!.operation).toBe("producer");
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
			// Unary HTTP/2 append
			stream.on("data", () => {});
			stream.on("end", () => {
				stream.respond({
					":status": 200,
					"content-type": "application/json",
				});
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
		// TCP proxy that drops the first connection before HTTP/2 handshake completes (pre-send failure),
		// then forwards subsequent connections cleanly to h2Server.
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
				const port = typeof addr === "object" && addr ? addr.port : 0;
				resolve(`http://127.0.0.1:${port}`);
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
			retry: {
				maxAttempts: 3,
				minBaseDelayMillis: 25,
				maxBaseDelayMillis: 25,
			},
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
		expect(unaryEvents[0]!.operation).toBe("append");
		expect(unaryEvents[0]!.sendAttempts).toBe(1);
		expect(unaryEvents[0]!.firstSentAt).toBe(unaryEvents[0]!.sentAt);
		expect(
			unaryEvents[0]!.firstSentAt - unaryEvents[0]!.acceptedAt,
		).toBeGreaterThanOrEqual(20);

		// Connection #3 will be dropped pre-send for the s2s AppendSession; #4 succeeds.
		const sessionEvents: AppendTimingEvent[] = [];
		const s2Session = new S2({
			accessToken: "test-token",
			endpoints: S2Endpoints.single(proxyOrigin),
			forceTransport: "s2s",
			retry: {
				maxAttempts: 3,
				minBaseDelayMillis: 25,
				maxBaseDelayMillis: 25,
			},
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
		expect(sessionEvents[0]!.operation).toBe("appendSession");
		expect(sessionEvents[0]!.sendAttempts).toBe(1);
		expect(sessionEvents[0]!.firstSentAt).toBe(sessionEvents[0]!.sentAt);
		expect(
			sessionEvents[0]!.firstSentAt - sessionEvents[0]!.acceptedAt,
		).toBeGreaterThanOrEqual(20);
	});

	it("shares the parent connection pool on withTiming and correlates same-process Producer + ReadBatchSession E2E timings", async () => {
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
				stream.respond({
					":status": 200,
					"content-type": "application/json",
				});
				stream.end(JSON.stringify({ tail: { seq_num: seq, timestamp: 100 } }));
				return;
			}
			if (headers[":method"] === "GET") {
				stream.respond({ ":status": 200, "content-type": "s2s/proto" });
				// Immediate heartbeat so untilCaughtUp() completes cleanly at tail 0.
				stream.write(heartbeatFrame(seq));
				liveReadStream = stream;
				return;
			}
			// Append session over s2s
			stream.respond({ ":status": 200, "content-type": "s2s/proto" });
			stream.on("data", () => {
				const start = seq;
				seq += 1;
				// Fan out to live reader BEFORE sending AppendAck to exercise receivedAt <= ackedAt.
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
		expect(readEvents).toHaveLength(0); // heartbeat did not invoke onRead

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

		// All unary calls and concurrent sessions share one pooled connection on Node / Bun >= 1.5
		// (Bun < 1.5 isolates each s2s session onto its own connection while unary calls share one).
		expect(server.sessionCount()).toBe(refillsHttp2StreamsLate() ? 3 : 1);
		expect(appendEvents).toHaveLength(1);
		expect(readEvents).toHaveLength(1);

		const a = appendEvents[0]!;
		const r = readEvents[0]!;
		expect(a.operation).toBe("producer");
		expect(r.operation).toBe("readBatchSession");
		expect(a.records?.[0]?.seqNum).toBe(0);
		expect(r.seqNumRanges).toEqual([{ start: 0, end: 1 }]);
		// Same monotonic clock across append and read (A10, R11).
		expect(a.submittedAt).toBeLessThanOrEqual(a.acceptedAt);
		expect(a.acceptedAt).toBeLessThanOrEqual(a.firstSentAt);
		expect(a.firstSentAt).toBeLessThanOrEqual(a.sentAt);
		expect(a.sentAt).toBeLessThanOrEqual(a.ackedAt);
		expect(r.receivedAt).toBeGreaterThanOrEqual(a.sentAt);
	});
});
