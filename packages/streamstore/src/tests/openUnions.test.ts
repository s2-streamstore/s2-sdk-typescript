import { expect, it } from "vitest";
import { ValidationError } from "../error.js";
import { S2 } from "../index.js";
import { cleanupAfterEach, serveHttp1, withinDeadline } from "./helpers.js";

const cleanup = cleanupAfterEach();

const at = "2026-01-01T00:00:00Z";
const later = { new_kind: { some_field: 1 } };

/** Responses holding a kind and enum values this SDK version does not know. */
const responses: Record<string, unknown> = {
	"GET /v1/streams/my-stream": {
		retention_policy: later,
		timestamping: { mode: "new-mode" },
	},
	"GET /v1/basins/my-basin": {
		default_stream_config: { retention_policy: later },
	},
	"GET /v1/access-tokens": {
		access_tokens: [
			{
				id: "t",
				scope: { basins: later, streams: { prefix: "" }, ops: ["new-op"] },
			},
		],
		has_more: false,
	},
	"GET /v1/locations": [{ name: "l", is_private: true, private_net: later }],
	"GET /v1/network-policies/p": {
		id: "p.1",
		slug: "p",
		created_at: at,
		policy: { public_net: later, private_net: later },
	},
	"GET /v1/metrics": {
		values: [later, { scalar: { name: "n", unit: "new-unit", value: 1 } }],
	},
};

// spec: r1 F1, F2, F3
it("names kinds and enum values added after this SDK version", async () => {
	const sent: string[] = [];
	const server = await serveHttp1((req, res) => {
		const key = `${req.method} ${new URL(req.url!, "http://x").pathname}`;
		sent.push(key);
		res.writeHead(key in responses ? 200 : 500, {
			"content-type": "application/json",
		});
		res.end(JSON.stringify(responses[key] ?? { code: "internal" }));
	});
	cleanup(server.close);
	const s2 = new S2({
		accessToken: "token",
		endpoints: { account: server.origin, basin: server.origin },
		retry: { maxAttempts: 1 },
	});
	const unknown = { unknown: "new_kind" };

	const streamConfig = await withinDeadline(
		s2.basin("my-basin").streams.getConfig({ stream: "my-stream" }),
	);
	expect(streamConfig.retentionPolicy).toEqual(unknown);
	expect(streamConfig.timestamping?.mode).toBe("new-mode");

	const basinConfig = await s2.basins.getConfig({ basin: "my-basin" });
	expect(basinConfig.defaultStreamConfig?.retentionPolicy).toEqual(unknown);

	const { accessTokens } = await s2.accessTokens.list();
	expect(accessTokens[0]!.scope).toEqual({
		basins: unknown,
		streams: { prefix: "" },
		ops: ["new-op"],
	});

	const [location] = await s2.locations.list();
	expect(location!.privateNet).toEqual(unknown);

	const policy = await s2.networkPolicies.get({ id: "p" });
	expect(policy.policy).toEqual({ publicNet: unknown, privateNet: unknown });

	const metrics = await s2.metrics.account({ set: "active-basins" });
	expect(metrics.values).toEqual([
		unknown,
		{ scalar: { name: "n", unit: "new-unit", value: 1 } },
	]);

	// What was read cannot be sent back: only the kind's name was kept.
	const before = sent.length;
	const rejected = [
		() =>
			s2.basin("my-basin").streams.reconfigure({
				stream: "my-stream",
				retentionPolicy: streamConfig.retentionPolicy,
			}),
		() =>
			s2.basins.reconfigure({
				basin: "my-basin",
				defaultStreamConfig: basinConfig.defaultStreamConfig,
			}),
		() => s2.accessTokens.issue({ id: "t2", scope: accessTokens[0]!.scope }),
		() => s2.networkPolicies.create({ slug: "p2", policy: policy.policy }),
	];
	for (const call of rejected) {
		await expect(call()).rejects.toBeInstanceOf(ValidationError);
	}
	expect(sent.length).toBe(before);
});
