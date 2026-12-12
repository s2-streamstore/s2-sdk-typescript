import { describe, expect, it } from "vitest";
import { AppendRecord, Batcher } from "../../index.js";
import { caseTitle, loadVectors } from "./vectors.js";

type Step =
	| { op: "offer"; body_hex: string; expect?: "unconsumed" }
	| { op: "expect_batch"; bodies_hex: string[] }
	| { op: "stop" }
	| { op: "expect_source" };
type BatcherStateCase = {
	rule: string;
	name: string;
	input?: "pull";
	options: { linger_ms: number };
	steps: Step[];
};

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");

// spec: r1 A5b
describe("batcher_state.json vectors", () => {
	const cases = loadVectors<BatcherStateCase>("batcher_state.json");
	it.for(cases.map((c, i) => [caseTitle(c, i), c] as const))(
		"%s",
		async ([, c], ctx) => {
			// A Batcher is fed through its writable side, so it has no receive of
			// its own on a source to withdraw.
			if (c.input === "pull") ctx.skip();

			const batcher = new Batcher({
				lingerDurationMillis: c.options.linger_ms,
			});
			const writer = batcher.writable.getWriter();
			const reader = batcher.readable.getReader();
			for (const step of c.steps) {
				const label = JSON.stringify(step);
				if (step.op === "offer") {
					const write = writer.write(
						AppendRecord.bytes({ body: Buffer.from(step.body_hex, "hex") }),
					);
					const outcome = write.then(
						() => "consumed",
						() => "unconsumed",
					);
					if (step.expect) {
						expect(await outcome, label).toBe(step.expect);
					}
				} else if (step.op === "expect_batch") {
					const { value } = await reader.read();
					expect(
						value?.records.map((r) => hex(r.body as Uint8Array)),
						label,
					).toEqual(step.bodies_hex);
				} else if (step.op === "stop") {
					await reader.cancel();
				} else {
					throw new Error(`unknown step ${label}`);
				}
			}
		},
	);
});
