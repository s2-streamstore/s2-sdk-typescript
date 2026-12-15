import { describe, expect, it } from "vitest";
import { BatchTransform } from "../../batch-transform.js";

import { AppendRecord } from "../../index.js";
import {
	type AcksStream,
	type AppendSession,
	BatchSubmitTicket,
} from "../../lib/stream/types.js";
import { Producer } from "../../producer.js";
import type { AppendAck, AppendInput } from "../../types.js";
import { withinDeadline } from "../helpers.js";

/**
 * Mock AppendSession that immediately acknowledges every batch.
 */
class MockAppendSession implements AppendSession {
	readonly readable = new ReadableStream<AppendAck>();
	readonly writable = new WritableStream<AppendInput>();
	private readonly acksStream: AcksStream =
		new ReadableStream<AppendAck>() as AcksStream;
	private seq = 0;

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

	async [Symbol.asyncDispose](): Promise<void> {}
}

describe("issue-187: Oversized record with pending linger timer crashes process", () => {
	it("keeps accepted records when a producer rejects an oversized record", async () => {
		const producer = new Producer(
			new BatchTransform({
				lingerDurationMillis: 25,
				maxBatchBytes: 100,
			}),
			new MockAppendSession(),
		);
		const first = await producer.submit(AppendRecord.string({ body: "first" }));
		await expect(
			producer.submit(AppendRecord.string({ body: "x".repeat(200) })),
		).rejects.toMatchObject({ name: "ValidationError" });
		const second = await producer.submit(
			AppendRecord.string({ body: "second" }),
		);
		await withinDeadline(Promise.all([first.ack(), second.ack()]));
		await producer.close();
	});

	it("linger timer fires after stream error: no uncaught exception", async () => {
		const batcher = new BatchTransform({
			lingerDurationMillis: 50,
			maxBatchBytes: 100,
		});

		const writer = batcher.writable.getWriter();
		const reader = batcher.readable.getReader();

		// Start a read to avoid backpressure deadlock (TransformStream
		// readable has highWaterMark=0, so a pending read is needed to
		// allow the writable to proceed).
		const readPromise = reader.read().catch((e: unknown) => e);

		// Write a good record (starts linger timer).
		await writer.write(AppendRecord.string({ body: "good" }));

		// Write an oversized record — errors the transform stream.
		const writePromise = writer
			.write(AppendRecord.string({ body: "x".repeat(200) }))
			.catch((e: unknown) => e);

		const [writeResult, readResult] = await Promise.all([
			writePromise,
			readPromise,
		]);

		// Both sides of the stream should see the error.
		expect(writeResult).toBeInstanceOf(Error);
		expect(readResult).toBeInstanceOf(Error);

		// Wait for the linger timer to fire.
		// Before the fix, this setTimeout callback would call flush()
		// → controller.enqueue() → uncaughtException.
		await new Promise((resolve) => setTimeout(resolve, 100));
	});

	it("rejects producer overflow without discarding the last valid batch", async () => {
		const producer = new Producer(
			new BatchTransform({
				lingerDurationMillis: 60_000,
				matchSeqNum: Number.MAX_SAFE_INTEGER - 1,
			}),
			new MockAppendSession(),
		);
		const record = AppendRecord.string({ body: "x" });
		const first = await producer.submit(record);
		await expect(producer.submit(record)).rejects.toMatchObject({
			name: "ValidationError",
		});
		await withinDeadline(producer.close());
		await expect(first.ack()).resolves.toBeDefined();
	});

	it("propagates sequence overflow after a linger flush to both sides (#181)", async () => {
		const batcher = new BatchTransform({
			lingerDurationMillis: 1,
			matchSeqNum: Number.MAX_SAFE_INTEGER - 1,
		});
		const writer = batcher.writable.getWriter();
		const reader = batcher.readable.getReader();
		const first = reader.read();
		await writer.write(AppendRecord.string({ body: "first" }));
		expect((await first).value?.matchSeqNum).toBe(Number.MAX_SAFE_INTEGER - 1);
		const next = reader.read();
		await Promise.all([
			expect(next).rejects.toMatchObject({ name: "ValidationError" }),
			expect(
				writer.write(AppendRecord.string({ body: "second" })),
			).rejects.toMatchObject({ name: "ValidationError" }),
		]);
	});
});
