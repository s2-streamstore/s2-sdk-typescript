import { inspect } from "node:util";
import { create, toBinary } from "@bufbuild/protobuf";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ClientClosedError, S2Error, ValidationError } from "../error.js";
import * as Proto from "../generated/proto/s2.js";
import { S2 } from "../index.js";
import {
	refillsHttp2StreamsLate,
	supportsHttp2,
} from "../lib/stream/runtime.js";
import { frameMessage } from "../lib/stream/transport/s2s/framing.js";
import { AppendInput, AppendRecord } from "../types.js";
import {
	cleanupAfterEach,
	s2sAckFrame,
	serveHttp2,
	withinDeadline,
} from "./helpers.js";

const cleanup = cleanupAfterEach();

afterEach(() => {
	vi.unstubAllGlobals();
});

// spec: r1 C1, C2, C10, C14, L3
it("rejects empty, non-string, and header-invalid access tokens across constructors and derived handles without echoing them", () => {
	const secret = "SECRET-TOKEN";
	const invalid: unknown[] = [
		"",
		" ",
		"\t",
		`${secret} `,
		`${secret}\t`,
		`${secret}\n`,
		`${secret}\r`,
		`${secret}\0`,
		`${secret}\x7f`,
		false,
		0,
		undefined,
		null,
	];

	const base = new S2({ accessToken: "base-token" });
	const baseBasin = base.basin("test-basin");
	const baseStream = baseBasin.stream("events");
	cleanup(async () => base.close());

	for (const accessToken of invalid) {
		const token = accessToken as string;
		const attempts: Array<[string, () => unknown]> = [
			["new S2", () => new S2({ accessToken: token })],
			["s2.withAccessToken", () => base.withAccessToken(token)],
			["basin.withAccessToken", () => baseBasin.withAccessToken(token)],
			["stream.withAccessToken", () => baseStream.withAccessToken(token)],
		];
		if (accessToken !== undefined) {
			attempts.push(
				["s2.basin", () => base.basin("test-basin", { accessToken: token })],
				[
					"basin.stream",
					() => baseBasin.stream("events", { accessToken: token }),
				],
			);
		}
		for (const [label, fn] of attempts) {
			let error: unknown;
			try {
				fn();
			} catch (e) {
				error = e;
			}
			expect(
				error,
				`${label} token=${JSON.stringify(accessToken)}`,
			).toBeInstanceOf(ValidationError);
			expect((error as S2Error).message).not.toContain(secret);
		}
	}

	expect(() => new S2({ accessToken: "t" })).not.toThrow();
	const derivedS2 = base.withAccessToken(secret);
	const derivedBasin = baseBasin.withAccessToken(secret);
	const derivedStream = baseStream.withAccessToken(secret);
	for (const handle of [derivedS2, derivedBasin, derivedStream]) {
		expect(inspect(handle, { depth: null })).not.toContain(secret);
		expect(
			inspect(handle, { depth: null, customInspect: false }),
		).not.toContain(secret);
		expect(JSON.stringify(handle)).not.toContain(secret);
	}
});

// spec: r1 C10, C14
it("snapshots accessToken options on derivation and applies overrides on fetch transport", async () => {
	const seen: Array<{ method: string; url: string; auth: string | null }> = [];
	vi.stubGlobal(
		"fetch",
		async (input: Request | string, init?: RequestInit) => {
			const request =
				input instanceof Request ? input : new Request(input, init);
			seen.push({
				method: request.method,
				url: request.url,
				auth: request.headers.get("authorization"),
			});
			if (request.headers.get("accept") === "text/event-stream") {
				const sse =
					'event: batch\ndata: {"records":[{"seq_num":0,"timestamp":1,"body":"hi"}],"tail":{"seq_num":1,"timestamp":1}}\n\nevent: done\ndata: [DONE]\n\n';
				return new Response(sse, {
					status: 200,
					headers: { "content-type": "text/event-stream" },
				});
			}
			if (request.url.endsWith("/records/tail")) {
				return Response.json({ tail: { seq_num: 7, timestamp: 1 } });
			}
			if (request.method === "POST") {
				return Response.json({
					start: { seq_num: 0, timestamp: 1 },
					end: { seq_num: 1, timestamp: 1 },
					tail: { seq_num: 1, timestamp: 1 },
				});
			}
			return Response.json({ streams: [], has_more: false });
		},
	);

	const base = new S2({
		accessToken: "base-token",
		forceTransport: "fetch",
		retry: { maxAttempts: 1 },
	});
	cleanup(async () => base.close());

	let basinReads = 0;
	const basinOpts = {
		get accessToken() {
			return ++basinReads === 1 ? "basin-snapshot" : "mutated-basin";
		},
	};
	const basin = base.basin("test-basin", basinOpts);
	expect(basinReads).toBe(1);

	let streamReads = 0;
	const streamOpts = {
		get accessToken() {
			return ++streamReads === 1 ? "stream-snapshot" : "mutated-stream";
		},
	};
	const stream = basin.stream("events", streamOpts);
	expect(streamReads).toBe(1);
	const derived = stream.withAccessToken("derived-fetch-token");

	await basin.streams.list();
	await stream.checkTail();

	const readSession = await derived.readSession({
		start: { from: { seqNum: 0 } },
		stop: { limits: { count: 1 } },
	});
	const readRecords: unknown[] = [];
	for await (const rec of readSession) readRecords.push(rec);
	expect(readRecords).toHaveLength(1);

	const appendSession = await derived.appendSession();
	const ticket = await appendSession.submit(
		AppendInput.create([AppendRecord.string({ body: "hello" })]),
	);
	await ticket.ack();
	await appendSession.close();

	expect(seen.map((r) => r.auth)).toEqual([
		"Bearer basin-snapshot",
		"Bearer stream-snapshot",
		"Bearer derived-fetch-token",
		"Bearer derived-fetch-token",
	]);
});

// spec: r1 C12, C13, C14
describe.skipIf(!supportsHttp2())("access token overrides over HTTP/2", () => {
	it("shares the client pool and lifecycle while isolating tokens and inheriting stream settings", async () => {
		type RecordedRequest = {
			method: string;
			path: string;
			auth: string | undefined;
			basin: string | undefined;
			encryptionKey: string | undefined;
			streamConfig: string | undefined;
			s2s: boolean;
		};
		const recorded: RecordedRequest[] = [];
		let releaseHeldRead!: () => void;
		const heldReadGate = new Promise<void>((resolve) => {
			releaseHeldRead = resolve;
		});

		const readFrame = (seqNum: number) =>
			Buffer.from(
				frameMessage({
					terminal: false,
					body: toBinary(
						Proto.ReadBatchSchema,
						create(Proto.ReadBatchSchema, {
							records: [
								{
									seqNum: BigInt(seqNum),
									timestamp: 1n,
									headers: [],
									body: new TextEncoder().encode(`rec-${seqNum}`),
								},
							],
							tail: { seqNum: BigInt(seqNum + 1), timestamp: 1n },
						}),
					),
				}),
			);
		const unaryAppendAck = Buffer.from(
			toBinary(
				Proto.AppendAckSchema,
				create(Proto.AppendAckSchema, {
					start: { seqNum: 0n, timestamp: 1n },
					end: { seqNum: 1n, timestamp: 1n },
					tail: { seqNum: 1n, timestamp: 1n },
				}),
			),
		);

		const server = await serveHttp2((stream, headers) => {
			const method = String(headers[":method"] ?? "");
			const path = String(headers[":path"] ?? "");
			const auth = headers.authorization;
			const s2s = headers["content-type"] === "s2s/proto";
			recorded.push({
				method,
				path,
				auth: typeof auth === "string" ? auth : undefined,
				basin:
					typeof headers["s2-basin"] === "string"
						? headers["s2-basin"]
						: undefined,
				encryptionKey:
					typeof headers["s2-encryption-key"] === "string"
						? headers["s2-encryption-key"]
						: undefined,
				streamConfig:
					typeof headers["s2-stream-config"] === "string"
						? headers["s2-stream-config"]
						: undefined,
				s2s,
			});

			if (path === "/v1/basins") {
				stream.respond({ ":status": 200, "content-type": "application/json" });
				stream.end(JSON.stringify({ basins: [], has_more: false }));
				return;
			}
			if (path === "/v1/streams") {
				stream.respond({ ":status": 200, "content-type": "application/json" });
				stream.end(JSON.stringify({ streams: [], has_more: false }));
				return;
			}
			if (path.endsWith("/records/tail")) {
				stream.respond({ ":status": 200, "content-type": "application/json" });
				stream.end(JSON.stringify({ tail: { seq_num: 42, timestamp: 1 } }));
				return;
			}
			if (s2s && method === "GET") {
				stream.respond({ ":status": 200, "content-type": "s2s/proto" });
				stream.write(readFrame(0));
				if (auth === "Bearer stream-opt-token") {
					void heldReadGate.then(() => {
						if (!stream.closed) {
							stream.write(readFrame(1));
							stream.end();
						}
					});
				} else {
					stream.end();
				}
				return;
			}
			if (s2s && method === "POST") {
				stream.respond({ ":status": 200, "content-type": "s2s/proto" });
				let acked = false;
				stream.on("data", () => {
					if (!acked) {
						acked = true;
						stream.write(s2sAckFrame(0, 1));
					}
				});
				stream.on("end", () => stream.end());
				return;
			}
			if (!s2s && method === "POST") {
				stream.resume();
				stream.on("end", () => {
					stream.respond({
						":status": 200,
						"content-type": "application/protobuf",
					});
					stream.end(unaryAppendAck);
				});
				return;
			}
			stream.respond({ ":status": 404, "content-type": "application/json" });
			stream.end(JSON.stringify({ code: "not_found", message: "not found" }));
		});
		cleanup(server.close);

		const baseS2 = new S2({
			accessToken: "base-token",
			endpoints: { account: server.origin, basin: server.origin },
			forceTransport: "s2s",
			retry: { maxAttempts: 1 },
		});
		cleanup(async () => baseS2.close());

		const derivedS2 = baseS2.withAccessToken("client-token");
		const optBasin = baseS2.basin("test-basin", {
			accessToken: "basin-opt-token",
		});
		const derivedBasin = baseS2
			.basin("test-basin")
			.withAccessToken("basin-method-token");
		const optStream = optBasin.stream("events", {
			accessToken: "stream-opt-token",
			encryptionKey: "AQIDBAUG",
			streamConfig: { storageClass: "express" },
		});

		// Open a read session BEFORE deriving a child stream with a different token.
		const heldSession = await withinDeadline(
			optStream.readSession({
				start: { from: { seqNum: 0 } },
				stop: { limits: { count: 2 } },
			}),
		);
		const heldIter = heldSession[Symbol.asyncIterator]();
		const first = await withinDeadline(heldIter.next());
		expect(first.done).toBe(false);
		expect(first.value?.seqNum).toBe(0);

		const derivedStream = optStream.withAccessToken("stream-method-token");
		const chainedStream = derivedStream.withEncryptionKey("BwgJCgsM");

		await withinDeadline(baseS2.basins.list());
		await withinDeadline(derivedS2.basins.list());
		await withinDeadline(optBasin.streams.list());
		await withinDeadline(derivedBasin.streams.list());
		await withinDeadline(optStream.checkTail());
		await withinDeadline(
			derivedStream.append(
				AppendInput.create([AppendRecord.bytes({ body: new Uint8Array([1]) })]),
			),
		);
		await withinDeadline(
			chainedStream.append(
				AppendInput.create([AppendRecord.bytes({ body: new Uint8Array([2]) })]),
			),
		);

		const derivedRead = await withinDeadline(
			derivedStream.readSession({
				start: { from: { seqNum: 0 } },
				stop: { limits: { count: 1 } },
			}),
		);
		const derivedReadRecords: number[] = [];
		for await (const rec of derivedRead) derivedReadRecords.push(rec.seqNum);
		expect(derivedReadRecords).toEqual([0]);

		const derivedAppend = await withinDeadline(derivedStream.appendSession());
		const ticket = await withinDeadline(
			derivedAppend.submit(
				AppendInput.create([AppendRecord.bytes({ body: new Uint8Array([3]) })]),
			),
		);
		await withinDeadline(ticket.ack());
		await withinDeadline(derivedAppend.close());

		// The already-opened session on `optStream` finishes with its original token.
		releaseHeldRead();
		const second = await withinDeadline(heldIter.next());
		expect(second.done).toBe(false);
		expect(second.value?.seqNum).toBe(1);
		expect((await withinDeadline(heldIter.next())).done).toBe(true);

		// All unary calls and sessions share the single pooled connection on Node.js
		// (Bun < 1.5 isolates each s2s session onto its own connection while unary calls share one).
		expect(server.sessionCount()).toBe(refillsHttp2StreamsLate() ? 4 : 1);

		expect(recorded).toEqual([
			{
				method: "GET",
				path: "/v1/streams/events/records?seq_num=0&count=2",
				auth: "Bearer stream-opt-token",
				basin: "test-basin",
				encryptionKey: "AQIDBAUG",
				streamConfig: '{"storage_class":"express"}',
				s2s: true,
			},
			{
				method: "GET",
				path: "/v1/basins",
				auth: "Bearer base-token",
				basin: undefined,
				encryptionKey: undefined,
				streamConfig: undefined,
				s2s: false,
			},
			{
				method: "GET",
				path: "/v1/basins",
				auth: "Bearer client-token",
				basin: undefined,
				encryptionKey: undefined,
				streamConfig: undefined,
				s2s: false,
			},
			{
				method: "GET",
				path: "/v1/streams",
				auth: "Bearer basin-opt-token",
				basin: "test-basin",
				encryptionKey: undefined,
				streamConfig: undefined,
				s2s: false,
			},
			{
				method: "GET",
				path: "/v1/streams",
				auth: "Bearer basin-method-token",
				basin: "test-basin",
				encryptionKey: undefined,
				streamConfig: undefined,
				s2s: false,
			},
			{
				method: "GET",
				path: "/v1/streams/events/records/tail",
				auth: "Bearer stream-opt-token",
				basin: "test-basin",
				encryptionKey: undefined,
				streamConfig: '{"storage_class":"express"}',
				s2s: false,
			},
			{
				method: "POST",
				path: "/v1/streams/events/records",
				auth: "Bearer stream-method-token",
				basin: "test-basin",
				encryptionKey: "AQIDBAUG",
				streamConfig: '{"storage_class":"express"}',
				s2s: false,
			},
			{
				method: "POST",
				path: "/v1/streams/events/records",
				auth: "Bearer stream-method-token",
				basin: "test-basin",
				encryptionKey: "BwgJCgsM",
				streamConfig: '{"storage_class":"express"}',
				s2s: false,
			},
			{
				method: "GET",
				path: "/v1/streams/events/records?seq_num=0&count=1",
				auth: "Bearer stream-method-token",
				basin: "test-basin",
				encryptionKey: "AQIDBAUG",
				streamConfig: '{"storage_class":"express"}',
				s2s: true,
			},
			{
				method: "POST",
				path: "/v1/streams/events/records",
				auth: "Bearer stream-method-token",
				basin: "test-basin",
				encryptionKey: "AQIDBAUG",
				streamConfig: '{"storage_class":"express"}',
				s2s: true,
			},
		]);

		// Closing a stream handle prevents deriving new handles from it while leaving siblings live.
		await optStream.close();
		expect(() => optStream.withAccessToken("")).toThrow(ValidationError);
		expect(() => optStream.withAccessToken("later-token")).toThrow(
			ClientClosedError,
		);
		await expect(
			withinDeadline(derivedStream.checkTail()),
		).resolves.toMatchObject({ tail: { seqNum: 42 } });

		// Closing any derived S2 client closes the shared client, pool, and all derived handles.
		derivedS2.close();
		await expect(baseS2.basins.list()).rejects.toBeInstanceOf(
			ClientClosedError,
		);
		await expect(derivedBasin.streams.list()).rejects.toBeInstanceOf(
			ClientClosedError,
		);
		await expect(derivedStream.checkTail()).rejects.toBeInstanceOf(
			ClientClosedError,
		);
		await expect(derivedStream.readSession()).rejects.toBeInstanceOf(
			ClientClosedError,
		);
	});
});
