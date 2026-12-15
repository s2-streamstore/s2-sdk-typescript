import { describe, expect, it, vi } from "vitest";
import { ValidationError } from "../error.js";
import { AppendRecord, Batcher } from "../index.js";

describe("Batcher", () => {
	it("close() flushes remaining records", async () => {
		const batcher = new Batcher({
			lingerDurationMillis: 1000,
			maxBatchRecords: 10,
		});

		const writer = batcher.writable.getWriter();
		const reader = batcher.readable.getReader();

		const writePromise = (async () => {
			await writer.write(AppendRecord.string({ body: "x" }));
			await writer.close();
		})();

		const result = await reader.read();
		expect(result.done).toBe(false);
		expect(result.value?.records).toHaveLength(1);

		await writePromise;
		reader.releaseLock();
	});

	it("propagates fencingToken and auto-increments matchSeqNum across batches", async () => {
		const batcher = new Batcher({
			lingerDurationMillis: 0,
			maxBatchRecords: 2,
			fencingToken: "ft",
			matchSeqNum: 10,
		});

		const writer = batcher.writable.getWriter();
		const reader = batcher.readable.getReader();

		const writePromise = (async () => {
			// First batch: two records
			await writer.write(AppendRecord.string({ body: "a" }));
			await writer.write(AppendRecord.string({ body: "b" }));
			// Second batch: one record
			await writer.write(AppendRecord.string({ body: "c" }));
			await writer.close();
		})();

		// First batch should have matchSeqNum: 10 (2 records)
		const result1 = await reader.read();
		expect(result1.done).toBe(false);
		expect(result1.value?.records).toHaveLength(2);
		expect(result1.value?.fencingToken).toBe("ft");
		expect(result1.value?.matchSeqNum).toBe(10);

		// Second batch should have matchSeqNum: 12 (incremented by 2)
		const result2 = await reader.read();
		expect(result2.done).toBe(false);
		expect(result2.value?.records).toHaveLength(1);
		expect(result2.value?.fencingToken).toBe("ft");
		expect(result2.value?.matchSeqNum).toBe(12);

		await writePromise;
		reader.releaseLock();
	});

	it("flushes immediately when max records reached", async () => {
		const batcher = new Batcher({
			lingerDurationMillis: 1000, // Long linger
			maxBatchRecords: 2,
		});

		const writer = batcher.writable.getWriter();
		const reader = batcher.readable.getReader();

		const writePromise = (async () => {
			await writer.write(AppendRecord.string({ body: "a" }));
			await writer.write(AppendRecord.string({ body: "b" }));
			await writer.write(AppendRecord.string({ body: "c" }));
			await writer.close();
		})();

		// First batch should flush immediately with 2 records
		const result1 = await reader.read();
		expect(result1.done).toBe(false);
		expect(result1.value?.records).toHaveLength(2);

		// Second batch should have 1 record (flushed on close)
		const result2 = await reader.read();
		expect(result2.done).toBe(false);
		expect(result2.value?.records).toHaveLength(1);

		await writePromise;
		reader.releaseLock();
	});

	it("flushes when max bytes reached", async () => {
		const batcher = new Batcher({
			lingerDurationMillis: 1000,
			maxBatchBytes: 30, // Small batch size
		});

		const writer = batcher.writable.getWriter();
		const reader = batcher.readable.getReader();

		const writePromise = (async () => {
			// Each record is ~13 bytes (8 overhead + 5 body)
			await writer.write(AppendRecord.string({ body: "hello" }));
			await writer.write(AppendRecord.string({ body: "world" }));
			await writer.write(AppendRecord.string({ body: "test!" }));
			await writer.close();
		})();

		// Should get first batch with 2 records
		const result1 = await reader.read();
		expect(result1.done).toBe(false);
		expect(result1.value?.records).toHaveLength(2);

		// Third record starts new batch
		const result2 = await reader.read();
		expect(result2.done).toBe(false);
		expect(result2.value?.records).toHaveLength(1);

		await writePromise;
		reader.releaseLock();
	});
});

it("emits the preceding batch before a non-fitting record overflows the sequence number", async () => {
	const batcher = new Batcher({
		maxBatchBytes: 17,
		matchSeqNum: Number.MAX_SAFE_INTEGER - 1,
		lingerDurationMillis: 60_000,
	});
	const reader = batcher.readable.getReader();
	const writer = batcher.writable.getWriter();
	const first = reader.read();
	const record = AppendRecord.string({ body: "x" });
	await writer.write(record);
	await Promise.all([
		expect(first).resolves.toMatchObject({ value: { records: [record] } }),
		expect(writer.write(record)).rejects.toMatchObject({
			name: "ValidationError",
		}),
		expect(reader.read()).rejects.toMatchObject({ name: "ValidationError" }),
	]);
}, 2_000);

// Regression: #193
it.each(["maxBatchBytes", "maxBatchRecords", "lingerDurationMillis"])(
	"rejects non-finite %s before batching",
	(field) => {
		for (const value of [NaN, Infinity, -Infinity])
			expect(() => new Batcher({ [field]: value })).toThrow(ValidationError);
	},
);

// Regressions: #136, #187
it.each(["cancel", "invalid record"])(
	"discards the pending batch on %s before linger expires",
	async (stop) => {
		vi.useFakeTimers();
		try {
			const batcher = new Batcher({
				maxBatchBytes: 16,
				lingerDurationMillis: 0,
			});
			const reader = batcher.readable.getReader();
			const writer = batcher.writable.getWriter();
			const pending = reader.read();
			await writer.write(AppendRecord.string({ body: "" }));
			expect(vi.getTimerCount()).toBe(1);
			if (stop === "cancel") {
				const reason = new Error("stop");
				await reader.cancel(reason);
				expect((await pending).done).toBe(true);
				await expect(
					writer.write(AppendRecord.string({ body: "x" })),
				).rejects.toBe(reason);
			} else {
				await Promise.all([
					expect(pending).rejects.toBeInstanceOf(ValidationError),
					expect(
						writer.write(AppendRecord.string({ body: "x".repeat(9) })),
					).rejects.toBeInstanceOf(ValidationError),
				]);
			}
			await vi.runAllTimersAsync();
			await expect(writer.closed).rejects.toBeInstanceOf(Error);
		} finally {
			vi.useRealTimers();
		}
	},
	2000,
);

// Regression: #136
it("flushes a zero linger batch on the next timer tick", async () => {
	const batcher = new Batcher({ lingerDurationMillis: 0 });
	const reader = batcher.readable.getReader();
	const writer = batcher.writable.getWriter();
	const pending = reader.read();
	await writer.write(AppendRecord.string({ body: "a" }));
	expect((await pending).value?.records).toHaveLength(1);
	await writer.close();
}, 1000);

it("propagates sequence overflow after a linger flush to both sides (#181)", async () => {
	const batcher = new Batcher({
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
