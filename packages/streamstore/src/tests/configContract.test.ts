import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProtocolError, S2, ValidationError } from "../index.js";

const openapiPath = resolve(
	import.meta.dirname,
	"../../../../s2-specs/s2/v1/openapi.json",
);
const openapi = JSON.parse(readFileSync(openapiPath, "utf8")) as {
	components: {
		schemas: Record<string, { properties?: Record<string, unknown> }>;
	};
};

function schemaKeys(name: string): string[] {
	return Object.keys(openapi.components.schemas[name]?.properties ?? {}).sort();
}

const STREAM_WIRE = {
	delete_on_empty: { min_age_secs: 300 },
	retention_policy: { age: 3600 },
	storage_class: "express",
	timestamping: { mode: "client-require", uncapped: true },
};

const STREAM_SDK = {
	deleteOnEmpty: { minAgeSecs: 300 },
	retentionPolicy: { ageSecs: 3600 },
	storageClass: "express",
	timestamping: { mode: "client-require", uncapped: true },
};

const BASIN_WIRE = {
	create_stream_on_append: true,
	create_stream_on_read: false,
	default_stream_config: STREAM_WIRE,
	stream_cipher: "aegis-256",
};

const BASIN_SDK = {
	createStreamOnAppend: true,
	createStreamOnRead: false,
	defaultStreamConfig: STREAM_SDK,
	streamCipher: "aegis-256",
};

const STREAM_INFO = {
	name: "events",
	created_at: "2026-01-01T00:00:00Z",
	deleted_at: null,
};

const BASIN_INFO = {
	name: "demo-basin",
	created_at: "2026-01-01T00:00:00Z",
	deleted_at: null,
};

describe("OpenAPI stream and basin config contracts (bug_d2f43fe2)", () => {
	let sdk: S2;
	const fetchMock = vi.fn<(request: Request) => Promise<Response>>();

	beforeEach(() => {
		vi.stubGlobal("fetch", fetchMock);
		sdk = new S2({ accessToken: "test" });
	});

	afterEach(() => {
		sdk.close();
		fetchMock.mockReset();
		vi.unstubAllGlobals();
	});

	it("round-trips every OpenAPI StreamConfig and BasinConfig field while omitting unknown server fields", async () => {
		// Fail loudly if OpenAPI adds a field that the test fixture doesn't exercise.
		expect(Object.keys(STREAM_WIRE).sort()).toEqual(schemaKeys("StreamConfig"));
		expect(Object.keys(STREAM_WIRE).sort()).toEqual(
			schemaKeys("StreamReconfiguration"),
		);
		expect(Object.keys(STREAM_WIRE.delete_on_empty).sort()).toEqual(
			schemaKeys("DeleteOnEmptyConfig"),
		);
		expect(Object.keys(STREAM_WIRE.delete_on_empty).sort()).toEqual(
			schemaKeys("DeleteOnEmptyReconfiguration"),
		);
		expect(Object.keys(STREAM_WIRE.timestamping).sort()).toEqual(
			schemaKeys("TimestampingConfig"),
		);
		expect(Object.keys(STREAM_WIRE.timestamping).sort()).toEqual(
			schemaKeys("TimestampingReconfiguration"),
		);
		expect(Object.keys(BASIN_WIRE).sort()).toEqual(schemaKeys("BasinConfig"));
		expect(Object.keys(BASIN_WIRE).sort()).toEqual(
			schemaKeys("BasinReconfiguration"),
		);

		const futureStreamResponse = {
			...STREAM_WIRE,
			delete_on_empty: { ...STREAM_WIRE.delete_on_empty, future_doe: 1 },
			timestamping: { ...STREAM_WIRE.timestamping, future_ts: null },
			future_stream_field: null,
			future_stream_obj: { nested: true },
		};
		const futureBasinResponse = {
			...BASIN_WIRE,
			default_stream_config: futureStreamResponse,
			future_basin_field: null,
			future_basin_obj: { enabled: true },
		};

		// Stream config round-trip: getConfig -> create, ensure, reconfigure, handle header.
		fetchMock
			.mockResolvedValueOnce(Response.json(futureStreamResponse))
			.mockResolvedValueOnce(Response.json(STREAM_INFO, { status: 201 }))
			.mockResolvedValueOnce(Response.json(STREAM_INFO, { status: 200 }))
			.mockResolvedValueOnce(Response.json(STREAM_WIRE, { status: 200 }))
			.mockResolvedValueOnce(
				Response.json({ tail: { seq_num: 0, timestamp: 0 } }),
			);

		const basin = sdk.basin("demo-basin");
		const streamCfg = await basin.streams.getConfig({ stream: "source" });
		expect(streamCfg).toEqual(STREAM_SDK);

		await basin.streams.create({ stream: "copy-1", config: streamCfg });
		await basin.streams.ensure({ stream: "copy-2", config: streamCfg });
		await basin.streams.reconfigure({ stream: "copy-3", ...streamCfg });
		await basin.stream("copy-4", { streamConfig: streamCfg }).checkTail();

		expect(await fetchMock.mock.calls[1]![0].json()).toEqual({
			stream: "copy-1",
			config: STREAM_WIRE,
		});
		expect(await fetchMock.mock.calls[2]![0].json()).toEqual(STREAM_WIRE);
		expect(await fetchMock.mock.calls[3]![0].json()).toEqual(STREAM_WIRE);
		expect(
			JSON.parse(fetchMock.mock.calls[4]![0].headers.get("s2-stream-config")!),
		).toEqual(STREAM_WIRE);

		// Basin config round-trip: getConfig -> create, ensure, reconfigure.
		fetchMock.mockReset();
		fetchMock
			.mockResolvedValueOnce(Response.json(futureBasinResponse))
			.mockResolvedValueOnce(Response.json(BASIN_INFO, { status: 201 }))
			.mockResolvedValueOnce(Response.json(BASIN_INFO, { status: 200 }))
			.mockResolvedValueOnce(Response.json(BASIN_WIRE, { status: 200 }));

		const basinCfg = await sdk.basins.getConfig({ basin: "demo-basin" });
		expect(basinCfg).toEqual(BASIN_SDK);

		await sdk.basins.create({ basin: "copy-basin-1", config: basinCfg });
		await sdk.basins.ensure({ basin: "copy-basin-2", config: basinCfg });
		await sdk.basins.reconfigure({ basin: "copy-basin-3", ...basinCfg });

		expect(await fetchMock.mock.calls[1]![0].json()).toEqual({
			basin: "copy-basin-1",
			config: BASIN_WIRE,
		});
		expect(await fetchMock.mock.calls[2]![0].json()).toEqual({
			config: BASIN_WIRE,
		});
		expect(await fetchMock.mock.calls[3]![0].json()).toEqual(BASIN_WIRE);
	});

	it("rejects unrecognized keys, non-config objects, and non-patch null resets before sending", async () => {
		const basin = sdk.basin("demo-basin");

		const badStreamConfigs: unknown[] = [
			{ retention_policy: { age: 3600 } },
			{ deleteOnEmpty: { min_age_secs: 60 } },
			{ timestamping: { uncap: true } },
			{ timestamping: { mode: 42 } },
			{ timestamping: new Date(Number.NaN) },
			{ storageClass: 123 },
			{ constructor: "bad" },
			new URLSearchParams("storageClass=express"),
			new Headers(),
			new URL("https://example.com"),
			new String("express"),
			new Date(Number.NaN),
			new Map(),
			"not-an-object",
		];

		for (const bad of badStreamConfigs) {
			await expect(
				basin.streams.create({ stream: "events", config: bad as any }),
			).rejects.toBeInstanceOf(ValidationError);
			await expect(
				basin.streams.ensure({ stream: "events", config: bad as any }),
			).rejects.toBeInstanceOf(ValidationError);
			if (
				typeof bad === "object" &&
				bad !== null &&
				Object.getPrototypeOf(bad) === Object.prototype
			) {
				await expect(
					basin.streams.reconfigure({ stream: "events", ...(bad as any) }),
				).rejects.toBeInstanceOf(ValidationError);
			}
		}

		const badBasinConfigs: unknown[] = [
			{ create_stream_on_append: true },
			{ default_stream_config: { storage_class: "express" } },
			{ defaultStreamConfig: { retention_policy: { age: 60 } } },
			{ defaultStreamConfig: { deleteOnEmpty: { min_age_secs: 60 } } },
			{ createStreamOnAppend: null },
			{ createStreamOnRead: null },
			{ streamCipher: 123 },
			{ toString: "bad" },
			new URLSearchParams("createStreamOnRead=true"),
			new Date(),
			[],
		];

		for (const bad of badBasinConfigs) {
			await expect(
				sdk.basins.create({ basin: "demo-basin", config: bad as any }),
			).rejects.toBeInstanceOf(ValidationError);
			await expect(
				sdk.basins.ensure({ basin: "demo-basin", config: bad as any }),
			).rejects.toBeInstanceOf(ValidationError);
		}

		await expect(
			sdk.basins.reconfigure({
				basin: "demo-basin",
				create_stream_on_append: true,
			} as any),
		).rejects.toBeInstanceOf(ValidationError);

		expect(fetchMock).not.toHaveBeenCalled();

		// Reconfigure still allows null resets for patchable fields.
		fetchMock.mockResolvedValueOnce(Response.json({}));
		await sdk.basins.reconfigure({
			basin: "demo-basin",
			createStreamOnAppend: null,
			createStreamOnRead: null,
			defaultStreamConfig: { deleteOnEmpty: { minAgeSecs: null } },
		});
		expect(await fetchMock.mock.calls[0]![0].json()).toEqual({
			create_stream_on_append: null,
			create_stream_on_read: null,
			default_stream_config: { delete_on_empty: { min_age_secs: null } },
		});
	});

	it("deep-snapshots nested infinite retention payloads and reads getters once across retries", async () => {
		const retrySdk = new S2({
			accessToken: "test",
			retry: { minBaseDelayMillis: 0, maxBaseDelayMillis: 0, maxAttempts: 2 },
		});
		try {
			const nested = { a: 1 };
			let locationReads = 0;
			let toJsonReads = 0;
			const bodies: string[] = [];
			fetchMock.mockImplementation(async (request) => {
				bodies.push(await request.text());
				nested.a = 2;
				return Response.json(
					{ code: "rate_limited", message: "slow down" },
					{ status: 429 },
				);
			});

			const timestamping = {
				get toJSON() {
					toJsonReads++;
					return function (this: unknown) {
						return { mode: "arrival" as const };
					};
				},
			};

			await expect(
				retrySdk.basins.ensure({
					basin: "demo-basin",
					get location() {
						locationReads++;
						return locationReads === 1 ? "aws:us-east-1" : "aws:us-west-2";
					},
					config: {
						defaultStreamConfig: {
							retentionPolicy: { infinite: { nested } as any },
							timestamping: timestamping as any,
						},
					},
				}),
			).rejects.toMatchObject({ status: 429 });

			expect(locationReads).toBe(1);
			expect(toJsonReads).toBe(1);
			expect(bodies).toHaveLength(2);
			expect(JSON.parse(bodies[0]!)).toEqual({
				location: "aws:us-east-1",
				config: {
					default_stream_config: {
						retention_policy: { infinite: { nested: { a: 1 } } },
						timestamping: { mode: "arrival" },
					},
				},
			});
			expect(bodies[1]).toEqual(bodies[0]);
		} finally {
			retrySdk.close();
		}
	});

	it("throws ProtocolError on malformed config responses and projects recognized infinite retention", async () => {
		const basin = sdk.basin("demo-basin");

		const malformedStreamPayloads: unknown[] = [
			"not-an-object",
			[],
			{ storage_class: 123 },
			{ timestamping: true },
			{ timestamping: { mode: 42 } },
			{ delete_on_empty: 42 },
			{ retention_policy: 123 },
			{ retention_policy: { age: 1, infinite: {} } },
			{ retention_policy: { infinite: "bad" } },
		];
		for (const payload of malformedStreamPayloads) {
			fetchMock.mockResolvedValueOnce(Response.json(payload));
			await expect(
				basin.streams.getConfig({ stream: "events" }),
			).rejects.toBeInstanceOf(ProtocolError);
		}

		const malformedBasinPayloads: unknown[] = [
			null,
			{ create_stream_on_append: null },
			{ create_stream_on_read: "yes" },
			{ stream_cipher: 123 },
			{ default_stream_config: "bad" },
		];
		for (const payload of malformedBasinPayloads) {
			fetchMock.mockResolvedValueOnce(Response.json(payload));
			await expect(
				sdk.basins.getConfig({ basin: "demo-basin" }),
			).rejects.toBeInstanceOf(ProtocolError);
		}

		// Unknown sibling alongside `infinite` is dropped so the decoded policy round-trips.
		fetchMock.mockResolvedValueOnce(
			Response.json({
				retention_policy: { infinite: {}, extra_future_key: 1 },
			}),
		);
		const cfg = await basin.streams.getConfig({ stream: "events" });
		expect(cfg).toEqual({ retentionPolicy: { infinite: {} } });
	});
});
