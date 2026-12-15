import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import {
	AppendInput,
	AppendRecord,
	isCommandRecord,
	MAX_FENCING_TOKEN_BYTES,
	MIN_RECORD_BYTES,
	meteredBytes,
	ValidationError,
} from "../index.js";

const { cases } = JSON.parse(
	readFileSync(
		new URL("../../../../s2-specs/sdk/vectors/records.json", import.meta.url),
		"utf8",
	),
);
type Headers = [string, string][];
const bytes = (hex: string) => Buffer.from(hex, "hex");
const headers = (pairs: Headers) =>
	pairs.map(([name, value]) => [bytes(name), bytes(value)] as const);

for (const c of cases) {
	if (c.is_command_record) {
		it(`D2 ${c.name}`, () => {
			const pairs = headers(c.is_command_record.headers);
			expect(isCommandRecord({ headers: pairs })).toBe(c.expect);
			expect(
				isCommandRecord({
					headers: pairs.map(([k, v]) => [k.toString(), v.toString()] as const),
				}),
			).toBe(c.expect);
		});
	}
	if (c.rule === "D3") {
		it(`D3 ${c.name}`, () => {
			const record = AppendRecord.bytes({
				body: bytes(c.record.body_hex),
				headers: headers(c.record.headers),
			});
			const batch = AppendInput.create([
				record,
				AppendRecord.string({ body: "" }),
			]);
			expect(meteredBytes(record)).toBe(c.expect.metered_bytes);
			expect(meteredBytes(batch)).toBe(
				c.expect.metered_bytes + MIN_RECORD_BYTES,
			);
			expect(batch.meteredBytes).toBe(meteredBytes(batch));
		});
	}
}

// Regression: #195
it("uses the same UTF-8 limit for fence commands and conditional appends", () => {
	const token = "é".repeat(MAX_FENCING_TOKEN_BYTES / 2);
	const record = AppendRecord.fence(token);
	expect(isCommandRecord(record)).toBe(true);
	expect(
		AppendInput.create([record], { fencingToken: token }).fencingToken,
	).toBe(token);
	expect(() => AppendRecord.fence(token + "a")).toThrow(ValidationError);
	expect(() =>
		AppendInput.create([record], { fencingToken: token + "a" }),
	).toThrow(ValidationError);
});

// Regression: #143
it.each([NaN, Infinity, -1, 100.5])(
	"rejects an invalid sequence number %s for trim and conditional append",
	(n) => {
		expect(() => AppendRecord.trim(n)).toThrow(ValidationError);
		expect(() =>
			AppendInput.create([AppendRecord.trim(0)], { matchSeqNum: n }),
		).toThrow(ValidationError);
	},
);
