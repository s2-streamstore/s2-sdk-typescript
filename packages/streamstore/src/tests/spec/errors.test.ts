import { describe, expect, it } from "vitest";
import {
	FencingTokenMismatchError,
	markReadOnly,
	ReadUnwrittenError,
	SeqNumMismatchError,
	ServerError,
	serverError,
} from "../../error.js";
import {
	caseTitle,
	integersAreSafe,
	loadVectors,
	pickBranch,
} from "./vectors.js";

type Expected = {
	type: string;
	status: number;
	code: string | null;
	message: string;
	is_retryable: boolean;
	has_no_side_effects: boolean;
	assignable_seq_num?: string;
	current_fencing_token?: string;
	tail?: { seq_num: string; timestamp: string };
};

type ErrorCase = {
	rule: string;
	name: string;
	call: "append" | "read";
	status: number;
	body: string;
	expect: Expected | { if_representable: Expected; otherwise: Expected };
};

function typedPayload(error: ServerError) {
	if (error instanceof SeqNumMismatchError) {
		return { assignable_seq_num: String(error.assignableSeqNum) };
	}
	if (error instanceof FencingTokenMismatchError) {
		return { current_fencing_token: error.currentFencingToken };
	}
	if (error instanceof ReadUnwrittenError) {
		return {
			tail: {
				seq_num: String(error.tail.seqNum),
				timestamp: String(error.tail.timestamp.getTime()),
			},
		};
	}
	return {};
}

// spec: r1 C8, E2, E2a, E2b, E4a, E4b, E4c, E4e
describe("errors.json vectors", () => {
	const cases = loadVectors<ErrorCase>("errors.json");
	it.each(cases.map((c, i) => [caseTitle(c, i), c] as const))("%s", (_, c) => {
		const expected = pickBranch(c.expect, integersAreSafe(c.body));
		const error = serverError(c.status, new TextEncoder().encode(c.body));
		if (c.call === "read") {
			markReadOnly(error);
		}
		expect({
			type: error.name,
			status: error.status,
			code: error.code ?? null,
			message: error.message,
			is_retryable: error.isRetryable(),
			has_no_side_effects: error.hasNoSideEffects(),
			...typedPayload(error),
		}).toEqual(expected);
		expect(error.constructor.name).toBe(expected.type);
	});
});
