import { afterEach, expect, it, vi } from "vitest";
import * as Proto from "../generated/proto/s2.js";
import { ClientClosedError, S2 } from "../index.js";
import { waitFor, withinDeadline } from "./helpers.js";

afterEach(() => {
	vi.unstubAllGlobals();
});

function client() {
	return new S2({
		accessToken: "test",
		retry: { minBaseDelayMillis: 0, maxBaseDelayMillis: 0, maxAttempts: 2 },
	});
}

it("retries the original body, headers and timestamp even if a Buffer is reused", async () => {
	const bytes = Buffer.from([5, 6, 7]);
	let timestamp = 123;
	class RecordInput {
		get body() {
			return bytes.subarray(1);
		}
		headers = [[bytes.subarray(0, 1), bytes]] as const;
		get timestamp() {
			return timestamp;
		}
		meteredBytes = 1;
	}
	const sent: Proto.AppendInput[] = [];
	vi.stubGlobal("fetch", async (request: Request) => {
		sent.push(
			Proto.AppendInput.fromBinary(new Uint8Array(await request.arrayBuffer())),
		);
		bytes.fill(0);
		timestamp = 999;
		return Response.json(
			{ code: "rate_limited", message: "slow down" },
			{ status: 429 },
		);
	});
	const sdk = client();
	const stream = sdk.basin("test-basin").stream("events");
	await expect(
		stream.append({ records: [new RecordInput()], meteredBytes: 1 }),
	).rejects.toMatchObject({ status: 429 });
	expect(sent).toHaveLength(2);
	expect(sent[1]).toEqual(sent[0]);
	expect(sent[1]?.records[0]).toMatchObject({
		timestamp: 123n,
		body: new Uint8Array([6, 7]),
		headers: [{ name: new Uint8Array([5]), value: new Uint8Array([5, 6, 7]) }],
	});
});

it("keeps nested management settings and a lazy list's original filters", async () => {
	const sdk = client();
	const filters = { prefix: "before" };
	const list = sdk.accessTokens.listAll(filters);
	filters.prefix = "after";
	class Config {
		timestamping = {
			uncapped: true,
			toJSON() {
				return { mode: "arrival", uncapped: this.uncapped };
			},
		};
		get retentionPolicy() {
			return { infinite: {} };
		}
		get deleteOnEmpty() {
			return { minAgeSecs: 30 };
		}
	}
	const config = new Config();
	const bodies: string[] = [];
	const requests: Request[] = [];
	vi.stubGlobal("fetch", async (request: Request) => {
		requests.push(request);
		if (request.method === "GET")
			return Response.json({ access_tokens: [], has_more: false });
		bodies.push(await request.text());
		config.timestamping.uncapped = false;
		return Response.json(
			{ code: "rate_limited", message: "slow down" },
			{ status: 429 },
		);
	});
	let reads = 0;
	const input = {
		get stream() {
			return ++reads === 1 ? "events" : "other";
		},
		config,
	};
	await expect(
		sdk.basin("test-basin").streams.create(input),
	).rejects.toMatchObject({ status: 429 });
	expect(bodies).toHaveLength(2);
	expect(JSON.parse(bodies[0]!)).toMatchObject({
		stream: "events",
		config: {
			retention_policy: { infinite: {} },
			delete_on_empty: { min_age_secs: 30 },
			timestamping: { mode: "arrival", uncapped: true },
		},
	});
	expect(bodies[1]).toEqual(bodies[0]);
	await list[Symbol.asyncIterator]().next();
	expect(new URL(requests[2]!.url).searchParams.get("prefix")).toBe("before");
});

it("closes active calls even if fetch ignores cancellation and rejects new requests locally", async () => {
	const sdk = client();
	const stream = sdk.basin("test-basin").stream("events");
	const list = sdk.basins.listAll();
	const requests: Request[] = [];
	vi.stubGlobal("fetch", (request: Request) => {
		requests.push(request);
		return new Promise(() => {});
	});
	const pending = Promise.allSettled([
		sdk.locations.list(),
		stream.checkTail(),
	]);
	await waitFor(() => requests.length === 2);
	sdk.close();
	for (const result of await withinDeadline(pending)) {
		expect(result).toMatchObject({
			status: "rejected",
			reason: { name: "AbortedError" },
		});
	}
	expect(requests.every((r) => r.signal.aborted)).toBe(true);
	await expect(list[Symbol.asyncIterator]().next()).rejects.toMatchObject({
		name: "ClientClosedError",
	});
	await expect(stream.checkTail()).rejects.toMatchObject({
		name: "ClientClosedError",
	});
	expect(requests).toHaveLength(2);
});

it("closes active calls and rejects later requests when disposed via Symbol.dispose", async () => {
	const sdk = client();
	const disposable: Disposable = sdk;
	const stream = sdk.basin("test-basin").stream("events");
	const requests: Request[] = [];
	vi.stubGlobal("fetch", (request: Request) => {
		requests.push(request);
		return new Promise(() => {});
	});
	const pending = stream.checkTail();
	await waitFor(() => requests.length === 1);
	disposable[Symbol.dispose]();
	disposable[Symbol.dispose]();
	await expect(withinDeadline(pending)).rejects.toMatchObject({
		name: "AbortedError",
	});
	expect(requests[0]?.signal.aborted).toBe(true);
	await expect(stream.checkTail()).rejects.toMatchObject({
		name: "ClientClosedError",
	});
	expect(requests).toHaveLength(1);
});

// NEW-72
it("keeps existing siblings usable but cannot derive a new handle after close", async () => {
	const sdk = client();
	const stream = sdk.basin("test-basin").stream("events");
	const sibling = stream.withStreamConfig({});
	vi.stubGlobal("fetch", async () =>
		Response.json({ tail: { seq_num: 1, timestamp: 1 } }),
	);
	try {
		await stream.close();
		expect(() => stream.withStreamConfig({})).toThrow(ClientClosedError);
		expect(() => stream.withEncryptionKey("YQ==")).toThrow(ClientClosedError);
		await expect(sibling.checkTail()).resolves.toMatchObject({
			tail: { seqNum: 1 },
		});
	} finally {
		sdk.close();
	}
});

// NEW-86
// spec: r1 E7
it("reports producer context for batcher, session and capacity errors", async () => {
	const sdk = client();
	const stream = sdk.basin("test-basin").stream("events");
	try {
		for (const options of [
			{ lingerMillis: -1 },
			{ maxUnackedBytes: 0 },
			{ maxUnackedBytes: 1024 * 1024 },
		]) {
			await expect(stream.producer(options)).rejects.toMatchObject({
				name: "ValidationError",
				message: expect.stringContaining(
					"producer (basin=test-basin, stream=events)",
				),
			});
		}
	} finally {
		sdk.close();
	}
});
