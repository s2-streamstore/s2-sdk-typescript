import { afterEach, describe, expect, it, vi } from "vitest";
import { ValidationError } from "../../error.js";
import { S2 } from "../../index.js";
import { caseTitle, loadVectors } from "./vectors.js";

type DatesCase = {
	rule: string;
	name: string;
	field: "access_token.expires_at" | "metrics.timestamp";
	epoch_secs: string;
	subsec_millis?: number;
	expect: "valid" | "ValidationError" | { unix_secs: string };
};

// spec: r1 D4
describe("dates.json vectors", () => {
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	const cases = loadVectors<DatesCase>("dates.json");
	it.each(cases.map((c, i) => [caseTitle(c, i), c] as const))(
		"%s",
		async (_, c) => {
			const requests: Request[] = [];
			vi.stubGlobal(
				"fetch",
				async (input: RequestInfo | URL, init?: RequestInit) => {
					requests.push(new Request(input, init));
					return Response.json({ access_token: "t", values: [] });
				},
			);
			const s2 = new S2({ accessToken: "token" });
			const date = new Date(
				Number(c.epoch_secs) * 1000 + (c.subsec_millis ?? 0),
			);
			const call = () =>
				c.field === "metrics.timestamp"
					? s2.metrics.account({ set: "active-basins", start: date })
					: s2.accessTokens.issue({ id: "id", scope: {}, expiresAt: date });

			if (c.expect === "ValidationError") {
				await expect(call()).rejects.toBeInstanceOf(ValidationError);
				expect(requests).toHaveLength(0);
				return;
			}
			await call();
			const [request] = requests;
			if (c.expect === "valid") {
				const body = (await request!.json()) as { expires_at: string };
				expect(new Date(body.expires_at).getTime()).toBe(date.getTime());
			} else {
				expect(new URL(request!.url).searchParams.get("start")).toBe(
					c.expect.unix_secs,
				);
			}
		},
	);
});
