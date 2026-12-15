import { afterEach, expect, it, vi } from "vitest";
import { S2, ValidationError } from "../index.js";

afterEach(() => vi.unstubAllGlobals());

it("preserves new retention tags without interpreting them as ageSecs", async () => {
	const fetch = vi.fn().mockResolvedValueOnce(
		Response.json({
			retention_policy: { age_secs: 60 },
			timestamping: { mode: "future-mode" },
		}),
	);
	vi.stubGlobal("fetch", fetch);
	const sdk = new S2({ accessToken: "test" });
	const streams = sdk.basin("test-basin").streams;
	const config = await streams.getConfig({ stream: "events" });
	expect(config.retentionPolicy).toEqual({ unknown: "age_secs" });
	expect(config.timestamping?.mode).toBe("future-mode");
	await expect(
		streams.reconfigure({ stream: "events", ...config }),
	).rejects.toBeInstanceOf(ValidationError);
	expect(fetch).toHaveBeenCalledTimes(1);
	sdk.close();
});

it("forwards new operation names but rejects unfamiliar token scopes before issuing", async () => {
	const fetch = vi
		.fn()
		.mockResolvedValueOnce(
			Response.json({
				access_tokens: [
					{
						id: "first",
						scope: { ops: ["future-op"], streams: { new_rule: {} } },
					},
				],
				has_more: false,
			}),
		)
		.mockResolvedValueOnce(Response.json({ access_token: "token" }));
	vi.stubGlobal("fetch", fetch);
	const sdk = new S2({ accessToken: "test" });
	const { accessTokens } = await sdk.accessTokens.list();
	const { scope } = accessTokens[0]!;
	expect(scope.streams).toEqual({ unknown: "new_rule" });
	await expect(
		sdk.accessTokens.issue({ id: "second", scope }),
	).rejects.toBeInstanceOf(ValidationError);
	await sdk.accessTokens.issue({ id: "third", scope: { ops: scope.ops } });
	expect(fetch).toHaveBeenCalledTimes(2);
	expect(await (fetch.mock.calls[1]![0] as Request).json()).toMatchObject({
		scope: { ops: ["future-op"] },
	});
	sdk.close();
});
