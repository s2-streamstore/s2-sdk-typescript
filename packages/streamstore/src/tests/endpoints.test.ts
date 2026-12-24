import { readFileSync } from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import {
	S2,
	S2Endpoints,
	type S2EndpointsInit,
	ValidationError,
} from "../index.js";

afterEach(() => {
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
});

const vectors = new URL("../../../../s2-specs/sdk/vectors/", import.meta.url);
const endpoints = JSON.parse(
	readFileSync(new URL("endpoints.json", vectors), "utf8"),
).cases as {
	name: string;
	env?: Record<string, string>;
	access_token?: string;
	endpoints?: S2EndpointsInit;
	basin: string;
	expect:
		| { error: string }
		| {
				account_origin: string;
				basin_origin: string;
				s2_basin_header: boolean;
		  };
}[];

// spec: r1 C1, C3
it.each(endpoints)(
	"$name",
	async ({ env, access_token, endpoints, basin, expect: expected }) => {
		// Explicit options must work even with an incomplete environment.
		const vars = env ?? { S2_ACCOUNT_ENDPOINT: "unused.example" };
		for (const key of [
			"S2_ACCESS_TOKEN",
			"S2_ACCOUNT_ENDPOINT",
			"S2_BASIN_ENDPOINT",
		]) {
			vi.stubEnv(key, vars[key]);
		}
		const create = () =>
			env
				? S2.fromEnv()
				: new S2({ accessToken: access_token ?? "token", endpoints });
		if ("error" in expected) {
			expect(create).toThrow(ValidationError);
			return;
		}
		const requests: Request[] = [];
		vi.stubGlobal("fetch", async (request: Request) => {
			requests.push(request);
			return Response.json({ basins: [], streams: [], has_more: false });
		});
		const client = create();
		await client.basins.list();
		await client.basin(basin).streams.list();
		expect(
			requests.map((r) => [
				r.url,
				r.headers.get("authorization"),
				r.headers.get("s2-basin"),
			]),
		).toEqual([
			[expected.account_origin + "/v1/basins", "Bearer token", null],
			[
				expected.basin_origin + "/v1/streams",
				"Bearer token",
				expected.s2_basin_header ? basin : null,
			],
		]);
	},
);

// Issues #167 and #178
it("rejects paths and credentials without printing secrets", () => {
	for (const account of [
		"host?key=secret",
		"host/api#secret",
		"https://user:secret@host",
		"host/secret",
		"https://example.com/?key=secret",
	]) {
		expect(
			() =>
				new S2({ accessToken: "token", endpoints: { account, basin: "host" } }),
		).toThrow(
			expect.objectContaining({
				name: "ValidationError",
				message: expect.not.stringContaining("secret"),
			}),
		);
	}
});

it("explains that endpoints cannot include a path without echoing input", () => {
	for (const account of [
		"https://example.com/v1",
		"http://localhost:8080/v1/",
		"host/secret",
	]) {
		let thrown: unknown;
		try {
			new S2({ accessToken: "token", endpoints: { account, basin: "host" } });
		} catch (error) {
			thrown = error;
		}
		expect(thrown).toBeInstanceOf(ValidationError);
		expect((thrown as Error).message).toMatch(/path.*\/v1/i);
		expect((thrown as Error).message).not.toContain("secret");
	}
	expect(
		() =>
			new S2({
				accessToken: "token",
				endpoints: {
					account: "https://example.com/?x=1",
					basin: "https://example.com",
				},
			}),
	).toThrow(
		expect.objectContaining({
			name: "ValidationError",
			message: expect.not.stringMatching(/path/i),
		}),
	);
});

// spec: r1 C3
it("routes account and basin calls through S2Endpoints.single with s2-basin", async () => {
	const requests: Request[] = [];
	vi.stubGlobal("fetch", async (request: Request) => {
		requests.push(request);
		return Response.json({ basins: [], streams: [], has_more: false });
	});
	const client = new S2({
		accessToken: "token",
		endpoints: S2Endpoints.single("http://localhost:8080"),
	});
	await client.basins.list();
	await client.basin("my-basin-1").streams.list();
	expect(
		requests.map((r) => [
			r.url,
			r.headers.get("authorization"),
			r.headers.get("s2-basin"),
		]),
	).toEqual([
		["http://localhost:8080/v1/basins", "Bearer token", null],
		["http://localhost:8080/v1/streams", "Bearer token", "my-basin-1"],
	]);

	for (const invalid of [
		"{basin}.b.s2.dev",
		"http://localhost:8080/v1",
		"",
		"https://user:secret@localhost:8080",
	]) {
		expect(() => S2Endpoints.single(invalid)).toThrow(
			expect.objectContaining({
				name: "ValidationError",
				message: expect.not.stringContaining("secret"),
			}),
		);
	}
});
