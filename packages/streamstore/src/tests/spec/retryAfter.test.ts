import { describe, expect, it } from "vitest";
import { parseRetryAfterMillis } from "../../error.js";
import { caseTitle, loadVectors } from "./vectors.js";

type RetryAfterCase = {
	rule: string;
	name: string;
	values: string[];
	expect: number | null;
};

// spec: r1 T3
describe("retry_after.json vectors", () => {
	const cases = loadVectors<RetryAfterCase>("retry_after.json");
	it.each(cases.map((c, i) => [caseTitle(c, i), c] as const))("%s", (_, c) => {
		// `Headers.get` joins a repeated header with ", " and gives null when absent.
		const header = c.values.length === 0 ? null : c.values.join(", ");
		expect(parseRetryAfterMillis(header) ?? null).toBe(c.expect);
	});
});
