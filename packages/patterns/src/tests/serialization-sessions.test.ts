import {
	type AcksStream,
	type AppendAck,
	AppendInput,
	type AppendSession,
	BatchSubmitTicket,
	type ReadSession,
	S2Error,
} from "@s2-dev/streamstore";
import { describe, expect, it, vi } from "vitest";
import { makeFrameHeaders } from "../patterns/framing.js";
import {
	DeserializingReadSession,
	SerializingAppendSession,
} from "../patterns/serialization.js";

// Regression: #137
const textEncoder = new TextEncoder();

/**
 * A mock AppendSession whose writable stream captures each AppendInput chunk
 * written to it, so we can inspect the shape (particularly meteredBytes).
 */
class CapturingAppendSession implements AppendSession {
	readonly chunks: AppendInput[] = [];
	readonly writable: WritableStream<AppendInput>;
	readonly readable = new ReadableStream<AppendAck>();
	private readonly acksStream: AcksStream =
		new ReadableStream<AppendAck>() as AcksStream;
	private seq = 0;

	constructor() {
		const self = this;
		this.writable = new WritableStream<AppendInput>({
			write(chunk: AppendInput) {
				self.chunks.push(chunk);
			},
		});
	}

	async submit(input: AppendInput): Promise<BatchSubmitTicket> {
		const batch = Array.isArray(input.records)
			? input.records
			: [input.records];
		const ack: AppendAck = {
			start: { seqNum: this.seq, timestamp: 0 },
			end: { seqNum: this.seq + batch.length, timestamp: 0 },
			tail: { seqNum: this.seq + batch.length, timestamp: 0 },
		};
		this.seq += batch.length;
		return new BatchSubmitTicket(Promise.resolve(ack), 0, batch.length);
	}

	async close(): Promise<void> {}
	acks(): AcksStream {
		return this.acksStream;
	}
	lastAckedPosition(): AppendAck | undefined {
		return undefined;
	}
	failureCause(): undefined {
		return undefined;
	}
	async [Symbol.asyncDispose](): Promise<void> {
		await this.close();
	}
}

describe("serialized batch sizes", () => {
	it("chunks written via WritableStream have valid meteredBytes (no matchSeqNum)", async () => {
		const mock = new CapturingAppendSession();
		const session = new SerializingAppendSession<string>(mock as any, (msg) =>
			textEncoder.encode(msg),
		);

		const writer = session.getWriter();
		await writer.write("hello");
		await writer.close();

		expect(mock.chunks.length).toBeGreaterThanOrEqual(1);
		for (const chunk of mock.chunks) {
			expect(chunk.meteredBytes).toBeDefined();
			expect(typeof chunk.meteredBytes).toBe("number");
			expect(Number.isNaN(chunk.meteredBytes)).toBe(false);
			expect(chunk.meteredBytes).toBeGreaterThan(0);
		}
	});

	it("chunks written via WritableStream have valid meteredBytes (with matchSeqNum)", async () => {
		const mock = new CapturingAppendSession();
		const session = new SerializingAppendSession<string>(
			mock as any,
			(msg) => textEncoder.encode(msg),
			{ matchSeqNum: 0 },
		);

		const writer = session.getWriter();
		await writer.write("hello world");
		await writer.close();

		expect(mock.chunks.length).toBeGreaterThanOrEqual(1);
		for (const chunk of mock.chunks) {
			expect(chunk.meteredBytes).toBeDefined();
			expect(typeof chunk.meteredBytes).toBe("number");
			expect(Number.isNaN(chunk.meteredBytes)).toBe(false);
			expect(chunk.meteredBytes).toBeGreaterThan(0);
			// matchSeqNum should also be present
			expect(chunk.matchSeqNum).toBeDefined();
			expect(typeof chunk.matchSeqNum).toBe("number");
		}
	});
});

// Regression: #180
function createMockReadSession(
	records: Array<{
		headers: Array<readonly [Uint8Array, Uint8Array]>;
		body: Uint8Array;
	}>,
	options?: { keepOpen?: boolean },
): ReadSession<"bytes"> & { cancelCalled: boolean; cancelReason: unknown } {
	const state = { cancelCalled: false, cancelReason: undefined as unknown };
	const queue = records.map((r) => ({
		seqNum: 0,
		body: r.body,
		headers: r.headers,
		timestamp: 0,
	}));
	let queueIndex = 0;

	const stream = new ReadableStream({
		pull(controller) {
			if (queueIndex < queue.length) {
				controller.enqueue(queue[queueIndex++]);
			} else if (!options?.keepOpen) {
				controller.close();
			}
			// When keepOpen is true, do nothing after records are exhausted —
			// the stream stays open so cancel() can still be invoked.
		},
		cancel(reason) {
			state.cancelCalled = true;
			state.cancelReason = reason;
		},
	});

	// Use a Proxy so that ReadSession interface methods are available while
	// preserving the native ReadableStream.cancel() behavior (Object.assign
	// overriding cancel on a ReadableStream instance breaks the internal slot
	// linkage).
	const extras = {
		nextReadPosition: () => undefined,
		lastObservedTail: () => undefined,
		[Symbol.asyncDispose]: async () => {},
	};

	return new Proxy(stream, {
		get(target, prop, receiver) {
			if (prop === "cancelCalled") return state.cancelCalled;
			if (prop === "cancelReason") return state.cancelReason;
			if (prop in extras) {
				return (extras as any)[prop];
			}
			const value = Reflect.get(target, prop, target);
			if (typeof value === "function") {
				return value.bind(target);
			}
			return value;
		},
	}) as ReadSession<"bytes"> & {
		cancelCalled: boolean;
		cancelReason: unknown;
	};
}

describe("deserialization failures", () => {
	it("releases the reader lock when deserialize() throws", async () => {
		const payload = new Uint8Array([1, 2, 3, 4]);
		const headers = makeFrameHeaders(payload.length, 1);

		const session = createMockReadSession([{ headers, body: payload }]);

		const deserSession = new DeserializingReadSession(
			session,
			() => {
				throw new Error("DESERIALIZE_FAILED");
			},
			{ enableDedupe: false },
		);

		// Consume the stream — should surface the deserialize error
		const reader = deserSession.getReader();
		await expect(reader.read()).rejects.toThrow("DESERIALIZE_FAILED");

		// The underlying session should NOT be locked after the error
		expect(session.locked).toBe(false);
	});

	it("cancels the upstream session when deserialize() throws", async () => {
		const payload = new Uint8Array([1, 2, 3, 4]);
		const headers = makeFrameHeaders(payload.length, 1);

		// keepOpen simulates a long-lived stream that hasn't ended yet, so the
		// underlying source's cancel() callback is reachable.
		const session = createMockReadSession([{ headers, body: payload }], {
			keepOpen: true,
		});

		const deserSession = new DeserializingReadSession(
			session,
			() => {
				throw new Error("DESERIALIZE_FAILED");
			},
			{ enableDedupe: false },
		);

		// Consume the stream — should surface the deserialize error
		try {
			for await (const _chunk of deserSession) {
				// should not reach here
			}
		} catch {
			// expected
		}

		// Upstream session should have been canceled
		expect(session.cancelCalled).toBe(true);
	});

	it("propagates the error to consumers via the stream", async () => {
		const payload = new Uint8Array([1, 2, 3, 4]);
		const headers = makeFrameHeaders(payload.length, 1);

		const session = createMockReadSession([{ headers, body: payload }]);

		const deserSession = new DeserializingReadSession(
			session,
			() => {
				throw new Error("DESERIALIZE_FAILED");
			},
			{ enableDedupe: false },
		);

		// The error should be surfaced when consuming
		await expect(async () => {
			for await (const _chunk of deserSession) {
				// should not reach here
			}
		}).rejects.toThrow("DESERIALIZE_FAILED");
	});

	it("still works normally when no error occurs", async () => {
		const payload = new Uint8Array([10, 20, 30]);
		const headers = makeFrameHeaders(payload.length, 1);

		const session = createMockReadSession([{ headers, body: payload }]);

		const deserSession = new DeserializingReadSession(
			session,
			(p) => ({ data: Array.from(p) }),
			{ enableDedupe: false },
		);

		const results: Array<{ data: number[] }> = [];
		for await (const msg of deserSession) {
			results.push(msg as { data: number[] });
		}

		expect(results).toHaveLength(1);
		expect(results[0].data).toEqual([10, 20, 30]);
	});
});

// Regression: #279
class FakeAppendSession {
	submitCalls = 0;

	async submit(): Promise<any> {
		this.submitCalls += 1;
		const ack = {
			start: { seqNum: 0, timestamp: 0 },
			end: { seqNum: 1, timestamp: 0 },
			tail: { seqNum: 1, timestamp: 0 },
		};
		return { ack: async () => ack, bytes: 0, numRecords: 1 };
	}

	async close(): Promise<void> {}
}

const jsonSerializer = (value: unknown) =>
	new TextEncoder().encode(JSON.stringify(value));

describe("empty serialized values", () => {
	it("submit() rejects with S2Error and submits nothing", async () => {
		const fakeSession = new FakeAppendSession();
		const session = new SerializingAppendSession<unknown>(
			fakeSession as any,
			jsonSerializer,
		);

		// JSON.stringify(undefined) === undefined -> encode() yields 0 bytes.
		await expect(session.submit(undefined)).rejects.toThrow(S2Error);
		expect(fakeSession.submitCalls).toBe(0);

		// Session remains usable for valid messages.
		await expect(session.submit({ ok: true })).resolves.toEqual({
			start: 0,
			end: 1,
		});
	});

	it("write() rejects with the same S2Error", async () => {
		const session = new SerializingAppendSession<unknown>(
			new FakeAppendSession() as any,
			jsonSerializer,
		);
		const writer = session.getWriter();

		const err = await writer.write(undefined).catch((e) => e);
		expect(err).toBeInstanceOf(S2Error);
		expect(err.message).toContain("Serialized message is empty");
	});
});
