import { describe, expect, it } from "vitest";
import { ValidationError } from "../../error.js";
import {
	AppendInput,
	AppendRecord,
	isCommandRecord,
	meteredBytes,
} from "../../index.js";
import { caseTitle, integersAreSafe, loadVectors } from "./vectors.js";

type Command = {
	headers: [string, string][];
	body_hex: string;
	timestamp?: string;
};
type RecordsCase = {
	rule: string;
	name: string;
	record?: {
		body_hex?: string;
		body_len?: number;
		headers?: [string, string][];
	};
	batch?: { count: number; body_len: number; match_seq_num?: string };
	fencing_token?: string;
	fence?: { token: string; timestamp?: string };
	trim?: { seq_num: string; timestamp?: string };
	is_command_record?: { headers: [string, string][] };
	expect: unknown;
};

const hex = (text: string) => new Uint8Array(Buffer.from(text, "hex"));
const toHex = (value: string | Uint8Array) =>
	Buffer.from(value).toString("hex");
const optional = (text?: string) =>
	text === undefined ? undefined : Number(text);

function run(c: RecordsCase): unknown {
	if (c.record) {
		const record = AppendRecord.bytes({
			body: c.record.body_hex
				? hex(c.record.body_hex)
				: new Uint8Array(c.record.body_len ?? 0),
			headers: c.record.headers?.map(([k, v]) => [hex(k), hex(v)] as const),
		});
		if (typeof c.expect === "object") {
			return { metered_bytes: meteredBytes(record) };
		}
		return AppendInput.create([record]);
	}
	if (c.batch) {
		const body = new Uint8Array(c.batch.body_len);
		return AppendInput.create(
			Array.from({ length: c.batch.count }, () => AppendRecord.bytes({ body })),
			{ matchSeqNum: optional(c.batch.match_seq_num) },
		);
	}
	if (c.fencing_token !== undefined) {
		const record = AppendRecord.string({ body: "x" });
		AppendRecord.fence(c.fencing_token);
		return AppendInput.create([record], { fencingToken: c.fencing_token });
	}
	if (c.is_command_record) {
		return isCommandRecord({
			headers: c.is_command_record.headers.map(
				([k, v]) => [hex(k), hex(v)] as [Uint8Array, Uint8Array],
			),
		});
	}
	const record = c.fence
		? AppendRecord.fence(c.fence.token, optional(c.fence.timestamp))
		: AppendRecord.trim(Number(c.trim!.seq_num), optional(c.trim!.timestamp));
	const command: Command = {
		headers: (record.headers ?? []).map(([k, v]) => [toHex(k), toHex(v)]),
		body_hex: toHex(record.body),
	};
	if (record.timestamp !== undefined) {
		command.timestamp = String(record.timestamp);
	}
	return command;
}

// spec: r1 A2, A2a, A2b, A2c, A2e, D2, D3
describe("records.json vectors", () => {
	const cases = loadVectors<RecordsCase>("records.json");
	it.each(cases.map((c, i) => [caseTitle(c, i), c] as const))("%s", (_, c) => {
		const batch = c.batch;
		// The batch's end, match_seq_num + count, must be exact too.
		const endIsSafe =
			batch?.match_seq_num === undefined ||
			BigInt(batch.match_seq_num) + BigInt(batch.count) <=
				BigInt(Number.MAX_SAFE_INTEGER);
		let want = c.expect;
		if (
			typeof want === "object" &&
			want !== null &&
			"if_representable" in want
		) {
			const branches = want as {
				if_representable: unknown;
				otherwise: unknown;
			};
			const { expect: _, name: __, rule: ___, ...input } = c;
			want =
				integersAreSafe(JSON.stringify(input)) && endIsSafe
					? branches.if_representable
					: branches.otherwise;
		}

		if (want === "ValidationError") {
			expect(() => run(c)).toThrow(ValidationError);
		} else if (want === "valid") {
			run(c);
		} else {
			expect(run(c)).toEqual(want);
		}
	});
});
