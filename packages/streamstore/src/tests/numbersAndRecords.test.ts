import { afterAll, afterEach, expect, it, vi } from "vitest";
import numbers from "../../../../s2-specs/sdk/vectors/numbers.json" with {
	type: "json",
};
import records from "../../../../s2-specs/sdk/vectors/records.json" with {
	type: "json",
};
import {
	AppendInput,
	AppendRecord,
	BatchAccumulator,
	Batcher,
	type BatcherOptions,
	batchRecords,
	isCommandRecord,
	MAX_FENCING_TOKEN_BYTES,
	MIN_RECORD_BYTES,
	meteredBytes,
	type ReadInput,
	S2,
	type S2ClientOptions,
	type StreamConfig,
	ValidationError,
} from "../index.js";

const sdk = new S2({ accessToken: "test" });
const basin = sdk.basin("test-basin");
const stream = basin.stream("events", { forceTransport: "fetch" });
const empty = AppendRecord.string({ body: "" });

afterAll(() => sdk.close());
afterEach(() => vi.unstubAllGlobals());

function isValid(expected: unknown) {
	if (expected === "valid") return true;
	expect(expected).toBe("ValidationError");
	return false;
}

function check(valid: boolean, run: () => unknown) {
	if (valid) run();
	else expect(run).toThrow(ValidationError);
}

async function checkOpen(valid: boolean, opening: Promise<AsyncDisposable>) {
	if (!valid) {
		await expect(opening).rejects.toBeInstanceOf(ValidationError);
		return;
	}
	const session = await opening;
	await session[Symbol.asyncDispose]();
}

async function checkBatching(valid: boolean, options: BatcherOptions) {
	check(valid, () => new Batcher(options));
	await checkOpen(valid, stream.producer(options));
	if (options.lingerDurationMillis === undefined) {
		check(valid, () => new BatchAccumulator(options));
		check(valid, () => batchRecords([], options));
	}
}

// spec: r1 A2d, A2e, C2, D5, R2
for (const c of numbers.cases) {
	const raw = c.value ?? c.millis;
	it(`${c.rule} ${c.field} = ${raw}`, async () => {
		const n = Number(raw);
		const valid =
			c.expect === "valid_if_representable"
				? Number.isSafeInteger(n)
				: isValid(c.expect);
		const client = (options: Omit<S2ClientOptions, "accessToken">) =>
			check(valid, () => new S2({ accessToken: "test", ...options }).close());
		const config = async (
			streamConfig: StreamConfig,
			wire: Record<string, unknown>,
		) => {
			check(valid, () => basin.stream("events", { streamConfig }));
			check(valid, () => stream.withStreamConfig(streamConfig));
			const fetch = vi.fn(async (_request: Request) =>
				Response.json({
					name: "events",
					state: "active",
					created_at: "2026-01-01T00:00:00Z",
				}),
			);
			vi.stubGlobal("fetch", fetch);
			const calls: [() => Promise<unknown>, Record<string, unknown>][] = [
				[
					() =>
						basin.streams.create({ stream: "events", config: streamConfig }),
					{ config: wire },
				],
				[
					() =>
						basin.streams.ensure({ stream: "events", config: streamConfig }),
					wire,
				],
				[
					() =>
						basin.streams.reconfigure({ stream: "events", ...streamConfig }),
					wire,
				],
				[
					() =>
						sdk.basins.create({
							basin: "test-basin",
							config: { defaultStreamConfig: streamConfig },
						}),
					{ config: { default_stream_config: wire } },
				],
				[
					() =>
						sdk.basins.ensure({
							basin: "test-basin",
							config: { defaultStreamConfig: streamConfig },
						}),
					{ config: { default_stream_config: wire } },
				],
				[
					() =>
						sdk.basins.reconfigure({
							basin: "test-basin",
							defaultStreamConfig: streamConfig,
						}),
					{ default_stream_config: wire },
				],
			];
			for (const [i, [call, expectedBody]] of calls.entries()) {
				if (!valid) {
					await expect(call()).rejects.toBeInstanceOf(ValidationError);
					expect(fetch).not.toHaveBeenCalled();
					continue;
				}
				await call();
				expect(await fetch.mock.calls[i]![0].json()).toMatchObject(
					expectedBody,
				);
			}
			if (valid) expect(fetch).toHaveBeenCalledTimes(calls.length);
		};
		const read = async (input: ReadInput) => {
			const fetch = vi.fn(async (_request: Request) =>
				Response.json({ records: [] }),
			);
			vi.stubGlobal("fetch", fetch);
			const result = stream.read(input);
			if (!valid) {
				await expect(result).rejects.toBeInstanceOf(ValidationError);
				expect(fetch).not.toHaveBeenCalled();
				return;
			}
			await result;
			const query = new URL(fetch.mock.calls[0]![0].url).searchParams;
			const key = c.field.slice(c.field.lastIndexOf(".") + 1);
			expect(query.get(key)).toBe(
				c.millis === undefined ? raw : String(n / 1000),
			);
		};
		const sessions = async (limits: { count?: number; bytes?: number }) => {
			const input = { stop: { limits } };
			await checkOpen(valid, stream.readSession(input));
			await checkOpen(valid, stream.readBatchSession(input));
		};

		const fields: Record<string, () => void | Promise<void>> = {
			"client.max_attempts": () => client({ retry: { maxAttempts: n } }),
			"client.min_base_delay": () =>
				client({ retry: { minBaseDelayMillis: n } }),
			"client.max_base_delay": () =>
				client({ retry: { minBaseDelayMillis: 0, maxBaseDelayMillis: n } }),
			"client.connection_timeout": () => client({ connectionTimeoutMillis: n }),
			"client.request_timeout": () => client({ requestTimeoutMillis: n }),
			"record.timestamp": () => {
				check(valid, () => AppendRecord.string({ body: "", timestamp: n }));
				check(valid, () =>
					AppendRecord.bytes({ body: new Uint8Array(), timestamp: n }),
				);
			},
			"append.match_seq_num": () =>
				check(valid, () => AppendInput.create([empty], { matchSeqNum: n })),
			"trim.seq_num": () => check(valid, () => AppendRecord.trim(n)),
			"read.start.seq_num": () => read({ start: { from: { seqNum: n } } }),
			"read.start.timestamp": () => read({ start: { from: { timestamp: n } } }),
			"read.start.tail_offset": () =>
				read({ start: { from: { tailOffset: n } } }),
			"read.stop.count": () => read({ stop: { limits: { count: n } } }),
			"read.stop.bytes": () => read({ stop: { limits: { bytes: n } } }),
			"read.stop.until": () => read({ stop: { untilTimestamp: n } }),
			"read.stop.wait": () => read({ stop: { waitSecs: n / 1000 } }),
			"read_session.stop.count": () => sessions({ count: n }),
			"read_session.stop.bytes": () => sessions({ bytes: n }),
			"stream_config.retention_age": () =>
				config(
					{ retentionPolicy: { ageSecs: n / 1000 } },
					{ retention_policy: { age: n / 1000 } },
				),
			"stream_config.delete_on_empty.min_age": () =>
				config(
					{ deleteOnEmpty: { minAgeSecs: n / 1000 } },
					{ delete_on_empty: { min_age_secs: n / 1000 } },
				),
			"session.max_unacked_bytes": () =>
				checkOpen(valid, stream.appendSession({ maxUnackedBytes: n })),
			"producer.max_unacked_bytes": () =>
				checkOpen(valid, stream.producer({ maxUnackedBytes: n })),
			"batching.linger": () =>
				checkBatching(valid, { lingerDurationMillis: n }),
			"batching.max_batch_records": () =>
				checkBatching(valid, { maxBatchRecords: n }),
			"batching.max_batch_bytes": () =>
				checkBatching(valid, { maxBatchBytes: n }),
			"batching.match_seq_num": () => checkBatching(valid, { matchSeqNum: n }),
		};
		const run = fields[c.field];
		if (!run) expect.fail(`Unknown numeric field ${c.field}`);
		await run();
	});
}

const bytes = (hex: string) => Buffer.from(hex, "hex");
const headers = (pairs: string[][]) =>
	pairs.map(([name, value]) => [bytes(name!), bytes(value!)] as const);
const hex = (value: string | Uint8Array) => Buffer.from(value).toString("hex");

function recordExpectation(c: (typeof records.cases)[number]) {
	const expected = c.expect;
	if (typeof expected !== "object" || expected.if_representable === undefined)
		return expected;

	// A safe batch start can still put the end outside the safe range.
	const value = c.batch
		? BigInt(c.batch.match_seq_num!) + BigInt(c.batch.count)
		: BigInt(c.trim!.seq_num);
	return value <= BigInt(Number.MAX_SAFE_INTEGER)
		? expected.if_representable
		: expected.otherwise;
}

// spec: r1 A2a, A2b, A2c, A2e, D2, D3
it.each(records.cases)("$rule $name", async (c) => {
	const expected = recordExpectation(c);
	if (c.is_command_record) {
		const pairs = headers(c.is_command_record.headers);
		expect(isCommandRecord({ headers: pairs })).toBe(expected);
		expect(
			isCommandRecord({
				headers: pairs.map(([k, v]) => [k.toString(), v.toString()] as const),
			}),
		).toBe(expected);
	} else if (c.record?.body_hex !== undefined) {
		const record = AppendRecord.bytes({
			body: bytes(c.record.body_hex),
			headers: headers(c.record.headers),
		});
		const batch = AppendInput.create([record, empty]);
		expect({ metered_bytes: meteredBytes(record) }).toEqual(expected);
		expect(meteredBytes(batch)).toBe(meteredBytes(record) + MIN_RECORD_BYTES);
		expect(batch.meteredBytes).toBe(meteredBytes(batch));
	} else if (c.record) {
		const record = AppendRecord.bytes({
			body: new Uint8Array(c.record.body_len),
		});
		const valid = isValid(expected);
		check(valid, () => AppendInput.create([record]));
		check(valid, () =>
			expect(new BatchAccumulator().tryPush(record)).toBe(true),
		);
		check(valid, () => expect([...batchRecords([record])]).toHaveLength(1));
	} else if (c.batch) {
		const { count, body_len, match_seq_num } = c.batch;
		const record = AppendRecord.bytes({ body: new Uint8Array(body_len) });
		const batch = Array.from({ length: count }, () => record);
		const matchSeqNum =
			match_seq_num === undefined ? undefined : Number(match_seq_num);
		check(isValid(expected), () => AppendInput.create(batch, { matchSeqNum }));
	} else if (c.fencing_token !== undefined) {
		const fencingToken = c.fencing_token;
		const valid = isValid(expected);
		expect(Buffer.byteLength(fencingToken) <= MAX_FENCING_TOKEN_BYTES).toBe(
			valid,
		);
		check(valid, () => {
			expect(isCommandRecord(AppendRecord.fence(fencingToken))).toBe(true);
		});
		check(valid, () => {
			const batch = AppendInput.create([empty], { fencingToken });
			expect(batch.fencingToken).toBe(fencingToken);
		});
		await checkBatching(valid, { fencingToken });
	} else if (c.fence || c.trim) {
		const raw = c.fence?.timestamp ?? c.trim?.timestamp;
		const timestamp = raw === undefined ? undefined : Number(raw);
		const command = () =>
			c.fence
				? AppendRecord.fence(c.fence.token, timestamp)
				: AppendRecord.trim(Number(c.trim!.seq_num), timestamp);
		if (expected === "ValidationError") {
			expect(command).toThrow(ValidationError);
			return;
		}
		const record = command();
		expect(isCommandRecord(record)).toBe(true);
		expect({
			body_hex: hex(record.body),
			headers: record.headers?.map(([k, v]) => [hex(k), hex(v)]),
			timestamp: record.timestamp?.toString(),
		}).toEqual(expected);
	} else expect.fail("Unknown record case");
});
