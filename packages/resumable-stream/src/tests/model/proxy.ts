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
	const activeReads = new Set<{
		client: Socket;
		upstream: http.ClientRequest;
		relayPort: number | undefined;
	}>();
	const clients: S2[] = [];
	const heldReleasers = new Set<() => void>();

	const forwardOnce = (
		captured: CapturedRequest,
		onReply: (reply: http.IncomingMessage) => void,
		onError: (err: Error) => void,
	): http.ClientRequest => {
		const headers = { ...captured.headers, connection: "close" };
		const out = http.request(
			{
				host: upstream.hostname,
				port: upstream.port || 80,
				method: captured.method,
				path: captured.url,
				headers,
				agent: false,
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
		let entry:
			| {
					client: Socket;
					upstream: http.ClientRequest;
					relayPort: number | undefined;
			  }
			| undefined;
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
				res.writeHead(reply.statusCode ?? 502, reply.headers);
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
					reply.on("close", cleanup);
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
				client: req.socket,
				upstream: out,
				relayPort: req.socket.remotePort,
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
						(reply.statusCode ?? 500) >= 200 && (reply.statusCode ?? 500) < 300;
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

	server.on("connection", (socket) => {
		openSockets.add(socket);
		socket.on("close", () => openSockets.delete(socket));
	});

	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const serverPort = (server.address() as AddressInfo).port;

	// Connect clients through a TCP relay so `activeReads` notices client
	// disconnects on Bun < 1.4.0, where `node:http` never emits `"close"` on a
	// response whose client disconnected.
	const relay = createNetServer((client) => {
		const peer = connect(serverPort, "127.0.0.1");
		client.setNoDelay(true);
		peer.setNoDelay(true);
		relayClients.add(client);
		// Capture while connected: Bun drops `localPort` once the socket closes.
		let relayPort: number | undefined;
		peer.on("connect", () => {
			relayPort = peer.localPort;
		});
		client.on("error", () => {});
		peer.on("error", () => {});
		client.on("close", () => {
			relayClients.delete(client);
			if (relayPort !== undefined) {
				for (const entry of [...activeReads]) {
					if (entry.relayPort === relayPort) {
						activeReads.delete(entry);
						entry.upstream.destroy();
					}
				}
			}
			peer.destroy();
		});
		peer.on("close", () => client.destroy());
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
				entry.upstream.destroy();
				entry.client.destroy();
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
				entry.upstream.destroy();
				entry.client.destroy();
			}
			activeReads.clear();
			for (const client of clients) {
				await Promise.resolve(client.close()).catch(() => {});
			}
			for (const socket of relayClients) {
				socket.destroy();
			}
			for (const socket of openSockets) {
				socket.destroy();
			}
			await new Promise<void>((resolve) =>
				relay.close(() => server.close(() => resolve())),
			);
		},
	};
}
