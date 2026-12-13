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
import { S2Error } from "../error.js";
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
	start: { seqNum: 0, timestamp: new Date(0) },
	end: { seqNum: 0, timestamp: new Date(0) },
	tail: { seqNum: 0, timestamp: new Date(0) },
};

describe("s2-stream-config header", () => {
	beforeEach(() => {
		vi.resetAllMocks();
	});

	it("encodes the config in API wire format", () => {
		expect(JSON.parse(streamConfigHeaderValue(streamConfig))).toEqual(
			JSON.parse(expectedHeader),
		);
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

	it("is sent on unary append and read alongside the encryption header", async () => {
		vi.mocked(SharedTransport.streamAppend).mockResolvedValue(ack);
		vi.mocked(SharedTransport.streamRead).mockResolvedValue({ records: [] });

		const stream = makeStream().withEncryptionKey(KEY_B64);
		await stream.append(
			AppendInput.create([AppendRecord.string({ body: "a" })], {
				streamConfig,
			}),
		);
		await stream.read({ streamConfig });

		const appendOptions = vi.mocked(SharedTransport.streamAppend).mock
			.calls[0]?.[3] as any;
		expect(appendOptions?.headers).toEqual({
			"s2-encryption-key": KEY_B64,
			[S2_STREAM_CONFIG_HEADER]: expectedHeader,
		});

		const [, , readArgs, readOptions] = vi.mocked(SharedTransport.streamRead)
			.mock.calls[0] as any[];
		expect(readOptions?.headers).toEqual({
			"s2-encryption-key": KEY_B64,
			[S2_STREAM_CONFIG_HEADER]: expectedHeader,
		});
		expect(readArgs).not.toHaveProperty("stream_config");
	});

	it("is omitted when no config is given", async () => {
		vi.mocked(SharedTransport.streamAppend).mockResolvedValue(ack);
		vi.mocked(SharedTransport.streamRead).mockResolvedValue({ records: [] });

		const stream = makeStream();
		await stream.append(
			AppendInput.create([AppendRecord.string({ body: "a" })]),
		);
		await stream.read();

		expect(
			(vi.mocked(SharedTransport.streamAppend).mock.calls[0]?.[3] as any)
				?.headers,
		).toBeUndefined();
		expect(
			(vi.mocked(SharedTransport.streamRead).mock.calls[0]?.[3] as any)
				?.headers,
		).toBeUndefined();
	});

	it("reaches the session transport for append and read sessions", async () => {
		const makeAppendSession = vi.fn().mockResolvedValue({});
		const makeReadSession = vi.fn().mockResolvedValue({});
		vi.mocked(createSessionTransport).mockResolvedValue({
			makeAppendSession,
			makeReadSession,
			close: vi.fn(),
		} as any);

		const stream = makeStream();
		await stream.appendSession({ maxInflightBatches: 2, streamConfig });
		await stream.readSession({
			start: { from: { seqNum: 7 } },
			streamConfig,
		});

		expect(makeAppendSession).toHaveBeenCalledWith(
			"events",
			{ maxInflightBatches: 2, streamConfig },
			undefined,
		);
		expect(makeReadSession.mock.calls[0]?.[1]).toMatchObject({
			seq_num: 7,
			stream_config: streamConfig,
		});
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
		const stream = makeStream(client)
			.withEncryptionKey(KEY_B64)
			.withStreamConfig(streamConfig);

		await stream.checkTail();
		await stream.append(
			AppendInput.create([AppendRecord.string({ body: "a" })]),
		);
		await stream.read();
		await stream.appendSession();
		await stream.readSession();

		const checkTailCall = client.get.mock.calls[0]?.[0];
		expect(checkTailCall?.headers).toEqual({
			[S2_STREAM_CONFIG_HEADER]: expectedHeader,
		});
		expect(checkTailCall?.headers).not.toHaveProperty("s2-encryption-key");

		expect(
			(vi.mocked(SharedTransport.streamAppend).mock.calls[0]?.[3] as any)
				?.headers,
		).toEqual({
			"s2-encryption-key": KEY_B64,
			[S2_STREAM_CONFIG_HEADER]: expectedHeader,
		});
		expect(
			(vi.mocked(SharedTransport.streamRead).mock.calls[0]?.[3] as any)
				?.headers,
		).toEqual({
			"s2-encryption-key": KEY_B64,
			[S2_STREAM_CONFIG_HEADER]: expectedHeader,
		});
		expect(makeAppendSession).toHaveBeenCalledWith(
			"events",
			{ streamConfig },
			undefined,
		);
		expect(makeReadSession.mock.calls[0]?.[1]).toMatchObject({
			stream_config: streamConfig,
		});
	});

	it("omits s2-stream-config on checkTail when unset and lets per-call options override handle config", async () => {
		const client = makeClient();
		const baseStream = makeStream(client).withEncryptionKey(KEY_B64);

		await baseStream.checkTail();
		expect(client.get.mock.calls[0]?.[0]?.headers).toBeUndefined();

		const override: StreamConfig = { retentionPolicy: { ageSecs: 60 } };
		const configuredStream = baseStream.withStreamConfig(streamConfig);
		await configuredStream.checkTail({ streamConfig: override });

		const overrideCall = client.get.mock.calls[1]?.[0];
		expect(overrideCall?.headers).toEqual({
			[S2_STREAM_CONFIG_HEADER]: JSON.stringify({
				retention_policy: { age: 60 },
			}),
		});
		expect(overrideCall).not.toHaveProperty("streamConfig");
	});

	it("preserves streamConfig across withEncryptionKey and snapshots mutations (C10)", async () => {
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
			[S2_STREAM_CONFIG_HEADER]: expectedHeader,
		});
	});

	it("validates streamConfig eagerly at handle construction and per-call options (C2, C4, D5, F2)", async () => {
		const basin = new S2Basin("demo-basin", {
			accessToken: Redacted.make("token"),
			baseUrl: "https://demo-basin.b.s2.dev/v1",
			includeBasinHeader: false,
		});

		// Zero whole seconds and open string enums are valid (D5, F2).
		expect(
			streamConfigHeaderValue({
				retentionPolicy: { ageSecs: 0 },
				deleteOnEmpty: { minAgeSecs: 0 },
				storageClass: "future-tier",
				timestamping: { mode: "future-mode" as any },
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

		const client = makeClient();
		const stream = makeStream(client);

		for (const bad of invalidConfigs) {
			const cfg = bad as StreamConfig;
			expect(() => basin.stream("events", { streamConfig: cfg })).toThrowError(
				S2Error,
			);
			expect(() => stream.withStreamConfig(cfg)).toThrowError(S2Error);
			await expect(
				stream.checkTail({ streamConfig: cfg }),
			).rejects.toMatchObject({ origin: "sdk", status: 0 });
		}
		// No HTTP request should have been sent for any invalid config.
		expect(client.get).not.toHaveBeenCalled();
	});

	it("snapshots sessionOptions and readInput when streamConfig starts unset", async () => {
		const makeAppendSession = vi.fn().mockResolvedValue({});
		const makeReadSession = vi.fn().mockResolvedValue({});
		vi.mocked(createSessionTransport).mockResolvedValue({
			makeAppendSession,
			makeReadSession,
			close: vi.fn(),
		} as any);

		const stream = makeStream();
		const sessionOptions: {
			maxInflightBatches: number;
			streamConfig?: StreamConfig;
		} = { maxInflightBatches: 2 };
		const readInput: {
			start: { from: { seqNum: number } };
			streamConfig?: StreamConfig;
		} = { start: { from: { seqNum: 0 } } };

		const appendPromise = stream.appendSession(sessionOptions);
		const readPromise = stream.readSession(readInput);

		// Mutate caller-owned options immediately after calling while getTransport() is in flight.
		sessionOptions.streamConfig = streamConfig;
		readInput.streamConfig = streamConfig;

		await appendPromise;
		await readPromise;

		expect(makeAppendSession).toHaveBeenCalledWith(
			"events",
			{ maxInflightBatches: 2, streamConfig: undefined },
			undefined,
		);
		expect(makeReadSession.mock.calls[0]?.[1]?.stream_config).toBeUndefined();
	});

	it("accepts cross-realm plain StreamConfig objects and still rejects non-plain cross-realm objects", () => {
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
		expect(() => streamConfigHeaderValue(crossRealmDate)).toThrowError(S2Error);
		expect(() => streamConfigHeaderValue(crossRealmArray)).toThrowError(
			S2Error,
		);
	});
});
