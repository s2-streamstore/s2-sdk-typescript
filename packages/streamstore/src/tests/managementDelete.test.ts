import { afterEach, expect, it, vi } from "vitest";
import { S2 } from "../index.js";

afterEach(() => vi.unstubAllGlobals());

it.each([
	["basin_not_found", (s2: S2) => s2.basins.delete({ basin: "test-basin" })],
	[
		"stream_not_found",
		(s2: S2) => s2.basin("test-basin").streams.delete({ stream: "events" }),
	],
	[
		"access_token_not_found",
		(s2: S2) => s2.accessTokens.revoke({ id: "token" }),
	],
	[
		"network_policy_not_found",
		(s2: S2) => s2.networkPolicies.delete({ id: "policy" }),
	],
] as const)(
	"only accepts a 404 with %s, including after a retry",
	async (code, remove) => {
		const client = new S2({
			accessToken: "test",
			retry: { maxAttempts: 2, minBaseDelayMillis: 0, maxBaseDelayMillis: 0 },
		});
		const other =
			code === "basin_not_found" ? "stream_not_found" : "basin_not_found";
		const error = (status: number, code?: string) =>
			Response.json({ code, message: "gone" }, { status });
		const fetch = vi
			.fn()
			.mockResolvedValueOnce(error(404, other))
			.mockResolvedValueOnce(error(404))
			.mockResolvedValueOnce(error(409, code))
			.mockResolvedValueOnce(error(404, code))
			.mockResolvedValueOnce(error(503))
			.mockResolvedValueOnce(error(404, code));
		vi.stubGlobal("fetch", fetch);
		try {
			await expect(remove(client)).rejects.toMatchObject({
				status: 404,
				code: other,
			});
			await expect(remove(client)).rejects.toMatchObject({ status: 404 });
			await expect(remove(client)).rejects.toMatchObject({ status: 409, code });
			await expect(remove(client)).resolves.toBeUndefined();
			await expect(remove(client)).resolves.toBeUndefined();
			expect(fetch).toHaveBeenCalledTimes(6);
		} finally {
			client.close();
		}
	},
);

it("keeps network policy references under the network-policies path", async () => {
	const client = new S2({ accessToken: "test" });
	const fetch = vi.fn(
		async (_req: Request) => new Response(null, { status: 204 }),
	);
	vi.stubGlobal("fetch", fetch);
	try {
		for (const id of ["", ".", ".."]) {
			await expect(client.networkPolicies.get({ id })).rejects.toMatchObject({
				name: "ValidationError",
			});
			await expect(client.networkPolicies.delete({ id })).rejects.toMatchObject(
				{ name: "ValidationError" },
			);
		}
		await client.networkPolicies.delete({ id: "policy.nonce" });
		expect(fetch).toHaveBeenCalledTimes(1);
		expect(new URL(fetch.mock.calls[0]![0].url).pathname).toBe(
			"/v1/network-policies/policy.nonce",
		);
	} finally {
		client.close();
	}
});
