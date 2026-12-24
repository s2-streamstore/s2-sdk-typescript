import type { ServerHttp2Session, ServerHttp2Stream } from "node:http2";
import net, { type AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { S2 } from "../index.js";
import * as Redacted from "../lib/redacted.js";
import { S2STransport } from "../lib/stream/transport/s2s/index.js";
import { Http2ConnectionPool } from "../lib/stream/transport/s2s/pool.js";
import { AppendInput, AppendRecord } from "../types.js";
import {
	s2sAckFrame,
	serveHttp2,
	sleep,
	waitFor,
	withinDeadline,
} from "./helpers.js";

const TEST_TIMEOUT_MS = 15_000;

// Bun's HTTP/2 server does not report the peer's connection window in
// `session.state.remoteWindowSize`, so tests that read it cannot run there.
// A Bun client does send the window; a Node server sees it.
const itWithServerWindowState = typeof Bun === "undefined" ? it : it.skip;

interface TestServer {
	origin: string;
	sessionCount: () => number;
	openSessions: () => Set<ServerHttp2Session>;
	heldStreams: ServerHttp2Stream[];
	endAllStreams: () => void;
	close: () => Promise<void>;
}

/**
 * Plaintext HTTP/2 server that responds 200 and holds streams open
 * until endAllStreams() is called.
 */
async function startServer(
	onStream?: (stream: ServerHttp2Stream) => void,
): Promise<TestServer> {
	const heldStreams: ServerHttp2Stream[] = [];
	const server = await serveHttp2((stream) => {
		stream.respond({ ":status": 200 });
		if (onStream) {
			onStream(stream);
		} else {
			heldStreams.push(stream);
		}
	});
	return {
		...server,
		openSessions: () => server.openSessions,
		heldStreams,
		endAllStreams: () => {
			for (const stream of heldStreams.splice(0)) {
				try {
					stream.end();
				} catch {}
			}
		},
	};
}

const GET_HEADERS = { ":method": "GET", ":path": "/" };

interface BlackholeProxy {
	origin: string;
	/** Silently drop all traffic on the connections open now, in both directions. */
	blackhole: () => void;
	/** Buffer server-to-client traffic until `releaseResponses()` is called. */
	holdResponses: () => void;
	/** Forward buffered server-to-client traffic and resume normal forwarding. */
	releaseResponses: () => void;
	/** Number of server-to-client chunks currently buffered by `holdResponses()`. */
	heldResponses: () => number;
	clients: () => number;
	/** Write to every client: one whose socket is closed resets the connection. */
	poke: () => void;
	close: () => Promise<void>;
}

/** TCP proxy in front of `target` that can drop or hold forwarding. */
async function startProxy(target: string): Promise<BlackholeProxy> {
	const { hostname, port } = new URL(target);
	const sockets = new Set<net.Socket>();
	const dropping = new WeakSet<net.Socket>();
	const held: Array<{ to: net.Socket; chunk: Buffer | string }> = [];
	let holdingResponses = false;
	const clients = new Set<net.Socket>();
	// A blackholed peer never answers the client's FIN.
	const server = net.createServer({ allowHalfOpen: true }, (client) => {
		clients.add(client);
		client.on("close", () => clients.delete(client));
		client.on("end", () => {
			if (!dropping.has(client)) client.end();
		});
		const upstream = net.connect(Number(port), hostname);
		for (const socket of [client, upstream]) {
			sockets.add(socket);
			socket.on("error", () => {});
			socket.on("close", () => sockets.delete(socket));
		}
		client.on("data", (chunk) => {
			if (!dropping.has(client) && !upstream.destroyed) upstream.write(chunk);
		});
		upstream.on("data", (chunk) => {
			if (dropping.has(upstream) || client.destroyed) return;
			if (holdingResponses) {
				held.push({ to: client, chunk });
				return;
			}
			client.write(chunk);
		});
	});
	await new Promise<void>((resolve) => {
		server.listen(0, "127.0.0.1", resolve);
	});
	const proxyPort = (server.address() as AddressInfo).port;
	return {
		origin: `http://127.0.0.1:${proxyPort}`,
		clients: () => clients.size,
		poke: () => {
			for (const client of clients) client.write("x");
		},
		blackhole: () => {
			for (const socket of sockets) dropping.add(socket);
		},
		holdResponses: () => {
			holdingResponses = true;
		},
		releaseResponses: () => {
			holdingResponses = false;
			for (const { to, chunk } of held.splice(0)) {
				if (!to.destroyed) to.write(chunk);
			}
		},
		heldResponses: () => held.length,
		close: () =>
			new Promise<void>((resolve) => {
				for (const socket of sockets) socket.destroy();
				server.close(() => resolve());
			}),
	};
}

const ONE_STREAM_WINDOWS = {
	initialStreamWindowSize: 65_535,
	connectionWindowSize: 65_535,
};

/** TCP server that never sends HTTP/2 SETTINGS, so connections stay pending. */
async function startSilentServer() {
	const sockets = new Set<net.Socket>();
	const server = net.createServer((socket) => {
		sockets.add(socket);
		socket.on("error", () => {});
		socket.on("close", () => sockets.delete(socket));
		socket.resume();
	});
	await new Promise<void>((resolve) => {
		server.listen(0, "127.0.0.1", resolve);
	});
	const { port } = server.address() as AddressInfo;
	return {
		origin: `http://127.0.0.1:${port}`,
		sockets,
		close: () => {
			for (const socket of sockets) socket.destroy();
			server.close();
		},
	};
}

describe("Http2ConnectionPool", () => {
	const servers: TestServer[] = [];

	afterEach(async () => {
		await Promise.all(servers.splice(0).map((s) => s.close().catch(() => {})));
	});

	async function newServer(onStream?: (stream: ServerHttp2Stream) => void) {
		const server = await startServer(onStream);
		servers.push(server);
		return server;
	}

	it("lets an unflushed sibling finish on an evicted connection", async () => {
		const server = await serveHttp2((stream) => {
			stream.on("end", () => stream.end("ok"));
			stream.resume();
		});
		const pool = new Http2ConnectionPool();
		pool.attach(server.origin);
		try {
			const open = () =>
				pool.request(server.origin, { ":method": "POST", ":path": "/" });
			const first = await open();
			await waitFor(() => server.open() === 1);
			const sibling = await open();
			const done = new Promise<void>((resolve, reject) => {
				sibling.stream.on("error", reject);
				sibling.stream.on("end", resolve);
				sibling.stream.resume();
			});
			first.poison();
			first.stream.resume();
			first.stream.end();
			sibling.stream.end();
			await withinDeadline(done);
			expect(server.sessionCount()).toBe(1);
		} finally {
			pool.destroy();
			await server.close();
		}
	});

	it("bounds connection attempts when the peer allows no streams", async () => {
		const server = await serveHttp2(() => {}, { maxConcurrentStreams: 0 });
		const pool = new Http2ConnectionPool();
		pool.attach(server.origin);
		try {
			await expect(
				withinDeadline(pool.request(server.origin, GET_HEADERS)),
			).rejects.toThrow(/accepted a new stream/);
			expect(server.sessionCount()).toBe(3);
		} finally {
			pool.destroy();
			await server.close();
		}
	});

	it(
		"does not dial until the first request",
		async () => {
			const server = await newServer();
			const pool = new Http2ConnectionPool();

			pool.attach(server.origin);
			await sleep(50);
			expect(server.sessionCount()).toBe(0);

			await pool.detach(server.origin);
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"rejects requests for endpoints that were never attached",
		async () => {
			const server = await newServer();
			const pool = new Http2ConnectionPool();

			await expect(pool.request(server.origin, GET_HEADERS)).rejects.toThrow(
				/not attached/,
			);
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"coalesces concurrent requests onto a single connection within the cap",
		async () => {
			const server = await newServer();
			const pool = new Http2ConnectionPool({
				maxConcurrentStreamsPerConnection: 2,
			});

			pool.attach(server.origin);
			const [{ stream: s1 }, { stream: s2 }] = await Promise.all([
				pool.request(server.origin, GET_HEADERS),
				pool.request(server.origin, GET_HEADERS),
			]);

			expect(pool.connectionCount(server.origin)).toBe(1);
			await waitFor(() => server.heldStreams.length === 2);
			expect(server.sessionCount()).toBe(1);

			s1.close();
			s2.close();
			server.endAllStreams();
			await pool.detach(server.origin);
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"spills over to a new connection beyond the concurrency cap",
		async () => {
			const server = await newServer();
			const pool = new Http2ConnectionPool({
				maxConcurrentStreamsPerConnection: 2,
			});

			pool.attach(server.origin);
			const streams = (
				await Promise.all([
					pool.request(server.origin, GET_HEADERS),
					pool.request(server.origin, GET_HEADERS),
					pool.request(server.origin, GET_HEADERS),
				])
			).map((pooled) => pooled.stream);

			expect(pool.connectionCount(server.origin)).toBe(2);
			await waitFor(() => server.heldStreams.length === 3);
			expect(server.sessionCount()).toBe(2);

			// Freed capacity is reused instead of opening a third connection.
			for (const stream of streams) {
				stream.close();
			}
			server.endAllStreams();
			await waitFor(() => streams.every((s) => s.closed));
			const { stream: reused } = await pool.request(server.origin, GET_HEADERS);
			await waitFor(() => server.heldStreams.length === 1);
			expect(server.sessionCount()).toBe(2);

			reused.close();
			server.endAllStreams();
			await pool.detach(server.origin);
		},
		TEST_TIMEOUT_MS,
	);

	it("dials in parallel, and detach cancels every dial, when connections hold one stream", async () => {
		const server = await startSilentServer();
		const { origin, sockets } = server;
		const http2 = ONE_STREAM_WINDOWS;
		const pool = new Http2ConnectionPool();
		pool.attach(origin, http2);
		try {
			const requests = Promise.allSettled(
				Array.from({ length: 3 }, () =>
					pool.request(origin, GET_HEADERS, { http2 }),
				),
			);
			await waitFor(() => sockets.size === 3);
			await pool.detach(origin, http2);
			const results = await withinDeadline(requests);
			expect(results.map((r) => r.status)).toEqual(Array(3).fill("rejected"));
			await waitFor(() => sockets.size === 0);
		} finally {
			pool.destroy();
			server.close();
		}
	});

	it(
		"closes connections only when the last attachment detaches",
		async () => {
			const server = await newServer();
			const pool = new Http2ConnectionPool();

			pool.attach(server.origin);
			pool.attach(server.origin);
			const { stream } = await pool.request(server.origin, GET_HEADERS);
			stream.close();
			server.endAllStreams();

			await pool.detach(server.origin);
			await sleep(50);
			expect(server.openSessions().size).toBe(1);

			await pool.detach(server.origin);
			await waitFor(() => server.openSessions().size === 0);
			expect(pool.connectionCount(server.origin)).toBe(0);
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"evicts a connection on goaway and opens a new one",
		async () => {
			const server = await newServer();
			const pool = new Http2ConnectionPool();

			pool.attach(server.origin);
			const { stream: first } = await pool.request(server.origin, GET_HEADERS);
			first.on("error", () => {});
			await waitFor(() => server.sessionCount() === 1);

			for (const session of server.openSessions()) {
				session.goaway();
			}
			await waitFor(() => pool.connectionCount(server.origin) === 0);

			const { stream: second } = await pool.request(server.origin, GET_HEADERS);
			await waitFor(() => server.sessionCount() === 2);

			first.close();
			second.close();
			server.endAllStreams();
			await pool.detach(server.origin);
		},
		TEST_TIMEOUT_MS,
	);

	itWithServerWindowState(
		"applies configured flow-control windows to new connections",
		async () => {
			const server = await newServer();
			const pool = new Http2ConnectionPool();
			const http2 = {
				initialStreamWindowSize: 2 * 1024 * 1024,
				connectionWindowSize: 4 * 1024 * 1024,
			};

			pool.attach(server.origin, http2);
			const { stream } = await pool.request(server.origin, GET_HEADERS, {
				http2,
			});
			await waitFor(() => server.sessionCount() === 1);
			const [session] = [...server.openSessions()];
			if (!session) throw new Error("no server session");

			// The client's SETTINGS frame carries the stream window; its
			// WINDOW_UPDATE raises the connection window the server may use.
			await waitFor(
				() =>
					session.remoteSettings.initialWindowSize ===
					http2.initialStreamWindowSize,
			);
			await waitFor(
				() => session.state.remoteWindowSize === http2.connectionWindowSize,
			);

			stream.close();
			server.endAllStreams();
			await pool.detach(server.origin, http2);
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"does not share connections across different flow-control settings",
		async () => {
			const server = await newServer();
			const pool = new Http2ConnectionPool();
			const a = { initialStreamWindowSize: 1024 * 1024 };
			const b = { initialStreamWindowSize: 2 * 1024 * 1024 };

			pool.attach(server.origin, a);
			pool.attach(server.origin, b);
			const { stream: s1 } = await pool.request(server.origin, GET_HEADERS, {
				http2: a,
			});
			const { stream: s2 } = await pool.request(server.origin, GET_HEADERS, {
				http2: b,
			});

			expect(pool.connectionCount(server.origin, a)).toBe(1);
			expect(pool.connectionCount(server.origin, b)).toBe(1);
			await waitFor(() => server.sessionCount() === 2);

			s1.close();
			s2.close();
			server.endAllStreams();

			// Detaching one settings bucket leaves the other's connection open.
			await pool.detach(server.origin, a);
			await sleep(50);
			expect(server.openSessions().size).toBe(1);

			await pool.detach(server.origin, b);
			await waitFor(() => server.openSessions().size === 0);
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"shares a connection across users attached with equal settings",
		async () => {
			const server = await newServer();
			const pool = new Http2ConnectionPool();
			const settings = () => ({ initialStreamWindowSize: 1024 * 1024 });

			pool.attach(server.origin, settings());
			pool.attach(server.origin, settings());
			const { stream: s1 } = await pool.request(server.origin, GET_HEADERS, {
				http2: settings(),
			});
			const { stream: s2 } = await pool.request(server.origin, GET_HEADERS, {
				http2: settings(),
			});

			expect(pool.connectionCount(server.origin, settings())).toBe(1);
			await waitFor(() => server.sessionCount() === 1);

			s1.close();
			s2.close();
			server.endAllStreams();
			await pool.detach(server.origin, settings());
			await pool.detach(server.origin, settings());
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"rejects invalid flow-control window sizes",
		async () => {
			const pool = new Http2ConnectionPool();
			const origin = "http://127.0.0.1:1";

			expect(() => pool.attach(origin, { initialStreamWindowSize: 0 })).toThrow(
				/initialStreamWindowSize/,
			);
			expect(() =>
				pool.attach(origin, { connectionWindowSize: 2 ** 31 }),
			).toThrow(/connectionWindowSize/);
			expect(() =>
				pool.attach(origin, {
					initialStreamWindowSize: 1.5 * 1024 * 1024 + 0.5,
				}),
			).toThrow(/initialStreamWindowSize/);
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"replaces a connection that died on the next request",
		async () => {
			const server = await newServer();
			const pool = new Http2ConnectionPool();

			pool.attach(server.origin);
			const { stream: first } = await pool.request(server.origin, GET_HEADERS);
			first.on("error", () => {});
			await waitFor(() => server.sessionCount() === 1);

			for (const session of server.openSessions()) {
				session.destroy();
			}
			await waitFor(() => pool.connectionCount(server.origin) === 0);

			const { stream: second } = await pool.request(server.origin, GET_HEADERS);
			await waitFor(() => server.sessionCount() === 2);

			second.close();
			server.endAllStreams();
			await pool.detach(server.origin);
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"honors peer concurrency during checkout and only reaps idle connections",
		async () => {
			const server = await serveHttp2(
				(stream) => stream.respond({ ":status": 200 }),
				{ maxConcurrentStreams: 1 },
			);
			const pool = new Http2ConnectionPool({ idleTimeoutMillis: 50 });
			try {
				pool.attach(server.origin);
				const [a, b] = await Promise.all([
					pool.request(server.origin, GET_HEADERS),
					pool.request(server.origin, GET_HEADERS),
				]);
				await waitFor(() => server.open() === 2);
				expect(server.sessionCount()).toBe(2);
				a.stream.close();
				await waitFor(() => server.openSessions.size === 1);
				expect(b.stream.closed).toBe(false);
				b.stream.close();
				await pool.detach(server.origin);
			} finally {
				await server.close();
			}
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"keeps a connection with open streams while pings are answered",
		async () => {
			const server = await newServer();
			const pool = new Http2ConnectionPool({
				keepAliveIntervalMillis: 20,
				keepAliveTimeoutMillis: 50,
			});

			pool.attach(server.origin);
			const { stream } = await pool.request(server.origin, GET_HEADERS);
			await sleep(300);

			expect(stream.closed).toBe(false);
			expect(pool.connectionCount(server.origin)).toBe(1);

			stream.close();
			server.endAllStreams();
			await pool.detach(server.origin);
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"destroys a connection whose keep-alive pings go unanswered",
		async () => {
			const server = await newServer();
			const proxy = await startProxy(server.origin);
			const pool = new Http2ConnectionPool({
				keepAliveIntervalMillis: 20,
				keepAliveTimeoutMillis: 50,
			});

			try {
				pool.attach(proxy.origin);
				const { stream } = await pool.request(proxy.origin, GET_HEADERS);
				const failed = new Promise<Error>((resolve) => {
					stream.on("error", resolve);
				});
				await waitFor(() => server.sessionCount() === 1);

				proxy.blackhole();

				await expect(failed).resolves.toMatchObject({
					name: "ConnectionLostError",
				});
				await waitFor(() => pool.connectionCount(proxy.origin) === 0);
				await pool.detach(proxy.origin);
			} finally {
				await proxy.close();
			}
		},
		TEST_TIMEOUT_MS,
	);

	// Detail bug_1832b1c6: pings ran on a fixed tick, so a connection that
	// died while idle was not pinged until up to a full interval after reuse.
	it(
		"pings a reused connection within the interval since it went idle",
		async () => {
			const server = await newServer();
			const proxy = await startProxy(server.origin);
			const keepAliveIntervalMillis = 1_000;
			const pool = new Http2ConnectionPool({
				keepAliveIntervalMillis,
				keepAliveTimeoutMillis: 50,
			});

			try {
				pool.attach(proxy.origin);
				const { stream: first } = await pool.request(proxy.origin, GET_HEADERS);
				// Reuse the connection just after a tick that found it idle: the
				// next tick is most of an interval away, but the interval since
				// it went idle is nearly up.
				await sleep(keepAliveIntervalMillis * 0.3);
				first.close();
				await sleep(keepAliveIntervalMillis * 0.8);
				proxy.blackhole();

				const reusedAt = performance.now();
				const { stream } = await pool.request(proxy.origin, GET_HEADERS);
				await expect(
					new Promise<Error>((resolve) => {
						stream.on("error", resolve);
					}),
				).resolves.toMatchObject({ name: "ConnectionLostError" });
				expect(performance.now() - reusedAt).toBeLessThan(
					keepAliveIntervalMillis / 2,
				);
				await pool.detach(proxy.origin);
			} finally {
				await proxy.close();
			}
		},
		TEST_TIMEOUT_MS,
	);

	it(
		// Detail bug_f79162f7: shared dials ignored caller AbortSignals.
		"keeps a shared dial until its last waiter aborts",
		async () => {
			const server = await startSilentServer();
			const pool = new Http2ConnectionPool();
			pool.attach(server.origin);
			try {
				const waiters = ["first", "second"].map((name) => {
					const aborter = new AbortController();
					const reason = new Error(name);
					const request = pool.request(server.origin, GET_HEADERS, {
						signal: aborter.signal,
						connectionTimeoutMillis: 30_000,
					});
					const settled = expect(withinDeadline(request)).rejects.toMatchObject(
						{ name: "AbortedError", cause: reason },
					);
					return { abort: () => aborter.abort(reason), settled };
				});
				await waitFor(() => server.sockets.size === 1);
				// The second only fails with its own reason if the dial outlived the first.
				for (const { abort, settled } of waiters) {
					abort();
					await settled;
				}
				await waitFor(() => server.sockets.size === 0, 2_000);
			} finally {
				pool.destroy();
				server.close();
			}
		},
		TEST_TIMEOUT_MS,
	);

	it(
		// Detail bug_d5a5e7be: detach() awaited session.close(cb) with no
		// timeout or socket destroy fallback.
		"falls back to session.destroy() when graceful close stalls during detach",
		async () => {
			const server = await newServer();
			const proxy = await startProxy(server.origin);
			const pool = new Http2ConnectionPool({
				gracefulCloseTimeoutMillis: 50,
			});
			pool.attach(proxy.origin);
			try {
				const { stream } = await pool.request(proxy.origin, GET_HEADERS);
				stream.on("error", () => {});
				await waitFor(() => server.sessionCount() === 1);

				proxy.blackhole();
				stream.end();

				await withinDeadline(pool.detach(proxy.origin), 2_000);
				expect(stream.destroyed).toBe(true);
				await waitFor(() => {
					proxy.poke();
					return proxy.clients() === 0;
				}, 2_000);
			} finally {
				pool.destroy();
				await proxy.close();
			}
		},
		TEST_TIMEOUT_MS,
	);

	it.each(["detach", "evict"] as const)(
		// Detail bug_d5a5e7be: idle connections must destroy without waiting on
		// session.close() (which also avoids Bun 1.4.x's post-RST wedge, guarded
		// by CI's Bun 1.4.0 job).
		"destroys a wedged pooled session after stream reset during %s",
		async (mode) => {
			let requests = 0;
			const server = await newServer((stream) => {
				requests++;
				stream.on("error", () => {});
				if (requests === 2) {
					stream.write("late-frame");
				} else {
					stream.end("ok");
				}
			});
			const proxy = await startProxy(server.origin);
			const pool = new Http2ConnectionPool();
			pool.attach(proxy.origin);
			const completeStream = async () => {
				const { stream } = await pool.request(proxy.origin, GET_HEADERS);
				stream.end();
				stream.resume();
				await waitFor(() => stream.closed);
			};
			try {
				// Warm up a pooled connection so subsequent streams reuse it.
				await completeStream();

				// Hold the server's response so the client resets stream 2 before
				// receiving any response byte, then release the late frame.
				proxy.holdResponses();
				const reset = await pool.request(proxy.origin, GET_HEADERS);
				reset.stream.on("error", () => {});
				reset.stream.end();
				await waitFor(() => proxy.heldResponses() > 0);
				reset.stream.close(0x8);
				await waitFor(() => reset.stream.closed);
				proxy.releaseResponses();

				// Completing a third stream on the same connection ensures by TCP
				// ordering that the client already processed stream 2's late frame.
				await completeStream();

				if (mode === "detach") {
					proxy.blackhole();
					await withinDeadline(pool.detach(proxy.origin), 2_000);
				} else {
					reset.poison();
				}
				await waitFor(() => {
					if (mode === "detach") proxy.poke();
					return proxy.clients() === 0;
				}, 2_000);
			} finally {
				pool.destroy();
				await proxy.close();
			}
		},
		TEST_TIMEOUT_MS,
	);
});

describe("S2STransport http2 settings", () => {
	itWithServerWindowState(
		"plumbs configured windows through to the pooled connection",
		async () => {
			const server = await startServer((stream) => {
				stream.end();
			});

			try {
				const transport = new S2STransport({
					baseUrl: `${server.origin}/v1`,
					accessToken: Redacted.make("test-token"),
					http2: {
						initialStreamWindowSize: 3 * 1024 * 1024,
						connectionWindowSize: 5 * 1024 * 1024,
					},
				});

				const session = await transport.makeReadSession("test-stream", {
					wait: 0,
				});
				for await (const _record of session) {
					// terminal frame carries no records
				}

				const [serverSession] = [...server.openSessions()];
				if (!serverSession) throw new Error("no server session");
				await waitFor(
					() =>
						serverSession.remoteSettings.initialWindowSize === 3 * 1024 * 1024,
				);
				// The terminal frame consumed a few bytes of the window already.
				await waitFor(
					() =>
						(serverSession.state.remoteWindowSize ?? 0) >=
						5 * 1024 * 1024 - 1024,
				);

				await transport.close();
				await waitFor(() => server.openSessions().size === 0);
			} finally {
				await server.close().catch(() => {});
			}
		},
		TEST_TIMEOUT_MS,
	);
});

describe("S2STransport on a connection that died while idle", () => {
	// Detail bug_1832b1c6: an idle pooled connection gets no keep-alive pings,
	// so one that died silently was reused, and every retry of an append
	// stalled on it until the attempts ran out.
	it(
		"retries an append on a new connection",
		async () => {
			const server = await serveHttp2((stream) => {
				stream.respond({ ":status": 200 });
				stream.once("data", () => stream.write(s2sAckFrame(0, 1)));
			});
			const proxy = await startProxy(server.origin);
			const transport = new S2STransport({
				baseUrl: `${proxy.origin}/v1`,
				accessToken: Redacted.make("test-token"),
				retry: {
					maxAttempts: 3,
					minBaseDelayMillis: 1,
					maxBaseDelayMillis: 1,
					requestTimeoutMillis: 200,
					appendRetryPolicy: "all",
				},
			});
			const append = async () => {
				const session = await transport.makeAppendSession("events");
				const ticket = await session.submit(
					AppendInput.create([AppendRecord.string({ body: "a" })]),
				);
				await withinDeadline(ticket.ack(), 5_000);
				await session.close();
			};

			try {
				await append();
				await waitFor(() => server.open() === 0);
				proxy.blackhole();

				await append();
				expect(server.sessionCount()).toBe(2);
			} finally {
				await transport.close().catch(() => {});
				await proxy.close();
				await server.close();
			}
		},
		TEST_TIMEOUT_MS,
	);
});

describe("S2STransport read cancellation", () => {
	it(
		"does not enqueue after cancellation closes a partial frame",
		async () => {
			const server = await startServer((stream) => {
				stream.write(Buffer.from([0, 0, 8, 0, 1]));
			});

			try {
				const transport = new S2STransport({
					baseUrl: `${server.origin}/v1`,
					accessToken: Redacted.make("test-token"),
				});
				const internals = transport as unknown as {
					openH2Stream: (
						...args: unknown[]
					) => Promise<{ stream: NodeJS.EventEmitter }>;
				};
				const openH2Stream = internals.openH2Stream.bind(transport);
				let buffered = false;
				let closed = false;
				internals.openH2Stream = async (...args) => {
					const pooled = await openH2Stream(...args);
					// Hook after `"response"` so we never switch the stream to flowing
					// mode before the session registers its own `"data"` listener.
					pooled.stream.once("response", () => {
						pooled.stream.once("data", () => {
							buffered = true;
						});
					});
					pooled.stream.once("close", () => {
						closed = true;
					});
					return pooled;
				};
				const session = await transport.makeReadSession("test-stream");
				const reader = session.getReader();
				const pending = reader.read();
				await waitFor(() => buffered);

				await reader.cancel();
				await pending;
				// The stream's close used to enqueue into the cancelled reader.
				await waitFor(() => closed);
				await transport.close();
			} finally {
				await server.close().catch(() => {});
			}
		},
		TEST_TIMEOUT_MS,
	);
});

// spec: r1 C12, C13
it.each(["client", "stream"])(
	"%s close cancels a connection waiting for HTTP/2 settings",
	async (owner) => {
		const server = await startSilentServer();
		const client = new S2({
			accessToken: "test",
			endpoints: { account: server.origin, basin: server.origin },
			connectionTimeoutMillis: 30_000,
		});
		try {
			const stream = client
				.basin("test-basin")
				.stream("events", { forceTransport: "s2s" });
			const pending = stream
				.readSession()
				.then((session) => session.getReader().read());
			await waitFor(() => server.sockets.size === 1);
			const result = expect(withinDeadline(pending)).rejects.toMatchObject({
				name: "AbortedError",
			});
			await withinDeadline(
				Promise.all([
					result,
					owner === "client" ? client.close() : stream.close(),
				]),
			);
			await waitFor(() => server.sockets.size === 0);
		} finally {
			client.close();
			server.close();
		}
	},
);

it.each([
	{ kind: "read" as const, mode: "dedicated", http2: ONE_STREAM_WINDOWS },
	{ kind: "append" as const, mode: "dedicated", http2: ONE_STREAM_WINDOWS },
	{ kind: "read" as const, mode: "default" },
	{ kind: "append" as const, mode: "default" },
	{ kind: "unary" as const, mode: "default" },
])(
	// Detail bug_f79162f7: aborting during connect cancels the underlying dial
	// (default settings share connections on Node/Bun >= 1.5 and for unary calls;
	// Bun < 1.5 uses dedicated connections for sessions).
	"aborting a $kind call cancels its $mode connection attempt",
	async ({ kind, http2 }) => {
		const server = await startSilentServer();
		const client = new S2({
			accessToken: "test",
			endpoints: { account: server.origin, basin: server.origin },
			connectionTimeoutMillis: 30_000,
			forceTransport: "s2s",
			http2,
		});
		const reason = new Error(`abort-${kind}`);
		const aborter = new AbortController();
		const options = { signal: aborter.signal };
		try {
			const stream = client.basin("test-basin").stream("events");
			let appendSession:
				| Awaited<ReturnType<typeof stream.appendSession>>
				| undefined;
			const pending: Promise<unknown> =
				kind === "read"
					? stream
							.readSession({}, options)
							.then((session) => session.getReader().read())
					: kind === "append"
						? stream.appendSession({}, options).then((session) => {
								appendSession = session;
								return session
									.submit(
										AppendInput.create([AppendRecord.string({ body: "x" })]),
									)
									.then((ticket) => ticket.ack());
							})
						: stream.checkTail(options);
			const expected =
				kind === "append"
					? {
							name: "SessionClosedError",
							failure: { name: "AbortedError", cause: reason },
						}
					: { name: "AbortedError", cause: reason };
			const result = expect(withinDeadline(pending)).rejects.toMatchObject(
				expected,
			);
			await waitFor(() => server.sockets.size === 1);
			aborter.abort(reason);
			await result;
			if (appendSession) {
				await expect(
					withinDeadline(appendSession.close()),
				).rejects.toMatchObject({
					name: "AbortedError",
					cause: reason,
				});
			}
			await waitFor(() => server.sockets.size === 0, 2_000);
		} finally {
			client.close();
			server.close();
		}
	},
);

it(
	"shares HTTP/2 connections within one client and isolates other clients",
	async () => {
		const server = await startServer((stream) => stream.end());
		const client = () =>
			new S2({
				accessToken: "test",
				endpoints: { account: server.origin, basin: server.origin },
			});
		const first = client();
		const second = client();
		const handle = (sdk: S2) =>
			sdk.basin("test-basin").stream("events", { forceTransport: "s2s" });
		const drain = async (stream: ReturnType<typeof handle>) => {
			const session = await stream.readSession({ stop: { waitSecs: 0 } });
			for await (const _ of session) {
			}
		};
		try {
			const stream = handle(first);
			const other = handle(second);
			await drain(stream);
			await drain(stream.withStreamConfig({}));
			expect(server.sessionCount()).toBe(1);
			await drain(other);
			expect(server.sessionCount()).toBe(2);
			first.close();
			await waitFor(() => server.openSessions().size === 1);
			await expect(drain(stream)).rejects.toMatchObject({
				name: "ClientClosedError",
			});
			await drain(other);
			expect(server.sessionCount()).toBe(2);
			second.close();
			await waitFor(() => server.openSessions().size === 0);
		} finally {
			first.close();
			second.close();
			await server.close();
		}
	},
	TEST_TIMEOUT_MS,
);
