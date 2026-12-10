import { afterEach, describe, expect, it, vi } from "vitest";
import { BatchTransform } from "../../batch-transform.js";
import { ValidationError } from "../../error.js";
import { AppendInput, AppendRecord, S2 } from "../../index.js";
import { caseTitle, loadVectors } from "./vectors.js";

type NumbersCase = {
	rule: string;
	field: string;
	value?: string;
	millis?: string;
	expect: "valid" | "ValidationError" | "valid_if_representable";
};

const record = AppendRecord.string({ body: "x" });

function client(options: object = {}): S2 {
	return new S2({ accessToken: "token", ...options });
}

const stream = () => client().basin("test-basin").stream("s");

/** How each vector field is passed to the SDK. Seconds fields take `millis / 1000`. */
const FIELDS: Record<string, (n: number) => unknown> = {
	"record.timestamp": (n) => AppendRecord.string({ body: "x", timestamp: n }),
	"append.match_seq_num": (n) =>
		stream().append(AppendInput.create([record], { matchSeqNum: n })),
	"batching.match_seq_num": (n) => new BatchTransform({ matchSeqNum: n }),
	"batching.linger": (n) => new BatchTransform({ lingerDurationMillis: n }),
	"batching.max_batch_records": (n) =>
		new BatchTransform({ maxBatchRecords: n }),
	"batching.max_batch_bytes": (n) => new BatchTransform({ maxBatchBytes: n }),
	"trim.seq_num": (n) => AppendRecord.trim(n),
	"read.start.seq_num": (n) =>
		stream().read({ start: { from: { seqNum: n } } }),
	"read.start.timestamp": (n) =>
		stream().read({ start: { from: { timestamp: n } } }),
	"read.start.tail_offset": (n) =>
		stream().read({ start: { from: { tailOffset: n } } }),
	"read.stop.count": (n) => stream().read({ stop: { limits: { count: n } } }),
	"read.stop.bytes": (n) => stream().read({ stop: { limits: { bytes: n } } }),
	"read.stop.until": (n) => stream().read({ stop: { untilTimestamp: n } }),
	"read.stop.wait": (n) => stream().read({ stop: { waitSecs: n / 1000 } }),
	"read_session.stop.count": (n) =>
		stream().readSession({ stop: { limits: { count: n } } }),
	"read_session.stop.bytes": (n) =>
		stream().readSession({ stop: { limits: { bytes: n } } }),
	"stream_config.retention_age": (n) =>
		client()
			.basin("test-basin")
			.streams.create({
				stream: "s",
				config: { retentionPolicy: { ageSecs: n / 1000 } },
			}),
	"stream_config.delete_on_empty.min_age": (n) =>
		client()
			.basin("test-basin")
			.streams.create({
				stream: "s",
				config: { deleteOnEmpty: { minAgeSecs: n / 1000 } },
			}),
	"client.connection_timeout": (n) => client({ connectionTimeoutMillis: n }),
	"client.request_timeout": (n) => client({ requestTimeoutMillis: n }),
	"client.max_attempts": (n) => client({ retry: { maxAttempts: n } }),
	"client.min_base_delay": (n) =>
		client({ retry: { minBaseDelayMillis: n, maxBaseDelayMillis: 1000 } }),
	"client.max_base_delay": (n) =>
		client({ retry: { minBaseDelayMillis: 0, maxBaseDelayMillis: n } }),
	"session.max_unacked_bytes": (n) =>
		stream().appendSession({ maxInflightBytes: n }),
};

// The producer does not own its session yet, so it has no capacity option.
const NOT_YET = new Set(["producer.max_unacked_bytes"]);

// spec: r1 A2d, A2e, C2, D5, R2
describe("numbers.json vectors", () => {
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	const cases = loadVectors<NumbersCase>("numbers.json");

	it("maps every field", () => {
		const unmapped = new Set(
			cases.map((c) => c.field).filter((f) => !(f in FIELDS)),
		);
		expect(unmapped).toEqual(NOT_YET);
	});

	it.each(
		cases
			.map((c, i) => [`${caseTitle(c, i)} ${c.field}`, c] as const)
			.filter(([, c]) => c.field in FIELDS),
	)("%s", async (_, c) => {
		let requests = 0;
		vi.stubGlobal("fetch", async () => {
			requests++;
			// Accepted input reaches the wire; what comes back does not matter.
			return Response.json({ code: "stop", message: "stop" }, { status: 400 });
		});
		const text = (c.value ?? c.millis)!;
		const n = Number(text);
		// A number holds integers exactly only up to 2^53 - 1.
		const exact =
			!/^\d+$/.test(text) || BigInt(text) <= BigInt(Number.MAX_SAFE_INTEGER);
		const valid =
			c.expect === "valid" || (c.expect === "valid_if_representable" && exact);

		let error: unknown;
		let result: unknown;
		try {
			result = await FIELDS[c.field]!(n);
		} catch (e) {
			error = e;
		}
		if (valid) {
			expect(error).not.toBeInstanceOf(ValidationError);
		} else {
			expect(error).toBeInstanceOf(ValidationError);
			expect(requests).toBe(0);
		}
		await (result as { close?: () => Promise<void> } | undefined)
			?.close?.()
			.catch(() => {});
	});
});
