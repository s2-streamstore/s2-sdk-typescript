import { describe, expect, it, vi } from "vitest";
import { reconnectAdvisedError, S2Error, ServerError } from "../error.js";
import type { StreamPosition } from "../generated/index.js";
import { RetryReadSession } from "../lib/retry.js";
import type {
	ReadRecord as InternalReadRecord,
	ReadArgs,
	TransportReadEvent,
	TransportReadSession,
} from "../lib/stream/types.js";
import type { ReadRecord as SDKReadRecord } from "../types.js";

function readBatch<Format extends "string" | "bytes">(
	records: InternalReadRecord<Format>[],
	tail?: StreamPosition,
): TransportReadEvent<Format> {
	return { ok: true, batch: { records, ...(tail ? { tail } : {}) } };
}

function readError<Format extends "string" | "bytes" = "string">(
	error: S2Error,
): TransportReadEvent<Format> {
	return { ok: false, error };
}

class FakeReadSession<Format extends "string" | "bytes" = "string">
	extends ReadableStream<TransportReadEvent<Format>>
	implements TransportReadSession<Format>
{
	public recordsEmitted = 0;

	constructor(
		private readonly behavior: {
			// Records to emit before erroring (if errorAfterRecords is set)
			records: Array<InternalReadRecord<Format>>;
			// Error after emitting this many records (undefined = no error)
			errorAfterRecords?: number;
			// Error to emit as error result
			error?: S2Error;
			// Tail position to report (simulates being near the tail)
			tail?: StreamPosition;
		},
	) {
		let emittedCount = 0; // Use local variable in super() callback
		super({
			pull: (controller) => {
				// Check if we should error before emitting any more records
				if (
					behavior.errorAfterRecords !== undefined &&
					emittedCount >= behavior.errorAfterRecords
				) {
					// Emit error result instead of throwing
					controller.enqueue(
						readError<Format>(
							behavior.error ??
								new ServerError({ message: "boom", status: 500 }),
						),
					);
					controller.close();
					return;
				}

				// Emit records one at a time as they're requested
				if (emittedCount < behavior.records.length) {
					// Emit success result
					controller.enqueue(
						readBatch([behavior.records[emittedCount]!], behavior.tail),
					);
					emittedCount++;

					// Check if we should error after emitting this record
					if (
						behavior.errorAfterRecords !== undefined &&
						emittedCount >= behavior.errorAfterRecords
					) {
						// Emit error result instead of throwing
						controller.enqueue(
							readError<Format>(
								behavior.error ??
									new ServerError({ message: "boom", status: 500 }),
							),
						);
						controller.close();
						return;
					}
				} else {
					// All records emitted
					controller.close();
				}
			},
		});
		this.recordsEmitted = behavior.errorAfterRecords ?? behavior.records.length;
	}

	nextReadPosition(): StreamPosition | undefined {
		if (this.recordsEmitted === 0) return undefined;
		const lastRecord = this.behavior.records[this.recordsEmitted - 1];
		if (!lastRecord) return undefined;
		return {
			seq_num: lastRecord.seq_num + 1,
			timestamp: lastRecord.timestamp,
		};
	}

	lastObservedTail(): StreamPosition | undefined {
		return this.behavior.tail;
	}

	// Implement AsyncIterable (for await...of support)
	[Symbol.asyncIterator](): AsyncIterableIterator<TransportReadEvent<Format>> {
		const fn = (ReadableStream.prototype as any)[Symbol.asyncIterator];
		if (typeof fn === "function") return fn.call(this);
		const reader = this.getReader();
		return {
			next: async () => {
				const r = await reader.read();
				if (r.done) return { done: true, value: undefined };
				return { done: false, value: r.value };
			},
			return: async (value?: any) => {
				reader.releaseLock();
				return { done: true, value };
			},
			throw: async (e?: any) => {
				reader.releaseLock();
				throw e;
			},
			[Symbol.asyncIterator]() {
				return this;
			},
		};
	}

	// Implement AsyncDisposable (using Disposable)
	async [Symbol.asyncDispose](): Promise<void> {
		await this.cancel();
	}
}

class ThrowingReadSession<Format extends "string" | "bytes" = "string">
	extends ReadableStream<TransportReadEvent<Format>>
	implements TransportReadSession<Format>
{
	constructor(private readonly error: Error) {
		super({
			pull: () => {
				throw error;
			},
		});
	}

	nextReadPosition(): StreamPosition | undefined {
		return undefined;
	}

	lastObservedTail(): StreamPosition | undefined {
		return undefined;
	}

	[Symbol.asyncIterator](): AsyncIterableIterator<TransportReadEvent<Format>> {
		const fn = (ReadableStream.prototype as any)[Symbol.asyncIterator];
		if (typeof fn === "function") return fn.call(this);
		const reader = this.getReader();
		return {
			next: async () => {
				const r = await reader.read();
				if (r.done) return { done: true, value: undefined };
				return { done: false, value: r.value };
			},
			return: async (value?: any) => {
				reader.releaseLock();
				return { done: true, value };
			},
			throw: async (e?: any) => {
				reader.releaseLock();
				throw e;
			},
			[Symbol.asyncIterator]() {
				return this;
			},
		};
	}

	async [Symbol.asyncDispose](): Promise<void> {
		await this.cancel();
	}
}

class ManualReadSession
	extends ReadableStream<TransportReadEvent<"string">>
	implements TransportReadSession<"string">
{
	private readonly queue: Array<TransportReadEvent<"string"> | "close">;
	private readonly notifyRef: { fn?: () => void };
	private tail: StreamPosition | undefined;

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

	nextReadPosition(): StreamPosition | undefined {
		return undefined;
	}

	lastObservedTail(): StreamPosition | undefined {
		return this.tail;
	}

	reportTail(tail: StreamPosition): void {
		this.tail = tail;
	}

	[Symbol.asyncIterator](): AsyncIterableIterator<
		TransportReadEvent<"string">
	> {
		const fn = (ReadableStream.prototype as any)[Symbol.asyncIterator];
		if (typeof fn === "function") return fn.call(this);
		throw new Error("not supported");
	}

	async [Symbol.asyncDispose](): Promise<void> {
		await this.cancel();
	}
}

describe("ReadSession caught-up signal (unit)", () => {
	const record = (seq_num: number): InternalReadRecord<"string"> => ({
		seq_num,
		timestamp: 1000,
		body: "x",
	});
	const tailAt = (seq_num: number): StreamPosition => ({
		seq_num,
		timestamp: 1000,
	});

	it("signals caught up after the last record is read", async () => {
		const transport = new ManualReadSession();
		const session = await RetryReadSession.create(
			async () => transport,
			{},
			{ minBaseDelayMillis: 1, maxBaseDelayMillis: 1, maxAttempts: 1 },
		);

		expect(session.isCaughtUp()).toBe(false);
		const pending = session.caughtUp();
		const settled = vi.fn();
		void pending.then(settled, settled);
		const reader = session.getReader();

		transport.push(readBatch([record(0)], tailAt(3)));
		transport.push(readBatch([record(1), record(2)], tailAt(3)));
		expect(session.nextReadPosition()).toBeUndefined();
		expect(session.isCaughtUp()).toBe(false);
		expect(settled).not.toHaveBeenCalled();

		const first = await reader.read();
		expect(first.value?.seqNum).toBe(0);
		expect(session.nextReadPosition()?.seqNum).toBe(1);
		expect(session.isCaughtUp()).toBe(false);
		expect(settled).not.toHaveBeenCalled();

		const second = await reader.read();
		expect(second.value?.seqNum).toBe(1);
		expect(session.nextReadPosition()?.seqNum).toBe(2);
		expect(session.isCaughtUp()).toBe(false);

		const third = await reader.read();
		expect(third.value?.seqNum).toBe(2);
		expect(session.nextReadPosition()?.seqNum).toBe(3);
		await expect(pending).resolves.toMatchObject({ seqNum: 3 });
		expect(session.isCaughtUp()).toBe(true);
		await expect(session.caughtUp()).resolves.toMatchObject({ seqNum: 3 });

		await reader.cancel();
	});

	it("orders an empty caught-up batch after pending records", async () => {
		const transport = new ManualReadSession();
		const session = await RetryReadSession.create(
			async () => transport,
			{},
			{ minBaseDelayMillis: 1, maxBaseDelayMillis: 1, maxAttempts: 1 },
		);
		const pending = session.caughtUp();

		transport.push(readBatch([record(0), record(1)]));
		transport.push(readBatch([], tailAt(2)));
		expect(session.nextReadPosition()).toBeUndefined();

		for await (const first of session.untilCaughtUp()) {
			expect(first.seqNum).toBe(0);
			await expect(session.untilCaughtUp().next()).rejects.toBeInstanceOf(
				TypeError,
			);
			break;
		}
		expect(session.nextReadPosition()?.seqNum).toBe(1);
		expect(session.isCaughtUp()).toBe(false);
		const reader = session.getReader();
		expect((await reader.read()).value?.seqNum).toBe(1);
		reader.releaseLock();
		expect(session.nextReadPosition()?.seqNum).toBe(2);
		expect(session.isCaughtUp()).toBe(false);

		expect((await session.untilCaughtUp().next()).done).toBe(true);
		await expect(pending).resolves.toMatchObject({ seqNum: 2 });
		expect(session.isCaughtUp()).toBe(true);

		expect(session.isOpen()).toBe(true);
		await session.cancel();
	});

	it("rejects a regressing tail before delivering any of its records", async () => {
		const transport = new ManualReadSession();
		const session = await RetryReadSession.create(
			async () => transport,
			{},
			{ minBaseDelayMillis: 1, maxBaseDelayMillis: 1, maxAttempts: 1 },
		);
		const caughtUp = session.caughtUp();
		const reader = session.getReader();

		transport.push(readBatch([record(3)], tailAt(7)));
		transport.push(readBatch([record(4)], tailAt(5)));

		expect((await reader.read()).value?.seqNum).toBe(3);
		expect(session.lastObservedTail()?.seqNum).toBe(7);
		expect(session.isCaughtUp()).toBe(false);

		await Promise.all([
			expect(reader.read()).rejects.toMatchObject({ name: "ProtocolError" }),
			expect(caughtUp).rejects.toMatchObject({ name: "ProtocolError" }),
		]);
		expect(session.nextSeqNum()).toBe(4);
		expect(session.isCaughtUp()).toBe(false);
		expect(session.lastObservedTail()?.seqNum).toBe(7);
	});

	it("signals a heartbeat while a record read remains pending", async () => {
		const transport = new ManualReadSession();
		const session = await RetryReadSession.create(
			async () => transport,
			{},
			{ minBaseDelayMillis: 1, maxBaseDelayMillis: 1, maxAttempts: 1 },
		);

		const reader = session.getReader();
		const read = reader.read();
		const readSettled = vi.fn();
		void read.then(readSettled, readSettled);
		const pending = session.caughtUp();

		transport.push(readBatch([], tailAt(3)));

		await expect(pending).resolves.toMatchObject({ seqNum: 3 });
		expect(session.isCaughtUp()).toBe(true);
		expect(readSettled).not.toHaveBeenCalled();

		await reader.cancel();
		expect((await read).done).toBe(true);
	});

	it("signals caught up when the final record is filtered", async () => {
		const transport = new ManualReadSession();
		const session = await RetryReadSession.create(
			async () => transport,
			{ ignore_command_records: true },
			{ minBaseDelayMillis: 1, maxBaseDelayMillis: 1, maxAttempts: 1 },
		);

		const reader = session.getReader();
		const pending = session.caughtUp();

		transport.push(
			readBatch(
				[
					record(0),
					{
						seq_num: 1,
						timestamp: 1000,
						body: "fence-token",
						headers: [["", "fence"]],
					},
				],
				tailAt(2),
			),
		);

		expect(session.nextReadPosition()).toBeUndefined();
		expect(session.isCaughtUp()).toBe(false);
		expect((await reader.read()).value?.seqNum).toBe(0);
		expect(session.nextReadPosition()?.seqNum).toBe(2);
		await expect(pending).resolves.toMatchObject({ seqNum: 2 });
		expect(session.isCaughtUp()).toBe(true);
		await reader.cancel();
	});

	it("rejects a pending caughtUp() with SESSION_CLOSED when the session ends first", async () => {
		const transport = new ManualReadSession();
		const session = await RetryReadSession.create(
			async () => transport,
			{ wait: 0 },
			{ minBaseDelayMillis: 1, maxBaseDelayMillis: 1, maxAttempts: 1 },
		);

		const pending = session.caughtUp();
		transport.push(readBatch([record(0)]));
		transport.push("close");

		const results: SDKReadRecord<"string">[] = [];
		for await (const r of session) {
			results.push(r);
		}
		expect(results).toHaveLength(1);

		await expect(pending).rejects.toMatchObject({ name: "SessionClosedError" });
		await expect(session.caughtUp()).rejects.toMatchObject({
			name: "SessionClosedError",
		});
	});

	it("rejects a pending caughtUp() with the session's fatal error", async () => {
		const transport = new ManualReadSession();
		const session = await RetryReadSession.create(
			async () => transport,
			{},
			{ minBaseDelayMillis: 1, maxBaseDelayMillis: 1, maxAttempts: 1 },
		);

		const pending = session.caughtUp();
		transport.push(
			readError(new ServerError({ message: "bad request", status: 400 })),
		);

		const reader = session.getReader();
		await expect(reader.read()).rejects.toMatchObject({ status: 400 });
		reader.releaseLock();

		await expect(pending).rejects.toMatchObject({ status: 400 });
		await expect(session.untilCaughtUp().next()).rejects.toMatchObject({
			status: 400,
		});
		expect(session.isCaughtUp()).toBe(false);
	});

	it("keeps caughtUp pending across a retry", async () => {
		const transports: ManualReadSession[] = [];
		const session = await RetryReadSession.create(
			async () => {
				const t = new ManualReadSession();
				transports.push(t);
				return t;
			},
			{},
			{ minBaseDelayMillis: 1, maxBaseDelayMillis: 1, maxAttempts: 2 },
		);

		const pending = session.caughtUp();
		const settled = vi.fn();
		void pending.then(settled, settled);
		const reader = session.getReader();
		const read = reader.read();

		transports[0]!.push(
			readError(new ServerError({ message: "transient", status: 503 })),
		);

		await vi.waitFor(() => {
			expect(transports.length).toBe(2);
		});
		expect(session.isCaughtUp()).toBe(false);
		expect(settled).not.toHaveBeenCalled();

		transports[1]!.push(readBatch([record(0)], tailAt(1)));

		expect((await read).value?.seqNum).toBe(0);
		await expect(pending).resolves.toMatchObject({ seqNum: 1 });
		expect(session.isCaughtUp()).toBe(true);

		await reader.cancel();
	});
});

describe("ReadSession drain handoff (unit)", () => {
	const record = (seq_num: number): InternalReadRecord<"string"> => ({
		seq_num,
		timestamp: 1000,
		body: "x",
	});
	const tailAt = (seq_num: number): StreamPosition => ({
		seq_num,
		timestamp: 1000,
	});
	it("anchors a tail-relative start to the tail of an empty batch before reconnecting", async () => {
		const transports: ManualReadSession[] = [];
		const capturedArgs: Array<ReadArgs<"string">> = [];
		const session = await RetryReadSession.create(
			async (args) => {
				capturedArgs.push({ ...args });
				const t = new ManualReadSession();
				transports.push(t);
				return t;
			},
			{ tail_offset: 0 },
			{ minBaseDelayMillis: 1, maxBaseDelayMillis: 1, maxAttempts: 1 },
		);

		const reader = session.getReader();
		const read = reader.read();

		// Heartbeat: caught up at 42 with nothing delivered yet.
		transports[0]!.push(readBatch([], tailAt(42)));
		await vi.waitFor(() => {
			expect(session.nextReadPosition()).toMatchObject({ seqNum: 42 });
		});
		transports[0]!.push(readError(reconnectAdvisedError()));

		await vi.waitFor(() => {
			expect(transports.length).toBe(2);
		});
		expect(capturedArgs[0]).toMatchObject({ tail_offset: 0 });
		expect(capturedArgs[1]?.seq_num).toBe(42);
		expect(capturedArgs[1]?.tail_offset).toBeUndefined();

		transports[1]!.push(readBatch([record(42)], tailAt(43)));
		expect((await read).value?.seqNum).toBe(42);
		expect(session.nextReadPosition()).toMatchObject({ seqNum: 43 });

		await reader.cancel();
	});

	it("reconnects on advice without spending the retry budget", async () => {
		const transports: ManualReadSession[] = [];
		const capturedArgs: Array<ReadArgs<"string">> = [];
		const session = await RetryReadSession.create(
			async (args) => {
				capturedArgs.push({ ...args });
				const t = new ManualReadSession();
				transports.push(t);
				return t;
			},
			{ seq_num: 0 },
			{ minBaseDelayMillis: 1, maxBaseDelayMillis: 1, maxAttempts: 1 },
		);

		const reader = session.getReader();
		const first = reader.read();
		transports[0]!.push(readBatch([record(0)], tailAt(1)));
		expect((await first).value?.seqNum).toBe(0);
		expect(session.isCaughtUp()).toBe(true);

		const next = reader.read();
		transports[0]!.push(readError(reconnectAdvisedError()));
		await vi.waitFor(() => {
			expect(transports.length).toBe(2);
		});
		expect(session.isCaughtUp()).toBe(true);
		expect(capturedArgs[1]?.seq_num).toBe(1);

		// A heartbeat on the new request restores the budget.
		transports[1]!.push(readBatch([], tailAt(1)));
		transports[1]!.push(readError(reconnectAdvisedError()));
		await vi.waitFor(() => {
			expect(transports.length).toBe(3);
		});
		expect(capturedArgs[2]?.seq_num).toBe(1);

		transports[2]!.push(readBatch([record(1)], tailAt(2)));
		expect((await next).value?.seqNum).toBe(1);

		await reader.cancel();
	});

	it("ends instead of reconnecting when the read is already satisfied", async () => {
		let calls = 0;
		const session = await RetryReadSession.create(
			async () => {
				calls++;
				return new FakeReadSession({
					records: [record(0), record(1)],
					errorAfterRecords: 2,
					error: reconnectAdvisedError(),
				});
			},
			{ count: 2 },
			{ minBaseDelayMillis: 1, maxBaseDelayMillis: 1, maxAttempts: 1 },
		);

		const results: SDKReadRecord<"string">[] = [];
		for await (const r of session) {
			results.push(r);
		}

		expect(results.map((r) => r.seqNum)).toEqual([0, 1]);
		expect(calls).toBe(1);
	});
});

describe("ReadSession buffered delivery and heartbeat retries", () => {
	const record = (seq_num: number): InternalReadRecord<"string"> => ({
		seq_num,
		timestamp: 1000,
		body: `r-${seq_num}`,
	});
	const tailAt = (seq_num: number): StreamPosition => ({
		seq_num,
		timestamp: 1000,
	});

	/**
	 * Detail bug_72210593: a terminal transport error arriving while earlier
	 * batches are still buffered must deliver those records first before
	 * surfacing the error, so nextReadPosition() does not skip undelivered data.
	 */
	it("drains buffered records before surfacing a terminal transport error", async () => {
		const transport = new ManualReadSession();
		const session = await RetryReadSession.create(
			async () => transport,
			{},
			{ minBaseDelayMillis: 1, maxBaseDelayMillis: 1, maxAttempts: 1 },
		);

		const caughtUp = session.caughtUp();
		transport.push(readBatch([record(0), record(1)], tailAt(10)));
		transport.push(
			readError(new ServerError({ message: "bad request", status: 400 })),
		);

		const delivered: number[] = [];
		let thrown: unknown;
		try {
			for await (const r of session) {
				delivered.push(r.seqNum);
			}
		} catch (err) {
			thrown = err;
		}

		expect(delivered).toEqual([0, 1]);
		expect(thrown).toMatchObject({ status: 400 });
		await expect(caughtUp).rejects.toMatchObject({ status: 400 });
		expect(session.nextReadPosition()?.seqNum).toBe(2);
	});

	it("drops buffered records immediately when aborted after a transport error", async () => {
		const controller = new AbortController();
		const transport = new ManualReadSession();
		const session = await RetryReadSession.create(
			async () => transport,
			{},
			{ minBaseDelayMillis: 1, maxBaseDelayMillis: 1, maxAttempts: 1 },
			{ signal: controller.signal },
		);

		const caughtUp = session.caughtUp();
		transport.push(readBatch([record(0), record(1)], tailAt(10)));
		transport.push(
			readError(new ServerError({ message: "bad request", status: 400 })),
		);

		const reader = session.getReader();
		expect((await reader.read()).value?.seqNum).toBe(0);
		expect(session.nextReadPosition()?.seqNum).toBe(1);

		controller.abort();
		await expect(reader.read()).rejects.toMatchObject({ name: "AbortedError" });
		await expect(caughtUp).rejects.toMatchObject({ name: "AbortedError" });
		expect(session.nextReadPosition()?.seqNum).toBe(1);
		reader.releaseLock();
	});

	/**
	 * Detail bug_1a908821: empty heartbeat batches on a quiet stream prove
	 * health and must reset the retry budget so non-consecutive transient
	 * errors do not exhaust maxAttempts.
	 */
	it("resets the retry budget on heartbeat batches", async () => {
		const transports: ManualReadSession[] = [];
		const session = await RetryReadSession.create(
			async () => {
				const t = new ManualReadSession();
				transports.push(t);
				return t;
			},
			{ tail_offset: 0 },
			// maxAttempts: 2 allows only 1 consecutive retry without a budget reset.
			{ minBaseDelayMillis: 1, maxBaseDelayMillis: 1, maxAttempts: 2 },
		);

		const reader = session.getReader();
		const nextRecord = reader.read();
		// Suppress unhandled rejection if an earlier assertion fails before awaiting nextRecord.
		void nextRecord.catch(() => {});

		transports[0]!.push(readBatch([], tailAt(10)));
		transports[0]!.push(
			readError(new ServerError({ message: "transient 1", status: 503 })),
		);

		await vi.waitFor(() => {
			expect(transports.length).toBe(2);
		});

		transports[1]!.push(readBatch([], tailAt(10)));
		transports[1]!.push(
			readError(new ServerError({ message: "transient 2", status: 503 })),
		);

		await vi.waitFor(() => {
			expect(transports.length).toBe(3);
		});

		transports[2]!.push(readBatch([record(10)], tailAt(11)));
		expect((await nextRecord).value?.seqNum).toBe(10);

		await reader.cancel();
	});
});

describe("ReadSession (unit)", () => {
	// Note: Not using fake timers here because they don't play well with async iteration
	// Instead, we use very short backoff times (1ms) to make tests run fast

	it("adjusts count parameter on retry after partial read", async () => {
		const records: InternalReadRecord<"string">[] = [
			{ seq_num: 0, timestamp: 0, body: "a" },
			{ seq_num: 1, timestamp: 0, body: "b" },
			{ seq_num: 2, timestamp: 0, body: "c" },
		];

		let callCount = 0;
		const capturedArgs: Array<ReadArgs<"string">> = [];

		const session = await RetryReadSession.create(
			async (args) => {
				capturedArgs.push({ ...args });
				callCount++;
				if (callCount === 1) {
					// First call: emit 3 records then error
					return new FakeReadSession({
						records,
						errorAfterRecords: 3,
						error: new ServerError({ message: "transient error", status: 500 }),
					});
				}
				// Second call: emit remaining records (none in this case, but succeed)
				return new FakeReadSession({ records: [] });
			},
			{ count: 10 }, // Request 10 records
			{ minBaseDelayMillis: 1, maxBaseDelayMillis: 1, maxAttempts: 2 },
		);

		// Consume all records
		const results: SDKReadRecord<"string">[] = [];
		for await (const record of session) {
			results.push(record);
		}

		// Verify we got all 3 records (transport explicitly emits them as success before error)
		expect(results).toHaveLength(3);

		// Verify retry adjusted count: 10 - 3 = 7
		expect(capturedArgs).toHaveLength(2);
		expect(capturedArgs[0]?.count).toBe(10);
		expect(capturedArgs[1]?.count).toBe(7);
	});

	it("adjusts bytes parameter on retry after partial read", async () => {
		// Each record is ~50 bytes (rough estimate with body + overhead)
		const records: InternalReadRecord<"string">[] = [
			{ seq_num: 0, timestamp: 0, body: "x".repeat(42) }, // ~50 bytes
			{ seq_num: 1, timestamp: 0, body: "y".repeat(42) }, // ~50 bytes
		];

		let callCount = 0;
		const capturedArgs: Array<ReadArgs<"string">> = [];

		const session = await RetryReadSession.create(
			async (args) => {
				capturedArgs.push({ ...args });
				callCount++;
				if (callCount === 1) {
					// First call: emit 2 records (~100 bytes) then error
					return new FakeReadSession({
						records,
						errorAfterRecords: 2,
						error: new ServerError({ message: "transient error", status: 500 }),
					});
				}
				// Second call: succeed
				return new FakeReadSession({ records: [] });
			},
			{ bytes: 500 }, // Request 500 bytes
			{ minBaseDelayMillis: 1, maxBaseDelayMillis: 1, maxAttempts: 2 },
		);

		// Consume all records
		const results: SDKReadRecord<"string">[] = [];
		for await (const record of session) {
			results.push(record);
		}

		// Verify we got both records (transport explicitly emits them as success before error)
		expect(results).toHaveLength(2);

		// Verify retry adjusted bytes: should be less than 500
		expect(capturedArgs).toHaveLength(2);
		expect(capturedArgs[0]?.bytes).toBe(500);
		expect(capturedArgs[1]?.bytes).toBeLessThan(500);
		// Each record is approximately 50 bytes, so should be around 500 - 100 = 400
		expect(capturedArgs[1]?.bytes).toBeGreaterThan(350);
	});

	it("rounds a fractional remaining wait up to whole seconds", async () => {
		const tail: StreamPosition = { seq_num: 100, timestamp: 0 };
		const records: InternalReadRecord<"string">[] = [
			{ seq_num: 0, timestamp: 0, body: "a" },
		];

		let callCount = 0;
		const capturedArgs: Array<ReadArgs<"string">> = [];

		const session = await RetryReadSession.create(
			async (args) => {
				capturedArgs.push({ ...args });
				callCount++;
				if (callCount === 1) {
					// First call: emit 1 record (with tail) then error
					return new FakeReadSession({
						records,
						errorAfterRecords: 1,
						error: new ServerError({ message: "transient error", status: 500 }),
						tail,
					});
				}
				// Second call: succeed
				return new FakeReadSession({ records: [] });
			},
			{ wait: 10 }, // Wait up to 10 seconds
			{ minBaseDelayMillis: 1, maxBaseDelayMillis: 1, maxAttempts: 2 },
		);

		// Consume all records
		const results: SDKReadRecord<"string">[] = [];
		for await (const record of session) {
			results.push(record);
		}

		// Verify we got the record (transport explicitly emits it as success before error)
		expect(results).toHaveLength(1);

		expect(capturedArgs.map((args) => args.wait)).toEqual([10, 10]);
	});

	it("adjusts seq_num to resume from next position on retry", async () => {
		const records: InternalReadRecord<"string">[] = [
			{ seq_num: 100, timestamp: 0, body: "a" },
			{ seq_num: 101, timestamp: 0, body: "b" },
			{ seq_num: 102, timestamp: 0, body: "c" },
		];

		let callCount = 0;
		const capturedArgs: Array<ReadArgs<"string">> = [];

		const session = await RetryReadSession.create(
			async (args) => {
				capturedArgs.push({ ...args });
				callCount++;
				if (callCount === 1) {
					// First call: emit 3 records (seq_num 100-102) then error
					return new FakeReadSession({
						records,
						errorAfterRecords: 3,
						error: new ServerError({ message: "transient error", status: 500 }),
					});
				}
				// Second call: succeed
				return new FakeReadSession({ records: [] });
			},
			{ seq_num: 100, wait: 0 }, // Start from seq_num 100
			{ minBaseDelayMillis: 1, maxBaseDelayMillis: 1, maxAttempts: 2 },
		);

		// Consume all records (including through retry)
		const results: SDKReadRecord<"string">[] = [];
		for await (const record of session) {
			results.push(record);
		}

		// Verify we got all 3 records (transport explicitly emits them as success before error)
		expect(results).toHaveLength(3);

		// Verify retry adjusted seq_num to 103 (102 + 1)
		expect(capturedArgs).toHaveLength(2);
		expect(capturedArgs[0]?.seq_num).toBe(100);
		expect(capturedArgs[1]?.seq_num).toBe(103);
	});

	it("retries when a transport stream throws a raw browser network error", async () => {
		let callCount = 0;
		const capturedArgs: Array<ReadArgs<"string">> = [];
		const recoveredRecord: InternalReadRecord<"string"> = {
			seq_num: 10,
			timestamp: 123,
			body: "recovered",
		};

		const session = await RetryReadSession.create(
			async (args) => {
				capturedArgs.push({ ...args });
				callCount++;
				if (callCount === 1) {
					return new ThrowingReadSession<"string">(
						new TypeError("network error"),
					);
				}
				return new FakeReadSession({ records: [recoveredRecord] });
			},
			{ seq_num: 10, wait: 0 },
			{ minBaseDelayMillis: 1, maxBaseDelayMillis: 1, maxAttempts: 2 },
		);

		const results: SDKReadRecord<"string">[] = [];
		for await (const record of session) {
			results.push(record);
		}

		expect(results).toHaveLength(1);
		expect(results[0]?.body).toBe("recovered");
		expect(capturedArgs).toHaveLength(2);
		expect(capturedArgs[1]?.seq_num).toBe(10);
	});

	it("does not adjust until parameter on retry (absolute boundary)", async () => {
		const records: InternalReadRecord<"string">[] = [
			{ seq_num: 0, timestamp: 0, body: "a" },
			{ seq_num: 1, timestamp: 0, body: "b" },
		];

		let callCount = 0;
		const capturedArgs: Array<ReadArgs<"string">> = [];

		const session = await RetryReadSession.create(
			async (args) => {
				capturedArgs.push({ ...args });
				callCount++;
				if (callCount === 1) {
					// First call: emit 2 records then error
					return new FakeReadSession({
						records,
						errorAfterRecords: 2,
						error: new ServerError({ message: "transient error", status: 500 }),
					});
				}
				// Second call: succeed
				return new FakeReadSession({ records: [] });
			},
			{ until: 1000 }, // Read until seq_num 1000
			{ minBaseDelayMillis: 1, maxBaseDelayMillis: 1, maxAttempts: 2 },
		);

		// Consume all records
		const results: SDKReadRecord<"string">[] = [];
		for await (const record of session) {
			results.push(record);
		}

		// Verify we got both records (transport explicitly emits them as success before error)
		expect(results).toHaveLength(2);

		// Verify until remains unchanged (it's an absolute boundary)
		expect(capturedArgs).toHaveLength(2);
		expect(capturedArgs[0]?.until).toBe(1000);
		expect(capturedArgs[1]?.until).toBe(1000);
	});

	it("combines all parameter adjustments on retry", async () => {
		const tail: StreamPosition = { seq_num: 100, timestamp: 0 };
		const records: InternalReadRecord<"string">[] = [
			{ seq_num: 50, timestamp: 0, body: "x".repeat(42) },
			{ seq_num: 51, timestamp: 0, body: "y".repeat(42) },
		];

		let callCount = 0;
		const capturedArgs: Array<ReadArgs<"string">> = [];

		const session = await RetryReadSession.create(
			async (args) => {
				capturedArgs.push({ ...args });
				callCount++;
				if (callCount === 1) {
					// First call: emit 2 records (with tail) then error
					return new FakeReadSession({
						records,
						errorAfterRecords: 2,
						error: new ServerError({ message: "transient error", status: 500 }),
						tail,
					});
				}
				// Second call: succeed
				return new FakeReadSession({ records: [] });
			},
			{
				seq_num: 50,
				count: 10,
				bytes: 500,
				wait: 30,
				until: 1000,
			},
			{ minBaseDelayMillis: 1, maxBaseDelayMillis: 1, maxAttempts: 2 },
		);

		// Consume all records
		const results: SDKReadRecord<"string">[] = [];
		for await (const record of session) {
			results.push(record);
		}

		// Verify we got both records (transport explicitly emits them as success before error)
		expect(results).toHaveLength(2);

		// Verify all adjustments
		expect(capturedArgs).toHaveLength(2);
		const firstArgs = capturedArgs[0]!;
		const secondArgs = capturedArgs[1]!;

		// Original args
		expect(firstArgs.seq_num).toBe(50);
		expect(firstArgs.count).toBe(10);
		expect(firstArgs.bytes).toBe(500);
		expect(firstArgs.wait).toBe(30);
		expect(firstArgs.until).toBe(1000);

		// Adjusted args
		expect(secondArgs.seq_num).toBe(52); // 50 + 2 (read 2 records)
		expect(secondArgs.count).toBe(8); // 10 - 2
		expect(secondArgs.bytes).toBeLessThan(500); // Decremented by ~100
		expect(secondArgs.bytes).toBeGreaterThan(350); // Should be around 400
		expect(secondArgs.wait).toBe(30);
		expect(secondArgs.until).toBe(1000); // Unchanged (absolute boundary)
	});

	it("fails after max retry attempts exhausted", async () => {
		let callCount = 0;

		const session = await RetryReadSession.create(
			async (_args) => {
				callCount++;
				// Always error immediately without emitting any successful records
				return new FakeReadSession({
					records: [],
					errorAfterRecords: 0,
					error: new ServerError({ message: "persistent error", status: 500 }),
				});
			},
			{ count: 10 },
			{ minBaseDelayMillis: 1, maxBaseDelayMillis: 1, maxAttempts: 3 }, // Allow 2 retries
		);

		// Try to consume the stream - should fail after exhausting retries
		await expect(async () => {
			for await (const _record of session) {
				// Should eventually fail
			}
		}).rejects.toMatchObject({
			message: expect.stringContaining("persistent error"),
		});

		// Should have tried 3 times (initial + 2 retries)
		expect(callCount).toBe(3);
	});

	it("does not double-subtract count across multiple retries", async () => {
		// First attempt emits 30 then errors, second emits 40 then errors, third succeeds
		const records1: InternalReadRecord<"string">[] = Array.from(
			{ length: 30 },
			(_, i) => ({ seq_num: i, timestamp: 0, body: "a" }),
		);
		const records2: InternalReadRecord<"string">[] = Array.from(
			{ length: 40 },
			(_, i) => ({ seq_num: 30 + i, timestamp: 0, body: "b" }),
		);

		let call = 0;
		const capturedArgs: Array<ReadArgs<"string">> = [];

		const session = await RetryReadSession.create(
			async (args) => {
				capturedArgs.push({ ...args });
				call++;
				if (call === 1) {
					// First call: 30 records then error
					return new FakeReadSession({
						records: records1,
						errorAfterRecords: 30,
						error: new ServerError({ message: "transient", status: 500 }),
					});
				} else if (call === 2) {
					// Second call: 40 records then error
					return new FakeReadSession({
						records: records2,
						errorAfterRecords: 40,
						error: new ServerError({ message: "transient", status: 500 }),
					});
				}
				// Third call: success (no more records to emit; just close)
				return new FakeReadSession({ records: [] });
			},
			{ seq_num: 0, count: 100 },
			{ minBaseDelayMillis: 1, maxBaseDelayMillis: 1, maxAttempts: 3 },
		);

		// Drain the session
		for await (const _ of session) {
			// consuming until completion
		}

		// Expect args progression: 100 -> 70 -> 30
		expect(capturedArgs).toHaveLength(3);
		expect(capturedArgs[0]?.count).toBe(100);
		expect(capturedArgs[1]?.count).toBe(70); // 100 - 30
		expect(capturedArgs[2]?.count).toBe(30); // 100 - (30 + 40)
	});

	it("filters command records when ignore_command_records is set", async () => {
		const records: InternalReadRecord<"string">[] = [
			{ seq_num: 0, timestamp: 0, body: "data" },
			{
				seq_num: 1,
				timestamp: 0,
				body: "fence-token",
				headers: [["", "fence"]],
			},
			{ seq_num: 2, timestamp: 0, body: "more data" },
		];

		const session = await RetryReadSession.create(
			async (_args) => {
				return new FakeReadSession({ records });
			},
			{ ignore_command_records: true, wait: 0 },
			{ minBaseDelayMillis: 1, maxBaseDelayMillis: 1, maxAttempts: 1 },
		);

		const results: SDKReadRecord<"string">[] = [];
		for await (const record of session) {
			results.push(record);
		}

		expect(results).toHaveLength(2);
		expect(results[0]!.seqNum).toBe(0);
		expect(results[1]!.seqNum).toBe(2);
	});

	it("defaults undefined body to empty string for string format reads", async () => {
		const records: InternalReadRecord<"string">[] = [
			{ seq_num: 0, timestamp: 1000 },
			{ seq_num: 1, timestamp: 1000, body: undefined },
		];

		const session = await RetryReadSession.create(
			async (_args) => {
				return new FakeReadSession({ records });
			},
			{ as: "string", wait: 0 },
			{ minBaseDelayMillis: 1, maxBaseDelayMillis: 1, maxAttempts: 1 },
		);

		const results: SDKReadRecord<"string">[] = [];
		for await (const record of session) {
			results.push(record);
		}

		expect(results).toHaveLength(2);
		expect(results[0]!.body).toBe("");
		expect(typeof results[0]!.body).toBe("string");
		expect(results[1]!.body).toBe("");
		expect(typeof results[1]!.body).toBe("string");
	});

	it("defaults undefined body to empty Uint8Array for bytes format reads", async () => {
		const records: InternalReadRecord<"bytes">[] = [
			{ seq_num: 0, timestamp: 1000 },
			{ seq_num: 1, timestamp: 1000, body: undefined },
		];

		const session = await RetryReadSession.create(
			async (_args) => {
				return new FakeReadSession<"bytes">({ records });
			},
			{ as: "bytes", wait: 0 },
			{ minBaseDelayMillis: 1, maxBaseDelayMillis: 1, maxAttempts: 1 },
		);

		const results: SDKReadRecord<"bytes">[] = [];
		for await (const record of session) {
			results.push(record);
		}

		expect(results).toHaveLength(2);
		expect(results[0]!.body).toBeInstanceOf(Uint8Array);
		expect(results[0]!.body.length).toBe(0);
		expect(results[1]!.body).toBeInstanceOf(Uint8Array);
		expect(results[1]!.body.length).toBe(0);
	});

	it("does not filter command records when ignore_command_records is not set", async () => {
		const records: InternalReadRecord<"string">[] = [
			{ seq_num: 0, timestamp: 0, body: "data" },
			{
				seq_num: 1,
				timestamp: 0,
				body: "fence-token",
				headers: [["", "fence"]],
			},
			{ seq_num: 2, timestamp: 0, body: "more data" },
		];

		const session = await RetryReadSession.create(
			async (_args) => {
				return new FakeReadSession({ records });
			},
			{ wait: 0 },
			{ minBaseDelayMillis: 1, maxBaseDelayMillis: 1, maxAttempts: 1 },
		);

		const results: SDKReadRecord<"string">[] = [];
		for await (const record of session) {
			results.push(record);
		}

		expect(results).toHaveLength(3);
	});
});

// Regression: #162
it("stops reopening a failed read session when the reader cancels during backoff", async () => {
	vi.useFakeTimers();
	try {
		const error = new ServerError({ message: "unavailable", status: 503 });
		const open = vi
			.fn<() => Promise<TransportReadSession<"string">>>()
			.mockResolvedValueOnce(
				new FakeReadSession<"string">({
					records: [{ seq_num: 0, timestamp: 0, body: "first", headers: [] }],
					errorAfterRecords: 1,
					error,
				}),
			)
			.mockRejectedValue(error);
		const session = await RetryReadSession.create(
			open,
			{},
			{ maxAttempts: 5, minBaseDelayMillis: 100, maxBaseDelayMillis: 100 },
		);
		const reader = session.getReader();
		expect((await reader.read()).value?.body).toBe("first");
		const pending = reader.read();
		await vi.advanceTimersByTimeAsync(0);
		await vi.advanceTimersToNextTimerAsync();
		expect(open).toHaveBeenCalledTimes(2);
		await reader.cancel();
		await pending;
		await vi.advanceTimersByTimeAsync(2000);
		expect(open).toHaveBeenCalledTimes(2);
	} finally {
		vi.useRealTimers();
	}
}, 2000);
