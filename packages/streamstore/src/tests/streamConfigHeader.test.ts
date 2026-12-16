import vm from "node:vm";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../lib/stream/factory.js", () => ({
	createSessionTransport: vi.fn(),
}));

vi.mock("../lib/stream/transport/fetch/shared.js", () => ({
	streamAppend: vi.fn(),
	streamRead: vi.fn(),
}));

import { S2Basin } from "../basin.js";
import { ValidationError } from "../error.js";
import * as Redacted from "../lib/redacted.js";
import { createSessionTransport } from "../lib/stream/factory.js";
import * as SharedTransport from "../lib/stream/transport/fetch/shared.js";
import {
	S2_STREAM_CONFIG_HEADER,
	streamConfigHeaderValue,
} from "../lib/stream-config.js";
import { S2Stream } from "../stream.js";
import { AppendInput, AppendRecord, type StreamConfig } from "../types.js";

const KEY_B64 = "AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA=";

const streamConfig: StreamConfig = {
	retentionPolicy: { ageSecs: 3600 },
	deleteOnEmpty: { minAgeSecs: 300 },
	storageClass: "express",
};

const expectedHeader = JSON.stringify({
	retention_policy: { age: 3600 },
	delete_on_empty: { min_age_secs: 300 },
	storage_class: "express",
});

const makeClient = () => ({
	get: vi.fn().mockResolvedValue({
		data: { tail: { seq_num: 0, timestamp: 0 } },
	}),
});

const makeStream = (client = makeClient()) =>
	new S2Stream("events", client as any, {
		baseUrl: "https://demo-basin.b.s2.dev/v1",
		accessToken: Redacted.make("token"),
	});

const ack = {
	start: { seqNum: 0, timestamp: 0 },
	end: { seqNum: 1, timestamp: 0 },
	tail: { seqNum: 1, timestamp: 0 },
};

describe("s2-stream-config header", () => {
	beforeEach(() => {
		vi.resetAllMocks();
	});

	it("encodes compact printable-ASCII JSON in API wire format", () => {
		expect(streamConfigHeaderValue(streamConfig)).toBe(expectedHeader);
		expect(
			JSON.parse(
				streamConfigHeaderValue({
					retentionPolicy: { infinite: {} },
					timestamping: { mode: "client-require", uncapped: true },
				}),
			),
		).toEqual({
			retention_policy: { infinite: {} },
			timestamping: { mode: "client-require", uncapped: true },
		});
		const nonAsciiHeader = streamConfigHeaderValue({
			storageClass: "caf\u00e9",
		});
		expect(nonAsciiHeader).toBe('{"storage_class":"caf\\u00e9"}');
		expect(JSON.parse(nonAsciiHeader)).toEqual({ storage_class: "caf\u00e9" });
	});

	it("sends handle streamConfig on checkTail, append, read, and sessions, while omitting s2-encryption-key on checkTail", async () => {
		vi.mocked(SharedTransport.streamAppend).mockResolvedValue(ack);
		vi.mocked(SharedTransport.streamRead).mockResolvedValue({ records: [] });
		const makeAppendSession = vi.fn().mockResolvedValue({});
		const makeReadSession = vi.fn().mockResolvedValue({});
		vi.mocked(createSessionTransport).mockResolvedValue({
			makeAppendSession,
			makeReadSession,
			close: vi.fn(),
		} as any);

		const client = makeClient();
		const baseStream = makeStream(client);
		const stream = baseStream
			.withEncryptionKey(` ${KEY_B64}\n`)
			.withStreamConfig(streamConfig);

		await stream.checkTail();
		await stream.append(
			AppendInput.create([AppendRecord.string({ body: "a" })]),
		);
		await stream.read();
		await stream.appendSession({ maxInflightBatches: 2 });
		await stream.readSession({ start: { from: { seqNum: 7 } } });

		const checkTailCall = client.get.mock.calls[0]?.[0];
		expect(checkTailCall?.headers).toEqual({
			"s2-attempt": "1",
			[S2_STREAM_CONFIG_HEADER]: expectedHeader,
		});
		expect(checkTailCall?.headers).not.toHaveProperty("s2-encryption-key");

		expect(
			(vi.mocked(SharedTransport.streamAppend).mock.calls[0]?.[3] as any)
				?.headers,
		).toEqual({
			"s2-attempt": "1",
			"s2-encryption-key": KEY_B64,
			[S2_STREAM_CONFIG_HEADER]: expectedHeader,
		});
		expect(
			(vi.mocked(SharedTransport.streamRead).mock.calls[0]?.[3] as any)
				?.headers,
		).toEqual({
			"s2-attempt": "1",
			"s2-encryption-key": KEY_B64,
			[S2_STREAM_CONFIG_HEADER]: expectedHeader,
		});
		expect(
			vi.mocked(createSessionTransport).mock.calls[0]?.[0]?.streamConfig,
		).toEqual(streamConfig);
		expect(makeAppendSession).toHaveBeenCalledWith(
			"events",
			{ maxInflightBatches: 2 },
			undefined,
		);
		expect(makeReadSession.mock.calls[0]?.[1]).toMatchObject({ seq_num: 7 });

		// Sibling handle stays unconfigured and omits both headers.
		await baseStream.checkTail();
		await baseStream.append(
			AppendInput.create([AppendRecord.string({ body: "b" })]),
		);
		await baseStream.read();
		expect(client.get.mock.calls[1]?.[0]?.headers).toEqual({
			"s2-attempt": "1",
		});
		expect(
			(vi.mocked(SharedTransport.streamAppend).mock.calls[1]?.[3] as any)
				?.headers,
		).toEqual({ "s2-attempt": "1" });
		expect(
			(vi.mocked(SharedTransport.streamRead).mock.calls[1]?.[3] as any)
				?.headers,
		).toEqual({ "s2-attempt": "1" });
	});

	it("preserves sibling settings across withStreamConfig and withEncryptionKey and snapshots mutations", async () => {
		vi.mocked(SharedTransport.streamRead).mockResolvedValue({ records: [] });
		const client = makeClient();
		const mutableConfig: StreamConfig = {
			retentionPolicy: { ageSecs: 3600 },
			deleteOnEmpty: { minAgeSecs: 300 },
			storageClass: "express",
		};
		const stream = makeStream(client)
			.withStreamConfig(mutableConfig)
			.withEncryptionKey(KEY_B64);

		// Mutate caller-owned objects after configuring the stream handle.
		(mutableConfig.retentionPolicy as { ageSecs: number }).ageSecs = 9999;
		mutableConfig.deleteOnEmpty!.minAgeSecs = 9999;
		mutableConfig.storageClass = "standard";

		await stream.checkTail();
		expect(client.get.mock.calls[0]?.[0]?.headers).toEqual({
			"s2-attempt": "1",
			[S2_STREAM_CONFIG_HEADER]: expectedHeader,
		});

		// Replacing streamConfig via withStreamConfig keeps encryptionKey and leaves parent untouched.
		const replaced = stream.withStreamConfig({
			retentionPolicy: { infinite: {} },
		});
		await replaced.read();
		expect(
			(vi.mocked(SharedTransport.streamRead).mock.calls[0]?.[3] as any)
				?.headers,
		).toEqual({
			"s2-attempt": "1",
			"s2-encryption-key": KEY_B64,
			[S2_STREAM_CONFIG_HEADER]: JSON.stringify({
				retention_policy: { infinite: {} },
			}),
		});
	});

	it("validates streamConfig eagerly at handle construction", () => {
		const basin = new S2Basin("demo-basin", {
			accessToken: Redacted.make("token"),
			baseUrl: "https://demo-basin.b.s2.dev/v1",
			includeBasinHeader: false,
		});

		// Zero whole seconds and open string enums are valid client-side.
		expect(
			streamConfigHeaderValue({
				retentionPolicy: { ageSecs: 0 },
				deleteOnEmpty: { minAgeSecs: 0 },
				storageClass: "future-tier",
				timestamping: { mode: "future-mode" },
			}),
		).toBe(
			JSON.stringify({
				retention_policy: { age: 0 },
				delete_on_empty: { min_age_secs: 0 },
				storage_class: "future-tier",
				timestamping: { mode: "future-mode" },
			}),
		);

		const invalidConfigs: unknown[] = [
			{ retentionPolicy: { ageSecs: -1 } },
			{ retentionPolicy: { ageSecs: 1.5 } },
			{ retentionPolicy: { ageSecs: 0.5 } },
			{ retentionPolicy: { ageSecs: Number.NaN } },
			{ retentionPolicy: { ageSecs: Number.POSITIVE_INFINITY } },
			{ retentionPolicy: { ageSecs: Number.MAX_SAFE_INTEGER + 1 } },
			{ deleteOnEmpty: { minAgeSecs: -1 } },
			{ deleteOnEmpty: { minAgeSecs: 1.5 } },
			{ deleteOnEmpty: { minAgeSecs: 0.5 } },
			{ deleteOnEmpty: { minAgeSecs: Number.NaN } },
			{ deleteOnEmpty: { minAgeSecs: Number.POSITIVE_INFINITY } },
			{ deleteOnEmpty: { minAgeSecs: Number.MAX_SAFE_INTEGER + 1 } },
			{ retentionPolicy: {} },
			{ retentionPolicy: { unknown: {} } },
			{ retentionPolicy: { ageSecs: 60, infinite: {} } },
			"not-an-object",
		];

		const stream = makeStream();
		for (const bad of invalidConfigs) {
			const cfg = bad as StreamConfig;
			expect(() => basin.stream("events", { streamConfig: cfg })).toThrowError(
				ValidationError,
			);
			expect(() => stream.withStreamConfig(cfg)).toThrowError(ValidationError);
		}
	});

	it("accepts cross-realm plain StreamConfig objects and rejects non-plain cross-realm objects", () => {
		const crossRealmConfig = vm.runInNewContext(`({
			retentionPolicy: { ageSecs: 3600 },
			deleteOnEmpty: { minAgeSecs: 300 },
			storageClass: "express",
			timestamping: { mode: "client-require", uncapped: true },
		})`) as StreamConfig;

		expect(streamConfigHeaderValue(crossRealmConfig)).toBe(
			JSON.stringify({
				retention_policy: { age: 3600 },
				delete_on_empty: { min_age_secs: 300 },
				storage_class: "express",
				timestamping: { mode: "client-require", uncapped: true },
			}),
		);

		const crossRealmInfinite = vm.runInNewContext(`({
			retentionPolicy: { infinite: {} },
		})`) as StreamConfig;
		expect(streamConfigHeaderValue(crossRealmInfinite)).toBe(
			JSON.stringify({ retention_policy: { infinite: {} } }),
		);

		const crossRealmDate = vm.runInNewContext("new Date()") as StreamConfig;
		const crossRealmArray = vm.runInNewContext("[]") as StreamConfig;
		expect(() => streamConfigHeaderValue(crossRealmDate)).toThrowError(
			ValidationError,
		);
		expect(() => streamConfigHeaderValue(crossRealmArray)).toThrowError(
			ValidationError,
		);
	});
});
