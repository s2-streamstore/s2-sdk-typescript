import { constants as h2Constants } from "node:http2";
import net, { type AddressInfo, type Socket } from "node:net";
import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { describe, expect, it } from "vitest";
import { ConnectionLostError, S2Error, s2Error } from "../error.js";
import * as Proto from "../generated/proto/s2.js";
import * as Redacted from "../lib/redacted.js";
import { isRetryable } from "../lib/retry.js";
import {
	frameMessage,
	S2SFrameParser,
} from "../lib/stream/transport/s2s/framing.js";
import { S2STransport } from "../lib/stream/transport/s2s/index.js";
import { AppendInput, AppendRecord } from "../types.js";
import {
	cleanupAfterEach,
	s2sAckFrame,
	serveHttp2,
	withinDeadline,
} from "./helpers.js";

const TEST_TIMEOUT_MS = 15_000;
const cleanup = cleanupAfterEach();

function s2sReadBatchFrame(
	records: Array<{ seqNum: number; body: string }>,
	tailSeqNum: number,
): Buffer {
	return Buffer.from(
		frameMessage({
			terminal: false,
			body: toBinary(
				Proto.ReadBatchSchema,
				create(Proto.ReadBatchSchema, {
					records: records.map((r) => ({
						seqNum: BigInt(r.seqNum),
						timestamp: 1n,
						headers: [],
						body: new TextEncoder().encode(r.body),
					})),
					tail: {
						seqNum: BigInt(tailSeqNum),
						timestamp: 1n,
					},
				}),
			),
		}),
	);
}

/** Build a raw RFC 9113 RST_STREAM frame for `streamId` with `errorCode`. */
function rawRstStreamFrame(streamId: number, errorCode: number): Buffer {
	const buf = Buffer.alloc(13);
	buf[0] = 0;
	buf[1] = 0;
	buf[2] = 4; // payload length = 4 bytes
	buf[3] = 0x3; // frame type = RST_STREAM
	buf[4] = 0x0; // flags = 0
	buf.writeUInt32BE(streamId & 0x7fffffff, 5);
	buf.writeUInt32BE(errorCode >>> 0, 9);
	return buf;
}

/**
 * TCP relay in front of a local HTTP/2 server that can inject a real wire
 * RST_STREAM frame from server -> client. Used for GET resets so both Node and
 * Bun HTTP/2 clients receive an authentic RST_STREAM regardless of Bun's
 * ServerHttp2Stream.close() behavior on half-closed GET streams.
 */
async function startRstRelay(targetOrigin: string): Promise<{
	origin: string;
	sendRstStream: (streamId: number, errorCode: number) => void;
	close: () => Promise<void>;
}> {
	const { hostname, port } = new URL(targetOrigin);
	const clientSockets = new Set<Socket>();
	const allSockets = new Set<Socket>();
	const server = net.createServer((client) => {
		const upstream = net.connect(Number(port), hostname);
		clientSockets.add(client);
		for (const socket of [client, upstream]) {
			allSockets.add(socket);
			socket.on("error", () => {});
			socket.on("close", () => {
				clientSockets.delete(socket);
				allSockets.delete(socket);
			});
		}
		client.pipe(upstream);
		upstream.pipe(client);
	});
	await new Promise<void>((resolve) =>
		server.listen(0, "127.0.0.1", () => resolve()),
	);
	const relayPort = (server.address() as AddressInfo).port;
	return {
		origin: `http://127.0.0.1:${relayPort}`,
		sendRstStream: (streamId, errorCode) => {
			const frame = rawRstStreamFrame(streamId, errorCode);
			for (const client of clientSockets) {
				if (!client.destroyed) {
					client.write(frame);
				}
			}
		},
		close: () =>
			new Promise<void>((resolve) => {
				for (const socket of allSockets) socket.destroy();
				server.close(() => resolve());
			}),
	};
}

const batch = (body: string) =>
	AppendInput.create([AppendRecord.string({ body })]);

describe("HTTP/2 error classification", () => {
	it("classifies HTTP/2 reset and GOAWAY errors with spec retry and side-effect semantics", () => {
		const makeH2Err = (code: string, message: string) =>
			Object.assign(new Error(message), { code });

		const internal = s2Error(
			makeH2Err(
				"ERR_HTTP2_STREAM_ERROR",
				"Stream closed with error code NGHTTP2_INTERNAL_ERROR",
			),
		);
		expect(internal).toBeInstanceOf(ConnectionLostError);
		expect(isRetryable(internal)).toBe(true);
		expect(internal.hasNoSideEffects()).toBe(false);

		const refused = s2Error(
			makeH2Err(
				"ERR_HTTP2_STREAM_ERROR",
				"Stream closed with error code NGHTTP2_REFUSED_STREAM",
			),
		);
		expect(refused).toBeInstanceOf(ConnectionLostError);
		expect(isRetryable(refused)).toBe(true);
		// Only the stream reset code confirms refusal.
		expect(refused.hasNoSideEffects()).toBe(false);

		const sessionErr = s2Error(
			makeH2Err("ERR_HTTP2_SESSION_ERROR", "Session closed with error code 2"),
		);
		expect(sessionErr).toBeInstanceOf(ConnectionLostError);
		expect(isRetryable(sessionErr)).toBe(true);
		expect(sessionErr.hasNoSideEffects()).toBe(false);

		const goawayErr = s2Error(
			makeH2Err(
				"ERR_HTTP2_GOAWAY_SESSION",
				"New streams cannot be created after receiving a GOAWAY",
			),
		);
		expect(goawayErr).toBeInstanceOf(ConnectionLostError);
		expect(isRetryable(goawayErr)).toBe(true);
		expect(goawayErr.hasNoSideEffects()).toBe(true);
	});
});

describe("S2SReadSession HTTP/2 RST_STREAM and GOAWAY recovery", () => {
	it.each([
		["NGHTTP2_INTERNAL_ERROR", h2Constants.NGHTTP2_INTERNAL_ERROR],
		["NGHTTP2_REFUSED_STREAM", h2Constants.NGHTTP2_REFUSED_STREAM],
		["NGHTTP2_CANCEL", h2Constants.NGHTTP2_CANCEL],
	])(
		"retries mid-read %s instead of truncating as clean EOF and resumes to completion",
		async (_label, rstCode) => {
			let attempts = 0;
			const paths: string[] = [];
			const server = await serveHttp2((stream, headers) => {
				attempts++;
				const path = String(headers[":path"] ?? "");
				paths.push(path);
				stream.respond({ ":status": 200 });
				if (attempts === 1) {
					const sid = stream.id!;
					stream.write(
						s2sReadBatchFrame([{ seqNum: 0, body: "rec-0" }], 2),
						() => {
							setTimeout(() => relay.sendRstStream(sid, rstCode), 15);
						},
					);
					return;
				}
				stream.end(s2sReadBatchFrame([{ seqNum: 1, body: "rec-1" }], 2));
			});
			cleanup(server.close);
			const relay = await startRstRelay(server.origin);
			cleanup(relay.close);

			const transport = new S2STransport({
				baseUrl: `${relay.origin}/v1`,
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
				count: 2,
			});
			const records: Array<{ seqNum: number; body: string }> = [];
			await withinDeadline(
				(async () => {
					for await (const rec of session) {
						records.push({ seqNum: rec.seqNum, body: rec.body });
					}
				})(),
				5_000,
			);

			expect(attempts).toBe(2);
			expect(paths[1]).toContain("seq_num=1");
			expect(records).toEqual([
				{ seqNum: 0, body: "rec-0" },
				{ seqNum: 1, body: "rec-1" },
			]);

			// With maxAttempts: 1, a peer RST_STREAM must surface an error rather than clean EOF.
			attempts = 0;
			const noRetryTransport = new S2STransport({
				baseUrl: `${relay.origin}/v1`,
				accessToken: Redacted.make("token"),
				retry: {
					maxAttempts: 1,
					minBaseDelayMillis: 1,
					maxBaseDelayMillis: 5,
				},
			});
			cleanup(() => withinDeadline(noRetryTransport.close()));

			const noRetrySession = await noRetryTransport.makeReadSession("events", {
				seq_num: 0,
				count: 2,
			});
			const err = await withinDeadline(
				(async () => {
					for await (const _ of noRetrySession) {
						// consume until failure
					}
				})(),
				5_000,
			).catch((e) => e);
			expect(err).toBeInstanceOf(ConnectionLostError);
			expect(isRetryable(err)).toBe(true);
			expect(err.hasNoSideEffects()).toBe(true);
			expect(attempts).toBe(1);
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"retries on GOAWAY and completes on a fresh connection",
		async () => {
			let attempts = 0;
			const server = await serveHttp2((stream) => {
				attempts++;
				stream.respond({ ":status": 200 });
				if (attempts === 1) {
					stream.write(
						s2sReadBatchFrame([{ seqNum: 0, body: "rec-0" }], 2),
						() => {
							setTimeout(
								() =>
									stream.session?.goaway(
										h2Constants.NGHTTP2_INTERNAL_ERROR,
										stream.id,
									),
								15,
							);
						},
					);
					return;
				}
				stream.end(s2sReadBatchFrame([{ seqNum: 1, body: "rec-1" }], 2));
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
				count: 2,
			});
			const records: Array<{ seqNum: number; body: string }> = [];
			await withinDeadline(
				(async () => {
					for await (const rec of session) {
						records.push({ seqNum: rec.seqNum, body: rec.body });
					}
				})(),
				5_000,
			);

			expect(attempts).toBe(2);
			expect(server.sessionCount()).toBe(2);
			expect(records).toEqual([
				{ seqNum: 0, body: "rec-0" },
				{ seqNum: 1, body: "rec-1" },
			]);
		},
		TEST_TIMEOUT_MS,
	);
});

describe("S2SAppendSession HTTP/2 RST_STREAM and GOAWAY recovery", () => {
	it(
		"retries RST_STREAM(NGHTTP2_REFUSED_STREAM) under appendRetryPolicy: noSideEffects",
		async () => {
			let attempts = 0;
			const server = await serveHttp2((stream) => {
				attempts++;
				if (attempts === 1) {
					stream.on("data", () => {
						stream.close(h2Constants.NGHTTP2_REFUSED_STREAM);
					});
					return;
				}
				stream.respond({ ":status": 200 });
				stream.on("data", () => stream.write(s2sAckFrame(0, 1)));
				stream.on("end", () => stream.end());
			});
			cleanup(server.close);

			const transport = new S2STransport({
				baseUrl: `${server.origin}/v1`,
				accessToken: Redacted.make("token"),
				retry: {
					maxAttempts: 3,
					minBaseDelayMillis: 1,
					maxBaseDelayMillis: 5,
					appendRetryPolicy: "noSideEffects",
				},
			});
			cleanup(() => withinDeadline(transport.close()));

			const session = await transport.makeAppendSession("events");
			const ticket = await session.submit(batch("a"));
			const ack = await withinDeadline(ticket.ack(), 5_000);

			expect(attempts).toBe(2);
			expect(ack.start.seqNum).toBe(0);
			expect(ack.end.seqNum).toBe(1);

			// With maxAttempts: 1, the surfaced error reports hasNoSideEffects() === true.
			attempts = 0;
			const noRetryTransport = new S2STransport({
				baseUrl: `${server.origin}/v1`,
				accessToken: Redacted.make("token"),
				retry: {
					maxAttempts: 1,
					minBaseDelayMillis: 1,
					maxBaseDelayMillis: 5,
					appendRetryPolicy: "noSideEffects",
				},
			});
			cleanup(() => withinDeadline(noRetryTransport.close()));

			const noRetrySession = await noRetryTransport.makeAppendSession("events");
			const noRetryTicket = await noRetrySession.submit(batch("a"));
			const err = await withinDeadline(noRetryTicket.ack(), 5_000).catch(
				(e) => e,
			);
			expect(err).toBeInstanceOf(S2Error);
			expect(err.hasNoSideEffects()).toBe(true);
			expect(attempts).toBe(1);
		},
		TEST_TIMEOUT_MS,
	);

	// spec: r1 A6a, T2c
	it.each([
		"refused_stream",
		"goaway_unprocessed",
		"rate_limited",
		"hot_server",
		"unprocessed",
	] as const)(
		"retries pipelined non-idempotent batches under 'noSideEffects' on %s",
		async (fault) => {
			const attempts: string[][] = [];
			const server = await serveHttp2((stream, headers) => {
				if (headers[":method"] === "GET") {
					stream.respond({ ":status": 200 }, { endStream: true });
					return;
				}
				const received: string[] = [];
				const first = attempts.length === 0;
				attempts.push(received);
				const parser = new S2SFrameParser();
				if (!first) stream.respond({ ":status": 200 });
				stream.on("data", (chunk: Buffer) => {
					parser.push(chunk);
					for (
						let frame = parser.parseFrame();
						frame;
						frame = parser.parseFrame()
					) {
						const input = fromBinary(Proto.AppendInputSchema, frame.body);
						received.push(new TextDecoder().decode(input.records[0]!.body));
						if (!first)
							stream.write(s2sAckFrame(received.length - 1, received.length));
					}
					if (!first || received.length < 2) return;
					if (fault === "refused_stream") {
						stream.close(h2Constants.NGHTTP2_REFUSED_STREAM);
					} else if (fault === "goaway_unprocessed") {
						stream.session?.goaway(h2Constants.NGHTTP2_INTERNAL_ERROR, 1);
					} else {
						const statusCode =
							fault === "rate_limited"
								? 429
								: fault === "hot_server"
									? 502
									: 503;
						stream.respond({ ":status": 200 });
						stream.end(
							frameMessage({
								terminal: true,
								statusCode,
								body: Buffer.from(
									JSON.stringify({ code: fault, message: "retry" }),
								),
							}),
						);
					}
				});
				stream.on("end", () => stream.end());
			});
			cleanup(server.close);

			const transport = new S2STransport({
				baseUrl: `${server.origin}/v1`,
				accessToken: Redacted.make("token"),
				retry: {
					maxAttempts: 3,
					minBaseDelayMillis: 1,
					maxBaseDelayMillis: 5,
					appendRetryPolicy: "noSideEffects",
				},
			});
			cleanup(() => withinDeadline(transport.close()));

			if (fault === "goaway_unprocessed") {
				const r = await transport.makeReadSession("warmup", { wait: 0 });
				for await (const _ of r) {
					// empty terminal frame establishes stream id 1
				}
			}

			const session = await transport.makeAppendSession("events");
			const [t1, t2] = await Promise.all([
				session.submit(batch("a")),
				session.submit(batch("b")),
			]);
			const [ack1, ack2] = await withinDeadline(
				Promise.all([t1.ack(), t2.ack()]),
				5_000,
			);

			expect(attempts).toEqual([
				["a", "b"],
				["a", "b"],
			]);
			expect(ack1.start.seqNum).toBe(0);
			expect(ack2.start.seqNum).toBe(1);
			if (fault === "unprocessed" || fault === "rate_limited") {
				expect(server.sessionCount()).toBe(1);
			} else if (fault === "hot_server") {
				expect(server.sessionCount()).toBe(2);
			}
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"retries ambiguous RST_STREAM(NGHTTP2_INTERNAL_ERROR) under 'all' and fails without retry under 'noSideEffects'",
		async () => {
			let attempts = 0;
			const server = await serveHttp2((stream) => {
				attempts++;
				stream.respond({ ":status": 200 });
				if (attempts === 1) {
					stream.on("data", () => {
						stream.close(h2Constants.NGHTTP2_INTERNAL_ERROR);
					});
					return;
				}
				stream.on("data", () => stream.write(s2sAckFrame(0, 1)));
				stream.on("end", () => stream.end());
			});
			cleanup(server.close);

			// Under "all": retries and succeeds.
			const allTransport = new S2STransport({
				baseUrl: `${server.origin}/v1`,
				accessToken: Redacted.make("token"),
				retry: {
					maxAttempts: 3,
					minBaseDelayMillis: 1,
					maxBaseDelayMillis: 5,
					appendRetryPolicy: "all",
				},
			});
			cleanup(() => withinDeadline(allTransport.close()));

			const allSession = await allTransport.makeAppendSession("events");
			const allAck = await withinDeadline(
				(await allSession.submit(batch("a"))).ack(),
				5_000,
			);
			expect(attempts).toBe(2);
			expect(allAck.end.seqNum).toBe(1);

			// Under "noSideEffects": fails immediately on attempt 1 with hasNoSideEffects() === false.
			attempts = 0;
			const strictTransport = new S2STransport({
				baseUrl: `${server.origin}/v1`,
				accessToken: Redacted.make("token"),
				retry: {
					maxAttempts: 3,
					minBaseDelayMillis: 1,
					maxBaseDelayMillis: 5,
					appendRetryPolicy: "noSideEffects",
				},
			});
			cleanup(() => withinDeadline(strictTransport.close()));

			const strictSession = await strictTransport.makeAppendSession("events");
			const err = await withinDeadline(
				(await strictSession.submit(batch("a"))).ack(),
				5_000,
			).catch((e) => e);
			expect(err).toBeInstanceOf(S2Error);
			expect(err.hasNoSideEffects()).toBe(false);
			expect(attempts).toBe(1);
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"retries GOAWAY when stream.id > lastStreamID under 'noSideEffects' and treats stream.id <= lastStreamID as ambiguous",
		async () => {
			let postAttempts = 0;
			let mode: "above_last_stream_id" | "at_last_stream_id" =
				"above_last_stream_id";

			const server = await serveHttp2((stream, headers) => {
				if (headers[":method"] === "GET") {
					// Warmup stream (stream id = 1) establishes the pooled connection so
					// the next stream on the same connection has stream id = 3.
					stream.respond({ ":status": 200 }, { endStream: true });
					return;
				}
				postAttempts++;
				if (postAttempts === 1) {
					stream.on("data", () => {
						const lastStreamId =
							mode === "above_last_stream_id" ? 1 : stream.id;
						stream.session?.goaway(
							h2Constants.NGHTTP2_INTERNAL_ERROR,
							lastStreamId,
						);
					});
					return;
				}
				stream.respond({ ":status": 200 });
				stream.on("data", () => stream.write(s2sAckFrame(0, 1)));
				stream.on("end", () => stream.end());
			});
			cleanup(server.close);

			const warmup = async (transport: S2STransport) => {
				const r = await transport.makeReadSession("warmup", { wait: 0 });
				for await (const _ of r) {
					// empty terminal frame
				}
			};

			// 1. stream.id (3) > lastStreamID (1): definite no-side-effects, retried under "noSideEffects".
			mode = "above_last_stream_id";
			postAttempts = 0;
			const definiteTransport = new S2STransport({
				baseUrl: `${server.origin}/v1`,
				accessToken: Redacted.make("token"),
				retry: {
					maxAttempts: 3,
					minBaseDelayMillis: 1,
					maxBaseDelayMillis: 5,
					appendRetryPolicy: "noSideEffects",
				},
			});
			cleanup(() => withinDeadline(definiteTransport.close()));
			await warmup(definiteTransport);

			const definiteSession =
				await definiteTransport.makeAppendSession("events");
			const definiteAck = await withinDeadline(
				(await definiteSession.submit(batch("a"))).ack(),
				5_000,
			);
			expect(postAttempts).toBe(2);
			expect(definiteAck.end.seqNum).toBe(1);

			// With maxAttempts: 1, stream.id > lastStreamID surfaces hasNoSideEffects() === true.
			postAttempts = 0;
			const definiteNoRetryTransport = new S2STransport({
				baseUrl: `${server.origin}/v1`,
				accessToken: Redacted.make("token"),
				retry: {
					maxAttempts: 1,
					minBaseDelayMillis: 1,
					maxBaseDelayMillis: 5,
					appendRetryPolicy: "noSideEffects",
				},
			});
			cleanup(() => withinDeadline(definiteNoRetryTransport.close()));
			await warmup(definiteNoRetryTransport);

			const definiteNoRetrySession =
				await definiteNoRetryTransport.makeAppendSession("events");
			const definiteErr = await withinDeadline(
				(await definiteNoRetrySession.submit(batch("a"))).ack(),
				5_000,
			).catch((e) => e);
			expect(definiteErr).toBeInstanceOf(ConnectionLostError);
			expect(definiteErr.hasNoSideEffects()).toBe(true);
			expect(postAttempts).toBe(1);

			// 2. stream.id <= lastStreamID: ambiguous; retried under "all", fails without retry under "noSideEffects".
			mode = "at_last_stream_id";
			postAttempts = 0;
			const allTransport = new S2STransport({
				baseUrl: `${server.origin}/v1`,
				accessToken: Redacted.make("token"),
				retry: {
					maxAttempts: 3,
					minBaseDelayMillis: 1,
					maxBaseDelayMillis: 5,
					appendRetryPolicy: "all",
				},
			});
			cleanup(() => withinDeadline(allTransport.close()));

			const allSession = await allTransport.makeAppendSession("events");
			const allAck = await withinDeadline(
				(await allSession.submit(batch("a"))).ack(),
				5_000,
			);
			expect(postAttempts).toBe(2);
			expect(allAck.end.seqNum).toBe(1);

			postAttempts = 0;
			const strictTransport = new S2STransport({
				baseUrl: `${server.origin}/v1`,
				accessToken: Redacted.make("token"),
				retry: {
					maxAttempts: 3,
					minBaseDelayMillis: 1,
					maxBaseDelayMillis: 5,
					appendRetryPolicy: "noSideEffects",
				},
			});
			cleanup(() => withinDeadline(strictTransport.close()));

			const strictSession = await strictTransport.makeAppendSession("events");
			const err = await withinDeadline(
				(await strictSession.submit(batch("a"))).ack(),
				5_000,
			).catch((e) => e);
			expect(err).toBeInstanceOf(S2Error);
			expect(err.hasNoSideEffects()).toBe(false);
			expect(postAttempts).toBe(1);
		},
		TEST_TIMEOUT_MS,
	);
});
