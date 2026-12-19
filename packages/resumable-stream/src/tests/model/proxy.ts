import http from "node:http";
import {
	type AddressInfo,
	connect,
	createServer as createNetServer,
	type Socket,
} from "node:net";
import { S2 } from "@s2-dev/streamstore";

export interface CapturedRequest {
	method: string;
	url: string;
	headers: http.IncomingHttpHeaders;
	body: Buffer;
	isSse: boolean;
}

export interface RequestMatch {
	method?: "GET" | "POST" | "DELETE";
	path?: string | RegExp;
	isSse?: boolean;
	bodyIncludes?: string;
	predicate?: (req: CapturedRequest) => boolean;
}

export interface ArmedFault {
	/** Resolves once the fault fired on a matching request. */
	hit: Promise<CapturedRequest>;
	/** Disarm the fault if it has not fired yet. */
	cancel(): void;
}

export interface HeldRequest {
	/** Resolves once the matching request reaches the proxy. */
	arrived: Promise<CapturedRequest>;
	/** Forward the held request to s2-lite. */
	release(): void;
	/** Destroy the client socket without forwarding. */
	dropBeforeSend(): void;
	/** Cancel the hold if no matching request has arrived yet. */
	cancel(): void;
}

export interface TestProxy {
	origin: string;
	/** Every request received by this proxy, in arrival order. */
	readonly requests: ReadonlyArray<CapturedRequest>;
	/** Number of currently open SSE read streams through this proxy. */
	readonly activeReads: number;
	/** Create an S2 client whose stream operations go over HTTP/1.1 through this proxy. */
	createClient(options?: {
		maxAttempts?: number;
		requestTimeoutMillis?: number;
	}): S2;
	/** Forward matching request, wait for 2xx commit, then drop the client socket (lost ack). */
	dropNextAck(match: RequestMatch): ArmedFault;
	/**
	 * Forward matching POST, discard its 2xx reply, then resend the exact same
	 * POST and return the second reply (bare 412 conflict, simulating Bun fetch).
	 */
	resendNextAppend(match: RequestMatch): ArmedFault;
	/** Pause the next matching request before forwarding so another actor can race it. */
	holdNext(match: RequestMatch): HeldRequest;
	/** Reply directly to the next matching request with a synthetic S2 JSON error. */
	failNext(
		match: RequestMatch,
		status: number,
		body: { code: string; message: string },
	): ArmedFault;
	/** Cut all currently open SSE read streams (simulates a mid-read drop). */
	cutActiveReads(): number;
	/** Cancel any unfired rules and release any held requests. */
	clearRules(): void;
	close(): Promise<void>;
}

type Rule =
	| {
			kind: "dropAck";
			match: RequestMatch;
			resolve: (req: CapturedRequest) => void;
	  }
	| {
			kind: "resendAppend";
			match: RequestMatch;
			resolve: (req: CapturedRequest) => void;
	  }
	| {
			kind: "fail";
			match: RequestMatch;
			status: number;
			body: { code: string; message: string };
			resolve: (req: CapturedRequest) => void;
	  }
	| {
			kind: "hold";
			match: RequestMatch;
			resolveArrived: (req: CapturedRequest) => void;
			action: Promise<"release" | "drop">;
	  };

function matches(req: CapturedRequest, match: RequestMatch): boolean {
	if (match.method && req.method !== match.method) return false;
	if (match.path !== undefined) {
		if (typeof match.path === "string" && !req.url.includes(match.path)) {
			return false;
		}
		if (match.path instanceof RegExp && !match.path.test(req.url)) {
			return false;
		}
	}
	if (match.isSse !== undefined && req.isSse !== match.isSse) return false;
	if (
		match.bodyIncludes !== undefined &&
		!req.body.toString("latin1").includes(match.bodyIncludes)
	) {
		return false;
	}
	if (match.predicate && !match.predicate(req)) return false;
	return true;
}

interface BunServerLike {
	readonly port: number;
	requestIP(req: Request): { address: string; port: number } | null;
	stop(closeActiveConnections?: boolean): void;
}

interface BunGlobalLike {
	serve(options: {
		port: number;
		hostname: string;
		idleTimeout?: number;
		fetch: (
			req: Request,
			server: BunServerLike,
		) => Response | Promise<Response>;
	}): BunServerLike;
}

interface ActiveRead {
	relayPort: number | undefined;
	abortUpstream: () => void;
	abortClient: () => void;
}

/**
 * Starts a programmable HTTP/1.1 proxy in front of a local s2-lite server.
 * Supports lost acknowledgments, silent POST resends (bare 412s), deterministic
 * request barriers for race testing, synthetic S2 errors, and mid-read drops.
 */
export async function startTestProxy(
	upstreamEndpoint: string,
	accessToken: string,
): Promise<TestProxy> {
	const upstream = new URL(upstreamEndpoint);
	const rules: Rule[] = [];
	const requests: CapturedRequest[] = [];
	const openSockets = new Set<Socket>();
	const relayClients = new Set<Socket>();
	const relaySockets = new Map<number, { client: Socket; peer: Socket }>();
	const activeReads = new Set<ActiveRead>();
	const clients: S2[] = [];
	const heldReleasers = new Set<() => void>();

	const destroyRelay = (relayPort: number | undefined) => {
		if (relayPort === undefined) return;
		const pair = relaySockets.get(relayPort);
		if (!pair) return;
		relaySockets.delete(relayPort);
		pair.client.destroy();
		pair.peer.destroy();
	};

	const bunRuntime = (globalThis as unknown as { Bun?: BunGlobalLike }).Bun;

	let serverPort: number;
	let closeBackend: () => Promise<void>;

	if (bunRuntime) {
		// Bun < 1.4.0's `node:http` `ServerResponse` occasionally drops/stalls
		// asynchronous chunked SSE writes under load (~0.5%). Using `Bun.serve` +
		// `fetch` avoids the `node:http` polyfill while the TCP relay below still
		// provides exact socket-level fault injection (`dropAck` / `cutActiveReads`).
		const forwardHeaders = (req: Request): Headers => {
			const headers = new Headers();
			req.headers.forEach((value, key) => {
				const lower = key.toLowerCase();
				if (
					lower === "host" ||
					lower === "connection" ||
					lower === "accept-encoding"
				) {
					return;
				}
				headers.set(key, value);
			});
			return headers;
		};

		const copyResponseHeaders = (up: Response): Headers => {
			const headers = new Headers();
			up.headers.forEach((value, key) => {
				const lower = key.toLowerCase();
				if (
					lower === "connection" ||
					lower === "transfer-encoding" ||
					lower === "content-encoding" ||
					lower === "content-length"
				) {
					return;
				}
				headers.set(key, value);
			});
			return headers;
		};

		const dropClient = (
			relayPort: number | undefined,
			signal: AbortSignal,
		): Promise<Response> => {
			destroyRelay(relayPort);
			// Wait for the destroyed peer socket to abort `req.signal` so no dummy
			// response bytes can race ahead of socket teardown.
			return new Promise<Response>((resolve) => {
				if (signal.aborted) {
					resolve(new Response(null, { status: 499 }));
					return;
				}
				const finish = () => {
					clearTimeout(timer);
					resolve(new Response(null, { status: 499 }));
				};
				const timer = setTimeout(finish, 200);
				signal.addEventListener("abort", finish, { once: true });
			});
		};

		const forwardFetch = async (
			req: Request,
			captured: CapturedRequest,
			signal: AbortSignal,
		): Promise<Response> => {
			const method = captured.method;
			const target = `${upstream.origin}${captured.url}`;
			return await fetch(target, {
				method,
				headers: forwardHeaders(req),
				body:
					method === "GET" || method === "HEAD" || captured.body.length === 0
						? undefined
						: new Uint8Array(captured.body),
				signal,
			});
		};

		const pipeForwardBun = async (
			req: Request,
			captured: CapturedRequest,
			relayPort: number | undefined,
		): Promise<Response> => {
			const ac = new AbortController();
			const onReqAbort = () => ac.abort();
			if (req.signal.aborted) ac.abort();
			else req.signal.addEventListener("abort", onReqAbort, { once: true });

			let entry: ActiveRead | undefined;
			let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
			const cleanup = () => {
				req.signal.removeEventListener("abort", onReqAbort);
				if (entry) activeReads.delete(entry);
			};
			if (captured.isSse) {
				entry = {
					relayPort,
					abortUpstream: () => {
						ac.abort();
						void reader?.cancel().catch(() => {});
					},
					abortClient: () => destroyRelay(relayPort),
				};
				activeReads.add(entry);
			}

			let up: Response;
			try {
				up = await forwardFetch(req, captured, ac.signal);
			} catch {
				cleanup();
				return await dropClient(relayPort, req.signal);
			}

			const responseHeaders = copyResponseHeaders(up);
			if (!captured.isSse || up.status !== 200 || !up.body) {
				try {
					const buf = await up.arrayBuffer();
					cleanup();
					return new Response(buf, {
						status: up.status,
						headers: responseHeaders,
					});
				} catch {
					cleanup();
					return await dropClient(relayPort, req.signal);
				}
			}

			if (ac.signal.aborted) {
				cleanup();
				await up.body.cancel().catch(() => {});
				return await dropClient(relayPort, req.signal);
			}
			const bodyReader = up.body.getReader();
			reader = bodyReader;
			const body = new ReadableStream<Uint8Array>({
				async pull(controller) {
					try {
						const { done, value } = await bodyReader.read();
						if (done) {
							cleanup();
							controller.close();
							return;
						}
						controller.enqueue(value);
					} catch (err) {
						cleanup();
						if (!ac.signal.aborted) controller.error(err);
						else controller.close();
					}
				},
				async cancel() {
					cleanup();
					ac.abort();
					await bodyReader.cancel().catch(() => {});
				},
			});
			return new Response(body, {
				status: up.status,
				headers: responseHeaders,
			});
		};

		const bunServer = bunRuntime.serve({
			port: 0,
			hostname: "127.0.0.1",
			idleTimeout: 0,
			async fetch(req, server) {
				const relayPort = server.requestIP(req)?.port;
				const url = new URL(req.url);
				const body =
					req.method === "GET" || req.method === "HEAD"
						? Buffer.alloc(0)
						: Buffer.from(await req.arrayBuffer());
				const headers: http.IncomingHttpHeaders = {};
				req.headers.forEach((value, key) => {
					headers[key.toLowerCase()] = value;
				});
				const accept = String(headers.accept ?? "");
				const captured: CapturedRequest = {
					method: req.method,
					url: `${url.pathname}${url.search}`,
					headers,
					body,
					isSse: accept.includes("text/event-stream"),
				};
				requests.push(captured);

				const ruleIndex = rules.findIndex((r) => matches(captured, r.match));
				if (ruleIndex === -1) {
					return await pipeForwardBun(req, captured, relayPort);
				}
				const rule = rules.splice(ruleIndex, 1)[0]!;

				if (rule.kind === "fail") {
					rule.resolve(captured);
					return new Response(JSON.stringify(rule.body), {
						status: rule.status,
						headers: { "content-type": "application/json" },
					});
				}

				if (rule.kind === "hold") {
					rule.resolveArrived(captured);
					const decision = await rule.action;
					if (decision === "drop") {
						return await dropClient(relayPort, req.signal);
					}
					return await pipeForwardBun(req, captured, relayPort);
				}

				if (rule.kind === "dropAck") {
					try {
						const up = await forwardFetch(req, captured, req.signal);
						const buf = await up.arrayBuffer();
						if (up.status >= 200 && up.status < 300) {
							rule.resolve(captured);
							return await dropClient(relayPort, req.signal);
						}
						return new Response(buf, {
							status: up.status,
							headers: copyResponseHeaders(up),
						});
					} catch {
						return await dropClient(relayPort, req.signal);
					}
				}

				// resendAppend: commit once, discard 2xx, resend identical POST, return 2nd reply.
				try {
					const up = await forwardFetch(req, captured, req.signal);
					const buf = await up.arrayBuffer();
					if (up.status < 200 || up.status >= 300) {
						return new Response(buf, {
							status: up.status,
							headers: copyResponseHeaders(up),
						});
					}
					rule.resolve(captured);
					return await pipeForwardBun(req, captured, relayPort);
				} catch {
					return await dropClient(relayPort, req.signal);
				}
			},
		});
		serverPort = bunServer.port;
		closeBackend = async () => {
			bunServer.stop(true);
		};
	} else {
		const forwardOnce = (
			captured: CapturedRequest,
			onReply: (reply: http.IncomingMessage) => void,
			onError: (err: Error) => void,
		): http.ClientRequest => {
			const headers = captured.isSse
				? { ...captured.headers, connection: "close" }
				: captured.headers;
			const out = http.request(
				{
					host: upstream.hostname,
					port: upstream.port || 80,
					method: captured.method,
					path: captured.url,
					headers,
					...(captured.isSse ? { agent: false } : {}),
				},
				onReply,
			);
			out.on("error", onError);
			if (captured.body.length > 0) out.end(captured.body);
			else out.end();
			return out;
		};

		const pipeForward = (
			captured: CapturedRequest,
			req: http.IncomingMessage,
			res: http.ServerResponse,
		) => {
			let entry: ActiveRead | undefined;
			const cleanup = () => {
				if (entry) activeReads.delete(entry);
			};
			const out = forwardOnce(
				captured,
				(reply) => {
					if (res.writableEnded || req.socket.destroyed) {
						reply.resume();
						return;
					}
					const { connection: _connection, ...responseHeaders } = reply.headers;
					res.writeHead(reply.statusCode ?? 502, responseHeaders);
					if (captured.isSse) {
						res.flushHeaders?.();
						reply.on("data", (chunk: Buffer) => {
							if (!res.writableEnded && !req.socket.destroyed) {
								res.write(chunk);
							}
						});
						reply.on("end", () => {
							cleanup();
							if (!res.writableEnded) res.end();
						});
						reply.on("close", () => {
							cleanup();
							if (!res.writableEnded && !req.socket.destroyed) {
								req.socket.destroy();
							}
						});
					} else {
						reply.pipe(res);
						reply.on("end", cleanup);
						reply.on("close", cleanup);
					}
				},
				() => {
					cleanup();
					if (!req.socket.destroyed) req.socket.destroy();
				},
			);
			if (captured.isSse) {
				entry = {
					relayPort: req.socket.remotePort,
					abortUpstream: () => out.destroy(),
					abortClient: () => {
						if (!req.socket.destroyed) req.socket.destroy();
					},
				};
				activeReads.add(entry);
				res.on("close", () => {
					cleanup();
					if (!res.writableEnded) out.destroy();
				});
			}
		};

		const server = http.createServer((req, res) => {
			const parts: Buffer[] = [];
			req.on("data", (chunk: Buffer) => parts.push(chunk));
			req.on("end", () => {
				const accept = String(req.headers.accept ?? "");
				const captured: CapturedRequest = {
					method: req.method ?? "GET",
					url: req.url ?? "/",
					headers: { ...req.headers },
					body: Buffer.concat(parts),
					isSse: accept.includes("text/event-stream"),
				};
				requests.push(captured);

				const ruleIndex = rules.findIndex((r) => matches(captured, r.match));
				if (ruleIndex === -1) {
					pipeForward(captured, req, res);
					return;
				}
				const rule = rules.splice(ruleIndex, 1)[0]!;

				if (rule.kind === "fail") {
					rule.resolve(captured);
					const payload = JSON.stringify(rule.body);
					res.writeHead(rule.status, {
						"content-type": "application/json",
						"content-length": Buffer.byteLength(payload),
					});
					res.end(payload);
					return;
				}

				if (rule.kind === "hold") {
					rule.resolveArrived(captured);
					void rule.action.then((decision) => {
						if (decision === "drop") {
							if (!req.socket.destroyed) req.socket.destroy();
							return;
						}
						pipeForward(captured, req, res);
					});
					return;
				}

				if (rule.kind === "dropAck") {
					forwardOnce(
						captured,
						(reply) => {
							const ok =
								(reply.statusCode ?? 500) >= 200 &&
								(reply.statusCode ?? 500) < 300;
							if (ok) {
								reply.resume();
								reply.on("end", () => {
									rule.resolve(captured);
									if (!req.socket.destroyed) req.socket.destroy();
								});
								return;
							}
							res.writeHead(reply.statusCode ?? 502, reply.headers);
							reply.pipe(res);
						},
						() => {
							if (!req.socket.destroyed) req.socket.destroy();
						},
					);
					return;
				}

				// resendAppend: commit once, discard 2xx, resend identical POST, return 2nd reply.
				forwardOnce(
					captured,
					(reply) => {
						const ok =
							(reply.statusCode ?? 500) >= 200 &&
							(reply.statusCode ?? 500) < 300;
						if (!ok) {
							res.writeHead(reply.statusCode ?? 502, reply.headers);
							reply.pipe(res);
							return;
						}
						reply.resume();
						reply.on("end", () => {
							rule.resolve(captured);
							pipeForward(captured, req, res);
						});
					},
					() => {
						if (!req.socket.destroyed) req.socket.destroy();
					},
				);
			});
		});

		server.keepAliveTimeout = 60_000;
		server.on("connection", (socket) => {
			openSockets.add(socket);
			socket.on("close", () => openSockets.delete(socket));
		});

		await new Promise<void>((resolve) =>
			server.listen(0, "127.0.0.1", resolve),
		);
		serverPort = (server.address() as AddressInfo).port;
		closeBackend = () =>
			new Promise<void>((resolve) => server.close(() => resolve()));
	}

	// Connect clients through a TCP relay so `activeReads` notices client
	// disconnects promptly and `dropAck` / `cutActiveReads` can tear down the
	// raw TCP socket on both Node.js and Bun.
	const relay = createNetServer((client) => {
		const peer = connect(serverPort, "127.0.0.1");
		client.setNoDelay(true);
		peer.setNoDelay(true);
		relayClients.add(client);
		// Capture while connected: Bun drops `localPort` once the socket closes.
		let relayPort: number | undefined;
		peer.on("connect", () => {
			relayPort = peer.localPort;
			if (relayPort !== undefined) {
				relaySockets.set(relayPort, { client, peer });
			}
		});
		client.on("error", () => {});
		peer.on("error", () => {});
		client.on("close", () => {
			relayClients.delete(client);
			if (relayPort !== undefined) {
				relaySockets.delete(relayPort);
				for (const entry of [...activeReads]) {
					if (entry.relayPort === relayPort) {
						activeReads.delete(entry);
						entry.abortUpstream();
					}
				}
			}
			peer.destroy();
		});
		peer.on("close", () => {
			if (relayPort !== undefined) relaySockets.delete(relayPort);
			client.destroy();
		});
		client.pipe(peer);
		peer.pipe(client);
	});
	await new Promise<void>((resolve) => relay.listen(0, "127.0.0.1", resolve));
	const origin = `http://127.0.0.1:${(relay.address() as AddressInfo).port}`;

	const addSimpleRule = (
		ruleFactory: (resolve: (req: CapturedRequest) => void) => Rule,
	): ArmedFault => {
		let resolveHit!: (req: CapturedRequest) => void;
		const hit = new Promise<CapturedRequest>((resolve) => {
			resolveHit = resolve;
		});
		const rule = ruleFactory(resolveHit);
		rules.push(rule);
		return {
			hit,
			cancel() {
				const idx = rules.indexOf(rule);
				if (idx !== -1) rules.splice(idx, 1);
			},
		};
	};

	return {
		origin,
		requests,
		get activeReads() {
			return activeReads.size;
		},

		createClient(options) {
			const raw = new S2({
				accessToken,
				endpoints: { account: origin, basin: origin },
				...(options?.requestTimeoutMillis !== undefined
					? { requestTimeoutMillis: options.requestTimeoutMillis }
					: {}),
				...(options?.maxAttempts !== undefined
					? {
							retry: {
								maxAttempts: options.maxAttempts,
								minBaseDelayMillis: 10,
								maxBaseDelayMillis: 50,
							},
						}
					: {
							retry: {
								maxAttempts: 4,
								minBaseDelayMillis: 10,
								maxBaseDelayMillis: 50,
							},
						}),
			});
			clients.push(raw);
			return {
				basins: raw.basins,
				basin: (name: string) => {
					const b = raw.basin(name);
					return {
						streams: b.streams,
						stream: (
							streamName: string,
							streamOpts?: Parameters<typeof b.stream>[1],
						) =>
							b.stream(streamName, { ...streamOpts, forceTransport: "fetch" }),
					};
				},
				close: () => raw.close(),
			} as unknown as S2;
		},

		dropNextAck(match) {
			return addSimpleRule((resolve) => ({ kind: "dropAck", match, resolve }));
		},

		resendNextAppend(match) {
			return addSimpleRule((resolve) => ({
				kind: "resendAppend",
				match,
				resolve,
			}));
		},

		failNext(match, status, body) {
			return addSimpleRule((resolve) => ({
				kind: "fail",
				match,
				status,
				body,
				resolve,
			}));
		},

		holdNext(match) {
			let resolveArrived!: (req: CapturedRequest) => void;
			const arrived = new Promise<CapturedRequest>((resolve) => {
				resolveArrived = resolve;
			});
			let resolveAction!: (decision: "release" | "drop") => void;
			const action = new Promise<"release" | "drop">((resolve) => {
				resolveAction = resolve;
			});
			const release = () => {
				heldReleasers.delete(release);
				resolveAction("release");
			};
			heldReleasers.add(release);
			const rule: Rule = { kind: "hold", match, resolveArrived, action };
			rules.push(rule);
			return {
				arrived,
				release,
				dropBeforeSend() {
					heldReleasers.delete(release);
					resolveAction("drop");
				},
				cancel() {
					const idx = rules.indexOf(rule);
					if (idx !== -1) rules.splice(idx, 1);
					release();
				},
			};
		},

		cutActiveReads() {
			let count = 0;
			for (const entry of [...activeReads]) {
				activeReads.delete(entry);
				entry.abortUpstream();
				entry.abortClient();
				count += 1;
			}
			return count;
		},

		clearRules() {
			rules.length = 0;
			for (const release of [...heldReleasers]) release();
		},

		async close() {
			rules.length = 0;
			for (const release of [...heldReleasers]) release();
			for (const entry of [...activeReads]) {
				entry.abortUpstream();
				entry.abortClient();
			}
			activeReads.clear();
			for (const client of clients) {
				await Promise.resolve(client.close()).catch(() => {});
			}
			for (const socket of relayClients) {
				socket.destroy();
			}
			relaySockets.clear();
			for (const socket of openSockets) {
				socket.destroy();
			}
			await new Promise<void>((resolve) => relay.close(() => resolve()));
			await closeBackend();
		},
	};
}
