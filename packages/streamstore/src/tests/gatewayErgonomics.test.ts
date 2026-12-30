import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import {
	createSecureServer as createSecureHttp2Server,
	type IncomingHttpHeaders,
	type ServerHttp2Session,
	type ServerHttp2Stream,
} from "node:http2";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import createDebug from "debug";
import { afterEach, describe, expect, it, vi } from "vitest";
import { retryAfterMillis } from "../error.js";
import * as Proto from "../generated/proto/s2.js";
import {
	AppendInput,
	AppendRecord,
	ClientClosedError,
	FencingTokenMismatchError,
	IndefiniteAppendError,
	MAX_RESPONSE_BYTES,
	ProtocolError,
	ReadUnwrittenError,
	type ResponseCallback,
	type ResponseEvent,
	ResponseTooLargeError,
	S2,
	S2Basin,
	S2Error,
	SeqNumMismatchError,
	ServerError,
	ValidationError,
} from "../index.js";
import * as Redacted from "../lib/redacted.js";
import {
	DEFAULT_USER_AGENT,
	detectRuntime,
	supportsHttp2,
} from "../lib/stream/runtime.js";
import { frameMessage } from "../lib/stream/transport/s2s/framing.js";
import {
	cleanupAfterEach,
	encodeProto,
	s2sAckFrame,
	serveHttp1,
	serveHttp2,
	waitFor,
	withinDeadline,
} from "./helpers.js";

const cleanup = cleanupAfterEach();

afterEach(() => {
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

const batch = (body = "hello") =>
	AppendInput.create([AppendRecord.string({ body })]);

const jsonAck = (start = 0, end = 1, headers?: Record<string, string>) =>
	Response.json(
		{
			start: { seq_num: start, timestamp: 1 },
			end: { seq_num: end, timestamp: 1 },
			tail: { seq_num: end, timestamp: 1 },
		},
		{ headers },
	);

const s2sReadBatchFrame = (seqNum: number, body: string) =>
	Buffer.from(
		frameMessage({
			terminal: false,
			body: encodeProto(Proto.ReadBatchSchema, {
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

const s2sTerminalFrame = (statusCode: number, body: string) =>
	Buffer.from(
		frameMessage({
			terminal: true,
			statusCode,
			body: new TextEncoder().encode(body),
		}),
	);

const directBasin = (
	extra?: Partial<ConstructorParameters<typeof S2Basin>[1]>,
) =>
	new S2Basin("test-basin", {
		accessToken: Redacted.make("test-token"),
		baseUrl: "https://test-basin.b.s2.dev/v1",
		includeBasinHeader: false,
		...extra,
	});

let cachedTlsCert: { key: string; cert: string } | null | undefined;

function getSelfSignedTlsCert(): { key: string; cert: string } | null {
	if (cachedTlsCert !== undefined) return cachedTlsCert;
	const dir = mkdtempSync(join(tmpdir(), "s2-tls-test-"));
	try {
		const keyPath = join(dir, "key.pem");
		const certPath = join(dir, "cert.pem");
		execFileSync(
			"openssl",
			[
				"req",
				"-x509",
				"-newkey",
				"ec",
				"-pkeyopt",
				"ec_paramgen_curve:prime256v1",
				"-keyout",
				keyPath,
				"-out",
				certPath,
				"-days",
				"1",
				"-nodes",
				"-subj",
				"/CN=127.0.0.1",
				"-addext",
				"subjectAltName=IP:127.0.0.1",
			],
			{ stdio: "ignore" },
		);
		cachedTlsCert = {
			key: readFileSync(keyPath, "utf8"),
			cert: readFileSync(certPath, "utf8"),
		};
	} catch {
		cachedTlsCert = null;
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
	return cachedTlsCert;
}

async function serveSecureHttp2(
	onStream: (stream: ServerHttp2Stream, headers: IncomingHttpHeaders) => void,
) {
	const creds = getSelfSignedTlsCert();
	if (!creds) {
		throw new Error("openssl is required to run local TLS HTTP/2 tests");
	}
	const server = createSecureHttp2Server({ key: creds.key, cert: creds.cert });
	const openSessions = new Set<ServerHttp2Session>();
	server.on("sessionError", () => {});
	server.on("session", (session) => {
		openSessions.add(session);
		session.on("error", () => {});
		session.on("close", () => openSessions.delete(session));
	});
	server.on("stream", (stream, headers) => {
		stream.on("error", () => {});
		onStream(stream as ServerHttp2Stream, headers);
	});
	const origin = await new Promise<string>((resolve) => {
		server.listen(0, "127.0.0.1", () => {
			const { port } = server.address() as AddressInfo;
			resolve(`https://127.0.0.1:${port}`);
		});
	});
	return {
		origin,
		close: () =>
			new Promise<void>((resolve) => {
				for (const session of openSessions) session.destroy();
				server.close(() => resolve());
			}),
	};
}

// spec: r1 C7, C12, C13
describe("userAgentSuffix and withUserAgentSuffix", () => {
	it("validates userAgentSuffix across constructors and handles, honoring C12 closed-stream ordering", async () => {
		const s2 = new S2({
			accessToken: "test-token",
			forceTransport: "fetch",
			retry: { maxAttempts: 1 },
		});
		cleanup(async () => s2.close());
		const basin = s2.basin("test-basin");
		const stream = basin.stream("events");

		for (const bad of [
			"",
			" ",
			" lead",
			"trail ",
			"a\tb",
			"a\nb",
			"a\rb",
			"a\x00b",
			"a\x7fb",
			"café/1.0",
			123,
		]) {
			const suffix = bad as string;
			expect(
				() => new S2({ accessToken: "t", userAgentSuffix: suffix }),
			).toThrow(ValidationError);
			expect(() => directBasin({ userAgentSuffix: suffix })).toThrow(
				ValidationError,
			);
			expect(() => s2.withUserAgentSuffix(suffix)).toThrow(ValidationError);
			expect(() => basin.withUserAgentSuffix(suffix)).toThrow(ValidationError);
			expect(() => stream.withUserAgentSuffix(suffix)).toThrow(ValidationError);
		}

		// Constructors reject null; withUserAgentSuffix rejects explicit undefined.
		expect(
			() =>
				new S2({
					accessToken: "t",
					userAgentSuffix: null as unknown as string,
				}),
		).toThrow(ValidationError);
		expect(() =>
			directBasin({ userAgentSuffix: null as unknown as string }),
		).toThrow(ValidationError);
		for (const handle of [s2, basin, stream]) {
			expect(() =>
				handle.withUserAgentSuffix(undefined as unknown as string),
			).toThrow(ValidationError);
		}

		for (const good of ["x", "my-gateway/1.2.3 (prod)", "a  b", "!~"]) {
			expect(s2.withUserAgentSuffix(good)).toBeInstanceOf(S2);
		}

		const closedStream = basin.stream("closed-stream");
		await closedStream.close();
		expect(() => closedStream.withUserAgentSuffix("bad\nua")).toThrow(
			ValidationError,
		);
		expect(() =>
			closedStream.withUserAgentSuffix(undefined as unknown as string),
		).toThrow(ValidationError);
		expect(() => closedStream.withUserAgentSuffix("gw/1.0")).toThrow(
			ClientClosedError,
		);
		expect(() => closedStream.withUserAgentSuffix(null)).toThrow(
			ClientClosedError,
		);
	});

	it("inherits, replaces, and suppresses User-Agent across fetch unary, sessions, and requestEncoded", async () => {
		const seenUa: Array<string | undefined> = [];
		const server = await serveHttp1((req, res) => {
			seenUa.push(req.headers["user-agent"]);
			req.resume();
			req.on("end", () => {
				if (req.headers.accept === "text/event-stream") {
					res.writeHead(200, { "content-type": "text/event-stream" });
					res.end(
						'event: batch\ndata: {"records":[{"seq_num":0,"timestamp":1,"body":"ok"}],"tail":{"seq_num":1,"timestamp":1}}\n\ndata: [DONE]\n\n',
					);
				} else if (req.method === "POST") {
					res.writeHead(200, { "content-type": "application/json" });
					res.end(
						JSON.stringify({
							start: { seq_num: 0, timestamp: 1 },
							end: { seq_num: 1, timestamp: 1 },
							tail: { seq_num: 1, timestamp: 1 },
						}),
					);
				} else if (req.url?.includes("/records/tail")) {
					res.writeHead(200, { "content-type": "application/json" });
					res.end(JSON.stringify({ tail: { seq_num: 1, timestamp: 1 } }));
				} else {
					res.writeHead(200, { "content-type": "application/json" });
					res.end(JSON.stringify({ basins: [], has_more: false }));
				}
			});
		});
		cleanup(server.close);

		const root = new S2({
			accessToken: "test-token",
			endpoints: { account: server.origin, basin: server.origin },
			forceTransport: "fetch",
			retry: { maxAttempts: 1 },
			userAgentSuffix: "gw/1.0 (edge)",
		});
		cleanup(async () => root.close());

		const inherited = root
			.withAccessToken("tok-2")
			.withTiming({ onAppend: () => {} })
			.withOnResponse(() => {});
		await inherited.basins.list();

		const inheritedBasin = inherited.basin("test-basin");
		const inheritedStream = inheritedBasin.stream("events");
		await inheritedStream.checkTail();

		const readSession = await inheritedStream.readSession({
			start: { from: { seqNum: 0 } },
			stop: { limits: { count: 1 } },
		});
		for await (const _ of readSession) {
		}
		const appendSession = await inheritedStream.appendSession();
		await (await appendSession.submit(batch("a"))).ack();
		await appendSession.close();

		const replacedS2 = root.withUserAgentSuffix("gw/2.0");
		await replacedS2.basins.list();
		const clearedS2 = replacedS2.withUserAgentSuffix(null);
		await clearedS2.basins.list();

		const replacedBasin = inheritedBasin.withUserAgentSuffix("basin-gw/3.0");
		await replacedBasin.stream("events").checkTail();
		await replacedBasin.withUserAgentSuffix(null).stream("events").checkTail();

		const replacedStream = inheritedStream.withUserAgentSuffix("stream-gw/4.0");
		await replacedStream.checkTail();
		await replacedStream.withUserAgentSuffix(null).checkTail();

		await root.basins.list();

		expect(seenUa).toEqual([
			`${DEFAULT_USER_AGENT} gw/1.0 (edge)`,
			`${DEFAULT_USER_AGENT} gw/1.0 (edge)`,
			`${DEFAULT_USER_AGENT} gw/1.0 (edge)`,
			`${DEFAULT_USER_AGENT} gw/1.0 (edge)`,
			`${DEFAULT_USER_AGENT} gw/2.0`,
			DEFAULT_USER_AGENT,
			`${DEFAULT_USER_AGENT} basin-gw/3.0`,
			DEFAULT_USER_AGENT,
			`${DEFAULT_USER_AGENT} stream-gw/4.0`,
			DEFAULT_USER_AGENT,
			`${DEFAULT_USER_AGENT} gw/1.0 (edge)`,
		]);

		// Compressed Node HTTP/1.1 unary (requestEncoded) also sends custom User-Agent.
		seenUa.length = 0;
		const gzipClient = new S2({
			accessToken: "test-token",
			endpoints: { account: server.origin, basin: server.origin },
			forceTransport: "fetch",
			compression: "gzip",
			retry: { maxAttempts: 1 },
			userAgentSuffix: "gzip-gw/1.0",
		});
		cleanup(async () => gzipClient.close());
		await gzipClient.basin("test-basin").stream("events").checkTail();
		expect(seenUa).toEqual([`${DEFAULT_USER_AGENT} gzip-gw/1.0`]);

		// C13: close() on derived handle closes parent lifecycle too.
		clearedS2.close();
		await expect(root.basins.list()).rejects.toBeInstanceOf(ClientClosedError);
	});

	describe.skipIf(!supportsHttp2())("User-Agent over s2s HTTP/2", () => {
		it("sends custom User-Agent on s2s unary, readSession, and appendSession and shares the pool", async () => {
			const seenUa: Array<string | undefined> = [];
			const server = await serveHttp2((stream, headers) => {
				seenUa.push(headers["user-agent"]);
				if (headers["content-type"] === "s2s/proto") {
					if (headers[":method"] === "GET") {
						stream.respond({ ":status": 200, "content-type": "s2s/proto" });
						stream.end(s2sReadBatchFrame(0, "ok"));
						return;
					}
					stream.respond({ ":status": 200, "content-type": "s2s/proto" });
					stream.on("data", () => stream.write(s2sAckFrame(0, 1)));
					stream.on("end", () => stream.end());
					return;
				}
				stream.resume();
				stream.on("end", () => {
					stream.respond({
						":status": 200,
						"content-type": "application/json",
					});
					stream.end(JSON.stringify({ tail: { seq_num: 1, timestamp: 1 } }));
				});
			});
			cleanup(server.close);

			const root = new S2({
				accessToken: "test-token",
				endpoints: { account: server.origin, basin: server.origin },
				forceTransport: "s2s",
				retry: { maxAttempts: 1 },
				userAgentSuffix: "h2-gw/1.0",
			});
			cleanup(async () => root.close());

			const baseStream = root.basin("test-basin").stream("events");
			const derivedStream = baseStream.withUserAgentSuffix("h2-gw/2.0");
			const clearedStream = derivedStream.withUserAgentSuffix(null);

			await withinDeadline(baseStream.checkTail());
			await withinDeadline(derivedStream.checkTail());
			await withinDeadline(clearedStream.checkTail());
			expect(server.sessionCount()).toBe(1);

			const readSession = await derivedStream.readSession({
				start: { from: { seqNum: 0 } },
				stop: { limits: { count: 1 } },
			});
			for await (const _ of readSession) {
			}
			const appendSession = await derivedStream.appendSession();
			await withinDeadline((await appendSession.submit(batch("x"))).ack());
			await withinDeadline(appendSession.close());

			expect(seenUa).toEqual([
				`${DEFAULT_USER_AGENT} h2-gw/1.0`,
				`${DEFAULT_USER_AGENT} h2-gw/2.0`,
				DEFAULT_USER_AGENT,
				`${DEFAULT_USER_AGENT} h2-gw/2.0`,
				`${DEFAULT_USER_AGENT} h2-gw/2.0`,
			]);
		});

		it.skipIf(!getSelfSignedTlsCert())(
			"sends custom User-Agent and fires onResponse over local TLS HTTP/2 (auto-negotiated h2)",
			async () => {
				const prevTls = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
				process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
				cleanup(async () => {
					if (prevTls === undefined) {
						delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
					} else {
						process.env.NODE_TLS_REJECT_UNAUTHORIZED = prevTls;
					}
				});

				const seenUa: Array<string | undefined> = [];
				const server = await serveSecureHttp2((stream, headers) => {
					seenUa.push(headers["user-agent"]);
					if (headers["content-type"] === "s2s/proto") {
						if (headers[":method"] === "GET") {
							stream.respond({
								":status": 200,
								"content-type": "s2s/proto",
								"x-request-id": "tls-read-1",
							});
							stream.end(s2sReadBatchFrame(0, "tls-ok"));
							return;
						}
						stream.respond({
							":status": 200,
							"content-type": "s2s/proto",
							"x-request-id": "tls-append-1",
						});
						stream.on("data", () => stream.write(s2sAckFrame(0, 1)));
						stream.on("end", () => stream.end());
						return;
					}
					stream.resume();
					stream.on("end", () => {
						stream.respond({
							":status": 200,
							"content-type": "application/json",
							"x-request-id": "tls-unary-1",
						});
						stream.end(JSON.stringify({ tail: { seq_num: 7, timestamp: 1 } }));
					});
				});
				cleanup(server.close);

				const events: ResponseEvent[] = [];
				// Omit forceTransport to verify default HTTPS ALPN HTTP/2 path.
				const s2 = new S2({
					accessToken: "test-token",
					endpoints: { account: server.origin, basin: server.origin },
					retry: { maxAttempts: 1 },
					userAgentSuffix: "tls-gw/1.0",
					onResponse: (ev) => events.push(ev),
				});
				cleanup(async () => s2.close());

				const stream = s2.basin("test-basin").stream("events");
				expect((await withinDeadline(stream.checkTail())).tail.seqNum).toBe(7);

				const readSession = await stream.readSession({
					start: { from: { seqNum: 0 } },
					stop: { limits: { count: 1 } },
				});
				const records: string[] = [];
				for await (const rec of readSession) records.push(rec.body);
				expect(records).toEqual(["tls-ok"]);

				const appendSession = await stream.appendSession();
				await withinDeadline((await appendSession.submit(batch("tls"))).ack());
				await withinDeadline(appendSession.close());

				expect(seenUa).toEqual([
					`${DEFAULT_USER_AGENT} tls-gw/1.0`,
					`${DEFAULT_USER_AGENT} tls-gw/1.0`,
					`${DEFAULT_USER_AGENT} tls-gw/1.0`,
				]);
				expect(events).toEqual([
					{
						operation: "checkTail",
						basin: "test-basin",
						stream: "events",
						attempt: 1,
						status: 200,
						requestId: "tls-unary-1",
					},
					{
						operation: "readSession",
						basin: "test-basin",
						stream: "events",
						attempt: 1,
						status: 200,
						requestId: "tls-read-1",
					},
					{
						operation: "appendSession",
						basin: "test-basin",
						stream: "events",
						attempt: 1,
						status: 200,
						requestId: "tls-append-1",
					},
				]);
			},
		);
	});
});

// spec: r1 E2, E3
describe("ServerError.requestId", () => {
	it("preserves trimmed x-request-id across all ServerError subclasses, context attachment, fallbacks, and IndefiniteAppendError", async () => {
		let nextResponse: () => Response = () =>
			Response.json({ code: "other", message: "boom" }, { status: 500 });
		vi.stubGlobal("fetch", async () => nextResponse());

		const s2 = new S2({
			accessToken: "test-token",
			forceTransport: "fetch",
			retry: { maxAttempts: 1 },
		});
		cleanup(async () => s2.close());
		const stream = s2.basin("test-basin").stream("events");

		nextResponse = () =>
			Response.json(
				{ code: "stream_not_found", message: "missing" },
				{ status: 404, headers: { "x-request-id": "  req-plain-404  " } },
			);
		const plainErr = await stream.checkTail().catch((e) => e);
		expect(plainErr).toBeInstanceOf(ServerError);
		expect(plainErr.message).toContain(
			"checkTail (basin=test-basin, stream=events)",
		);
		expect(plainErr.requestId).toBe("req-plain-404");

		nextResponse = () =>
			Response.json(
				{ code: "other", message: "boom" },
				{ status: 500, headers: { "x-request-id": "   \t  " } },
			);
		expect(
			(await stream.checkTail().catch((e) => e)).requestId,
		).toBeUndefined();

		nextResponse = () =>
			Response.json(
				{ tail: { seq_num: 12, timestamp: 999 } },
				{ status: 416, headers: { "x-request-id": "req-416" } },
			);
		const err416 = await stream.read().catch((e) => e);
		expect(err416).toBeInstanceOf(ReadUnwrittenError);
		expect(err416.tail).toEqual({ seqNum: 12, timestamp: 999 });
		expect(err416.requestId).toBe("req-416");

		nextResponse = () =>
			Response.json(
				{ seq_num_mismatch: 42 },
				{ status: 412, headers: { "x-request-id": "req-seq-412" } },
			);
		const errSeq = await stream.append(batch()).catch((e) => e);
		expect(errSeq).toBeInstanceOf(SeqNumMismatchError);
		expect(errSeq.assignableSeqNum).toBe(42);
		expect(errSeq.requestId).toBe("req-seq-412");

		nextResponse = () =>
			Response.json(
				{ fencing_token_mismatch: "fence-tok" },
				{ status: 412, headers: { "x-request-id": "req-fence-412" } },
			);
		const errFence = await stream.append(batch()).catch((e) => e);
		expect(errFence).toBeInstanceOf(FencingTokenMismatchError);
		expect(errFence.currentFencingToken).toBe("fence-tok");
		expect(errFence.requestId).toBe("req-fence-412");

		nextResponse = () =>
			new Response(new Uint8Array([0xff, 0xfe, 0xfd]), {
				status: 500,
				headers: { "x-request-id": "req-bad-utf8" },
			});
		const badUtf8Err = await stream.checkTail().catch((e) => e);
		expect(badUtf8Err).toBeInstanceOf(ServerError);
		expect(badUtf8Err.requestId).toBe("req-bad-utf8");

		let appendAttempts = 0;
		vi.stubGlobal("fetch", async () => {
			appendAttempts++;
			if (appendAttempts === 1) {
				return Response.json(
					{ code: "unavailable", message: "try again" },
					{ status: 503, headers: { "x-request-id": "req-attempt-1" } },
				);
			}
			return Response.json(
				{ seq_num_mismatch: 5 },
				{ status: 412, headers: { "x-request-id": "req-attempt-2" } },
			);
		});
		const retryClient = new S2({
			accessToken: "test-token",
			forceTransport: "fetch",
			retry: {
				maxAttempts: 2,
				minBaseDelayMillis: 0,
				maxBaseDelayMillis: 0,
				appendRetryPolicy: "all",
			},
		});
		cleanup(async () => retryClient.close());
		const indefiniteErr = await retryClient
			.basin("test-basin")
			.stream("events")
			.append(batch())
			.catch((e) => e);
		expect(indefiniteErr).toBeInstanceOf(IndefiniteAppendError);
		const root = (indefiniteErr as IndefiniteAppendError).rootCause();
		expect(root).toBeInstanceOf(SeqNumMismatchError);
		expect((root as SeqNumMismatchError).requestId).toBe("req-attempt-2");
	});

	it("attaches opening response x-request-id to SSE terminal ServerError and ReadUnwrittenError", async () => {
		let ssePayload = "";
		let openingRequestId = "req-sse-1";
		const server = await serveHttp1((req, res) => {
			req.resume();
			req.on("end", () => {
				res.writeHead(200, {
					"content-type": "text/event-stream",
					"x-request-id": openingRequestId,
				});
				res.end(ssePayload);
			});
		});
		cleanup(server.close);

		const s2 = new S2({
			accessToken: "test-token",
			endpoints: { account: server.origin, basin: server.origin },
			forceTransport: "fetch",
			retry: { maxAttempts: 1 },
		});
		cleanup(async () => s2.close());
		const stream = s2.basin("test-basin").stream("events");

		ssePayload =
			'event: error\ndata: {"status":404,"code":"stream_not_found","message":"gone"}\n\n';
		openingRequestId = "  req-sse-404  ";
		const s1 = await stream.readSession({ start: { from: { seqNum: 0 } } });
		const sseErr1 = await withinDeadline(
			(async () => {
				for await (const _ of s1) {
				}
			})(),
		).catch((e) => e);
		expect(sseErr1).toBeInstanceOf(ServerError);
		expect(sseErr1.code).toBe("stream_not_found");
		expect(sseErr1.requestId).toBe("req-sse-404");

		ssePayload =
			'event: error\ndata: {"status":416,"tail":{"seq_num":9,"timestamp":123}}\n\n';
		openingRequestId = "req-sse-416";
		const s2Session = await stream.readSession({
			start: { from: { seqNum: 99 } },
		});
		const sseErr2 = await withinDeadline(
			(async () => {
				for await (const _ of s2Session) {
				}
			})(),
		).catch((e) => e);
		expect(sseErr2).toBeInstanceOf(ReadUnwrittenError);
		expect(sseErr2.tail).toEqual({ seqNum: 9, timestamp: 123 });
		expect(sseErr2.requestId).toBe("req-sse-416");
	});

	describe.skipIf(!supportsHttp2())("requestId over s2s HTTP/2", () => {
		it("preserves requestId (and retry-after-ms) on HTTP/2 session errors and terminal frames", async () => {
			type Mode =
				| "read-416"
				| "read-429-retry-after"
				| "read-terminal-404"
				| "append-412-seq"
				| "append-412-fence"
				| "append-terminal-412";
			let mode: Mode = "read-416";
			const server = await serveHttp2((stream, headers) => {
				const handle = () => {
					if (mode === "read-416") {
						stream.respond({ ":status": 416, "x-request-id": "h2-read-416" });
						stream.end(
							JSON.stringify({ tail: { seq_num: 3, timestamp: 500 } }),
						);
					} else if (mode === "read-429-retry-after") {
						stream.respond({
							":status": 429,
							"x-request-id": "h2-read-429",
							"retry-after-ms": "250",
						});
						stream.end(
							JSON.stringify({ code: "rate_limited", message: "slow down" }),
						);
					} else if (mode === "read-terminal-404") {
						stream.respond({
							":status": 200,
							"content-type": "s2s/proto",
							"x-request-id": "h2-read-term-404",
						});
						stream.end(
							s2sTerminalFrame(
								404,
								JSON.stringify({
									code: "stream_not_found",
									message: "deleted mid-read",
								}),
							),
						);
					} else if (mode === "append-412-seq") {
						stream.respond({
							":status": 412,
							"x-request-id": "h2-append-seq",
						});
						stream.end(JSON.stringify({ seq_num_mismatch: 11 }));
					} else if (mode === "append-412-fence") {
						stream.respond({
							":status": 412,
							"x-request-id": "h2-append-fence",
						});
						stream.end(JSON.stringify({ fencing_token_mismatch: "f-tok" }));
					} else {
						stream.respond({
							":status": 200,
							"content-type": "s2s/proto",
							"x-request-id": "h2-append-term-412",
						});
						stream.end(
							s2sTerminalFrame(412, JSON.stringify({ seq_num_mismatch: 19 })),
						);
					}
				};
				if (headers[":method"] === "POST") stream.once("data", handle);
				else handle();
			});
			cleanup(server.close);

			const s2 = new S2({
				accessToken: "test-token",
				endpoints: { account: server.origin, basin: server.origin },
				forceTransport: "s2s",
				retry: { maxAttempts: 1 },
			});
			cleanup(async () => s2.close());
			const stream = s2.basin("test-basin").stream("events");

			const readError = async (m: Mode) => {
				mode = m;
				const rs = await stream.readSession({ start: { from: { seqNum: 0 } } });
				return withinDeadline(
					(async () => {
						for await (const _ of rs) {
						}
					})(),
				).catch((e) => e);
			};
			const appendError = async (m: Mode) => {
				mode = m;
				const as = await stream.appendSession();
				return withinDeadline((await as.submit(batch("a"))).ack()).catch(
					(e) => e,
				);
			};

			const r416 = await readError("read-416");
			expect(r416).toBeInstanceOf(ReadUnwrittenError);
			expect(r416.requestId).toBe("h2-read-416");

			const r429 = await readError("read-429-retry-after");
			expect(r429).toBeInstanceOf(ServerError);
			expect(r429.requestId).toBe("h2-read-429");
			expect(retryAfterMillis(r429)).toBe(250);

			const rTerm = await readError("read-terminal-404");
			expect(rTerm).toBeInstanceOf(ServerError);
			expect(rTerm.code).toBe("stream_not_found");
			expect(rTerm.requestId).toBe("h2-read-term-404");

			const aSeq = await appendError("append-412-seq");
			expect(aSeq).toBeInstanceOf(SeqNumMismatchError);
			expect(aSeq.requestId).toBe("h2-append-seq");

			const aFence = await appendError("append-412-fence");
			expect(aFence).toBeInstanceOf(FencingTokenMismatchError);
			expect(aFence.requestId).toBe("h2-append-fence");

			const aTerm = await appendError("append-terminal-412");
			expect(aTerm).toBeInstanceOf(SeqNumMismatchError);
			expect(aTerm.requestId).toBe("h2-append-term-412");
		});
	});
});

// spec: r1 C12, C13, T12
describe("onResponse and withOnResponse", () => {
	it("validates, inherits, replaces, suppresses, and honors C12 closed-stream ordering", async () => {
		const s2 = new S2({
			accessToken: "test-token",
			forceTransport: "fetch",
			retry: { maxAttempts: 1 },
		});
		cleanup(async () => s2.close());
		const basin = s2.basin("test-basin");
		const stream = basin.stream("events");

		for (const bad of ["nope", 42, {}, []]) {
			const cb = bad as unknown as ResponseCallback;
			expect(() => new S2({ accessToken: "t", onResponse: cb })).toThrow(
				ValidationError,
			);
			expect(() => directBasin({ onResponse: cb })).toThrow(ValidationError);
			expect(() => s2.withOnResponse(cb)).toThrow(ValidationError);
			expect(() => basin.withOnResponse(cb)).toThrow(ValidationError);
			expect(() => stream.withOnResponse(cb)).toThrow(ValidationError);
		}

		expect(
			() =>
				new S2({
					accessToken: "t",
					onResponse: null as unknown as ResponseCallback,
				}),
		).toThrow(ValidationError);
		expect(() =>
			directBasin({ onResponse: null as unknown as ResponseCallback }),
		).toThrow(ValidationError);
		for (const handle of [s2, basin, stream]) {
			expect(() =>
				handle.withOnResponse(undefined as unknown as ResponseCallback),
			).toThrow(ValidationError);
		}

		const closedStream = basin.stream("closed-stream");
		await closedStream.close();
		expect(() =>
			closedStream.withOnResponse("bad" as unknown as ResponseCallback),
		).toThrow(ValidationError);
		expect(() =>
			closedStream.withOnResponse(undefined as unknown as ResponseCallback),
		).toThrow(ValidationError);
		expect(() => closedStream.withOnResponse(() => {})).toThrow(
			ClientClosedError,
		);
		expect(() => closedStream.withOnResponse(null)).toThrow(ClientClosedError);

		vi.stubGlobal("fetch", async () =>
			Response.json(
				{ tail: { seq_num: 1, timestamp: 1 } },
				{ headers: { "x-request-id": "req-1" } },
			),
		);
		const log: string[] = [];
		const root = new S2({
			accessToken: "test-token",
			forceTransport: "fetch",
			retry: { maxAttempts: 1 },
			onResponse: (ev) => log.push(`root:${ev.operation}:${ev.status}`),
		});
		cleanup(async () => root.close());

		const inherited = root
			.withAccessToken("tok-2")
			.withTiming({ onRead: () => {} })
			.withUserAgentSuffix("gw/1.0")
			.basin("test-basin")
			.stream("events");
		const replaced = inherited.withOnResponse((ev) =>
			log.push(`replaced:${ev.operation}:${ev.status}`),
		);
		const suppressed = replaced.withOnResponse(null);

		await inherited.checkTail();
		await replaced.checkTail();
		await suppressed.checkTail();

		expect(log).toEqual(["root:checkTail:200", "replaced:checkTail:200"]);
	});

	it("fires synchronously before body reading on 2xx, non-2xx, retries, requestEncoded, and fetch sessions, never on pre-response failures", async () => {
		const events: ResponseEvent[] = [];
		let bodyPulled = 0;

		vi.stubGlobal("fetch", async () => {
			const payload = new TextEncoder().encode(
				JSON.stringify({ tail: { seq_num: 3, timestamp: 1 } }),
			);
			let sent = false;
			const body = new ReadableStream<Uint8Array>(
				{
					pull(controller) {
						bodyPulled++;
						if (!sent) {
							sent = true;
							controller.enqueue(payload);
						}
						controller.close();
					},
				},
				{ highWaterMark: 0 },
			);
			return new Response(body, {
				status: 200,
				headers: {
					"content-type": "application/json",
					"x-request-id": "req-before-body",
				},
			});
		});

		let pulledAtCallback = -1;
		const earlyClient = new S2({
			accessToken: "test-token",
			forceTransport: "fetch",
			retry: { maxAttempts: 1 },
			onResponse: (ev) => {
				pulledAtCallback = bodyPulled;
				events.push(ev);
			},
		});
		cleanup(async () => earlyClient.close());
		await earlyClient.basin("test-basin").stream("events").checkTail();
		expect(pulledAtCallback).toBe(0);
		expect(bodyPulled).toBeGreaterThan(0);
		expect(events).toEqual([
			{
				operation: "checkTail",
				basin: "test-basin",
				stream: "events",
				attempt: 1,
				status: 200,
				requestId: "req-before-body",
			},
		]);
		vi.unstubAllGlobals();

		events.length = 0;
		let tailCalls = 0;
		const server = await serveHttp1((req, res) => {
			req.resume();
			req.on("end", () => {
				const url = req.url ?? "";
				if (req.method === "DELETE") {
					res.writeHead(404, {
						"content-type": "application/json",
						"x-request-id": "req-del-404",
					});
					res.end(
						JSON.stringify({
							code: "basin_not_found",
							message: "already gone",
						}),
					);
				} else if (req.headers.accept === "text/event-stream") {
					res.writeHead(200, {
						"content-type": "text/event-stream",
						"x-request-id": "req-sse-open",
					});
					res.write(
						'event: batch\ndata: {"records":[{"seq_num":0,"timestamp":1,"body":"a"}],"tail":{"seq_num":2,"timestamp":1}}\n\n',
					);
					res.write(
						'event: batch\ndata: {"records":[{"seq_num":1,"timestamp":1,"body":"b"}],"tail":{"seq_num":2,"timestamp":1}}\n\n',
					);
					res.write(
						'event: ping\ndata: {"tail":{"seq_num":2,"timestamp":1}}\n\n',
					);
					res.end("data: [DONE]\n\n");
				} else if (url.includes("/records/tail")) {
					tailCalls++;
					if (tailCalls === 1) {
						res.writeHead(503, {
							"content-type": "application/json",
							"x-request-id": "req-retry-1",
						});
						res.end(
							JSON.stringify({ code: "unavailable", message: "retry me" }),
						);
						return;
					}
					const body = JSON.stringify({ tail: { seq_num: 9, timestamp: 1 } });
					if (req.headers["accept-encoding"]?.includes("gzip")) {
						res.writeHead(200, {
							"content-type": "application/json",
							"content-encoding": "gzip",
							"x-request-id": "req-gzip-200",
						});
						res.end(gzipSync(body));
						return;
					}
					res.writeHead(200, {
						"content-type": "application/json",
						"x-request-id": "req-retry-2",
					});
					res.end(body);
				} else if (req.method === "POST") {
					res.writeHead(200, {
						"content-type": "application/json",
						"x-request-id": "req-append-200",
					});
					res.end(
						JSON.stringify({
							start: { seq_num: 0, timestamp: 1 },
							end: { seq_num: 1, timestamp: 1 },
							tail: { seq_num: 1, timestamp: 1 },
						}),
					);
				} else {
					res.writeHead(200, { "content-type": "application/json" });
					res.end(JSON.stringify({ basins: [], has_more: false }));
				}
			});
		});
		cleanup(server.close);

		const s2 = new S2({
			accessToken: "test-token",
			endpoints: { account: server.origin, basin: server.origin },
			forceTransport: "fetch",
			retry: { maxAttempts: 3, minBaseDelayMillis: 0, maxBaseDelayMillis: 0 },
			onResponse: (ev) => events.push(ev),
		});
		cleanup(async () => s2.close());

		const stream = s2.basin("test-basin").stream("events");
		await stream.checkTail();
		await s2.basins.delete({ basin: "test-basin" });

		const rs = await stream.readSession({
			start: { from: { seqNum: 0 } },
			stop: { limits: { count: 2 } },
		});
		const readBodies: string[] = [];
		for await (const rec of rs) readBodies.push(rec.body);
		expect(readBodies).toEqual(["a", "b"]);

		const as = await stream.appendSession();
		await (await as.submit(batch("x"))).ack();
		await as.close();

		const prod = await stream.producer({ lingerMillis: 0 });
		await (await prod.submit(AppendRecord.string({ body: "p" }))).ack();
		await prod.close();

		const gzipS2 = new S2({
			accessToken: "test-token",
			endpoints: { account: server.origin, basin: server.origin },
			forceTransport: "fetch",
			compression: "gzip",
			retry: { maxAttempts: 1 },
			onResponse: (ev) => events.push(ev),
		});
		cleanup(async () => gzipS2.close());
		await gzipS2.basin("test-basin").stream("events").checkTail();

		// Pre-response abort and transport error never fire onResponse.
		const preAborted = new AbortController();
		preAborted.abort();
		await expect(
			stream.checkTail({ signal: preAborted.signal }),
		).rejects.toThrow();
		vi.stubGlobal("fetch", async () => {
			throw Object.assign(new Error("connect ECONNREFUSED"), {
				code: "ECONNREFUSED",
			});
		});
		const unreachable = new S2({
			accessToken: "test-token",
			forceTransport: "fetch",
			retry: { maxAttempts: 1 },
			onResponse: (ev) => events.push(ev),
		});
		cleanup(async () => unreachable.close());
		await expect(unreachable.basins.list()).rejects.toThrow();

		expect(events).toEqual([
			{
				operation: "checkTail",
				basin: "test-basin",
				stream: "events",
				attempt: 1,
				status: 503,
				requestId: "req-retry-1",
			},
			{
				operation: "checkTail",
				basin: "test-basin",
				stream: "events",
				attempt: 2,
				status: 200,
				requestId: "req-retry-2",
			},
			{
				operation: "deleteBasin",
				basin: "test-basin",
				attempt: 1,
				status: 404,
				requestId: "req-del-404",
			},
			{
				operation: "readSession",
				basin: "test-basin",
				stream: "events",
				attempt: 1,
				status: 200,
				requestId: "req-sse-open",
			},
			{
				operation: "appendSession",
				basin: "test-basin",
				stream: "events",
				attempt: 1,
				status: 200,
				requestId: "req-append-200",
			},
			{
				operation: "producer",
				basin: "test-basin",
				stream: "events",
				attempt: 1,
				status: 200,
				requestId: "req-append-200",
			},
			{
				operation: "checkTail",
				basin: "test-basin",
				stream: "events",
				attempt: 1,
				status: 200,
				requestId: "req-gzip-200",
			},
		]);

		// Reentrant caller abort inside onResponse cancels body without hanging.
		let reentrantCancelled = false;
		const reentrantController = new AbortController();
		vi.stubGlobal("fetch", async () => {
			const body = new ReadableStream<Uint8Array>(
				{
					pull() {
						return new Promise(() => {});
					},
					cancel() {
						reentrantCancelled = true;
					},
				},
				{ highWaterMark: 0 },
			);
			return new Response(body, {
				status: 200,
				headers: { "content-type": "application/json" },
			});
		});
		const reentrantClient = new S2({
			accessToken: "test-token",
			forceTransport: "fetch",
			retry: { maxAttempts: 1 },
			onResponse: () => reentrantController.abort(),
		});
		cleanup(async () => reentrantClient.close());
		await expect(
			withinDeadline(
				reentrantClient
					.basin("test-basin")
					.stream("events")
					.checkTail({ signal: reentrantController.signal }),
			),
		).rejects.toMatchObject({ name: "AbortedError" });
		await waitFor(() => reentrantCancelled);
	});

	it("keeps concurrent calls sharing one AbortSignal isolated with zero onResponse cross-talk", async () => {
		const resolvers: Array<() => void> = [];
		vi.stubGlobal("fetch", (req: Request) => {
			const url = new URL(req.url);
			return new Promise<Response>((resolve) => {
				resolvers.push(() => {
					if (url.pathname.endsWith("/records/tail")) {
						resolve(
							Response.json(
								{ tail: { seq_num: 1, timestamp: 1 } },
								{ headers: { "x-request-id": "req-tail" } },
							),
						);
					} else if (req.method === "POST") {
						resolve(jsonAck(0, 1, { "x-request-id": "req-append" }));
					} else {
						resolve(
							Response.json(
								{ records: [], tail: { seq_num: 1, timestamp: 1 } },
								{ headers: { "x-request-id": "req-read" } },
							),
						);
					}
				});
			});
		});

		const events: ResponseEvent[] = [];
		const s2 = new S2({
			accessToken: "test-token",
			forceTransport: "fetch",
			retry: { maxAttempts: 1 },
			onResponse: (ev) => events.push(ev),
		});
		cleanup(async () => s2.close());
		const stream = s2.basin("test-basin").stream("events");
		const shared = new AbortController();

		const pending = Promise.all([
			stream.checkTail({ signal: shared.signal }),
			stream.read(
				{ start: { from: { seqNum: 0 } } },
				{ signal: shared.signal },
			),
			stream.append(batch("x"), { signal: shared.signal }),
		]);
		await waitFor(() => resolvers.length === 3);
		// Resolve out of submission order while all three share `shared.signal`.
		resolvers[2]!();
		resolvers[0]!();
		resolvers[1]!();
		await withinDeadline(pending);

		expect(events).toEqual([
			{
				operation: "append",
				basin: "test-basin",
				stream: "events",
				attempt: 1,
				status: 200,
				requestId: "req-append",
			},
			{
				operation: "checkTail",
				basin: "test-basin",
				stream: "events",
				attempt: 1,
				status: 200,
				requestId: "req-tail",
			},
			{
				operation: "read",
				basin: "test-basin",
				stream: "events",
				attempt: 1,
				status: 200,
				requestId: "req-read",
			},
		]);
	});

	it("emits per-page and per-retry onResponse events for listAll* pagination", async () => {
		let streamPage2Calls = 0;
		vi.stubGlobal("fetch", async (req: Request) => {
			const url = new URL(req.url);
			const startAfter = url.searchParams.get("start_after");
			if (url.pathname.endsWith("/basins")) {
				if (!startAfter) {
					return Response.json(
						{
							basins: [
								{
									name: "basin-aaa",
									created_at: "2026-01-01T00:00:00Z",
									state: "active",
								},
							],
							has_more: true,
						},
						{ headers: { "x-request-id": "basins-p1" } },
					);
				}
				return Response.json(
					{
						basins: [
							{
								name: "basin-bbb",
								created_at: "2026-01-01T00:00:00Z",
								state: "active",
							},
						],
						has_more: false,
					},
					{ headers: { "x-request-id": "basins-p2" } },
				);
			}
			if (!startAfter) {
				return Response.json(
					{
						streams: [{ name: "stream-1", created_at: "2026-01-01T00:00:00Z" }],
						has_more: true,
					},
					{ headers: { "x-request-id": "streams-p1" } },
				);
			}
			streamPage2Calls++;
			if (streamPage2Calls === 1) {
				return Response.json(
					{ code: "unavailable", message: "retry page 2" },
					{ status: 503, headers: { "x-request-id": "streams-p2-err" } },
				);
			}
			return Response.json(
				{
					streams: [{ name: "stream-2", created_at: "2026-01-01T00:00:00Z" }],
					has_more: false,
				},
				{ headers: { "x-request-id": "streams-p2-ok" } },
			);
		});

		const events: ResponseEvent[] = [];
		const s2 = new S2({
			accessToken: "test-token",
			forceTransport: "fetch",
			retry: { maxAttempts: 2, minBaseDelayMillis: 0, maxBaseDelayMillis: 0 },
			onResponse: (ev) => events.push(ev),
		});
		cleanup(async () => s2.close());

		const basins: string[] = [];
		for await (const b of s2.basins.listAll()) basins.push(b.name);
		expect(basins).toEqual(["basin-aaa", "basin-bbb"]);

		const streams: string[] = [];
		for await (const st of s2.basin("test-basin").streams.listAll()) {
			streams.push(st.name);
		}
		expect(streams).toEqual(["stream-1", "stream-2"]);

		expect(events).toEqual([
			{
				operation: "listAllBasins",
				attempt: 1,
				status: 200,
				requestId: "basins-p1",
			},
			{
				operation: "listAllBasins",
				attempt: 1,
				status: 200,
				requestId: "basins-p2",
			},
			{
				operation: "listAllStreams",
				basin: "test-basin",
				attempt: 1,
				status: 200,
				requestId: "streams-p1",
			},
			{
				operation: "listAllStreams",
				basin: "test-basin",
				attempt: 1,
				status: 503,
				requestId: "streams-p2-err",
			},
			{
				operation: "listAllStreams",
				basin: "test-basin",
				attempt: 2,
				status: 200,
				requestId: "streams-p2-ok",
			},
		]);
	});

	it("isolates callback exceptions, rejected promises, tampered .catch, and stateful .then getters", async () => {
		vi.stubGlobal("fetch", async () =>
			jsonAck(0, 1, { "x-request-id": "req-fault" }),
		);
		const s2 = new S2({
			accessToken: "test-token",
			forceTransport: "fetch",
			retry: { maxAttempts: 1 },
		});
		cleanup(async () => s2.close());
		const baseStream = s2.basin("test-basin").stream("faults");

		const unhandled: unknown[] = [];
		const onUnhandled = (reason: unknown) => unhandled.push(reason);
		process.on("unhandledRejection", onUnhandled);
		const prevDebug = createDebug.disable();
		createDebug.enable("s2:response");
		try {
			const callbacks: Array<() => unknown> = [
				() => {
					throw new Error("sync throw");
				},
				() => Promise.reject(new Error("async reject")),
				() => {
					const p = Promise.reject(new Error("tampered catch"));
					Object.defineProperty(p, "catch", {
						value: () => {
							throw new Error("catch threw");
						},
					});
					return p;
				},
				() => {
					let reads = 0;
					return {
						get then() {
							reads += 1;
							if (reads > 1) throw new Error("read then twice");
							return (_res: unknown, rej: (e: unknown) => void) =>
								rej(new Error("thenable reject"));
						},
					};
				},
				() => {
					throw {
						[Symbol.for("nodejs.util.inspect.custom")]() {
							throw new Error("inspect threw");
						},
					};
				},
			];
			for (const cb of callbacks) {
				const observed = baseStream.withOnResponse(
					cb as unknown as ResponseCallback,
				);
				expect((await observed.append(batch("x"))).end.seqNum).toBe(1);
			}
			await new Promise((resolve) => setTimeout(resolve, 20));
			expect(unhandled).toEqual([]);
		} finally {
			if (prevDebug) createDebug.enable(prevDebug);
			else createDebug.disable();
			process.off("unhandledRejection", onUnhandled);
		}
	});

	describe.skipIf(!supportsHttp2())("onResponse over s2s HTTP/2", () => {
		it("fires once per HTTP/2 unary retry and session open (never per s2s frame)", async () => {
			let unaryAttempts = 0;
			let readAttempts = 0;
			let appendAttempts = 0;
			let nextAckSeq = 0;

			const server = await serveHttp2((stream, headers) => {
				if (headers["content-type"] === "s2s/proto") {
					if (headers[":method"] === "GET") {
						readAttempts++;
						if (readAttempts === 1) {
							stream.respond({
								":status": 503,
								"x-request-id": "h2-read-503",
							});
							stream.end(
								JSON.stringify({ code: "unavailable", message: "retry" }),
							);
							return;
						}
						stream.respond({
							":status": 200,
							"content-type": "s2s/proto",
							"x-request-id": "h2-read-200",
						});
						stream.write(s2sReadBatchFrame(0, "a"));
						stream.end(s2sReadBatchFrame(1, "b"));
						return;
					}
					appendAttempts++;
					if (appendAttempts === 1) {
						stream.once("data", () => {
							stream.respond({
								":status": 429,
								"x-request-id": "h2-append-429",
							});
							stream.end(
								JSON.stringify({ code: "rate_limited", message: "retry" }),
							);
						});
						return;
					}
					stream.respond({
						":status": 200,
						"content-type": "s2s/proto",
						"x-request-id": "h2-append-200",
					});
					stream.on("data", () => {
						stream.write(s2sAckFrame(nextAckSeq, nextAckSeq + 1));
						nextAckSeq++;
					});
					stream.on("end", () => stream.end());
					return;
				}
				stream.resume();
				stream.on("end", () => {
					unaryAttempts++;
					if (unaryAttempts === 1) {
						stream.respond({
							":status": 503,
							"content-type": "application/json",
							"x-request-id": "h2-unary-503",
						});
						stream.end(
							JSON.stringify({ code: "unavailable", message: "retry" }),
						);
						return;
					}
					stream.respond({
						":status": 200,
						"content-type": "application/json",
						"x-request-id": "h2-unary-200",
					});
					stream.end(JSON.stringify({ tail: { seq_num: 2, timestamp: 1 } }));
				});
			});
			cleanup(server.close);

			const events: ResponseEvent[] = [];
			const s2 = new S2({
				accessToken: "test-token",
				endpoints: { account: server.origin, basin: server.origin },
				forceTransport: "s2s",
				retry: { maxAttempts: 3, minBaseDelayMillis: 0, maxBaseDelayMillis: 0 },
				onResponse: (ev) => events.push(ev),
			});
			cleanup(async () => s2.close());
			const stream = s2.basin("test-basin").stream("events");

			await withinDeadline(stream.checkTail());

			const rbs = await stream.readBatchSession({
				start: { from: { seqNum: 0 } },
				stop: { limits: { count: 2 } },
			});
			const received: string[] = [];
			for await (const b of rbs) {
				for (const r of b.records) received.push(r.body);
			}
			expect(received).toEqual(["a", "b"]);

			const as = await stream.appendSession();
			await withinDeadline((await as.submit(batch("first"))).ack());
			await withinDeadline((await as.submit(batch("second"))).ack());
			await withinDeadline(as.close());

			expect(events).toEqual([
				{
					operation: "checkTail",
					basin: "test-basin",
					stream: "events",
					attempt: 1,
					status: 503,
					requestId: "h2-unary-503",
				},
				{
					operation: "checkTail",
					basin: "test-basin",
					stream: "events",
					attempt: 2,
					status: 200,
					requestId: "h2-unary-200",
				},
				{
					operation: "readBatchSession",
					basin: "test-basin",
					stream: "events",
					attempt: 1,
					status: 503,
					requestId: "h2-read-503",
				},
				{
					operation: "readBatchSession",
					basin: "test-basin",
					stream: "events",
					attempt: 2,
					status: 200,
					requestId: "h2-read-200",
				},
				{
					operation: "appendSession",
					basin: "test-basin",
					stream: "events",
					attempt: 1,
					status: 429,
					requestId: "h2-append-429",
				},
				{
					operation: "appendSession",
					basin: "test-basin",
					stream: "events",
					attempt: 2,
					status: 200,
					requestId: "h2-append-200",
				},
			]);
		});
	});
});

// spec: r1 C15, E2, E3
describe("maxResponseBytes", () => {
	it("validates maxResponseBytes bounds", () => {
		for (const bad of [
			0,
			-1,
			1.5,
			Number.NaN,
			Number.POSITIVE_INFINITY,
			MAX_RESPONSE_BYTES + 1,
			null,
			"1024",
		]) {
			const limit = bad as number;
			expect(
				() => new S2({ accessToken: "t", maxResponseBytes: limit }),
			).toThrow(ValidationError);
			expect(() => directBasin({ maxResponseBytes: limit })).toThrow(
				ValidationError,
			);
		}
		new S2({ accessToken: "t", maxResponseBytes: 1 }).close();
		new S2({ accessToken: "t", maxResponseBytes: MAX_RESPONSE_BYTES }).close();
	});

	it("cancels oversized unary success bodies before decoding (keeping name === 'ProtocolError'), falls back cleanly on oversized error bodies, and does not cap streaming readSession", async () => {
		let cancelled = false;
		let pulls = 0;

		vi.stubGlobal("fetch", async () => {
			const stream = new ReadableStream<Uint8Array>(
				{
					pull(controller) {
						pulls++;
						if (pulls <= 2) {
							controller.enqueue(new Uint8Array(60).fill(0x20));
						} else {
							controller.close();
						}
					},
					cancel() {
						cancelled = true;
					},
				},
				{ highWaterMark: 0 },
			);
			return new Response(stream, {
				status: 200,
				headers: {
					"content-type": "application/json",
					"x-request-id": "req-too-big",
				},
			});
		});

		const events: ResponseEvent[] = [];
		const s2 = new S2({
			accessToken: "test-token",
			forceTransport: "fetch",
			retry: { maxAttempts: 2, minBaseDelayMillis: 0, maxBaseDelayMillis: 0 },
			maxResponseBytes: 100,
			onResponse: (ev) => events.push(ev),
		});
		cleanup(async () => s2.close());

		const derivedStream = s2
			.withAccessToken("tok-2")
			.withTiming({ onRead: () => {} })
			.withUserAgentSuffix("gw/1.0")
			.withOnResponse((ev) => events.push(ev))
			.basin("test-basin")
			.stream("events");

		const err = await derivedStream.checkTail().catch((e) => e);
		expect(err).toBeInstanceOf(ResponseTooLargeError);
		expect(err).toBeInstanceOf(ProtocolError);
		expect(err).toBeInstanceOf(S2Error);
		expect(err.name).toBe("ProtocolError");
		expect(err.maxResponseBytes).toBe(100);
		expect(err.isRetryable()).toBe(false);
		expect(err.message).toContain(
			"checkTail (basin=test-basin, stream=events)",
		);
		await waitFor(() => cancelled);
		expect(pulls).toBe(2);
		expect(events).toEqual([
			{
				operation: "checkTail",
				basin: "test-basin",
				stream: "events",
				attempt: 1,
				status: 200,
				requestId: "req-too-big",
			},
		]);

		// Content-Length exceeding maxResponseBytes rejects before pulling any body chunks.
		let clCancelled = false;
		let clPulls = 0;
		vi.stubGlobal("fetch", async () => {
			const body = new ReadableStream<Uint8Array>(
				{
					pull() {
						clPulls++;
						return new Promise(() => {});
					},
					cancel() {
						clCancelled = true;
					},
				},
				{ highWaterMark: 0 },
			);
			return new Response(body, {
				status: 200,
				headers: {
					"content-type": "application/json",
					"content-length": "500",
				},
			});
		});
		const clErr = await withinDeadline(derivedStream.checkTail()).catch(
			(e) => e,
		);
		expect(clErr).toBeInstanceOf(ResponseTooLargeError);
		expect(clErr.name).toBe("ProtocolError");
		await waitFor(() => clCancelled);
		expect(clPulls).toBe(0);

		// Oversized non-2xx error body cancels stream and falls back to plain ServerError with status + requestId.
		let errCancelled = false;
		let errPulls = 0;
		vi.stubGlobal("fetch", async () => {
			const body = new ReadableStream<Uint8Array>(
				{
					pull(controller) {
						errPulls++;
						if (errPulls === 1) {
							controller.enqueue(
								new TextEncoder().encode(
									JSON.stringify({ code: "invalid", message: "x".repeat(200) }),
								),
							);
						} else {
							controller.close();
						}
					},
					cancel() {
						errCancelled = true;
					},
				},
				{ highWaterMark: 0 },
			);
			return new Response(body, {
				status: 422,
				headers: {
					"content-type": "application/json",
					"x-request-id": "req-err-big",
				},
			});
		});
		const errBodyTooBig = await derivedStream.checkTail().catch((e) => e);
		expect(errBodyTooBig).toBeInstanceOf(ServerError);
		expect(errBodyTooBig).not.toBeInstanceOf(ResponseTooLargeError);
		expect(errBodyTooBig.status).toBe(422);
		expect(errBodyTooBig.code).toBeUndefined();
		expect(errBodyTooBig.serverMessage).toBe("422");
		expect(errBodyTooBig.requestId).toBe("req-err-big");
		await waitFor(() => errCancelled);

		// Long-lived fetch SSE readSession is NOT capped cumulatively by maxResponseBytes.
		vi.stubGlobal("fetch", async () => {
			const payload = [
				`event: batch\ndata: {"records":[{"seq_num":0,"timestamp":1,"body":"${"a".repeat(80)}"}],"tail":{"seq_num":2,"timestamp":1}}\n\n`,
				`event: batch\ndata: {"records":[{"seq_num":1,"timestamp":1,"body":"${"b".repeat(80)}"}],"tail":{"seq_num":2,"timestamp":1}}\n\n`,
				"data: [DONE]\n\n",
			].join("");
			return new Response(payload, {
				status: 200,
				headers: { "content-type": "text/event-stream" },
			});
		});
		const rs = await derivedStream.readSession({
			start: { from: { seqNum: 0 } },
			stop: { limits: { count: 2 } },
		});
		const bodies: string[] = [];
		for await (const rec of rs) bodies.push(rec.body);
		expect(bodies).toEqual(["a".repeat(80), "b".repeat(80)]);
	});

	it.skipIf(detectRuntime() !== "node")(
		"enforces maxResponseBytes on compressed Node requestEncoded responses (decompressed size)",
		async () => {
			const compressed = gzipSync(
				JSON.stringify({
					tail: { seq_num: 1, timestamp: 1 },
					padding: "x".repeat(4096),
				}),
			);
			expect(compressed.byteLength).toBeLessThan(200);

			const server = await serveHttp1((req, res) => {
				req.resume();
				req.on("end", () => {
					res.writeHead(200, {
						"content-type": "application/json",
						"content-encoding": "gzip",
						"x-request-id": "req-zip-bomb",
					});
					res.end(compressed);
				});
			});
			cleanup(server.close);

			const s2 = new S2({
				accessToken: "test-token",
				endpoints: { account: server.origin, basin: server.origin },
				forceTransport: "fetch",
				compression: "gzip",
				retry: { maxAttempts: 1 },
				maxResponseBytes: 256,
			});
			cleanup(async () => s2.close());

			const err = await s2
				.basin("test-basin")
				.stream("events")
				.checkTail()
				.catch((e) => e);
			expect(err).toBeInstanceOf(ResponseTooLargeError);
			expect(err).toBeInstanceOf(ProtocolError);
			expect(err.name).toBe("ProtocolError");
			expect(err.maxResponseBytes).toBe(256);
		},
	);

	describe.skipIf(!supportsHttp2())("maxResponseBytes over s2s HTTP/2", () => {
		it("enforces maxResponseBytes on unary HTTP/2 and s2s opening error bodies (plain + gzip 412/416) while leaving 200 readSession uncapped", async () => {
			type Mode =
				| "unary-200"
				| "read-200"
				| "read-416-plain"
				| "read-416-gzip"
				| "append-412-plain"
				| "append-412-gzip";
			let mode: Mode = "unary-200";

			const big416 = JSON.stringify({
				tail: { seq_num: 3, timestamp: 500 },
				padding: "x".repeat(400),
			});
			const big412 = JSON.stringify({
				seq_num_mismatch: 11,
				padding: "x".repeat(400),
			});
			const gzip416 = gzipSync(big416);
			const gzip412 = gzipSync(big412);
			// Wire gzip payloads stay <= 100 bytes so decompression ceiling is exercised.
			expect(gzip416.byteLength).toBeLessThanOrEqual(100);
			expect(gzip412.byteLength).toBeLessThanOrEqual(100);

			const server = await serveHttp2((stream, headers) => {
				if (headers["content-type"] !== "s2s/proto") {
					stream.resume();
					stream.on("end", () => {
						stream.respond({
							":status": 200,
							"content-type": "application/json",
						});
						stream.end(
							JSON.stringify({ tail: { seq_num: 1, timestamp: 1 } }) +
								" ".repeat(200),
						);
					});
					return;
				}
				const reply = () => {
					if (mode === "read-200") {
						stream.respond({ ":status": 200, "content-type": "s2s/proto" });
						stream.write(s2sReadBatchFrame(0, "a".repeat(80)));
						stream.end(s2sReadBatchFrame(1, "b".repeat(80)));
					} else if (mode === "read-416-plain") {
						stream.respond({
							":status": 416,
							"x-request-id": "h2-416-plain-big",
						});
						stream.end(big416);
					} else if (mode === "read-416-gzip") {
						stream.respond({
							":status": 416,
							"content-encoding": "gzip",
							"x-request-id": "h2-416-gzip-big",
						});
						stream.end(gzip416);
					} else if (mode === "append-412-plain") {
						stream.respond({
							":status": 412,
							"x-request-id": "h2-412-plain-big",
						});
						stream.end(big412);
					} else if (mode === "append-412-gzip") {
						stream.respond({
							":status": 412,
							"content-encoding": "gzip",
							"x-request-id": "h2-412-gzip-big",
						});
						stream.end(gzip412);
					}
				};
				if (headers[":method"] === "POST") stream.once("data", reply);
				else reply();
			});
			cleanup(server.close);

			const makeStream = (compression: "none" | "gzip") => {
				const s2 = new S2({
					accessToken: "test-token",
					endpoints: { account: server.origin, basin: server.origin },
					forceTransport: "s2s",
					compression,
					retry: { maxAttempts: 1 },
					maxResponseBytes: 100,
				});
				cleanup(async () => s2.close());
				return s2.basin("test-basin").stream("events");
			};

			const plainStream = makeStream("none");
			const gzipStream = makeStream("gzip");

			// Unary 200 exceeding 100 bytes throws ResponseTooLargeError (name === "ProtocolError").
			mode = "unary-200";
			const unaryErr = await withinDeadline(plainStream.checkTail()).catch(
				(e) => e,
			);
			expect(unaryErr).toBeInstanceOf(ResponseTooLargeError);
			expect(unaryErr).toBeInstanceOf(ProtocolError);
			expect(unaryErr.name).toBe("ProtocolError");

			// 200 readSession streaming frames remain uncapped cumulatively.
			mode = "read-200";
			const rs = await plainStream.readSession({
				start: { from: { seqNum: 0 } },
				stop: { limits: { count: 2 } },
			});
			const bodies: string[] = [];
			for await (const rec of rs) bodies.push(rec.body);
			expect(bodies).toEqual(["a".repeat(80), "b".repeat(80)]);

			// Plain & gzip oversized 416 readSession opening responses fall back to plain ServerError preserving status & requestId.
			for (const [m, st, expectedReqId] of [
				["read-416-plain", plainStream, "h2-416-plain-big"],
				["read-416-gzip", gzipStream, "h2-416-gzip-big"],
			] as const) {
				mode = m;
				const err = await withinDeadline(
					(async () => {
						const session = await st.readSession({
							start: { from: { seqNum: 0 } },
						});
						for await (const _ of session) {
						}
					})(),
				).catch((e) => e);
				expect(err).toBeInstanceOf(ServerError);
				expect(err).not.toBeInstanceOf(ReadUnwrittenError);
				expect(err.status).toBe(416);
				expect(err.serverMessage).toBe("416");
				expect(err.requestId).toBe(expectedReqId);
			}

			// Plain & gzip oversized 412 appendSession opening responses fall back to plain ServerError preserving status & requestId.
			for (const [m, st, expectedReqId] of [
				["append-412-plain", plainStream, "h2-412-plain-big"],
				["append-412-gzip", gzipStream, "h2-412-gzip-big"],
			] as const) {
				mode = m;
				const as = await st.appendSession();
				const err = await withinDeadline(
					(await as.submit(batch("a"))).ack(),
				).catch((e) => e);
				expect(err).toBeInstanceOf(ServerError);
				expect(err).not.toBeInstanceOf(SeqNumMismatchError);
				expect(err.status).toBe(412);
				expect(err.serverMessage).toBe("412");
				expect(err.requestId).toBe(expectedReqId);
			}
		});
	});
});

// spec: r1 C2
describe("basin.stream forceTransport validation", () => {
	it("rejects invalid forceTransport values on basin.stream() and new S2Basin()", () => {
		const s2 = new S2({ accessToken: "test-token" });
		cleanup(async () => s2.close());
		const basin = s2.basin("test-basin");

		for (const bad of ["invalid", "http2", "", null, 123]) {
			const forceTransport = bad as unknown as "fetch";
			expect(() => basin.stream("events", { forceTransport })).toThrow(
				ValidationError,
			);
			expect(() => directBasin({ forceTransport })).toThrow(ValidationError);
		}

		expect(() =>
			basin.stream("events", { forceTransport: "fetch" }),
		).not.toThrow();
		expect(() =>
			basin.stream("events", { forceTransport: "s2s" }),
		).not.toThrow();
		expect(() => basin.stream("events")).not.toThrow();
	});
});
