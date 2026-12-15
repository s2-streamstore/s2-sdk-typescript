import { expect, it } from "vitest";
import {
	AppendRecord,
	BatchAccumulator,
	batchRecords,
	ValidationError,
} from "../index.js";

it("leaves the batch intact on rejection and advances the sequence only on take", () => {
	const batch = new BatchAccumulator({
		maxBatchBytes: 17,
		matchSeqNum: Number.MAX_SAFE_INTEGER - 1,
		fencingToken: "writer",
	});
	const record = AppendRecord.bytes({ body: new Uint8Array([1]) });
	expect(batch.tryPush(record)).toBe(true);
	batch.clear();
	expect(batch.tryPush(record)).toBe(true);
	record.body[0] = 2;

	expect(batch.tryPush(record)).toBe(false);
	expect(() =>
		batch.tryPush(AppendRecord.string({ body: "0123456789" })),
	).toThrow(ValidationError);
	expect(batch.length).toBe(1);
	expect(batch.meteredBytes).toBe(9);
	expect(batch.isFull).toBe(false);
	expect(batch.take()).toMatchObject({
		records: [{ body: new Uint8Array([1]) }],
		matchSeqNum: Number.MAX_SAFE_INTEGER - 1,
		fencingToken: "writer",
	});
	expect(() => batch.tryPush(record)).toThrow(ValidationError);
	expect(batch.take()).toBeUndefined();
});

it("copies the overflow record before yielding and stops pulling as soon as a batch fills", () => {
	const second = AppendRecord.bytes({ body: new Uint8Array([2, 3]) });
	let pulled = 0;
	function* records() {
		pulled++;
		yield AppendRecord.string({ body: "a" });
		pulled++;
		yield second;
		pulled++;
		throw new Error("source failed");
	}
	const options = { maxBatchBytes: 17, matchSeqNum: 5 };
	const batches = batchRecords(records(), options);
	options.maxBatchBytes = 100;
	expect(pulled).toBe(0);
	expect(batches.next().value).toMatchObject({
		matchSeqNum: 5,
		meteredBytes: 9,
	});
	second.body.fill(0);
	expect(batches.next().value).toMatchObject({
		records: [{ body: new Uint8Array([2, 3]) }],
		matchSeqNum: 6,
	});
	expect(pulled).toBe(2);
	expect(() => batches.next()).toThrow("source failed");
});
