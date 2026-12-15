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

const TEST_TIMEOUT_MS = 15_000;
const cleanup = cleanupAfterEach();

const batch = (body: string) =>
	AppendInput.create([AppendRecord.string({ body })]);

function s2sReadBatchFrame(seqNum: number, body: string): Buffer {
	return Buffer.from(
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
}

describe("empty-body HTTP error responses on S2S transport", () => {
	it(
		"surfaces empty-body non-retryable errors on S2SAppendSession without waiting for timeout",
		async () => {
			for (const status of [401, 403, 412]) {
				let attempts = 0;
				const server = await serveHttp2((stream) => {
					attempts++;
					stream.respond({ ":status": status }, { endStream: true });
				});
				cleanup(server.close);

				const transport = new S2STransport({
					baseUrl: `${server.origin}/v1`,
					accessToken: Redacted.make("token"),
					retry: {
						maxAttempts: 3,
						minBaseDelayMillis: 1,
						maxBaseDelayMillis: 5,
						requestTimeoutMillis: 10_000,
					},
				});
				cleanup(() => withinDeadline(transport.close()));

				const session = await transport.makeAppendSession("events");
				const ticket = await session.submit(batch("a"));
				const err = await withinDeadline(ticket.ack(), 2_000).catch((e) => e);

				expect(err).toBeInstanceOf(S2Error);
				expect(err.status).toBe(status);
				expect(err.origin).toBe("server");
				expect(err.message.length).toBeGreaterThan(0);
				expect(attempts).toBe(1);
			}
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"retries empty-body 429 and 503 on S2SAppendSession under 'all' and respects 'noSideEffects'",
		async () => {
			for (const status of [429, 503]) {
				let attempts = 0;
				const server = await serveHttp2((stream) => {
					attempts++;
					if (attempts === 1) {
						stream.respond({ ":status": status }, { endStream: true });
						return;
					}
					stream.respond({ ":status": 200 });
					stream.on("data", () => stream.write(s2sAckFrame(0, 1)));
					stream.on("end", () => stream.end());
				});
				cleanup(server.close);

				const allTransport = new S2STransport({
					baseUrl: `${server.origin}/v1`,
					accessToken: Redacted.make("token"),
					retry: {
						maxAttempts: 3,
						minBaseDelayMillis: 1,
						maxBaseDelayMillis: 5,
						requestTimeoutMillis: 10_000,
						appendRetryPolicy: "all",
					},
				});
				cleanup(() => withinDeadline(allTransport.close()));

				const session = await allTransport.makeAppendSession("events");
				const ack = await withinDeadline(
					(await session.submit(batch("a"))).ack(),
					2_000,
				);
				expect(attempts).toBe(2);
				expect(ack.end.seqNum).toBe(1);

				// Empty-body 429/503 carries no side-effect-free code, so noSideEffects
				// must not retry once the batch has been written to the stream.
				attempts = 0;
				const strictServer = await serveHttp2((stream) => {
					attempts++;
					stream.on("data", () => {
						stream.respond({ ":status": status }, { endStream: true });
					});
				});
				cleanup(strictServer.close);

				const strictTransport = new S2STransport({
					baseUrl: `${strictServer.origin}/v1`,
					accessToken: Redacted.make("token"),
					retry: {
						maxAttempts: 3,
						minBaseDelayMillis: 1,
						maxBaseDelayMillis: 5,
						requestTimeoutMillis: 10_000,
						appendRetryPolicy: "noSideEffects",
					},
				});
				cleanup(() => withinDeadline(strictTransport.close()));

				const strictSession = await strictTransport.makeAppendSession("events");
				const err = await withinDeadline(
					(await strictSession.submit(batch("a"))).ack(),
					2_000,
				).catch((e) => e);
				expect(err).toBeInstanceOf(S2Error);
				expect(err.status).toBe(status);
				expect(err.hasNoSideEffects()).toBe(false);
				expect(attempts).toBe(1);
			}
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"surfaces and classifies empty-body errors on S2SReadSession including 416 and retryable 429/503",
		async () => {
			// Non-retryable 401, 403, and 416 (must map to RangeNotSatisfiableError).
			for (const status of [401, 403, 416]) {
				let attempts = 0;
				const server = await serveHttp2((stream) => {
					attempts++;
					stream.respond({ ":status": status }, { endStream: true });
				});
				cleanup(server.close);

				const transport = new S2STransport({
					baseUrl: `${server.origin}/v1`,
					accessToken: Redacted.make("token"),
					retry: {
						maxAttempts: 3,
						minBaseDelayMillis: 1,
						maxBaseDelayMillis: 5,
					},
				});
				cleanup(() => withinDeadline(transport.close()));

				const session = await transport.makeReadSession("events", {
					seq_num: 0,
					count: 1,
				});
				const err = await withinDeadline(
					(async () => {
						for await (const _ of session) {
							// expect error
						}
					})(),
					2_000,
				).catch((e) => e);

				expect(err).toBeInstanceOf(S2Error);
				if (status === 416) {
					expect(err).toBeInstanceOf(RangeNotSatisfiableError);
				}
				expect(err.status).toBe(status);
				expect(err.origin).toBe("server");
				expect(attempts).toBe(1);
			}

			// Retryable 429 and 503 with empty body must retry and succeed.
			for (const status of [429, 503]) {
				let attempts = 0;
				const server = await serveHttp2((stream) => {
					attempts++;
					if (attempts === 1) {
						stream.respond({ ":status": status }, { endStream: true });
						return;
					}
					stream.respond({ ":status": 200 });
					stream.end(s2sReadBatchFrame(0, "ok"));
				});
				cleanup(server.close);

				const transport = new S2STransport({
					baseUrl: `${server.origin}/v1`,
					accessToken: Redacted.make("token"),
					retry: {
						maxAttempts: 3,
						minBaseDelayMillis: 1,
						maxBaseDelayMillis: 5,
					},
				});
				cleanup(() => withinDeadline(transport.close()));

				const session = await transport.makeReadSession("events", {
					seq_num: 0,
					count: 1,
				});
				const bodies: string[] = [];
				for await (const rec of session) {
					bodies.push(rec.body);
				}
				expect(attempts).toBe(2);
				expect(bodies).toEqual(["ok"]);
			}
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"buffers multi-chunk HTTP error bodies until end on S2S read and append sessions",
		async () => {
			const createGate = () => {
				let open!: () => void;
				const promise = new Promise<void>((resolve) => {
					open = resolve;
				});
				return { promise, open };
			};
			const observeFirstClientChunk = (transport: S2STransport) => {
				const received = createGate();
				const internals = transport as unknown as {
					openH2Stream: (
						headers: unknown,
					) => Promise<{ stream: NodeJS.EventEmitter }>;
				};
				const original = internals.openH2Stream.bind(transport);
				internals.openH2Stream = async (headers) => {
					internals.openH2Stream = original;
					const pooled = await original(headers);
					pooled.stream.once("data", () => received.open());
					return pooled;
				};
				return received.promise;
			};

			// Append: 412 seq_num_mismatch split across two DATA frames -> SeqNumMismatchError,
			// and 429 rate_limited split across two DATA frames -> retried under noSideEffects.
			let appendMode: "412" | "429" = "412";
			let appendAttempts = 0;
			let releaseAppendSecond = createGate();
			const appendServer = await serveHttp2((stream) => {
				appendAttempts++;
				if (appendMode === "412") {
					const release = releaseAppendSecond.promise;
					stream.respond({ ":status": 412 });
					stream.write('{"seq_num_mis');
					void release.then(() => stream.end('match":7}'));
					return;
				}
				if (appendAttempts === 1) {
					const release = releaseAppendSecond.promise;
					stream.respond({ ":status": 429 });
					stream.write('{"code":"rate_');
					void release.then(() =>
						stream.end('limited","message":"slow down"}'),
					);
					return;
				}
				stream.respond({ ":status": 200 });
				stream.on("data", () => stream.write(s2sAckFrame(0, 1)));
				stream.on("end", () => stream.end());
			});
			cleanup(appendServer.close);

			const appendTransport = new S2STransport({
				baseUrl: `${appendServer.origin}/v1`,
				accessToken: Redacted.make("token"),
				retry: {
					maxAttempts: 3,
					minBaseDelayMillis: 1,
					maxBaseDelayMillis: 5,
					appendRetryPolicy: "noSideEffects",
				},
			});
			cleanup(() => withinDeadline(appendTransport.close()));

			const first412Chunk = observeFirstClientChunk(appendTransport);
			const session412 = await appendTransport.makeAppendSession("events");
			let settled412 = false;
			const pending412 = (await session412.submit(batch("a")))
				.ack()
				.catch((e) => e)
				.finally(() => {
					settled412 = true;
				});
			await withinDeadline(first412Chunk, 2_000);
			await sleep(20);
			expect(settled412).toBe(false);
			releaseAppendSecond.open();
			const err412 = await withinDeadline(pending412, 2_000);
			expect(err412).toBeInstanceOf(SeqNumMismatchError);
			expect(err412.expectedSeqNum).toBe(7);
			expect(appendAttempts).toBe(1);

			appendMode = "429";
			appendAttempts = 0;
			releaseAppendSecond = createGate();
			const first429Chunk = observeFirstClientChunk(appendTransport);
			const session429 = await appendTransport.makeAppendSession("events");
			let settled429 = false;
			const pending429 = (await session429.submit(batch("a")))
				.ack()
				.finally(() => {
					settled429 = true;
				});
			await withinDeadline(first429Chunk, 2_000);
			await sleep(20);
			expect(settled429).toBe(false);
			expect(appendAttempts).toBe(1);
			releaseAppendSecond.open();
			const ack = await withinDeadline(pending429, 2_000);
			expect(appendAttempts).toBe(2);
			expect(ack.end.seqNum).toBe(1);

			// Read: 416 with tail split across two DATA frames -> RangeNotSatisfiableError with tail.
			const releaseReadSecond = createGate();
			const readServer = await serveHttp2((stream) => {
				stream.respond({ ":status": 416 });
				stream.write('{"code":"RANGE_NOT_SATISFIABLE",');
				void releaseReadSecond.promise.then(() =>
					stream.end('"tail":{"seq_num":9,"timestamp":1234}}'),
				);
			});
			cleanup(readServer.close);

			const readTransport = new S2STransport({
				baseUrl: `${readServer.origin}/v1`,
				accessToken: Redacted.make("token"),
				retry: { maxAttempts: 2, minBaseDelayMillis: 1, maxBaseDelayMillis: 5 },
			});
			cleanup(() => withinDeadline(readTransport.close()));

			const first416Chunk = observeFirstClientChunk(readTransport);
			const readSession = await readTransport.makeReadSession("events", {
				seq_num: 99,
				count: 1,
			});
			let settledRead = false;
			const pendingRead = (async () => {
				for await (const _ of readSession) {
					// expect error
				}
			})()
				.catch((e) => e)
				.finally(() => {
					settledRead = true;
				});
			await withinDeadline(first416Chunk, 2_000);
			await sleep(20);
			expect(settledRead).toBe(false);
			releaseReadSecond.open();
			const readErr = await withinDeadline(pendingRead, 2_000);
			expect(readErr).toBeInstanceOf(RangeNotSatisfiableError);
			expect(readErr.status).toBe(416);
			expect(readErr.tail).toEqual({ seqNum: 9, timestamp: new Date(1234) });
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"surfaces empty-body HTTP errors with non-empty messages on Fetch transport",
		async () => {
			let statusToReturn = 401;
			let requests = 0;
			const server = await serveHttp1((req, res) => {
				requests++;
				req.resume();
				req.on("end", () => {
					res.writeHead(statusToReturn, "");
					res.end();
				});
			});
			cleanup(server.close);

			const transport = new FetchTransport({
				baseUrl: `${server.origin}/v1`,
				accessToken: Redacted.make("token"),
				retry: {
					maxAttempts: 2,
					minBaseDelayMillis: 1,
					maxBaseDelayMillis: 5,
					appendRetryPolicy: "all",
				},
			});
			cleanup(() => withinDeadline(transport.close()));

			// Read 401 (non-retryable)
			statusToReturn = 401;
			requests = 0;
			const read401 = await transport
				.makeReadSession("events", { seq_num: 0, count: 1 })
				.catch((e) => e);
			expect(read401).toBeInstanceOf(S2Error);
			expect(read401.status).toBe(401);
			expect(read401.origin).toBe("server");
			expect(read401.message.length).toBeGreaterThan(0);
			expect(requests).toBe(1);

			// Read 416 (RangeNotSatisfiableError)
			statusToReturn = 416;
			requests = 0;
			const read416 = await transport
				.makeReadSession("events", { seq_num: 0, count: 1 })
				.catch((e) => e);
			expect(read416).toBeInstanceOf(RangeNotSatisfiableError);
			expect(read416.status).toBe(416);
			expect(requests).toBe(1);

			// Read 503 (retryable)
			statusToReturn = 503;
			requests = 0;
			const read503 = await transport
				.makeReadSession("events", { seq_num: 0, count: 1 })
				.catch((e) => e);
			expect(read503).toBeInstanceOf(S2Error);
			expect(read503.status).toBe(503);
			expect(read503.message.length).toBeGreaterThan(0);
			expect(requests).toBe(2);

			// Append 412 (non-retryable)
			statusToReturn = 412;
			requests = 0;
			const appendSession = await transport.makeAppendSession("events");
			const append412 = await withinDeadline(
				(await appendSession.submit(batch("a"))).ack(),
				2_000,
			).catch((e) => e);
			expect(append412).toBeInstanceOf(S2Error);
			expect(append412.status).toBe(412);
			expect(append412.message.length).toBeGreaterThan(0);
			expect(requests).toBe(1);
		},
		TEST_TIMEOUT_MS,
	);
});
