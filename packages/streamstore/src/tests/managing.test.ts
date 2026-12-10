import { expect, it } from "vitest";
import { ProtocolError, ServerError } from "../error.js";
import { S2 } from "../index.js";
import { cleanupAfterEach, serveHttp1, withinDeadline } from "./helpers.js";

const cleanup = cleanupAfterEach();

async function serve(respond: (url: URL) => [number, unknown]) {
	const seen: string[] = [];
	const bodies: unknown[] = [];
	const server = await serveHttp1(async (req, res) => {
		const url = new URL(req.url!, "http://localhost");
		seen.push(`${req.method} ${url.pathname}${url.search}`);
		const chunks: Buffer[] = [];
		for await (const chunk of req) chunks.push(chunk);
		if (chunks.length)
			bodies.push(JSON.parse(Buffer.concat(chunks).toString()));
		const [status, body] = respond(url);
		res.writeHead(status, { "content-type": "application/json" });
		res.end(JSON.stringify(body));
	});
	cleanup(server.close);
	const s2 = new S2({
		accessToken: "token",
		endpoints: { account: server.origin, basin: server.origin },
		retry: { maxAttempts: 1 },
	});
	return { seen, bodies, s2 };
}

// spec: r1 M4
it("deleting succeeds only on the resource's own not-found code", async () => {
	let code = "";
	const { s2 } = await serve(() => [404, { code, message: "not found" }]);
	const streams = s2.basin("my-basin").streams;
	const calls: Array<[string, () => Promise<void>]> = [
		["basin_not_found", () => s2.basins.delete({ basin: "my-basin" })],
		["stream_not_found", () => streams.delete({ stream: "my-stream" })],
		["access_token_not_found", () => s2.accessTokens.revoke({ id: "t" })],
		["network_policy_not_found", () => s2.networkPolicies.delete({ id: "p" })],
	];

	for (const [own, call] of calls) {
		code = own;
		await withinDeadline(call());
	}
	// A stream delete answered with the basin's not-found code is a failure.
	code = "basin_not_found";
	const error = await withinDeadline(calls[1]![1]().catch((e) => e));
	expect(error).toBeInstanceOf(ServerError);
	expect(error.code).toBe("basin_not_found");
});

const basin = (name: string) => ({
	name,
	state: "active",
	created_at: "2026-01-01T00:00:00Z",
});

// spec: r1 M6, M7, M8
it("lists all from startAfter, past a page of deleted items", async () => {
	const { seen, s2 } = await serve((url) => {
		const after = url.searchParams.get("start_after");
		if (after === "a") {
			const deleted = { ...basin("b"), deleted_at: "2026-01-02T00:00:00Z" };
			return [200, { basins: [deleted], has_more: true }];
		}
		if (after === "b") {
			return [200, { basins: [basin("\u{1F600}")], has_more: true }];
		}
		if (after === "\u{1F600}") {
			// U+FF5E sorts before U+1F600 by code point, after it by UTF-16 unit.
			return [200, { basins: [basin("\uFF5E")], has_more: true }];
		}
		return [200, { basins: [], has_more: true }];
	});

	const names: string[] = [];
	const error = await withinDeadline(
		(async () => {
			for await (const b of s2.basins.listAll({ startAfter: "a" })) {
				names.push(b.name);
			}
		})().catch((e) => e),
	);

	expect(names).toEqual(["\u{1F600}"]);
	expect(error).toBeInstanceOf(ProtocolError);
	expect(seen.length).toBe(3);

	// A single page that is empty yet reports more pages cannot be followed.
	await expect(s2.basins.list()).rejects.toBeInstanceOf(ProtocolError);
});

// spec: r1 M3
it("reconfigure sends a set field, a reset field as null, and nothing else", async () => {
	const { bodies, s2 } = await serve(() => [200, {}]);

	await s2.basin("my-basin").streams.reconfigure({
		stream: "my-stream",
		storageClass: "express",
		retentionPolicy: null,
		timestamping: { mode: "arrival", uncapped: null },
	});
	await s2.basins.reconfigure({
		basin: "my-basin",
		createStreamOnAppend: true,
		defaultStreamConfig: { deleteOnEmpty: null },
	});

	expect(bodies).toEqual([
		{
			storage_class: "express",
			retention_policy: null,
			timestamping: { mode: "arrival", uncapped: null },
		},
		{
			create_stream_on_append: true,
			default_stream_config: { delete_on_empty: null },
		},
	]);
});
