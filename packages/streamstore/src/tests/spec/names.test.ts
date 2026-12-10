import { describe, expect, it } from "vitest";
import { ValidationError } from "../../error.js";
import { S2 } from "../../index.js";
import { caseTitle, loadVectors } from "./vectors.js";

type NamesCase = {
	rule: string;
	basin: string;
	expect: "valid" | "ValidationError";
};

// spec: r1 C9
describe("names.json vectors", () => {
	const s2 = new S2({ accessToken: "token" });
	const cases = loadVectors<NamesCase>("names.json");
	it.each(
		cases.map(
			(c, i) => [`${caseTitle(c, i)} ${JSON.stringify(c.basin)}`, c] as const,
		),
	)("%s", (_, c) => {
		if (c.expect === "valid") {
			s2.basin(c.basin);
		} else {
			expect(() => s2.basin(c.basin)).toThrow(ValidationError);
		}
	});
});
