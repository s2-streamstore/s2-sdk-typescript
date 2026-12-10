import { describe, expect, it } from "vitest";
import { ValidationError } from "../../error.js";
import {
	type AppendInput,
	AppendRecord,
	Batcher,
	type BatchingOptions,
	batchRecords,
} from "../../index.js";
import { caseTitle, integersAreSafe, loadVectors } from "./vectors.js";

type Batch = {
	records: number[];
	match_seq_num?: string;
	fencing_token?: string;
};
type Outcome = {
	batches: Batch[];
	end: "clean" | "ValidationError" | "upstream";
};
type BatcherCase = {
	rule: string;
	name: string;
	options: {
		max_batch_records?: number;
		max_batch_bytes?: number;
		match_seq_num?: string;
		fencing_token?: string;
	};
	records: { body_len: number; timestamp?: string }[];
	input_end: "clean" | { error: "upstream" };
	expect: Outcome | { if_representable: Outcome; otherwise: Outcome };
};

const upstream = new Error("upstream");

function expected(c: BatcherCase): Outcome {
	if (!("if_representable" in c.expect)) {
		return c.expect;
	}
	const { if_representable: branch, otherwise } = c.expect;
	const endsAreSafe = branch.batches.every(
		(b) =>
			b.match_seq_num === undefined ||
			BigInt(b.match_seq_num) + BigInt(b.records.length) <=
				BigInt(Number.MAX_SAFE_INTEGER),
	);
	return integersAreSafe(JSON.stringify([c.options, c.records, branch])) &&
		endsAreSafe
		? branch
		: otherwise;
}

function options(c: BatcherCase): BatchingOptions {
	return {
		maxBatchRecords: c.options.max_batch_records,
		maxBatchBytes: c.options.max_batch_bytes,
		fencingToken: c.options.fencing_token,
		matchSeqNum:
			c.options.match_seq_num === undefined
				? undefined
				: Number(c.options.match_seq_num),
	};
}

/**
 * Builds each record only when it is fed, tagged with its index. The batcher
 * copies records, so the tag is a field that the copy keeps.
 */
function* feed(c: BatcherCase): Generator<AppendRecord> {
	for (const [index, spec] of c.records.entries()) {
		const record = AppendRecord.bytes({
			body: new Uint8Array(spec.body_len),
			timestamp:
				spec.timestamp === undefined ? undefined : Number(spec.timestamp),
		});
		yield Object.assign(record, { index });
	}
	if (c.input_end !== "clean") {
		throw upstream;
	}
}

function describeBatch(batch: AppendInput): Batch {
	const out: Batch = {
		records: batch.records.map(
			(r) => (r as AppendRecord & { index: number }).index,
		),
	};
	if (batch.matchSeqNum !== undefined) {
		out.match_seq_num = String(batch.matchSeqNum);
	}
	if (batch.fencingToken !== undefined) {
		out.fencing_token = batch.fencingToken;
	}
	return out;
}

function endOf(error: unknown): Outcome["end"] {
	if (error === upstream) {
		return "upstream";
	}
	if (error instanceof ValidationError) {
		return "ValidationError";
	}
	throw error;
}

const cases = loadVectors<BatcherCase>("batcher.json").map(
	(c, i) => [caseTitle(c, i), c] as const,
);

// spec: r1 A2, A2a, A2d, A5, A5c
describe("batcher.json vectors: batchRecords", () => {
	it.each(cases)("%s", (_, c) => {
		const got: Outcome = { batches: [], end: "clean" };
		try {
			for (const batch of batchRecords(feed(c), options(c))) {
				got.batches.push(describeBatch(batch));
			}
		} catch (error) {
			got.end = endOf(error);
		}
		expect(got).toEqual(expected(c));
	});
});

// spec: r1 A2, A2a, A2d, A5, A5b
describe("batcher.json vectors: Batcher", () => {
	it.each(cases)("%s", async (_, c) => {
		const got: Outcome = { batches: [], end: "clean" };
		const source = feed(c);
		const records = new ReadableStream<AppendRecord>({
			pull(controller) {
				const next = source.next();
				if (next.done) {
					controller.close();
				} else {
					controller.enqueue(next.value);
				}
			},
		});
		try {
			const batches = records.pipeThrough(
				new Batcher({ ...options(c), lingerDurationMillis: 60_000 }),
			);
			const reader = batches.getReader();
			for (let r = await reader.read(); !r.done; r = await reader.read()) {
				got.batches.push(describeBatch(r.value));
			}
		} catch (error) {
			got.end = endOf(error);
		}
		expect(got).toEqual(expected(c));
	});
});
