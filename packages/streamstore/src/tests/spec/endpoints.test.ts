import { afterEach, describe, expect, it, vi } from "vitest";
import { ValidationError } from "../../error.js";
import { S2 } from "../../index.js";
import { caseTitle, loadVectors } from "./vectors.js";

type EndpointsCase = {
	rule: string;
	name: string;
	endpoints?: { account?: string; basin?: string };
	access_token?: string;
	env?: Record<string, string>;
	basin: string;
	expect:
		| { error: "ValidationError" }
		| {
				account_origin: string;
				basin_origin: string;
				s2_basin_header: boolean;
		  };
};

const ENV_VARS = [
	"S2_ACCESS_TOKEN",
	"S2_ACCOUNT_ENDPOINT",
	"S2_BASIN_ENDPOINT",
];

// spec: r1 C1, C3
describe("endpoints.json vectors", () => {
	afterEach(() => {
		vi.unstubAllGlobals();
		vi.unstubAllEnvs();
	});

	const cases = loadVectors<EndpointsCase>("endpoints.json");
	it.each(cases.map((c, i) => [caseTitle(c, i), c] as const))(
		"%s",
		async (_, c) => {
			const requests: Request[] = [];
			vi.stubGlobal(
				"fetch",
				async (input: RequestInfo | URL, init?: RequestInit) => {
					requests.push(new Request(input, init));
					return Response.json({ basins: [], streams: [], has_more: false });
				},
			);
			for (const name of ENV_VARS) {
				vi.stubEnv(name, c.env?.[name]);
			}
			const construct = () =>
				c.env
					? S2.fromEnv()
					: new S2({
							accessToken: c.access_token ?? "token",
							// The vectors include one-sided pairs, which the type rejects.
							endpoints: c.endpoints as { account: string; basin: string },
						});

			if ("error" in c.expect) {
				expect(construct).toThrow(ValidationError);
				return;
			}
			const s2 = construct();
			await s2.basins.list();
			await s2.basin(c.basin).streams.list();
			const [account, basin] = requests;
			expect(new URL(account!.url).origin).toBe(c.expect.account_origin);
			expect(new URL(basin!.url).origin).toBe(c.expect.basin_origin);
			expect(account!.headers.get("authorization")).toBe("Bearer token");
			expect(account!.headers.has("s2-basin")).toBe(false);
			expect(basin!.headers.get("s2-basin")).toBe(
				c.expect.s2_basin_header ? c.basin : null,
			);
		},
	);
});
