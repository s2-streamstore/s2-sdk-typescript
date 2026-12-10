import type { ServerResponse } from "node:http";
import type { ServerHttp2Stream } from "node:http2";
import net, { type AddressInfo } from "node:net";
import { expect, it, vi } from "vitest";
import { ConnectError, TimeoutError } from "../error.js";
import * as Proto from "../generated/proto/s2.js";
import { AppendInput, AppendRecord, S2 } from "../index.js";
import { frameMessage } from "../lib/stream/transport/s2s/framing.js";
import {
	cleanupAfterEach,
	serveHttp1,
	serveHttp2,
	withinDeadline,
} from "./helpers.js";

const cleanup = cleanupAfterEach();

function client(origin: string, requestTimeoutMillis = 150) {
	const s2 = new S2({
		accessToken: "token",
		endpoints: { account: origin, basin: origin },
		connectionTimeoutMillis: 150,
		requestTimeoutMillis,
		retry: { maxAttempts: 2, minBaseDelayMillis: 1, maxBaseDelayMillis: 2 },
	});
	cleanup(() => s2.close());
	return s2;
}

const input = () => AppendInput.create([AppendRecord.string({ body: "x" })]);

// spec: r1 T2a, T5b
it("repeats state-setting calls after any retryable error, and an unbounded read past maxAttempts", async () => {
	const seen: string[] = [];
	const server = await serveHttp1((req, res: ServerResponse) => {
		seen.push(`${req.method} ${req.url?.split("?")[0]}`);
		const read = req.url?.includes("/records");
		// Each state-setting call fails once; the read fails four times.
		const failures = seen.filter((path) => path === seen.at(-1)).length;
		if (failures <= (read ? 4 : 1)) {
			res.writeHead(500, { "content-type": "application/json" });
			res.end(JSON.stringify({ code: "storage", message: "boom" }));
		} else if (req.method === "DELETE") {
			res.writeHead(202).end();
		} else {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(
				JSON.stringify(
					read ? { records: [], tail: { seq_num: 0, timestamp: 0 } } : {},
				),
			);
		}
	});
	cleanup(server.close);
	const s2 = client(server.origin);
	const basin = s2.basin("my-basin");

	await withinDeadline(basin.streams.reconfigure({ stream: "s" }));
	await withinDeadline(basin.streams.delete({ stream: "s" }));
	await withinDeadline(s2.accessTokens.revoke({ id: "t" }));
	await withinDeadline(
		basin
			.stream("s", { forceTransport: "fetch" })
			.read({ start: { from: { seqNum: 0 } }, retryPolicy: "unbounded" }),
	);

	expect(seen.filter((path) => path.startsWith("PATCH")).length).toBe(2);
	expect(seen.filter((path) => path.startsWith("DELETE")).length).toBe(4);
	expect(seen.filter((path) => path.endsWith("/records")).length).toBe(5);
});

// spec: r1 T7a
it("fails an attempt with ConnectError when no connection is made in time", async () => {
	// Accepts TCP connections and never answers the TLS handshake.
	const sockets = new Set<net.Socket>();
	const server = net.createServer((socket) => {
		sockets.add(socket);
		socket.on("error", () => {});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	cleanup(
		() =>
			new Promise<void>((resolve) => {
				for (const socket of sockets) socket.destroy();
				server.close(() => resolve());
			}),
	);
	const origin = `https://127.0.0.1:${(server.address() as AddressInfo).port}`;
	const stream = client(origin, 5_000)
		.basin("my-basin")
		.stream("s", { forceTransport: "s2s" });

	const session = await stream.appendSession();
	await session.submit(input());
	const error = await withinDeadline(session.close().catch((e) => e));

	expect(error).toBeInstanceOf(ConnectError);
	expect(error.hasNoSideEffects()).toBe(true);
	expect(sockets.size).toBe(2);
});

// spec: r1 T7c
it("fails an append attempt whose oldest batch gets no ack in time", async () => {
	let requests = 0;
	const server = await serveHttp2((stream) => {
		requests++;
		stream.respond({ ":status": 200 });
	});
	cleanup(server.close);
	const stream = client(server.origin)
		.basin("my-basin")
		.stream("s", { forceTransport: "s2s" });

	// With nothing pending, an open session is not timed.
	const session = await stream.appendSession();
	const started = performance.now();
	await session.submit(input());
	const error = await withinDeadline(session.close().catch((e) => e));

	expect(error.cause ?? error).toBeInstanceOf(TimeoutError);
	expect(requests).toBe(2);
	expect(performance.now() - started).toBeGreaterThanOrEqual(290);
});

// spec: r1 T7d
it("times a read session out only while a read waits 20 s for a message", async () => {
	const streams: ServerHttp2Stream[] = [];
	const server = await serveHttp2((stream) => {
		streams.push(stream);
		stream.respond({ ":status": 200 });
	});
	cleanup(server.close);
	const stream = client(server.origin)
		.basin("my-basin")
		.stream("s", { forceTransport: "s2s" });

	const realSetTimeout = setTimeout;
	const settle = async (condition: () => boolean) => {
		while (!condition()) {
			await new Promise((resolve) => realSetTimeout(resolve, 5));
		}
	};
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	cleanup(async () => vi.useRealTimers());
	const session = await stream.readSession({ start: { from: { seqNum: 0 } } });
	const reader = session.getReader();

	const first = reader.read();
	await settle(() => streams.length === 1);
	streams[0]!.write(
		frameMessage({
			terminal: false,
			body: Proto.ReadBatch.toBinary({
				records: [
					{ seqNum: 0n, timestamp: 1n, headers: [], body: new Uint8Array(1) },
				],
			}),
		}),
	);
	expect((await first).value?.seqNum).toBe(0);

	// Nothing is timed while no read is waiting.
	await vi.advanceTimersByTimeAsync(60_000);
	expect(streams.length).toBe(1);

	let failure: unknown;
	const second = reader.read().catch((error) => {
		failure = error;
	});
	await vi.advanceTimersByTimeAsync(19_000);
	expect(streams.length).toBe(1);
	// The attempt times out and is retried; the retry times out too.
	await vi.advanceTimersByTimeAsync(1_100);
	await settle(() => streams.length === 2);
	expect(failure).toBeUndefined();
	await vi.advanceTimersByTimeAsync(20_100);
	await second;

	expect(failure).toBeInstanceOf(TimeoutError);
	expect(streams.length).toBe(2);
});

// spec: r1 T7b, D5
it("waits for a read whose wait is longer than one timer can run", async () => {
	const server = await serveHttp1((_req, res: ServerResponse) => {
		setTimeout(() => {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(
				JSON.stringify({ records: [], tail: { seq_num: 3, timestamp: 0 } }),
			);
		}, 50);
	});
	cleanup(server.close);

	const batch = await withinDeadline(
		client(server.origin)
			.basin("my-basin")
			.stream("s", { forceTransport: "fetch" })
			.read({
				start: { from: { seqNum: 3 } },
				// About 136 years; Node runs a timer this long after 1 ms.
				stop: { waitSecs: 2 ** 32 - 1 },
			}),
	);

	expect(batch.tail?.seqNum).toBe(3);
});
