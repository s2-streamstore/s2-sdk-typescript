import { describe, expect, it } from "vitest";
import { ValidationError } from "../../error.js";
import { EncryptionKey } from "../../index.js";
import { caseTitle, loadVectors } from "./vectors.js";

type KeysCase = {
	rule: string;
	name: string;
	text?: string;
	bytes_hex?: string;
	expect: { header: string } | { error: "ValidationError" };
};

// spec: r1 C4
describe("keys.json vectors", () => {
	const cases = loadVectors<KeysCase>("keys.json");
	it.each(cases.map((c, i) => [caseTitle(c, i), c] as const))("%s", (_, c) => {
		const input = c.text ?? new Uint8Array(Buffer.from(c.bytes_hex!, "hex"));
		if ("error" in c.expect) {
			expect(() => EncryptionKey.from(input)).toThrow(ValidationError);
		} else {
			expect(EncryptionKey.from(input)).toBe(c.expect.header);
		}
	});
});
