import { constants as h2Constants } from "node:http2";
import net, { type AddressInfo, type Socket } from "node:net";
import { gzipSync } from "node:zlib";
import { create, toBinary } from "@bufbuild/protobuf";
import { describe, expect, it } from "vitest";
import retryAfter from "../../../../s2-specs/sdk/vectors/retry_after.json" with {
	type: "json",
};
import {
	FencingTokenMismatchError,
	makeServerError,
	ReadUnwrittenError,
	retryAfterMillis,
	S2Error,
	SeqNumMismatchError,
	ServerError,
} from "../error.js";
import * as Proto from "../generated/proto/s2.js";
import * as Redacted from "../lib/redacted.js";
import { FetchTransport } from "../lib/stream/transport/fetch/index.js";
import {
	type CompressionType,
	frameMessage,
	S2SFrameParser,
} from "../lib/stream/transport/s2s/framing.js";
import { S2STransport } from "../lib/stream/transport/s2s/index.js";
import { AppendInput, AppendRecord } from "../types.js";
import {
	cleanupAfterEach,
	s2sAckFrame,
	serveHttp1,
	serveHttp2,
	sleep,
	waitFor,
	withinDeadline,
} from "./helpers.js";

const cleanup = cleanupAfterEach();

function rawRstStreamFrame(streamId: number, errorCode: number): Buffer {
	const buf = Buffer.alloc(13);
	buf[0] = 0;
	buf[1] = 0;
	buf[2] = 4;
	buf[3] = 0x3;
	buf[4] = 0x0;
	buf.writeUInt32BE(streamId & 0x7fffffff, 5);
	buf.writeUInt32BE(errorCode >>> 0, 9);
	return buf;
}

/**
 * TCP relay in front of a local HTTP/2 server for injecting authentic wire
 * RST_STREAM frames and abrupt mid-body socket drops across Node and Bun.
 */
async function startFaultRelay(targetOrigin: string): Promise<{
	origin: string;
	sendRstStream: (streamId: number, errorCode: number) => void;
	dropConnections: () => void;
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
		dropConnections: () => {
			for (const socket of [...allSockets]) {
				socket.destroy();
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

const s2sReadBatch = (seqNum: number, body: string) =>
	Buffer.from(
		frameMessage({
			terminal: false,
			body: toBinary(
				Proto.ReadBatchSchema,
				create(Proto.ReadBatchSchema, {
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
			),
		}),
	);

function makeS2STransport(
	origin: string,
	appendRetryPolicy: "all" | "noSideEffects" = "all",
	overrides?: {
		compression?: CompressionType;
		requestTimeoutMillis?: number;
		maxAttempts?: number;
		http2?: { initialStreamWindowSize?: number; connectionWindowSize?: number };
	},
) {
	const transport = new S2STransport({
		baseUrl: `${origin}/v1`,
		accessToken: Redacted.make("token"),
		compression: overrides?.compression,
		http2: overrides?.http2,
		retry: {
			maxAttempts: overrides?.maxAttempts ?? 3,
			minBaseDelayMillis: 1,
			maxBaseDelayMillis: 5,
			requestTimeoutMillis: overrides?.requestTimeoutMillis ?? 10_000,
			appendRetryPolicy,
		},
	});
	cleanup(() => withinDeadline(transport.close()));
	return transport;
}

/**
 * Watches the next HTTP/2 stream `transport` opens: `firstChunk` is set once
 * the session has received the first response body chunk, `closed` once the
 * stream has closed.
 */
function watchNextStream(transport: S2STransport) {
	const t = transport as unknown as {
		openH2Stream: (
			...args: unknown[]
		) => Promise<{ stream: NodeJS.EventEmitter }>;
	};
	const orig = t.openH2Stream.bind(transport);
	const watched = { firstChunk: false, closed: false };
	t.openH2Stream = async (...args) => {
		t.openH2Stream = orig;
		const pooled = await orig(...args);
		// Hook after `"response"` so we never switch the stream to flowing mode
		// before the session registers its own `"data"` listener.
		pooled.stream.once("response", () => {
			pooled.stream.once("data", () => {
				watched.firstChunk = true;
			});
		});
		pooled.stream.once("close", () => {
			watched.closed = true;
		});
		return pooled;
	};
	return watched;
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
					stream.once("data", () =>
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
				expect(res).toBeInstanceOf(ServerError);
				expect(res).toMatchObject({ status });
				expect(res.message.length).toBeGreaterThan(0);
				expect(res.hasNoSideEffects()).toBe(status === 412);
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
				// Empty-body 416 carries no `tail`, so it falls back to a plain S2Error.
				if (status === 416) {
					expect(err).not.toBeInstanceOf(ReadUnwrittenError);
				}
				expect(err).toBeInstanceOf(ServerError);
				expect(err).toMatchObject({ status });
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
			const watched = watchNextStream(transport);
			let settled = false;
			const pending = start().finally(() => (settled = true));
			await waitFor(() => watched.firstChunk, 2_000);
			await sleep(20);
			expect(settled).toBe(false);
			expect(attempts).toBe(1);
			releaseSecond.open();
			return await withinDeadline(pending, 2_000);
		};

		const err412 = await runSplit("412", async () =>
			(await (await transport.makeAppendSession("e")).submit(batch("a")))
				.ack()
				.catch((e) => e),
		);
		expect(err412).toBeInstanceOf(SeqNumMismatchError);
		expect(err412.assignableSeqNum).toBe(7);
		expect(err412.hasNoSideEffects()).toBe(true);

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
		expect(err416).toBeInstanceOf(ReadUnwrittenError);
		expect(err416.tail).toEqual({ seqNum: 9, timestamp: 1234 });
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
				.then((session) => session.getReader().read())
				.catch((e) => e);
			expect(err).toBeInstanceOf(S2Error);
			if (s === 416) {
				expect(err).not.toBeInstanceOf(ReadUnwrittenError);
			}
			expect(err.status).toBe(s);
			expect(err.message.length).toBeGreaterThan(0);
			expect(requests).toBe(expectedRequests);
		}

		for (const [s, expectedRequests] of [
			[412, 1],
			[503, 2],
		] as const) {
			status = s;
			requests = 0;
			const session = await transport.makeAppendSession("e");
			const ticket = await session.submit(batch("a"));
			const appendErr = await withinDeadline(ticket.ack(), 2_000).catch(
				(e) => e,
			);
			expect(appendErr).toBeInstanceOf(ServerError);
			expect(session.state().failure).toBe(appendErr);
			expect(appendErr.status).toBe(s);
			expect(appendErr.hasNoSideEffects()).toBe(s === 412);
			expect(appendErr.message.length).toBeGreaterThan(0);
			expect(requests).toBe(expectedRequests);
		}
	});

	it("classifies typed, non-representable, array, invalid UTF-8, oversized, and encoded error bodies", async () => {
		let spec: {
			status: number;
			headers?: Record<string, string | string[]>;
			body: Buffer | string;
		} = { status: 400, body: "" };
		const server = await serveHttp2((stream, headers) => {
			const send = () => {
				stream.respond({ ":status": spec.status, ...spec.headers });
				stream.end(spec.body);
			};
			if (headers[":method"] === "POST") {
				stream.once("data", send);
			} else {
				send();
			}
		});
		cleanup(server.close);

		const appendErrFor = async (
			next: typeof spec,
			compression: CompressionType = "none",
		) => {
			spec = next;
			const transport = makeS2STransport(server.origin, "noSideEffects", {
				compression,
				maxAttempts: 1,
			});
			const session = await transport.makeAppendSession("e");
			return withinDeadline(
				(await session.submit(batch("a"))).ack(),
				2_000,
			).catch((e) => e);
		};
		const readErrFor = async (
			next: typeof spec,
			compression: CompressionType = "none",
			http2?: {
				initialStreamWindowSize?: number;
				connectionWindowSize?: number;
			},
		) => {
			spec = next;
			const transport = makeS2STransport(server.origin, "all", {
				compression,
				maxAttempts: 1,
				http2,
			});
			const session = await transport.makeReadSession("e", {
				seq_num: 0,
				count: 1,
			});
			return withinDeadline(
				(async () => {
					for await (const _ of session) {
					}
				})(),
				2_000,
			).catch((e) => e);
		};

		// Valid 412 fencing token mismatch
		const fenceErr = await appendErrFor({
			status: 412,
			body: '{"fencing_token_mismatch":"tok"}',
		});
		expect(fenceErr).toBeInstanceOf(FencingTokenMismatchError);
		expect(fenceErr.currentFencingToken).toBe("tok");
		expect(fenceErr.hasNoSideEffects()).toBe(true);

		// Non-representable 412 seq_num (> MAX_SAFE_INTEGER) falls back to plain 412 S2Error preserving raw body
		const big412Body = '{"seq_num_mismatch": 9007199254740993}';
		const big412 = await appendErrFor({ status: 412, body: big412Body });
		expect(big412).toBeInstanceOf(S2Error);
		expect(big412).not.toBeInstanceOf(SeqNumMismatchError);
		expect(big412).toMatchObject({
			status: 412,
			code: undefined,
			serverMessage: big412Body,
		});
		expect(big412.hasNoSideEffects()).toBe(true);

		// 412 JSON array and mutually-inclusive fields fall back to plain 412 ServerError
		const arr412 = await appendErrFor({
			status: 412,
			body: '["seq_num_mismatch", 42]',
		});
		expect(arr412).not.toBeInstanceOf(SeqNumMismatchError);
		expect(arr412).toMatchObject({
			status: 412,
			serverMessage: '["seq_num_mismatch", 42]',
		});
		expect(arr412.hasNoSideEffects()).toBe(true);

		const both412 = await appendErrFor({
			status: 412,
			body: '{"seq_num_mismatch":1,"fencing_token_mismatch":"tok"}',
		});
		expect(both412).not.toBeInstanceOf(SeqNumMismatchError);
		expect(both412).not.toBeInstanceOf(FencingTokenMismatchError);
		expect(both412.status).toBe(412);
		expect(both412.hasNoSideEffects()).toBe(true);

		// Non-representable 416 tail and array tail fall back to plain 416 ServerError preserving raw body
		const big416Body = '{"tail":{"seq_num":9007199254740993,"timestamp":1234}}';
		const big416 = await readErrFor({ status: 416, body: big416Body });
		expect(big416).toBeInstanceOf(ServerError);
		expect(big416).not.toBeInstanceOf(ReadUnwrittenError);
		expect(big416).toMatchObject({ status: 416, serverMessage: big416Body });

		const arr416 = await readErrFor({
			status: 416,
			body: '{"tail":[42,1234]}',
		});
		expect(arr416).not.toBeInstanceOf(ReadUnwrittenError);
		expect(arr416).toMatchObject({
			status: 416,
			serverMessage: '{"tail":[42,1234]}',
		});

		// 503 JSON array preserves raw body verbatim with no code
		const arr503 = await readErrFor({
			status: 503,
			body: '["server_draining","maintenance"]',
		});
		expect(arr503).toMatchObject({
			status: 503,
			code: undefined,
			serverMessage: '["server_draining","maintenance"]',
		});

		// Invalid UTF-8 and > 64 KiB bodies fall back to status-only server error
		const badUtf8 = await readErrFor({
			status: 400,
			body: Buffer.from([0xff, 0xfe, 0xfd]),
		});
		expect(badUtf8).toMatchObject({
			status: 400,
			code: undefined,
			serverMessage: "400",
		});

		// Raw > 64 KiB body (default RFC 9113 window avoids Bun's H2 server stall with larger windows)
		const huge = await readErrFor(
			{
				status: 400,
				body: Buffer.alloc(65 * 1024, 0x61),
			},
			"none",
			{ initialStreamWindowSize: 65_535, connectionWindowSize: 65_535 },
		);
		expect(huge).toMatchObject({
			status: 400,
			code: undefined,
			serverMessage: "400",
		});

		// Compressed body whose decompressed output exceeds 64 KiB also falls back to status-only server error
		const hugeGzip = await readErrFor(
			{
				status: 400,
				headers: { "content-encoding": "gzip" },
				body: gzipSync(Buffer.alloc(65 * 1024, 0x61)),
			},
			"gzip",
		);
		expect(hugeGzip).toMatchObject({
			status: 400,
			code: undefined,
			serverMessage: "400",
		});

		// Stacked Content-Encoding `gzip, identity` decodes on gzip transport (RFC 9110 §8.4)
		const gzipBody = gzipSync(
			Buffer.from('{"code":"bad_request","message":"decoded"}'),
		);
		const gzipDecoded = await readErrFor(
			{
				status: 400,
				headers: { "content-encoding": "gzip, identity" },
				body: gzipBody,
			},
			"gzip",
		);
		expect(gzipDecoded).toMatchObject({
			status: 400,
			code: "bad_request",
			serverMessage: "decoded",
		});

		// Disallowed Content-Encoding (`br`, or `"none"` when compression is `"none"`) falls back to plain ServerError
		const disallowedBr = await readErrFor(
			{
				status: 400,
				headers: { "content-encoding": "br" },
				body: '{"code":"bad_request","message":"hidden"}',
			},
			"gzip",
		);
		expect(disallowedBr).toMatchObject({
			status: 400,
			code: undefined,
			serverMessage: "400",
		});

		const disallowedNone = await readErrFor(
			{
				status: 400,
				headers: { "content-encoding": "none" },
				body: '{"code":"bad_request","message":"hidden"}',
			},
			"none",
		);
		expect(disallowedNone).toMatchObject({
			status: 400,
			code: undefined,
			serverMessage: "400",
		});
	});

	it("does not send or mark pipelined append batches while buffering a split non-2xx response", async () => {
		const gate = () => {
			let open!: () => void;
			return { promise: new Promise<void>((r) => (open = r)), open };
		};
		let mode: "429" | "401" = "429";
		let attempts = 0;
		let releaseSecond = gate();
		let attempt1Frames = 0;

		const server = await serveHttp2((stream) => {
			attempts++;
			const parser = new S2SFrameParser();
			if (attempts === 1) {
				const release = releaseSecond.promise;
				stream.on("data", (chunk: Buffer) => {
					parser.push(chunk);
					while (parser.parseFrame()) {
						attempt1Frames++;
						if (attempt1Frames === 1) {
							if (mode === "429") {
								stream.respond({ ":status": 429 });
								stream.write('{"code":"rate_');
								void release.then(() =>
									stream.end('limited","message":"slow down"}'),
								);
							} else {
								stream.respond({ ":status": 401 });
								stream.write('{"code":"bad_');
								void release.then(() =>
									stream.end('token","message":"denied"}'),
								);
							}
						}
					}
				});
				return;
			}
			stream.respond({ ":status": 200 });
			let nextSeq = 0;
			stream.on("data", (chunk: Buffer) => {
				parser.push(chunk);
				while (parser.parseFrame()) {
					stream.write(s2sAckFrame(nextSeq, nextSeq + 1));
					nextSeq++;
				}
			});
			stream.on("end", () => stream.end());
		});
		cleanup(server.close);

		// Sub-case 1: split retryable 429 rate_limited under noSideEffects retries BOTH batches
		const t429 = makeS2STransport(server.origin, "noSideEffects");
		const split429 = watchNextStream(t429);
		const s429 = await t429.makeAppendSession("events");
		const b1 = await s429.submit(batch("first"));
		await waitFor(() => split429.firstChunk, 2_000);
		const b2 = await s429.submit(batch("second"));
		// b2 must stay unsent while the error body is incomplete.
		await sleep(20);
		releaseSecond.open();
		const [ack1, ack2] = await withinDeadline(
			Promise.all([b1.ack(), b2.ack()]),
			2_000,
		);
		expect(attempts).toBe(2);
		expect(attempt1Frames).toBe(1);
		expect(ack1.start.seqNum).toBe(0);
		expect(ack2.start.seqNum).toBe(1);

		// Sub-case 2: split non-retryable 401 fails batch 1 with 401 and unsent batch 2 with SESSION_CLOSED
		mode = "401";
		attempts = 0;
		attempt1Frames = 0;
		releaseSecond = gate();
		const t401 = makeS2STransport(server.origin, "noSideEffects");
		const split401 = watchNextStream(t401);
		const s401 = await t401.makeAppendSession("events");
		const c1 = await s401.submit(batch("first"));
		await waitFor(() => split401.firstChunk, 2_000);
		const c2 = await s401.submit(batch("second"));
		await sleep(20);
		releaseSecond.open();
		const [err1, err2] = await withinDeadline(
			Promise.all([c1.ack().catch((e) => e), c2.ack().catch((e) => e)]),
			2_000,
		);
		expect(attempts).toBe(1);
		expect(attempt1Frames).toBe(1);
		expect(err1).toMatchObject({ status: 401, code: "bad_token" });
		expect(err2).toMatchObject({ name: "SessionClosedError" });
		expect((err2 as S2Error).cause).toMatchObject({
			status: 401,
			code: "bad_token",
		});
	});

	// spec: r1 T3
	it.each(retryAfter.cases)(
		"retry-after-ms: $name",
		async ({ values, expect: expected }) => {
			const value = values.length ? values.join(", ") : null;
			const error = makeServerError({
				status: 429,
				headers: { get: (name) => (name === "retry-after-ms" ? value : null) },
			});
			expect(retryAfterMillis(error)).toBe(expected ?? undefined);
			if (values.length < 2) return;

			const server = await serveHttp2((stream) => {
				stream.once("data", () =>
					stream.respond(
						{ ":status": 429, "retry-after-ms": values },
						{ endStream: true },
					),
				);
			});
			cleanup(server.close);
			const transport = makeS2STransport(server.origin, "all", {
				maxAttempts: 1,
			});
			const session = await transport.makeAppendSession("events");
			const ticket = await session.submit(batch("a"));
			const failure = await withinDeadline(ticket.ack()).catch((e) => e);
			expect(failure).toMatchObject({ status: 429 });
			expect(retryAfterMillis(failure)).toBe(expected ?? undefined);
		},
	);

	it("honors retry-after-ms on read and append sessions", async () => {
		let attempts = 0;
		const timestamps: number[] = [];
		const server = await serveHttp2((stream, headers) => {
			attempts++;
			timestamps.push(performance.now());
			if (attempts === 1) {
				const send = () => {
					stream.respond(
						{ ":status": 429, "retry-after-ms": "120" },
						{ endStream: true },
					);
				};
				if (headers[":method"] === "POST") {
					stream.once("data", send);
				} else {
					send();
				}
				return;
			}
			stream.respond({ ":status": 200 });
			if (headers[":method"] === "POST") {
				stream.on("data", () => stream.write(s2sAckFrame(0, 1)));
				stream.on("end", () => stream.end());
			} else {
				stream.end(s2sReadBatch(0, "ok"));
			}
		});
		cleanup(server.close);

		// S2SAppendSession respects retry-after-ms
		const appendTransport = makeS2STransport(server.origin, "all");
		const appendSession = await appendTransport.makeAppendSession("events");
		await withinDeadline((await appendSession.submit(batch("a"))).ack(), 2_000);
		expect(attempts).toBe(2);
		expect(timestamps[1]! - timestamps[0]!).toBeGreaterThanOrEqual(100);

		// S2SReadSession respects retry-after-ms
		attempts = 0;
		timestamps.length = 0;
		const readTransport = makeS2STransport(server.origin, "all");
		const readSession = await readTransport.makeReadSession("events", {
			seq_num: 0,
			count: 1,
		});
		for await (const _ of readSession) {
		}
		expect(attempts).toBe(2);
		expect(timestamps[1]! - timestamps[0]!).toBeGreaterThanOrEqual(100);
	});

	it("handles stalled non-2xx bodies, hot_server retirement, truncated error bodies, and read cancel during error buffering", async () => {
		const sessions = new Set<unknown>();
		let mode:
			| "stalled-400"
			| "hot-server"
			| "truncated-rst"
			| "truncated-drop"
			| "cancel-draining"
			| "ok" = "stalled-400";
		let attempts = 0;
		let releaseDraining: (() => void) | undefined;
		let truncatedStreamId: number | undefined;

		const server = await serveHttp2((stream, headers) => {
			if (stream.session) sessions.add(stream.session);
			attempts++;
			const isOk = mode === "ok" || (mode === "hot-server" && attempts > 1);
			if (isOk) {
				stream.respond({ ":status": 200 });
				if (headers[":method"] === "POST") {
					stream.on("data", () => stream.write(s2sAckFrame(0, 1)));
					stream.on("end", () => stream.end());
				} else {
					stream.end(s2sReadBatch(0, "ok"));
				}
				return;
			}
			const run = () => {
				if (mode === "stalled-400") {
					stream.respond({ ":status": 400 });
					stream.write('{"code":"bad_');
					// Intentionally never end the error body.
					return;
				}
				if (mode === "hot-server") {
					stream.respond({ ":status": 502 });
					stream.end('{"code":"hot_server","message":"hot"}');
					return;
				}
				if (mode === "truncated-rst" || mode === "truncated-drop") {
					truncatedStreamId = stream.id;
					stream.respond({ ":status": 503 });
					stream.write('{"code":"server_draining","message":"draining"}');
					return;
				}
				if (mode === "cancel-draining") {
					stream.respond({ ":status": 503 });
					stream.write('{"code":"server_');
					new Promise<void>((r) => {
						releaseDraining = r;
					}).then(() => {
						if (!stream.closed) {
							stream.end('draining","message":"draining"}');
						}
					});
					return;
				}
			};
			if (headers[":method"] === "POST") {
				stream.once("data", run);
			} else {
				run();
			}
		});
		cleanup(server.close);
		const relay = await startFaultRelay(server.origin);
		cleanup(relay.close);

		// 1. Stalled 400 body times out at requestTimeoutMillis as plain 400 (not 408) and retires connection
		const stalledTransport = makeS2STransport(server.origin, "all", {
			requestTimeoutMillis: 80,
			maxAttempts: 3,
		});
		const readStallErr = await withinDeadline(
			(async () => {
				const rs = await stalledTransport.makeReadSession("e", {
					seq_num: 0,
					count: 1,
				});
				for await (const _ of rs) {
				}
			})(),
			2_000,
		).catch((e) => e);
		expect(readStallErr).toBeInstanceOf(ServerError);
		expect(readStallErr).toMatchObject({
			status: 400,
			code: undefined,
		});
		expect(attempts).toBe(1);

		attempts = 0;
		const sessionsBeforeAppendStall = sessions.size;
		const appendStallSession = await stalledTransport.makeAppendSession("e");
		const appendStallErr = await withinDeadline(
			(await appendStallSession.submit(batch("a"))).ack(),
			2_000,
		).catch((e) => e);
		expect(appendStallErr).toBeInstanceOf(ServerError);
		expect(appendStallErr).toMatchObject({
			status: 400,
			code: undefined,
		});
		expect(attempts).toBe(1);
		// Connection was retired after read stall, so append opened a fresh session
		expect(sessions.size).toBeGreaterThan(sessionsBeforeAppendStall);

		// 2. 502 hot_server retires pooled connection so retry uses a fresh H2 session
		mode = "hot-server";
		attempts = 0;
		sessions.clear();
		const hotTransport = makeS2STransport(server.origin, "noSideEffects");
		const hotSession = await hotTransport.makeAppendSession("e");
		const hotAck = await withinDeadline(
			(await hotSession.submit(batch("a"))).ack(),
			2_000,
		);
		expect(hotAck.end.seqNum).toBe(1);
		expect(attempts).toBe(2);
		expect(sessions.size).toBe(2);

		// 3. Truncated 503 error body (wire RST_STREAM or TCP drop mid-body) discards partial body and does NOT claim noSideEffects
		for (const truncMode of ["truncated-rst", "truncated-drop"] as const) {
			mode = truncMode;
			attempts = 0;
			const truncTransport = makeS2STransport(relay.origin, "noSideEffects");
			const truncated = watchNextStream(truncTransport);
			const truncSession = await truncTransport.makeAppendSession("e");
			const truncAck = (await truncSession.submit(batch("a")))
				.ack()
				.catch((e) => e);
			await waitFor(() => truncated.firstChunk, 2_000);
			// Inject an authentic wire RST_STREAM or TCP drop without END_STREAM.
			if (truncMode === "truncated-rst") {
				relay.sendRstStream(
					truncatedStreamId!,
					h2Constants.NGHTTP2_INTERNAL_ERROR,
				);
			} else {
				relay.dropConnections();
			}
			const truncErr = await withinDeadline(truncAck, 2_000);
			expect(truncErr).toBeInstanceOf(ServerError);
			expect(truncErr).toMatchObject({
				status: 503,
				code: undefined,
			});
			expect(truncErr.hasNoSideEffects()).toBe(false);
			expect(attempts).toBe(1);
		}

		// 4. Cancelling S2SReadSession while buffering 503 server_draining does NOT poison pooled connection
		mode = "cancel-draining";
		sessions.clear();
		const cancelTransport = makeS2STransport(server.origin, "all");
		const draining = watchNextStream(cancelTransport);
		const rsCancel = await cancelTransport.makeReadSession("e", {
			seq_num: 0,
			count: 1,
		});
		const reader = rsCancel.getReader();
		const pending = reader.read();
		await waitFor(() => draining.firstChunk, 2_000);
		await reader.cancel();
		await pending;
		releaseDraining?.();
		await waitFor(() => draining.closed, 2_000);
		expect(sessions.size).toBe(1);

		mode = "ok";
		const rsReuse = await cancelTransport.makeReadSession("e", {
			seq_num: 0,
			count: 1,
		});
		for await (const _ of rsReuse) {
		}
		expect(sessions.size).toBe(1);
	});
});
