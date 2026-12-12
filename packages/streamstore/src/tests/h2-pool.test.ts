import type {
	Http2Session,
	ServerHttp2Session,
	ServerHttp2Stream,
} from "node:http2";
import net, { type AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import * as Proto from "../generated/proto/s2.js";
import * as Redacted from "../lib/redacted.js";
import { frameMessage } from "../lib/stream/transport/s2s/framing.js";
import { S2STransport } from "../lib/stream/transport/s2s/index.js";
import { Http2ConnectionPool } from "../lib/stream/transport/s2s/pool.js";
import { serveHttp2, sleep, waitFor, withinDeadline } from "./helpers.js";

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
	/** Silently drop all traffic from now on, in both directions. */
	blackhole: () => void;
	close: () => Promise<void>;
}

/** TCP proxy in front of `target` that can stop forwarding without closing. */
async function startProxy(target: string): Promise<BlackholeProxy> {
	const { hostname, port } = new URL(target);
	const sockets = new Set<net.Socket>();
	let dropping = false;
	const pipe = (from: net.Socket, to: net.Socket) => {
		from.on("data", (chunk) => {
			if (!dropping) to.write(chunk);
		});
	};
	const server = net.createServer((client) => {
		const upstream = net.connect(Number(port), hostname);
		for (const socket of [client, upstream]) {
			sockets.add(socket);
			socket.on("error", () => {});
			socket.on("close", () => sockets.delete(socket));
		}
		pipe(client, upstream);
		pipe(upstream, client);
	});
	await new Promise<void>((resolve) => {
		server.listen(0, "127.0.0.1", resolve);
	});
	const proxyPort = (server.address() as AddressInfo).port;
	return {
		origin: `http://127.0.0.1:${proxyPort}`,
		blackhole: () => {
			dropping = true;
		},
		close: () =>
			new Promise<void>((resolve) => {
				for (const socket of sockets) socket.destroy();
				server.close(() => resolve());
			}),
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
			// The server observes the session slightly after the client connects.
			await waitFor(() => server.sessionCount() === 1);
			await sleep(50);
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
			await waitFor(() => server.sessionCount() === 2);
			await sleep(50);
			expect(server.sessionCount()).toBe(2);

			// Freed capacity is reused instead of opening a third connection.
			for (const stream of streams) {
				stream.close();
			}
			server.endAllStreams();
			await waitFor(() => streams.every((s) => s.closed));
			const { stream: reused } = await pool.request(server.origin, GET_HEADERS);
			await sleep(50);
			expect(server.sessionCount()).toBe(2);

			reused.close();
			server.endAllStreams();
			await pool.detach(server.origin);
		},
		TEST_TIMEOUT_MS,
	);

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

	// spec: r1 C13b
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
});

describe("Http2ConnectionPool limits", () => {
	// spec: r1 C13, C13a
	it(
		"opens another connection when the server allows fewer streams than the pool",
		async () => {
			const server = await serveHttp2(
				(stream) => stream.respond({ ":status": 200 }),
				{ maxConcurrentStreams: 1 },
			);
			const pool = new Http2ConnectionPool();
			try {
				pool.attach(server.origin);
				const first = await pool.request(server.origin, GET_HEADERS);
				await new Promise((resolve) => first.stream.once("response", resolve));
				const second = await pool.request(server.origin, GET_HEADERS);
				await new Promise((resolve) => second.stream.once("response", resolve));
				expect(pool.connectionCount(server.origin)).toBe(2);

				// A freed stream slot is used again.
				const closed = new Promise((resolve) =>
					first.stream.once("close", resolve),
				);
				first.stream.close();
				await closed;
				const third = await pool.request(server.origin, GET_HEADERS);
				await new Promise((resolve) => third.stream.once("response", resolve));
				expect(server.sessionCount()).toBe(2);
			} finally {
				await server.close();
			}
		},
		TEST_TIMEOUT_MS,
	);

	// spec: r1 C13c
	it(
		"closes a connection once it has carried no request for the idle timeout",
		async () => {
			const server = await serveHttp2((stream) =>
				stream.respond({ ":status": 200 }),
			);
			const pool = new Http2ConnectionPool({ idleTimeoutMillis: 200 });
			try {
				pool.attach(server.origin);
				const { stream } = await pool.request(server.origin, GET_HEADERS);
				await sleep(400);
				expect(pool.connectionCount(server.origin)).toBe(1);
				expect(server.openSessions.size).toBe(1);

				stream.close();
				await waitFor(() => server.openSessions.size === 0);
				expect(pool.connectionCount(server.origin)).toBe(0);
			} finally {
				await server.close();
			}
		},
		TEST_TIMEOUT_MS,
	);
});

describe("S2STransport connection retirement", () => {
	// spec: r1 T6, T6c
	it(
		"sends no new request on a connection whose server asked to be left",
		async () => {
			const held: ServerHttp2Stream[] = [];
			const sessionOf = new Map<string, Http2Session>();
			const hotSessions: Http2Session[] = [];
			const server = await serveHttp2((stream, headers) => {
				const stream_ = String(headers[":path"]).split("/")[3]!;
				if (stream_ === "hot") {
					hotSessions.push(stream.session!);
					stream.respond({
						":status": 502,
						"content-type": "application/json",
					});
					stream.end(JSON.stringify({ code: "hot_server", message: "hot" }));
					return;
				}
				sessionOf.set(stream_, stream.session!);
				stream.respond({ ":status": 200 });
				held.push(stream);
			});
			const batch = (seqNum: bigint) =>
				Buffer.from(
					frameMessage({
						terminal: false,
						body: Proto.ReadBatch.toBinary({
							records: [
								{ seqNum, timestamp: 1n, headers: [], body: new Uint8Array(1) },
							],
						}),
					}),
				);

			try {
				const transport = new S2STransport({
					baseUrl: `${server.origin}/v1`,
					accessToken: Redacted.make("test-token"),
					retry: {
						maxAttempts: 3,
						minBaseDelayMillis: 1,
						maxBaseDelayMillis: 2,
					},
				});
				const read = async (stream: string) =>
					(await transport.makeReadSession(stream, { seq_num: 0 })).getReader();

				const sibling = await read("sibling");
				const first = sibling.read();
				await waitFor(() => held.length === 1);
				held[0]!.write(batch(0n));
				expect((await first).value?.seqNum).toBe(0);

				await expect(
					read("hot").then((hot) => hot.read()),
				).rejects.toMatchObject({ code: "hot_server" });
				// Each retry went to a connection of its own, the first to the sibling's.
				expect(hotSessions[0]).toBe(sessionOf.get("sibling"));
				expect(new Set(hotSessions).size).toBe(3);

				// The request already on the retired connection goes on.
				held[0]!.write(batch(1n));
				expect((await sibling.read()).value?.seqNum).toBe(1);

				// A new request goes elsewhere.
				const next = await read("next");
				const pending = next.read();
				await waitFor(() => held.length === 2);
				expect([sessionOf.get("sibling"), ...hotSessions]).not.toContain(
					sessionOf.get("next"),
				);
				held[1]!.write(batch(0n));
				expect((await pending).value?.seqNum).toBe(0);

				// The retired connection closes when its last request ends.
				await sibling.cancel();
				await waitFor(() => sessionOf.get("sibling")!.closed);
				expect(sessionOf.get("next")!.closed).toBe(false);

				await next.cancel();
				await transport.close();
			} finally {
				await server.close().catch(() => {});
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

				// With a stop condition set, a clean response end finishes the read.
				const session = await transport.makeReadSession("test-stream", {
					count: 1,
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

describe("S2STransport read cancellation", () => {
	it(
		"does not enqueue after cancellation closes a partial frame",
		async () => {
			let resolveStreamStarted: (() => void) | undefined;
			const streamStarted = new Promise<void>((resolve) => {
				resolveStreamStarted = resolve;
			});
			const server = await startServer((stream) => {
				stream.write(Buffer.from([0, 0, 8, 0, 1]));
				resolveStreamStarted?.();
			});

			try {
				const transport = new S2STransport({
					baseUrl: `${server.origin}/v1`,
					accessToken: Redacted.make("test-token"),
				});
				const session = await transport.makeReadSession("test-stream");
				const reader = session.getReader();
				const pending = reader.read();
				await streamStarted;
				await sleep(50);

				await reader.cancel();
				expect((await pending).done).toBe(true);
				await sleep(50);
				await transport.close();
			} finally {
				await server.close().catch(() => {});
			}
		},
		TEST_TIMEOUT_MS,
	);
});

describe("S2STransport connection sharing", () => {
	it(
		"shares one connection across transports and closes it on last close",
		async () => {
			// The server ends the response with no messages, which ends a read session cleanly.
			const server = await startServer((stream) => {
				stream.end();
			});

			try {
				const makeTransport = () =>
					new S2STransport({
						baseUrl: `${server.origin}/v1`,
						accessToken: Redacted.make("test-token"),
					});
				const transport1 = makeTransport();
				const transport2 = makeTransport();

				const drain = async (transport: S2STransport) => {
					// With a stop condition set, a clean response end finishes the read.
					const session = await transport.makeReadSession("test-stream", {
						count: 1,
					});
					for await (const _record of session) {
						// terminal frame carries no records
					}
				};

				await drain(transport1);
				await drain(transport2);
				expect(server.sessionCount()).toBe(1);

				await transport1.close();
				await sleep(50);
				expect(server.openSessions().size).toBe(1);

				// The surviving transport still works over the pooled connection.
				await drain(transport2);
				expect(server.sessionCount()).toBe(1);

				await transport2.close();
				await waitFor(() => server.openSessions().size === 0);

				// A closed transport must not re-attach to the pool.
				await expect(drain(transport2)).rejects.toThrow(/closed/);
				await sleep(50);
				expect(server.openSessions().size).toBe(0);
			} finally {
				await server.close().catch(() => {});
			}
		},
		TEST_TIMEOUT_MS,
	);
});

describe("S2STransport read backpressure", () => {
	// spec: r1 C13d
	it(
		"serves other requests on a connection while a reader is not pulling",
		async () => {
			const record = (seqNum: number, size: number) =>
				Buffer.from(
					frameMessage({
						terminal: false,
						body: Proto.ReadBatch.toBinary({
							records: [
								{
									seqNum: BigInt(seqNum),
									timestamp: 1n,
									headers: [],
									body: new Uint8Array(size),
								},
							],
						}),
					}),
				);
			const server = await serveHttp2((stream, headers) => {
				stream.respond({ ":status": 200 });
				if (String(headers[":path"]).includes("/slow/")) {
					// More than the stream's window, so the unread rest waits there.
					for (let i = 0; i < 64; i++) stream.write(record(i, 32 * 1024));
				} else {
					stream.write(record(0, 1024));
				}
			});

			try {
				const transport = new S2STransport({
					baseUrl: `${server.origin}/v1`,
					accessToken: Redacted.make("test-token"),
					http2: {
						initialStreamWindowSize: 65_535,
						connectionWindowSize: 65_535,
					},
				});
				const slow = (
					await transport.makeReadSession("slow", { seq_num: 0, as: "bytes" })
				).getReader();
				expect((await slow.read()).value?.seqNum).toBe(0);
				await sleep(200);

				const other = (
					await transport.makeReadSession("other", { seq_num: 0, as: "bytes" })
				).getReader();
				const next = await withinDeadline(other.read());
				expect(next.value?.seqNum).toBe(0);
				expect(server.sessionCount()).toBe(1);

				await slow.cancel();
				await other.cancel();
				await transport.close();
			} finally {
				await server.close().catch(() => {});
			}
		},
		TEST_TIMEOUT_MS,
	);

	// spec: r1 R6b
	it(
		"stops taking the response while the reader is not pulling",
		async () => {
			const TOTAL = 200;
			const body = new Uint8Array(256 * 1024);
			let sent = 0;
			const server = await startServer((stream) => {
				const send = () => {
					while (sent < TOTAL) {
						const frame = frameMessage({
							terminal: false,
							body: Proto.ReadBatch.toBinary({
								records: [
									{
										seqNum: BigInt(sent),
										timestamp: 1n,
										headers: [],
										body,
									},
								],
								tail: { seqNum: BigInt(TOTAL), timestamp: 1n },
							}),
						});
						sent++;
						if (!stream.write(Buffer.from(frame))) {
							stream.once("drain", send);
							return;
						}
					}
					stream.end();
				};
				send();
			});

			try {
				const transport = new S2STransport({
					baseUrl: `${server.origin}/v1`,
					accessToken: Redacted.make("test-token"),
				});
				const session = await transport.makeReadSession("test-stream", {
					seq_num: 0,
					count: TOTAL,
					as: "bytes",
				});
				const reader = session.getReader();
				expect((await reader.read()).value?.seqNum).toBe(0);

				// The reader is parked, so the server must stall well short of
				// the whole response.
				await sleep(300);
				const stalledAt = sent;
				expect(stalledAt).toBeLessThan(TOTAL);
				await sleep(200);
				expect(sent).toBe(stalledAt);

				const seen: number[] = [0];
				for (;;) {
					const next = await reader.read();
					if (next.done) break;
					seen.push(next.value.seqNum);
				}
				expect(seen).toEqual(Array.from({ length: TOTAL }, (_, i) => i));

				// Canceling a parked session must still release its request, or
				// closing the connection waits on it forever.
				sent = 0;
				const parked = await transport.makeReadSession("test-stream", {
					seq_num: 0,
					as: "bytes",
				});
				const parkedReader = parked.getReader();
				await parkedReader.read();
				await sleep(100);
				await parkedReader.cancel();
				await transport.close();
				await waitFor(() => server.openSessions().size === 0);
			} finally {
				await server.close().catch(() => {});
			}
		},
		TEST_TIMEOUT_MS,
	);
});
