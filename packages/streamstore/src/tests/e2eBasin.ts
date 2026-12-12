import { afterAll, beforeAll } from "vitest";
import { type S2ClientOptions, S2Environment } from "../common.js";
import { S2 } from "../index.js";

/** True when the e2e suites that need a basin can run. */
export const hasBasinEnv =
	!!process.env.S2_ACCESS_TOKEN &&
	(!!process.env.S2_BASIN || !!process.env.S2_LITE);

/**
 * Call inside a `describe`. Returns a getter for the basin to test in:
 * `S2_BASIN` when set, otherwise a basin created for this file and deleted
 * after it. s2-lite starts empty, so a run against it has no basin to name.
 */
export function useTestBasin(): () => string | undefined {
	let name = process.env.S2_BASIN;
	let s2: S2 | undefined;
	beforeAll(async () => {
		if (name || !hasBasinEnv) return;
		s2 = new S2(S2Environment.parse() as S2ClientOptions);
		const created = `e2e-${crypto.randomUUID().slice(0, 18)}`;
		await s2.basins.create({ basin: created });
		name = created;
	}, 60_000);
	afterAll(async () => {
		if (!s2 || !name) return;
		await s2.basins.delete({ basin: name }).catch(() => {});
	}, 60_000);
	return () => name;
}
