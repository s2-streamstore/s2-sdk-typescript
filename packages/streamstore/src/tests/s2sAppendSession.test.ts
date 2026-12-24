import type { ServerHttp2Stream } from "node:http2";
import { fromBinary } from "@bufbuild/protobuf";
import { describe, expect, it, vi } from "vitest";
import type { RetryConfig } from "../common.js";
import * as Proto from "../generated/proto/s2.js";
import * as Redacted from "../lib/redacted.js";
import { decompressFrameBody } from "../lib/stream/transport/s2s/compression.js";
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
	sleep,
	waitFor,
	withinDeadline,
} from "./helpers.js";

const TEST_TIMEOUT_MS = 15_000;

const cleanup = cleanupAfterEach();

/**
 * An s2s append session on a server that records each record's body, and
 * acks batches in order once it has received `ackAfter` of them. The first
 * HTTP/2 stream opens `holdFirstStreamMs` late.
 */
async function sessionOnServer({
	ackAfter = 1,
	retry,
	holdFirstStreamMs = 0,
}: {
	ackAfter?: number;
	retry?: RetryConfig;
	holdFirstStreamMs?: number;
} = {}) {
	const bodies: string[] = [];
	const server = await serveHttp2((stream) => {
		stream.respond({ ":status": 200 });
		const parser = new S2SFrameParser();
		const unacked: number[] = [];
		let received = 0;
		let seqNum = 0;
		stream.on("data", (chunk: Buffer) => {
			parser.push(chunk);
			for (
				let frame = parser.parseFrame();
				frame;
				frame = parser.parseFrame()
			) {
				const input = fromBinary(
					Proto.AppendInputSchema,
					decompressFrameBody(frame.body, frame.compression),
				);
				for (const record of input.records) {
					bodies.push(new TextDecoder().decode(record.body));
				}
				unacked.push(input.records.length);
				received++;
			}
			if (received < ackAfter) return;
			for (const count of unacked.splice(0)) {
				stream.write(s2sAckFrame(seqNum, seqNum + count));
				seqNum += count;
			}
		});
		stream.on("end", () => stream.end());
	});
	cleanup(server.close);
	const transport = new S2STransport({
		baseUrl: `${server.origin}/v1`,
		accessToken: Redacted.make("token"),
		compression: "gzip",
		retry: { requestTimeoutMillis: 10_000, ...retry },
	});
	// Also closes the session.
	cleanup(() => withinDeadline(transport.close()));
	if (holdFirstStreamMs > 0) {
		const internals = transport as unknown as {
			openH2Stream: (headers: unknown) => Promise<unknown>;
		};
		const openH2Stream = internals.openH2Stream.bind(transport);
		internals.openH2Stream = async (headers) => {
			internals.openH2Stream = openH2Stream;
			await sleep(holdFirstStreamMs);
			return openH2Stream(headers);
		};
	}
	const session = await transport.makeAppendSession("events");
	return { session, bodies };
}

const batch = (body: string) =>
	AppendInput.create([AppendRecord.string({ body })]);

describe("s2s append session", () => {
	it(
		"writes batches in the order they were submitted, compressed or not",
		async () => {
			const { session, bodies } = await sessionOnServer();
			const compressed = "a".repeat(2_000);

			const tickets = await Promise.all([
				session.submit(batch(compressed)),
				session.submit(batch("b")),
			]);
			const acks = await withinDeadline(
				Promise.all(tickets.map((ticket) => ticket.ack())),
			);
			expect(bodies).toEqual([compressed, "b"]);
			expect(acks.map((ack) => ack.start.seqNum)).toEqual([0, 1]);
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"sends a batch submitted while another awaits its ack",
		async () => {
			// A retry after the default timeout cannot stand in for pipelining.
			const { session, bodies } = await sessionOnServer({ ackAfter: 2 });

			const first = await session.submit(batch("a"));
			await waitFor(() => bodies.length === 1);
			const second = await session.submit(batch("b"));
			await withinDeadline(Promise.all([first.ack(), second.ack()]));
			expect(bodies).toEqual(["a", "b"]);
		},
		TEST_TIMEOUT_MS,
	);

	// spec: r1 T6a, T6b, T10
	it("ends an advised request before the final ack and releases it without waiting for EOF", async () => {
		let attempts = 0;
		const server = await serveHttp2((stream) => {
			stream.respond({ ":status": 200 });
			if (++attempts === 1) {
				stream.once("data", () =>
					stream.end(
						frameMessage({
							terminal: true,
							statusCode: 503,
							body: Buffer.from('{"code":"server_draining","message":"move"}'),
						}),
					),
				);
				return;
			}
			let received = 0;
			const parser = new S2SFrameParser();
			stream.on("data", (chunk: Buffer) => {
				parser.push(chunk);
				while (parser.parseFrame()) received++;
				if (received === 2) {
					const first = s2sAckFrame(0, 1);
					first[3] = first[3]! | 0x10;
					stream.write(first);
				}
			});
			stream.on("end", () => {
				if (!stream.destroyed) stream.write(s2sAckFrame(1, 2));
			});
		});
		cleanup(server.close);
		const transport = new S2STransport({
			baseUrl: server.origin + "/v1",
			accessToken: Redacted.make("token"),
			requestTimeoutMillis: 500,
			retry: { maxAttempts: 2, minBaseDelayMillis: 0, maxBaseDelayMillis: 0 },
		});
		cleanup(() => withinDeadline(transport.close()));
		const session = await transport.makeAppendSession("events");
		const a = await session.submit(batch("a"));
		const b = await session.submit(batch("b"));
		expect((await withinDeadline(a.ack())).end.seqNum).toBe(1);
		expect((await withinDeadline(b.ack())).end.seqNum).toBe(2);
		await waitFor(() => server.open() === 0);
		expect(attempts).toBe(2);
	});

	// spec: r1 A3, T9, T10
	it.each(["idle timeout", "clean end", "server error"])(
		"opens a fresh request on the next batch after %s",
		async (ending) => {
			const attempts: string[] = [];
			let next = 0;
			const server = await serveHttp2((stream, headers) => {
				attempts.push(String(headers["s2-attempt"]));
				stream.respond({ ":status": 200 });
				const parser = new S2SFrameParser();
				stream.on("data", (chunk: Buffer) => {
					parser.push(chunk);
					while (parser.parseFrame()) {
						const ack = s2sAckFrame(next, next + 1);
						next++;
						if (next === 2 && ending === "clean end") {
							stream.end(ack);
						} else if (next === 2 && ending === "server error") {
							const error = frameMessage({
								terminal: true,
								statusCode: 403,
								body: new TextEncoder().encode(
									'{"code":"permission_denied","message":"denied"}',
								),
							});
							stream.write(Buffer.concat([ack, error]));
						} else {
							// Keep the response open to check that the client resets the request.
							stream.write(ack);
						}
					}
				});
			});
			cleanup(server.close);
			const transport = new S2STransport({
				baseUrl: `${server.origin}/v1`,
				accessToken: Redacted.make("token"),
				retry: { maxAttempts: 1 },
			});
			cleanup(() => withinDeadline(transport.close()));
			const session = await transport.makeAppendSession("events");

			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
			try {
				await (await session.submit(batch("a"))).ack();
				await vi.advanceTimersByTimeAsync(89_999);
				await (await session.submit(batch("b"))).ack();
				if (ending === "idle timeout") {
					await vi.advanceTimersByTimeAsync(89_999);
					expect(server.open()).toBe(1);
					await vi.advanceTimersByTimeAsync(1);
				}
			} finally {
				vi.useRealTimers();
			}
			await waitFor(() => server.open() === 0, 1_000);
			expect(attempts).toEqual(["1"]);
			const ticket = await session.submit(batch("c"));
			expect((await withinDeadline(ticket.ack())).end.seqNum).toBe(3);
			expect(attempts).toEqual(["1", "1"]);
			expect(session.state().ackedBatches).toBe(3);
		},
	);

	// spec: r1 T7b, T7c
	it("gives the response and each oldest batch a full timeout", async () => {
		let request!: ServerHttp2Stream;
		let received = 0;
		const server = await serveHttp2((stream) => {
			request = stream;
			const parser = new S2SFrameParser();
			stream.on("data", (chunk: Buffer) => {
				parser.push(chunk);
				while (parser.parseFrame()) received++;
			});
			stream.on("end", () => stream.end());
		});
		cleanup(server.close);
		const timeoutMs = 10_000;
		const transport = new S2STransport({
			baseUrl: `${server.origin}/v1`,
			accessToken: Redacted.make("token"),
			retry: { maxAttempts: 1, requestTimeoutMillis: timeoutMs },
		});
		cleanup(() => withinDeadline(transport.close()));
		const session = await transport.makeAppendSession("events");

		const realSetTimeout = globalThis.setTimeout;
		const waitReal = async (condition: () => boolean, limitMs = 2_000) => {
			const deadline = Date.now() + limitMs;
			while (!condition()) {
				if (Date.now() > deadline) {
					throw new Error("condition not met in time");
				}
				await new Promise<void>((resolve) => realSetTimeout(resolve, 5));
			}
		};

		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const timerSpy = vi.spyOn(globalThis, "setTimeout");
		const timeoutTimers = () =>
			timerSpy.mock.calls.filter(([, ms]) => ms === timeoutMs).length;
		try {
			const first = await session.submit(batch("a"));
			const second = await session.submit(batch("b"));
			await waitReal(() => received === 2 && timeoutTimers() >= 1);

			// Each step gets a full timeout, while consecutive steps exceed it.
			await vi.advanceTimersByTimeAsync(timeoutMs - 1);
			request.respond({ ":status": 200 });
			await waitReal(() => timeoutTimers() >= 2);

			await vi.advanceTimersByTimeAsync(timeoutMs - 1);
			request.write(s2sAckFrame(0, 1));
			expect((await first.ack()).end.seqNum).toBe(1);
			await waitReal(() => timeoutTimers() >= 3);

			await vi.advanceTimersByTimeAsync(timeoutMs - 1);
			request.write(s2sAckFrame(1, 2));
			expect((await second.ack()).end.seqNum).toBe(2);
		} finally {
			timerSpy.mockRestore();
			vi.useRealTimers();
		}
	});

	// Issue #364: timing out while opening the stream could send a batch twice.
	// spec: r1 T7a, T7b
	it(
		"starts the request timeout after the HTTP/2 stream opens",
		async () => {
			const { session, bodies } = await sessionOnServer({
				holdFirstStreamMs: 600,
				retry: { requestTimeoutMillis: 200, maxAttempts: 1 },
			});

			const ticket = await session.submit(batch("a"));
			await withinDeadline(ticket.ack(), 5_000);
			expect(bodies).toEqual(["a"]);
		},
		TEST_TIMEOUT_MS,
	);

	/**
	 * Detail bug_499af59d: when an s2s append attempt fails and clears its
	 * pending acks while the server leaves the HTTP/2 stream open, recover()
	 * must reset the abandoned stream (`cancel: true`) instead of half-closing
	 * it, so transport.close() does not hang waiting for the stalled server.
	 */
	it(
		"resets a failed HTTP/2 append stream during retry recovery so close settles",
		async () => {
			let attempts = 0;
			const server = await serveHttp2((stream) => {
				attempts++;
				if (attempts === 1) {
					// A terminal 503 can be retried even if the peer never ends the response.
					stream.respond({ ":status": 200 });
					stream.write(
						Buffer.from(
							frameMessage({
								terminal: true,
								statusCode: 503,
								body: new Uint8Array(),
							}),
						),
					);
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
					maxAttempts: 2,
					minBaseDelayMillis: 1,
					maxBaseDelayMillis: 5,
					requestTimeoutMillis: 10_000,
				},
			});
			cleanup(() => withinDeadline(transport.close()));

			const session = await transport.makeAppendSession("events");
			const ticket = await session.submit(batch("a"));
			await withinDeadline(ticket.ack(), 5_000);
			expect(attempts).toBe(2);

			await withinDeadline(transport.close());
			await waitFor(() => server.open() === 0, 1000);
		},
		TEST_TIMEOUT_MS,
	);
});
