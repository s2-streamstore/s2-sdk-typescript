import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { S2, ValidationError } from "../index.js";

let sdk: S2;
const fetch = vi.fn<(request: Request) => Promise<Response>>();

beforeEach(() => {
	vi.stubGlobal("fetch", fetch);
	sdk = new S2({ accessToken: "test" });
});

afterEach(() => {
	sdk.close();
	fetch.mockReset();
	vi.unstubAllGlobals();
});

it.each(["age_secs", { age_secs: 60 }])(
	"preserves %j without interpreting it as ageSecs",
	async (policy) => {
		fetch.mockResolvedValueOnce(
			Response.json({
				retention_policy: policy,
				timestamping: { mode: "future-mode" },
			}),
		);
		const streams = sdk.basin("test-basin").streams;
		const config = await streams.getConfig({ stream: "events" });
		expect(config.retentionPolicy).toEqual({ unknown: "age_secs" });
		expect(config.timestamping?.mode).toBe("future-mode");
		await expect(
			streams.reconfigure({ stream: "events", ...config }),
		).rejects.toBeInstanceOf(ValidationError);
		expect(fetch).toHaveBeenCalledTimes(1);
	},
);

it("forwards new operation names but rejects unfamiliar token scopes before issuing", async () => {
	fetch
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
	const { accessTokens } = await sdk.accessTokens.list();
	const { scope } = accessTokens[0]!;
	expect(scope.streams).toEqual({ unknown: "new_rule" });
	await expect(
		sdk.accessTokens.issue({ id: "second", scope }),
	).rejects.toBeInstanceOf(ValidationError);
	await sdk.accessTokens.issue({ id: "third", scope: { ops: scope.ops } });
	expect(fetch).toHaveBeenCalledTimes(2);
	expect(await fetch.mock.calls[1]![0].json()).toMatchObject({
		scope: { ops: ["future-op"] },
	});
});

it("reads a retention getter once and sends its value", async () => {
	let reads = 0;
	class Policy {
		get ageSecs() {
			reads++;
			return 60;
		}
	}
	fetch.mockResolvedValueOnce(Response.json({}));
	const streams = sdk.basin("test-basin").streams;
	await streams.reconfigure({
		stream: "events",
		retentionPolicy: new Policy(),
	});
	expect(reads).toBe(1);
	expect(await fetch.mock.calls[0]![0].json()).toEqual({
		retention_policy: { age: 60 },
	});
});

it("preserves metric names with and without a payload", async () => {
	fetch.mockResolvedValueOnce(
		Response.json({ values: ["future_total", { usage_V2: { count: 1 } }] }),
	);
	const { values } = await sdk.metrics.account({ set: "account-ops" });
	expect(values).toEqual([
		{ unknown: "future_total" },
		{ unknown: "usage_V2" },
	]);
});

it("reads new network kinds and rejects each unsupported policy before sending", async () => {
	fetch
		.mockResolvedValueOnce(
			Response.json({
				name: "here",
				is_private: true,
				private_net: "future_link",
			}),
		)
		.mockResolvedValueOnce(
			Response.json({
				slug: "test",
				created_at: "2026-01-01T00:00:00Z",
				policy: { private_net: { new_link: {} }, public_net: "new_rule" },
			}),
		);
	expect((await sdk.locations.getDefault()).privateNet).toEqual({
		unknown: "future_link",
	});
	const {
		policy: { publicNet, privateNet },
	} = await sdk.networkPolicies.get({ id: "test" });
	expect(publicNet).toEqual({ unknown: "new_rule" });
	expect(privateNet).toEqual({ unknown: "new_link" });
	for (const policy of [{ publicNet }, { privateNet }]) {
		await expect(
			sdk.networkPolicies.create({ slug: "copy", policy }),
		).rejects.toBeInstanceOf(ValidationError);
	}
	expect(fetch).toHaveBeenCalledTimes(2);
});

it("drops unknown server fields on getConfig() so the returned streamConfig still round-trips (bug_d2f43fe2)", async () => {
	fetch
		.mockResolvedValueOnce(
			Response.json({
				storage_class: "express",
				delete_on_empty: { min_age_secs: 300, future_nested: 1 },
				timestamping: { mode: "arrival", uncapped: true, future_flag: true },
				future_field: null,
				future_object: { nested: "value" },
			}),
		)
		.mockResolvedValueOnce(
			Response.json({ tail: { seq_num: 0, timestamp: 0 } }),
		);

	const basin = sdk.basin("test-basin");
	const config = await basin.streams.getConfig({ stream: "source" });
	expect(config).toEqual({
		storageClass: "express",
		deleteOnEmpty: { minAgeSecs: 300 },
		timestamping: { mode: "arrival", uncapped: true },
	});

	await basin.stream("target", { streamConfig: config }).checkTail();
	expect(
		JSON.parse(fetch.mock.calls[1]![0].headers.get("s2-stream-config")!),
	).toEqual({
		storage_class: "express",
		delete_on_empty: { min_age_secs: 300 },
		timestamping: { mode: "arrival", uncapped: true },
	});
});
