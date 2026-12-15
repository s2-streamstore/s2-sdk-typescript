import { describe, expect, it } from "vitest";
import {
	RangeNotSatisfiableError,
	S2Error,
	SeqNumMismatchError,
} from "../error.js";
import * as Proto from "../generated/proto/s2.js";
import * as Redacted from "../lib/redacted.js";
import { FetchTransport } from "../lib/stream/transport/fetch/index.js";
import { frameMessage } from "../lib/stream/transport/s2s/framing.js";
import { S2STransport } from "../lib/stream/transport/s2s/index.js";
import { AppendInput, AppendRecord } from "../types.js";
import {
	cleanupAfterEach,
	s2sAckFrame,
	serveHttp1,
	serveHttp2,
	sleep,
	withinDeadline,
} from "./helpers.js";

const cleanup = cleanupAfterEach();
const batch = (body: string) =>
	AppendInput.create([AppendRecord.string({ body })]);

const s2sReadBatch = (seqNum: number, body: string) =>
	Buffer.from(
		frameMessage({
			terminal: false,
			body: Proto.ReadBatch.toBinary({
				records: [
					{
						seqNum: BigInt(seqNum),
						timestamp: 1000n,
						headers: [],
						body: new TextEncoder().encode(body),
					},
				],
				tail: { seqNum: BigInt(seqNum + 1), timestamp: 1000n },
			}),
		}),
	);

function makeS2STransport(
	origin: string,
	appendRetryPolicy: "all" | "noSideEffects" = "all",
) {
	const transport = new S2STransport({
		baseUrl: `${origin}/v1`,
		accessToken: Redacted.make("token"),
		retry: {
			maxAttempts: 3,
			minBaseDelayMillis: 1,
			maxBaseDelayMillis: 5,
			requestTimeoutMillis: 10_000,
			appendRetryPolicy,
		},
	});
	cleanup(() => withinDeadline(transport.close()));
	return transport;
}

describe("empty-body and split HTTP error responses", () => {
	it.each([
		[401, false],
		[412, false],
		[429, true],
		[503, true],
	] as const)(
		"S2SAppendSession handles empty-body HTTP %d (retryable=%s)",
		async (status, retryable) => {
			let attempts = 0;
			const server = await serveHttp2((stream) => {
				attempts++;
				if (!retryable || attempts === 1) {
					stream.on("data", () =>
						stream.respond({ ":status": status }, { endStream: true }),
					);
					return;
				}
				stream.respond({ ":status": 200 });
				stream.on("data", () => stream.write(s2sAckFrame(0, 1)));
				stream.on("end", () => stream.end());
			});
			cleanup(server.close);

			const session = await makeS2STransport(
				server.origin,
				"all",
			).makeAppendSession("events");
			const res = await withinDeadline(
				(await session.submit(batch("a"))).ack(),
				2_000,
			).catch((e) => e);

			if (!retryable) {
				expect(res).toBeInstanceOf(S2Error);
				expect(res).toMatchObject({ status, origin: "server" });
				expect(res.message.length).toBeGreaterThan(0);
				expect(attempts).toBe(1);
				return;
			}
			expect(attempts).toBe(2);
			expect(res.end.seqNum).toBe(1);

			// Empty-body 429/503 carries no side-effect-free code; noSideEffects must not retry once sent.
			attempts = 0;
			const strictSession = await makeS2STransport(
				server.origin,
				"noSideEffects",
			).makeAppendSession("events");
			const strictErr = await withinDeadline(
				(await strictSession.submit(batch("a"))).ack(),
				2_000,
			).catch((e) => e);
			expect(strictErr).toBeInstanceOf(S2Error);
			expect(strictErr.status).toBe(status);
			expect(strictErr.hasNoSideEffects()).toBe(false);
			expect(attempts).toBe(1);
		},
	);

	it.each([
		[401, false],
		[416, false],
		[429, true],
		[503, true],
	] as const)(
		"S2SReadSession handles empty-body HTTP %d (retryable=%s)",
		async (status, retryable) => {
			let attempts = 0;
			const server = await serveHttp2((stream) => {
				attempts++;
				if (!retryable || attempts === 1) {
					stream.respond({ ":status": status }, { endStream: true });
					return;
				}
				stream.respond({ ":status": 200 });
				stream.end(s2sReadBatch(0, "ok"));
			});
			cleanup(server.close);

			const session = await makeS2STransport(server.origin).makeReadSession(
				"events",
				{ seq_num: 0, count: 1 },
			);
			const bodies: string[] = [];
			const err = await withinDeadline(
				(async () => {
					for await (const rec of session) bodies.push(rec.body);
				})(),
				2_000,
			).catch((e) => e);

			if (!retryable) {
				expect(err).toBeInstanceOf(S2Error);
				if (status === 416)
					expect(err).toBeInstanceOf(RangeNotSatisfiableError);
				expect(err).toMatchObject({ status, origin: "server" });
				expect(attempts).toBe(1);
			} else {
				expect(err).toBeUndefined();
				expect(attempts).toBe(2);
				expect(bodies).toEqual(["ok"]);
			}
		},
	);

	it("buffers multi-chunk HTTP error bodies until end on S2S read and append sessions", async () => {
		const gate = () => {
			let open!: () => void;
			return { promise: new Promise<void>((r) => (open = r)), open };
		};
		let mode: "412" | "429" | "416" = "412";
		let attempts = 0;
		let releaseSecond = gate();
		const server = await serveHttp2((stream) => {
			attempts++;
			const release = releaseSecond.promise;
			if (mode === "412") {
				stream.respond({ ":status": 412 });
				stream.write('{"seq_num_mis');
				void release.then(() => stream.end('match":7}'));
			} else if (mode === "429" && attempts === 1) {
				stream.respond({ ":status": 429 });
				stream.write('{"code":"rate_');
				void release.then(() => stream.end('limited","message":"slow down"}'));
			} else if (mode === "416") {
				stream.respond({ ":status": 416 });
				stream.write('{"code":"RANGE_NOT_SATISFIABLE",');
				void release.then(() =>
					stream.end('"tail":{"seq_num":9,"timestamp":1234}}'),
				);
			} else {
				stream.respond({ ":status": 200 });
				stream.on("data", () => stream.write(s2sAckFrame(0, 1)));
				stream.on("end", () => stream.end());
			}
		});
		cleanup(server.close);

		const transport = makeS2STransport(server.origin, "noSideEffects");
		const runSplit = async <T>(
			nextMode: typeof mode,
			start: () => Promise<T>,
		): Promise<T> => {
			mode = nextMode;
			attempts = 0;
			releaseSecond = gate();
			const firstChunk = gate();
			const t = transport as unknown as {
				openH2Stream: (h: unknown) => Promise<{ stream: NodeJS.EventEmitter }>;
			};
			const orig = t.openH2Stream.bind(transport);
			t.openH2Stream = async (h) => {
				t.openH2Stream = orig;
				const pooled = await orig(h);
				pooled.stream.once("data", () => firstChunk.open());
				return pooled;
			};
			let settled = false;
			const pending = start().finally(() => (settled = true));
			await withinDeadline(firstChunk.promise, 2_000);
			await sleep(20);
			expect(settled).toBe(false);
			expect(attempts).toBe(1);
			releaseSecond.open();
			return withinDeadline(pending, 2_000);
		};

		const err412 = await runSplit("412", async () =>
			(await (await transport.makeAppendSession("e")).submit(batch("a")))
				.ack()
				.catch((e) => e),
		);
		expect(err412).toBeInstanceOf(SeqNumMismatchError);
		expect(err412.expectedSeqNum).toBe(7);

		const ack429 = await runSplit("429", async () =>
			(await (await transport.makeAppendSession("e")).submit(batch("a"))).ack(),
		);
		expect(ack429.end.seqNum).toBe(1);
		expect(attempts).toBe(2);

		const err416 = await runSplit("416", async () => {
			const rs = await transport.makeReadSession("e", {
				seq_num: 99,
				count: 1,
			});
			return (async () => {
				for await (const _ of rs) {
				}
			})().catch((e) => e);
		});
		expect(err416).toBeInstanceOf(RangeNotSatisfiableError);
		expect(err416.tail).toEqual({ seqNum: 9, timestamp: new Date(1234) });
	});

	it("FetchTransport surfaces non-empty messages for empty-body errors with empty statusText", async () => {
		let status = 401;
		let requests = 0;
		const server = await serveHttp1((req, res) => {
			requests++;
			req.resume();
			req.on("end", () => {
				res.writeHead(status, "");
				res.end();
			});
		});
		cleanup(server.close);

		const transport = new FetchTransport({
			baseUrl: `${server.origin}/v1`,
			accessToken: Redacted.make("token"),
			retry: { maxAttempts: 2, minBaseDelayMillis: 1, maxBaseDelayMillis: 5 },
		});
		cleanup(() => withinDeadline(transport.close()));

		for (const [s, expectedRequests] of [
			[401, 1],
			[416, 1],
			[503, 2],
		] as const) {
			status = s;
			requests = 0;
			const err = await transport
				.makeReadSession("e", { seq_num: 0, count: 1 })
				.catch((e) => e);
			expect(err).toBeInstanceOf(S2Error);
			if (s === 416) expect(err).toBeInstanceOf(RangeNotSatisfiableError);
			expect(err.status).toBe(s);
			expect(err.message.length).toBeGreaterThan(0);
			expect(requests).toBe(expectedRequests);
		}

		status = 412;
		requests = 0;
		const appendErr = await withinDeadline(
			(await (await transport.makeAppendSession("e")).submit(batch("a"))).ack(),
			2_000,
		).catch((e) => e);
		expect(appendErr).toBeInstanceOf(S2Error);
		expect(appendErr.status).toBe(412);
		expect(appendErr.message.length).toBeGreaterThan(0);
		expect(requests).toBe(1);
	});
});
