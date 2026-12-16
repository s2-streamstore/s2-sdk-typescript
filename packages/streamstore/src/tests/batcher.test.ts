import { expect, it } from "vitest";
import cases from "../../../../s2-specs/sdk/vectors/batcher.json" with {
	type: "json",
};
import state from "../../../../s2-specs/sdk/vectors/batcher_state.json" with {
	type: "json",
};
import {
	type AppendInput,
	AppendRecord,
	Batcher,
	batchRecords,
	ValidationError,
} from "../index.js";
import { withinDeadline } from "./helpers.js";

const upstream = new Error("upstream");
type Case = (typeof cases.cases)[number];

function* records(c: Case) {
	for (const [i, r] of c.records.entries()) {
		yield AppendRecord.bytes({
			body: new Uint8Array(r.body_len).fill(i + 1),
			timestamp: "timestamp" in r ? Number(r.timestamp) : undefined,
		});
	}
	if (typeof c.input_end !== "string") throw upstream;
}

function expected(c: Case) {
	if ("batches" in c.expect && c.expect.batches) return c.expect;
	const { if_representable, otherwise } = c.expect;
	const safe = if_representable.batches.every(
		(b) =>
			BigInt(b.match_seq_num) + BigInt(b.records.length) <=
			BigInt(Number.MAX_SAFE_INTEGER),
	);
	return safe ? if_representable : otherwise;
}

async function transform(
	batcher: Batcher,
	source: Iterable<AppendRecord>,
	batches: AppendInput[],
) {
	const writer = batcher.writable.getWriter();
	const read = batcher.readable.pipeTo(
		new WritableStream({
			write(batch) {
				batches.push(batch);
			},
		}),
	);
	const write = async () => {
		try {
			for (const record of source) await writer.write(record);
			await writer.close();
		} catch (error) {
			await writer.abort(error);
			throw error;
		}
	};
	const [output, input] = await withinDeadline(
		Promise.allSettled([read, write()]),
	);
	if (output.status === "rejected") {
		expect(input).toMatchObject({ status: "rejected", reason: output.reason });
		throw output.reason;
	}
	expect(input.status).toBe("fulfilled");
}

// spec: r1 A2, A5, A5b, A5c
for (const mode of ["Batcher", "batchRecords"]) {
	it.each(cases.cases)(mode + " $name", async (c) => {
		const { max_batch_bytes, max_batch_records, match_seq_num, fencing_token } =
			c.options;
		const options = {
			maxBatchBytes: max_batch_bytes,
			maxBatchRecords: max_batch_records,
			matchSeqNum:
				match_seq_num === undefined ? undefined : Number(match_seq_num),
			fencingToken: fencing_token,
		};
		const batches: AppendInput[] = [];
		const want = expected(c);
		const run = async () => {
			if (mode === "Batcher") {
				await transform(
					new Batcher({ ...options, lingerDurationMillis: 60_000 }),
					records(c),
					batches,
				);
			} else {
				for (const batch of batchRecords(records(c), options))
					batches.push(batch);
			}
		};
		if (want.end === "upstream") await expect(run()).rejects.toBe(upstream);
		else if (want.end === "ValidationError")
			await expect(run()).rejects.toBeInstanceOf(ValidationError);
		else {
			expect(want.end).toBe("clean");
			await run();
		}
		expect(batches).toHaveLength(want.batches.length);
		for (const [i, b] of want.batches.entries()) {
			const batch = batches[i]!;
			expect(batch.matchSeqNum?.toString()).toBe(
				"match_seq_num" in b ? b.match_seq_num : undefined,
			);
			expect(batch.fencingToken).toBe(
				"fencing_token" in b ? b.fencing_token : undefined,
			);
			expect(batch.records.map((r) => r.body)).toEqual(
				b.records.map((j) =>
					new Uint8Array(c.records[j]!.body_len).fill(j + 1),
				),
			);
		}
	});
}

// TypeScript has a writable input, so there is no pull source to inspect.
for (const c of state.cases) {
	it.skipIf(c.input === "pull")(c.name, async () => {
		const batcher = new Batcher({ lingerDurationMillis: c.options.linger_ms });
		const reader = batcher.readable.getReader();
		const writer = batcher.writable.getWriter();
		let offered: Promise<void> | undefined;
		for (const step of c.steps) {
			switch (step.op) {
				case "offer": {
					offered = writer.write(
						AppendRecord.bytes({ body: Buffer.from(step.body_hex!, "hex") }),
					);
					if ("expect" in step && step.expect === "unconsumed")
						await expect(withinDeadline(offered)).rejects.toBe("stop");
					break;
				}
				case "expect_batch": {
					const [{ value }] = await withinDeadline(
						Promise.all([reader.read(), offered]),
					);
					expect(
						value?.records.map((r) =>
							Buffer.from(r.body as Uint8Array).toString("hex"),
						),
					).toEqual(step.bodies_hex);
					break;
				}
				case "stop":
					await reader.cancel("stop");
					break;
				default:
					throw new Error(step.op);
			}
		}
	});
}
