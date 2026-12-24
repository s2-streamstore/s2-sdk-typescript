import { constants as h2Constants } from "node:http2";
import net, { type AddressInfo, type Socket } from "node:net";
import { gzipSync } from "node:zlib";
import { create, toBinary } from "@bufbuild/protobuf";
import { describe, expect, it } from "vitest";
import { ConnectionLostError, ProtocolError, ServerError } from "../error.js";
import * as Proto from "../generated/proto/s2.js";
import { S2 } from "../index.js";
import {
	detectRuntime,
	refillsHttp2StreamsLate,
	supportsHttp2,
} from "../lib/stream/runtime.js";
import { AppendInput, AppendRecord } from "../types.js";
import { cleanupAfterEach, serveHttp2, withinDeadline } from "./helpers.js";

const cleanup = cleanupAfterEach();

const appendAck = Buffer.from(
	toBinary(
		Proto.AppendAckSchema,
		create(Proto.AppendAckSchema, {
			start: { seqNum: 0n, timestamp: 1n },
			end: { seqNum: 1n, timestamp: 1n },
			tail: { seqNum: 1n, timestamp: 1n },
		}),
	),
);

function client(
	origin: string,
	maxAttempts = 3,
	http2?: { initialStreamWindowSize: number },
) {
	const s2 = new S2({
		accessToken: "test",
		http2,
		endpoints: { account: origin, basin: origin },
		forceTransport: "s2s",
		retry: {
			maxAttempts,
			minBaseDelayMillis: 1,
			maxBaseDelayMillis: 5,
			appendRetryPolicy: "noSideEffects",
		},
	});
	cleanup(async () => s2.close());
	return s2.basin("test-basin").stream("events");
}

/** TCP relay that drops the client socket once `marker` has flushed to it. */
async function startDropRelay(targetOrigin: string) {
	const { hostname, port } = new URL(targetOrigin);
	const sockets = new Set<Socket>();
	let marker: Buffer | undefined;
	const server = net.createServer((socket) => {
		const upstream = net.connect(Number(port), hostname);
		let seen = Buffer.alloc(0);
		for (const s of [socket, upstream]) {
			sockets.add(s);
			s.on("error", () => {});
			s.on("close", () => sockets.delete(s));
		}
		socket.on("data", (chunk) => {
			if (!upstream.destroyed) upstream.write(chunk);
		});
		upstream.on("data", (chunk: Buffer) => {
			if (socket.destroyed) return;
			if (marker) {
				seen = Buffer.concat([seen, chunk]);
				if (seen.includes(marker)) {
					marker = undefined;
					seen = Buffer.alloc(0);
					socket.write(chunk, () => socket.destroy());
					return;
				}
			}
			socket.write(chunk);
		});
		socket.on("close", () => upstream.destroy());
		upstream.on("close", () => socket.destroy());
	});
	await new Promise<void>((resolve) =>
		server.listen(0, "127.0.0.1", () => resolve()),
	);
	const relayPort = (server.address() as AddressInfo).port;
	return {
		origin: `http://127.0.0.1:${relayPort}`,
		dropAfter: (bytes: Buffer) => {
			marker = bytes;
		},
		close: () =>
			new Promise<void>((resolve) => {
				for (const s of sockets) s.destroy();
				server.close(() => resolve());
			}),
	};
}

// Runtimes without usable HTTP/2 send unary calls with fetch.
describe.skipIf(!supportsHttp2())("unary calls over HTTP/2", () => {
	// spec: r1 C13
	it("share the client's HTTP/2 connection with sessions", async () => {
		const server = await serveHttp2((stream, headers) => {
			if (headers["content-type"] === "s2s/proto") {
				stream.respond({ ":status": 200 });
				stream.end();
				return;
			}
			stream.respond({ ":status": 200, "content-type": "application/json" });
			stream.end(JSON.stringify({ tail: { seq_num: 5, timestamp: 1 } }));
		});
		cleanup(server.close);
		const stream = client(server.origin);

		const tails = await withinDeadline(
			Promise.all(Array.from({ length: 20 }, () => stream.checkTail())),
		);
		expect(server.sessionCount()).toBe(1);
		const session = await stream.readSession({ stop: { waitSecs: 0 } });
		for await (const _ of session) {
			// empty session ends cleanly
		}

		expect(tails.map((t) => t.tail.seqNum)).toEqual(Array(20).fill(5));
		expect(server.sessionCount()).toBe(refillsHttp2StreamsLate() ? 2 : 1);
	});

	it("receive a response larger than the configured stream window", async () => {
		const server = await serveHttp2((stream) => {
			stream.respond({ ":status": 200, "content-type": "application/json" });
			stream.end(
				JSON.stringify({ tail: { seq_num: 5, timestamp: 1 } }) +
					" ".repeat(300_000),
			);
		});
		cleanup(server.close);
		const stream = client(server.origin, 1, {
			initialStreamWindowSize: 65_535,
		});

		const { tail } = await withinDeadline(stream.checkTail());
		expect(tail.seqNum).toBe(5);
	});

	// spec: r1 T6, T6c
	it.each([
		[503, "server_draining"],
		[502, "hot_server"],
	] as const)("retire the pooled connection on %i %s", async (status, code) => {
		let attempts = 0;
		const server = await serveHttp2((stream) => {
			attempts++;
			if (attempts === 1) {
				stream.respond({
					":status": status,
					"content-type": "application/json",
				});
				stream.end(JSON.stringify({ code, message: code }));
				return;
			}
			stream.respond({ ":status": 200, "content-type": "application/json" });
			stream.end(JSON.stringify({ tail: { seq_num: 7, timestamp: 1 } }));
		});
		cleanup(server.close);
		const stream = client(server.origin);

		const tail = await withinDeadline(stream.checkTail());
		expect(tail.tail.seqNum).toBe(7);
		expect(attempts).toBe(2);
		expect(server.sessionCount()).toBe(2);
	});

	// spec: r1 T9, E2, C6
	it("reject truncated mid-body drops and cancel rejected bodies cleanly", async () => {
		let mode: "drop-proto" | "drop-503" | "bad-encoding" = "drop-proto";
		let relay!: Awaited<ReturnType<typeof startDropRelay>>;
		const server = await serveHttp2((stream) => {
			if (mode === "drop-proto") {
				stream.respond({
					":status": 200,
					"content-type": "application/protobuf",
				});
				const oneRecord = toBinary(
					Proto.ReadBatchSchema,
					create(Proto.ReadBatchSchema, {
						records: [
							{
								seqNum: 0n,
								timestamp: 1n,
								headers: [],
								body: new TextEncoder().encode("truncated-record"),
							},
						],
					}),
				);
				relay.dropAfter(Buffer.from("truncated-record"));
				stream.write(Buffer.from(oneRecord));
				return;
			}
			if (mode === "drop-503") {
				stream.respond({ ":status": 503, "content-type": "application/json" });
				relay.dropAfter(Buffer.from('draining"}'));
				stream.write('{"code":"server_draining","message":"draining"}');
				return;
			}
			stream.respond({
				":status": 200,
				"content-type": "application/json",
				"content-encoding": "gzip",
			});
			stream.end(
				gzipSync(JSON.stringify({ tail: { seq_num: 1, timestamp: 1 } })),
			);
		});
		cleanup(server.close);
		relay = await startDropRelay(server.origin);
		cleanup(relay.close);

		const stream = client(relay.origin, 1);

		mode = "drop-proto";
		const protoErr = await withinDeadline(
			stream.read({}, { as: "bytes" }),
		).catch((e) => e);
		expect(protoErr).toBeInstanceOf(ConnectionLostError);

		mode = "drop-503";
		const err503 = await withinDeadline(stream.checkTail()).catch((e) => e);
		expect(err503).toBeInstanceOf(ServerError);
		expect(err503).toMatchObject({ status: 503, code: undefined });

		mode = "bad-encoding";
		await expect(withinDeadline(stream.checkTail())).rejects.toBeInstanceOf(
			ProtocolError,
		);
	});

	// spec: r1 T9
	// Bun reports a peer's RST_STREAM as a clean close (rstCode 0, no error), so
	// a refused stream cannot be told apart from an ambiguous reset there.
	it.skipIf(detectRuntime() === "bun")(
		"retry a refused append under noSideEffects but not an ambiguous reset",
		async () => {
			const outcomes: Array<"refuse" | "reset" | "ack"> = [];
			let attempts = 0;
			const server = await serveHttp2((stream) => {
				attempts++;
				const outcome = outcomes.shift() ?? "ack";
				if (outcome === "refuse") {
					stream.close(h2Constants.NGHTTP2_REFUSED_STREAM);
				} else if (outcome === "reset") {
					stream.on("data", () =>
						stream.close(h2Constants.NGHTTP2_INTERNAL_ERROR),
					);
				} else {
					stream.resume();
					stream.on("end", () => {
						stream.respond({
							":status": 200,
							"content-type": "application/protobuf",
						});
						stream.end(appendAck);
					});
				}
			});
			cleanup(server.close);
			const stream = client(server.origin);
			const append = () =>
				withinDeadline(
					stream.append(
						AppendInput.create([
							AppendRecord.bytes({ body: new Uint8Array([1]) }),
						]),
					),
				);

			outcomes.push("refuse", "ack");
			await expect(append()).resolves.toMatchObject({ end: { seqNum: 1 } });
			expect(attempts).toBe(2);

			attempts = 0;
			outcomes.push("reset", "ack");
			await expect(append()).rejects.toMatchObject({
				name: "ConnectionLostError",
			});
			expect(attempts).toBe(1);
		},
	);
});
