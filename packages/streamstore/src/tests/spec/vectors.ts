import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const VECTORS_DIR = fileURLToPath(
	new URL("../../../../../s2-specs/sdk/vectors/", import.meta.url),
);

export type VectorCase = { rule: string; name?: string };

/** Loads the cases of a shared conformance vector file from `s2-specs`. */
export function loadVectors<T extends VectorCase>(file: string): T[] {
	const parsed = JSON.parse(readFileSync(`${VECTORS_DIR}${file}`, "utf8")) as {
		cases: T[];
	};
	if (parsed.cases.length === 0) {
		throw new Error(`${file} has no cases`);
	}
	return parsed.cases;
}

/** Test title for a case: its rule and name, numbered so titles are unique. */
export function caseTitle(testCase: VectorCase, index: number): string {
	return `${testCase.rule} #${index} ${testCase.name ?? ""}`.trimEnd();
}

type Branched<T> = { if_representable: T; otherwise: T };

/**
 * Picks the branch of an expectation for this language. `representable` says
 * whether every integer of the case fits a JavaScript number exactly.
 */
export function pickBranch<T extends object>(
	expect: T | Branched<T>,
	representable: boolean,
): T {
	if ("if_representable" in expect) {
		return representable ? expect.if_representable : expect.otherwise;
	}
	return expect;
}

/** Whether every integer in `json` text fits a JavaScript number exactly. */
export function integersAreSafe(json: string): boolean {
	return (json.match(/\d+/g) ?? []).every((digits) =>
		Number.isSafeInteger(Number(digits)),
	);
}

export type ByteChunk = { hex: string } | { zeros: number };

export function bytesOf(chunks: ByteChunk[]): Uint8Array {
	return Buffer.concat(
		chunks.map((chunk) =>
			"hex" in chunk
				? Buffer.from(chunk.hex, "hex")
				: Buffer.alloc(chunk.zeros),
		),
	);
}
