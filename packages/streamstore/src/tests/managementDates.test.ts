import { afterEach, expect, it, vi } from "vitest";
import { S2 } from "../index.js";

afterEach(() => vi.unstubAllGlobals());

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
