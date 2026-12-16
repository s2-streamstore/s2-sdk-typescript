import { afterEach, expect, it, vi } from "vitest";
import dates from "../../../../s2-specs/sdk/vectors/dates.json" with {
	type: "json",
};
import { S2, ValidationError } from "../index.js";

afterEach(() => vi.unstubAllGlobals());

// spec: r1 D4
it.each(dates.cases)(
	"$name",
	async ({ field, epoch_secs, subsec_millis, expect: expected }) => {
		const date = new Date(Number(epoch_secs) * 1000 + (subsec_millis ?? 0));
		const token = field === "access_token.expires_at";
		if (!token) expect(field).toBe("metrics.timestamp");
		const fetch = vi.fn(async (_request: Request) =>
			Response.json(token ? { access_token: "token" } : { values: [] }),
		);
		vi.stubGlobal("fetch", fetch);
		const sdk = new S2({ accessToken: "test" });
		const call = token
			? sdk.accessTokens.issue({ id: "token", scope: {}, expiresAt: date })
			: sdk.metrics.account({ set: "estimated-billable-usage", start: date });
		if (expected === "ValidationError") {
			await expect(call).rejects.toBeInstanceOf(ValidationError);
			expect(fetch).not.toHaveBeenCalled();
		} else {
			await call;
			const request = fetch.mock.calls[0]![0];
			if (typeof expected === "string") {
				expect(expected).toBe("valid");
				expect(await request.json()).toMatchObject({
					expires_at: date.toISOString(),
				});
			} else {
				expect(new URL(request.url).searchParams.get("start")).toBe(
					expected.unix_secs,
				);
			}
		}
		sdk.close();
	},
);

it("preserves token expiry precision from list to issue and rejects impossible dates", async () => {
	const sdk = new S2({ accessToken: "test" });
	const list = (expires_at: string) =>
		Response.json({
			access_tokens: [{ id: "token", expires_at }],
			has_more: false,
		});
	const fetch = vi
		.fn()
		.mockResolvedValueOnce(list("2026-12-15T01:02:03.123456-05:00"))
		.mockResolvedValueOnce(Response.json({ access_token: "token" }))
		.mockResolvedValueOnce(list("2026-02-30T00:00:00Z"));
	vi.stubGlobal("fetch", fetch);
	const { accessTokens } = await sdk.accessTokens.list();
	const expiresAt = accessTokens[0]!.expiresAt!;
	await sdk.accessTokens.issue({ id: "second", scope: {}, expiresAt });
	expect(await (fetch.mock.calls[1]![0] as Request).json()).toMatchObject({
		expires_at: "2026-12-15T06:02:03.123456Z",
	});
	expiresAt.setUTCSeconds(4);
	expect(expiresAt.toISOString()).toEqual("2026-12-15T06:02:04.123Z");
	await expect(sdk.accessTokens.list()).rejects.toMatchObject({
		name: "ProtocolError",
	});
	sdk.close();
});
