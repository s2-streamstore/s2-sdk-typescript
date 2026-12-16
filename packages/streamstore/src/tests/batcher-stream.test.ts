import { describe, expect, it, vi } from "vitest";
import { Batcher } from "../batching.js";
import { S2Error } from "../error.js";
import { AppendInput, AppendRecord } from "../index.js";

describe("Batcher", () => {
	it("batches records based on linger duration", async () => {
		const batcher = new Batcher({
			lingerDurationMillis: 50,
			maxBatchRecords: 100,
		});

		const writer = batcher.writable.getWriter();
		const reader = batcher.readable.getReader();

		// Write 3 records quickly
		writer.write(AppendRecord.string({ body: "a" }));
		writer.write(AppendRecord.string({ body: "b" }));
		writer.write(AppendRecord.string({ body: "c" }));

		// Wait for linger duration
		await new Promise((resolve) => setTimeout(resolve, 60));

		// Should get one batch with all 3 records
		const result = await reader.read();
		expect(result.done).toBe(false);
		expect(result.value?.records).toHaveLength(3);
		expect(result.value?.records[0]?.body).toBe("a");
		expect(result.value?.records[1]?.body).toBe("b");
		expect(result.value?.records[2]?.body).toBe("c");

		await writer.close();
		reader.releaseLock();
	});

	it("flushes immediately when max records reached", async () => {
		const batcher = new Batcher({
			lingerDurationMillis: 1000, // Long linger, should flush before this
			maxBatchRecords: 2,
		});

		const writer = batcher.writable.getWriter();
		const reader = batcher.readable.getReader();

		// Write 2 records - should flush immediately
		writer.write(AppendRecord.string({ body: "a" }));
		writer.write(AppendRecord.string({ body: "b" }));

		// Should get batch immediately (no need to wait for linger)
		const result = await reader.read();
		expect(result.done).toBe(false);
		expect(result.value?.records).toHaveLength(2);

		// Write 2 more - should flush again
		writer.write(AppendRecord.string({ body: "c" }));
		writer.write(AppendRecord.string({ body: "d" }));

		const result2 = await reader.read();
		expect(result2.done).toBe(false);
		expect(result2.value?.records).toHaveLength(2);

		await writer.close();
		reader.releaseLock();
	});

	it("flushes when max bytes reached", async () => {
		const batcher = new Batcher({
			lingerDurationMillis: 1000,
			maxBatchBytes: 30, // Small batch size
		});

		const writer = batcher.writable.getWriter();
		const reader = batcher.readable.getReader();

		// Write and read concurrently
		const writePromise = (async () => {
			// Each record is ~13 bytes (8 overhead + 5 body)
			// Two records = ~26 bytes, adding third would exceed 30
			await writer.write(AppendRecord.string({ body: "hello" })); // ~13 bytes
			await writer.write(AppendRecord.string({ body: "world" })); // ~13 bytes
			await writer.write(AppendRecord.string({ body: "test!" })); // ~13 bytes
			await writer.close();
		})();

		// Should get first batch with 2 records
		const result = await reader.read();
		expect(result.done).toBe(false);
		expect(result.value?.records).toHaveLength(2);

		// Third record starts new batch
		const result2 = await reader.read();
		expect(result2.done).toBe(false);
		expect(result2.value?.records).toHaveLength(1);

		await writePromise;
		reader.releaseLock();
	});

	it("starts overflow linger only after a paused reader consumes the previous batch", async () => {
		vi.useFakeTimers();
		const batcher = new Batcher({
			maxBatchBytes: 24,
			lingerDurationMillis: 100,
		});
		const writer = batcher.writable.getWriter();
		let reader = batcher.readable.getReader();
		try {
			const pending = reader.read().catch(() => {});
			await writer.write(AppendRecord.string({ body: "1234567" }));
			reader.releaseLock();
			await pending;
			await writer.write(AppendRecord.string({ body: "12345" }));
			await vi.advanceTimersByTimeAsync(200);
			reader = batcher.readable.getReader();
			expect((await reader.read()).value?.records[0]?.body).toBe("1234567");
			const delivered = vi.fn();
			const next = reader.read().then((result) => {
				delivered();
				return result;
			});
			await vi.advanceTimersByTimeAsync(99);
			expect(delivered).not.toHaveBeenCalled();
			await vi.advanceTimersByTimeAsync(1);
			expect((await next).value?.records[0]?.body).toBe("12345");
		} finally {
			await reader.cancel();
			vi.useRealTimers();
		}
	});

	// spec: r1 A5b
	it("works with bytes format", async () => {
		const batcher = new Batcher({
			lingerDurationMillis: 50,
		});

		const writer = batcher.writable.getWriter();
		const reader = batcher.readable.getReader();

		writer.write(AppendRecord.bytes({ body: new Uint8Array([1, 2, 3]) }));
		writer.write(AppendRecord.bytes({ body: new Uint8Array([4, 5, 6]) }));

		await new Promise((resolve) => setTimeout(resolve, 60));

		const result = await reader.read();
		expect(result.done).toBe(false);
		expect(result.value?.records).toHaveLength(2);

		await writer.close();
		reader.releaseLock();
	});

	it("can be used with pipeTo", async () => {
		const batcher = new Batcher({
			lingerDurationMillis: 10,
		});

		// Create a readable stream of records
		const records = [
			AppendRecord.string({ body: "a" }),
			AppendRecord.string({ body: "b" }),
			AppendRecord.string({ body: "c" }),
		];

		const sourceStream = new ReadableStream({
			async start(controller) {
				for (const record of records) {
					controller.enqueue(record);
				}
				controller.close();
			},
		});

		// Collect batches
		const batches: Array<{ records: typeof records }> = [];
		const collectStream = new WritableStream({
			write(batch) {
				batches.push(batch);
			},
		});

		// Pipe through batcher
		await sourceStream.pipeThrough(batcher).pipeTo(collectStream);

		// Should have collected batches
		expect(batches.length).toBeGreaterThan(0);
		const totalRecords = batches.flatMap((b) => b.records).length;
		expect(totalRecords).toBe(3);
	});

	it("handles rapid writes with linger", async () => {
		const batcher = new Batcher({
			lingerDurationMillis: 20,
			maxBatchRecords: 10,
		});

		const writer = batcher.writable.getWriter();
		const reader = batcher.readable.getReader();

		// Write 5 records rapidly
		for (let i = 0; i < 5; i++) {
			writer.write(AppendRecord.string({ body: `record-${i}` }));
		}

		// Wait for linger
		await new Promise((resolve) => setTimeout(resolve, 30));

		const result = await reader.read();
		expect(result.done).toBe(false);
		expect(result.value?.records).toHaveLength(5);

		await writer.close();
		reader.releaseLock();
	});

	it("cancels linger timer when batch is flushed early", async () => {
		const batcher = new Batcher({
			lingerDurationMillis: 1000, // Long linger
			maxBatchRecords: 2,
		});

		const writer = batcher.writable.getWriter();
		const reader = batcher.readable.getReader();

		// Write and read concurrently
		const writePromise = (async () => {
			// Write 2 records - should flush immediately due to maxBatchRecords
			await writer.write(AppendRecord.string({ body: "a" }));
			await writer.write(AppendRecord.string({ body: "b" }));
			// Write one more and immediately close
			await writer.write(AppendRecord.string({ body: "c" }));
			await writer.close();
		})();

		// Should get first batch immediately (linger timer should be cancelled)
		const result = await reader.read();
		expect(result.done).toBe(false);
		expect(result.value?.records).toHaveLength(2);

		// Should get remaining batch without waiting for linger
		const result2 = await reader.read();
		expect(result2.done).toBe(false);
		expect(result2.value?.records).toHaveLength(1);

		await writePromise;
		reader.releaseLock();
	});

	it("rejects individual records that exceed max batch bytes", async () => {
		const batcher = new Batcher({
			maxBatchBytes: 30, // Small limit
		});

		const writer = batcher.writable.getWriter();
		const reader = batcher.readable.getReader();

		// Create a record that's too large (body alone is 100 bytes, plus 8 byte overhead = 108 bytes)
		const largeBody = "x".repeat(100);

		// Write and read concurrently to avoid deadlock
		const writePromise = writer
			.write(AppendRecord.string({ body: largeBody }))
			.catch((err) => err);
		const readPromise = reader.read().catch((err) => err);

		// Either the write or read should fail with the error
		const [writeResult, readResult] = await Promise.all([
			writePromise,
			readPromise,
		]);

		// At least one should be an error
		const error = writeResult instanceof S2Error ? writeResult : readResult;
		expect(error).toBeInstanceOf(S2Error);
		expect(error.message).toContain("exceeds maximum batch size");
	});
});
