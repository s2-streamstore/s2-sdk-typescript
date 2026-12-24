/**
 * Client HTTP/2 connection pool for the s2s transport.
 *
 * Connections are pooled per endpoint and HTTP/2 settings, opened lazily on
 * the first request. Each connection carries up to
 * `maxConcurrentStreamsPerConnection` concurrent streams; beyond that,
 * additional connections are opened.
 */

import type { OutgoingHttpHeaders } from "node:http";
import type { ClientHttp2Session, ClientHttp2Stream } from "node:http2";
import createDebug from "debug";
import {
	AbortedError,
	ClientClosedError,
	ConnectError,
	ConnectionLostError,
	ProtocolError,
	S2Error,
	s2Error,
	unprocessedHttp2StreamError,
} from "../../../../error.js";
import { scheduleTimeout } from "../../../../internal/timer.js";
import type { ClientLifecycle } from "../../../lifecycle.js";
import { onAbort } from "../../append-wait.js";
import {
	DEFAULT_CONCURRENT_STREAMS,
	type ResolvedHttp2Settings,
	resolveHttp2Settings,
} from "../../http2-settings.js";
import type { Http2Settings } from "../../types.js";

const debug = createDebug("s2:s2s:pool");

// `http2.constants.NGHTTP2_*`; node:http2 is only imported for types here.
const NGHTTP2_NO_ERROR = 0x0;
const NGHTTP2_REFUSED_STREAM = 0x7;

/**
 * Normalize an HTTP/2 stream failure into a retryable S2Error while preserving
 * RFC 9113 definite no-side-effects guarantees (`NGHTTP2_REFUSED_STREAM` and
 * streams above a peer `GOAWAY` `lastStreamID`).
 */
export function http2StreamError(
	stream: ClientHttp2Stream,
	isUnprocessedByGoaway: () => boolean,
	cause?: unknown,
): S2Error {
	if (cause instanceof S2Error) {
		return cause;
	}
	if (isUnprocessedByGoaway()) {
		return unprocessedHttp2StreamError(
			`HTTP/2 stream ${stream.id} was not processed by server (GOAWAY)`,
			cause,
		);
	}
	if (stream.rstCode === NGHTTP2_REFUSED_STREAM) {
		return unprocessedHttp2StreamError(
			"HTTP/2 stream refused by server (NGHTTP2_REFUSED_STREAM)",
			cause,
		);
	}
	if (cause !== undefined) {
		const normalized = s2Error(cause);
		// The connection was established, so the request may have been sent.
		if (normalized instanceof ConnectError)
			return new ConnectionLostError(normalized.message, { cause });
		if (normalized.isRetryable() || stream.rstCode === NGHTTP2_NO_ERROR) {
			return normalized;
		}
	}
	return new ConnectionLostError(
		`HTTP/2 stream closed with error code ${stream.rstCode}`,
		cause instanceof Error ? { cause } : undefined,
	);
}

/** The server did not negotiate HTTP/2 over TLS. */
export class Http2UnavailableError extends ConnectError {}

const pools = new WeakMap<ClientLifecycle, Http2ConnectionPool>();

/** The connection pool owned by a client, destroyed when the client closes. */
export function clientPool(owner?: ClientLifecycle): Http2ConnectionPool {
	if (!owner) return new Http2ConnectionPool();
	const existing = pools.get(owner);
	if (existing) return existing;

	const pool = new Http2ConnectionPool();
	owner.register(() => pool.destroy());
	pools.set(owner, pool);
	return pool;
}

const DEFAULT_CONNECTION_TIMEOUT_MS = 3000;
// Matches the Rust SDK's `http2_keep_alive_interval` / `_timeout`.
const DEFAULT_KEEP_ALIVE_INTERVAL_MS = 20_000;
const DEFAULT_KEEP_ALIVE_TIMEOUT_MS = 10_000;

function endpointKey(origin: string, settings: ResolvedHttp2Settings): string {
	return `${origin}|isw=${settings.initialStreamWindowSize}|cw=${settings.connectionWindowSize}`;
}

type Http2Module = typeof import("node:http2");

const nodeHttp2Specifier = "node:http2";
let http2ModulePromise: Promise<Http2Module> | undefined;
async function loadHttp2(): Promise<Http2Module> {
	// Keep the specifier indirect so browser bundlers don't try to resolve node:http2.
	if (!http2ModulePromise) {
		http2ModulePromise = import(
			/* webpackIgnore: true */
			/* @vite-ignore */
			nodeHttp2Specifier
		) as Promise<Http2Module>;
	}
	return http2ModulePromise;
}

interface PooledConnection {
	session: ClientHttp2Session;
	activeStreams: number;
	dead: boolean;
	goawayLastStreamId?: number;
	idleTimer?: NodeJS.Timeout;
	idleSince?: number;
	limit: number;
	/** Sends a keep-alive ping now, unless one is already unanswered. */
	ping?: () => void;
	/** A ping came due while the connection was idle, and was not sent. */
	skippedPing: boolean;
	reusePingTimer?: NodeJS.Timeout;
}

interface Endpoint {
	refCount: number;
	connections: PooledConnection[];
	pending?: Promise<PooledConnection>;
	connecting: Set<ClientHttp2Session>;
	origin: string;
	settings: ResolvedHttp2Settings;
	streamsPerConnection: number;
}

interface RequestStreamOptions {
	signal?: AbortSignal;
	connectionTimeoutMillis?: number;
	http2?: Http2Settings;
}

export interface PooledStream {
	stream: ClientHttp2Stream;
	/**
	 * Poison the pooled connection the stream is served on, so no new stream
	 * reuses a connection pinned to a draining server. Streams already on the
	 * connection are left to finish. Poisoning the same connection again —
	 * including from another stream sharing it — is a no-op.
	 */
	poison: () => void;
	/**
	 * Returns true if the server sent a GOAWAY whose `lastStreamID` is strictly
	 * less than this stream's ID, guaranteeing per RFC 9113 §6.8 that the
	 * server performed no processing on this stream.
	 */
	isUnprocessedByGoaway: () => boolean;
	/**
	 * Returns true if the stream was destroyed along with its connection. Older
	 * Bun also destroys streams that end normally, so check both.
	 */
	isConnectionLost: () => boolean;
}

export class Http2ConnectionPool {
	private destroyed = false;
	// Includes sessions still connecting or draining after GOAWAY.
	private readonly sessions = new Set<ClientHttp2Session>();
	private readonly idleTimeoutMillis: number;
	private readonly endpoints = new Map<string, Endpoint>();
	private readonly maxStreamsPerConnection: number;
	private readonly keepAliveIntervalMillis: number;
	private readonly keepAliveTimeoutMillis: number;

	constructor(options?: {
		maxConcurrentStreamsPerConnection?: number;
		idleTimeoutMillis?: number;
		keepAliveIntervalMillis?: number;
		keepAliveTimeoutMillis?: number;
	}) {
		this.idleTimeoutMillis = options?.idleTimeoutMillis ?? 90_000;
		this.maxStreamsPerConnection =
			options?.maxConcurrentStreamsPerConnection ?? DEFAULT_CONCURRENT_STREAMS;
		this.keepAliveIntervalMillis =
			options?.keepAliveIntervalMillis ?? DEFAULT_KEEP_ALIVE_INTERVAL_MS;
		this.keepAliveTimeoutMillis =
			options?.keepAliveTimeoutMillis ?? DEFAULT_KEEP_ALIVE_TIMEOUT_MS;
	}

	destroy(): void {
		this.destroyed = true;
		this.endpoints.clear();
		for (const session of this.sessions) session.destroy();
		this.sessions.clear();
	}

	private watchIdle(key: string, connection: PooledConnection): void {
		if (connection.dead || connection.activeStreams !== 0) return;
		connection.idleSince = performance.now();
		connection.session.unref?.();
		connection.idleTimer = setTimeout(
			() => this.evict(key, connection),
			this.idleTimeoutMillis,
		);
		connection.idleTimer.unref?.();
	}

	/**
	 * Register as a user of an endpoint. Must be paired with a `detach` call
	 * with the same settings; connections are shared by all users attached
	 * with equal settings and closed on last detach.
	 */
	attach(origin: string, http2?: Http2Settings): void {
		if (this.destroyed) throw new ClientClosedError();
		const settings = resolveHttp2Settings(http2);
		const key = endpointKey(origin, settings);
		const endpoint = this.endpoints.get(key);
		if (endpoint) {
			endpoint.refCount += 1;
		} else {
			this.endpoints.set(key, {
				refCount: 1,
				connections: [],
				connecting: new Set(),
				origin,
				settings,
				// A paused reader can hold its entire window. Leave room for every sibling.
				streamsPerConnection: Math.min(
					this.maxStreamsPerConnection,
					Math.max(
						1,
						Math.floor(
							settings.connectionWindowSize / settings.initialStreamWindowSize,
						),
					),
				),
			});
		}
	}

	/**
	 * The inverse of `attach`. When the last user detaches, all connections
	 * to the endpoint are closed gracefully.
	 */
	async detach(origin: string, http2?: Http2Settings): Promise<void> {
		const key = endpointKey(origin, resolveHttp2Settings(http2));
		const endpoint = this.endpoints.get(key);
		if (!endpoint) {
			// Likely an attach/detach settings mismatch, which would leak the entry.
			debug("detach for unknown endpoint %s", key);
			return;
		}
		endpoint.refCount -= 1;
		if (endpoint.refCount > 0) {
			return;
		}
		this.endpoints.delete(key);

		for (const session of endpoint.connecting) session.destroy();
		debug(
			"closing %d connection(s) to %s",
			endpoint.connections.length,
			origin,
		);
		await Promise.all(
			endpoint.connections.map((connection) => {
				const { session } = connection;
				// Keeps a stream that ends after this from unref'ing the session.
				connection.dead = true;
				if (session.closed || session.destroyed) {
					return undefined;
				}
				return new Promise<void>((resolve) => {
					// Node exits rather than wait on an unref'd session, which
					// would leave the caller's `await` unsettled.
					session.ref?.();
					session.close(() => resolve());
				});
			}),
		);
	}

	/**
	 * Open a new HTTP/2 stream to the endpoint, reusing a pooled connection
	 * with spare capacity or opening a new one. Requires a prior `attach`.
	 */
	async request(
		origin: string,
		headers: OutgoingHttpHeaders,
		options?: RequestStreamOptions,
	): Promise<PooledStream> {
		const key = endpointKey(origin, resolveHttp2Settings(options?.http2));
		const endpoint = this.endpoints.get(key);
		if (!endpoint)
			throw new ProtocolError(
				"HTTP/2 connection pool is not attached to " + origin,
			);
		let failures = 0;
		while (failures < 3) {
			if (options?.signal?.aborted)
				throw new AbortedError("HTTP/2 request cancelled");
			if (this.destroyed) throw new ClientClosedError();
			if (this.endpoints.get(key) !== endpoint)
				throw new AbortedError("HTTP/2 transport closed");
			const usable = endpoint.connections.find(
				(c) =>
					!c.dead &&
					!c.session.closed &&
					!c.session.destroyed &&
					c.activeStreams < c.limit,
			);
			if (usable) {
				if (
					usable.idleSince !== undefined &&
					performance.now() - usable.idleSince >= this.idleTimeoutMillis
				) {
					this.evict(key, usable);
					continue;
				}
				try {
					return this.pooledStream(key, usable, headers);
				} catch (error) {
					if (!usable.dead) throw error;
					failures++;
					continue;
				}
			}

			const dial = async (signal?: AbortSignal) => {
				const connection = await this.connect(key, endpoint, {
					...options,
					signal,
				});
				endpoint.connecting.delete(connection.session);
				if (!connection.dead && !this.destroyed && endpoint.refCount > 0) {
					endpoint.connections.push(connection);
					this.watchIdle(key, connection);
				}
				return connection;
			};
			// Wait for peer SETTINGS before assigning streams. Each waiter takes
			// a slot synchronously, so a low peer limit cannot be oversubscribed.
			// Callers that cannot share a connection dial in parallel, and only
			// they can cancel a dial.
			const connection = await (endpoint.streamsPerConnection === 1
				? dial(options?.signal)
				: (endpoint.pending ??= dial().finally(() => {
						endpoint.pending = undefined;
					})));
			if (connection.dead || connection.limit === 0) {
				if (!connection.dead && connection.activeStreams === 0) {
					this.evict(key, connection);
				}
				failures++;
			}
		}
		throw new ConnectionLostError(
			`No HTTP/2 connection to ${origin} accepted a new stream`,
			{ noSideEffects: true },
		);
	}

	private pooledStream(
		key: string,
		connection: PooledConnection,
		headers: OutgoingHttpHeaders,
	): PooledStream {
		const stream = this.openStream(key, connection, headers);
		let streamId = typeof stream.id === "number" ? stream.id : undefined;
		const isUnprocessedByGoaway = (): boolean => {
			if (typeof stream.id === "number") {
				streamId = stream.id;
			}
			return (
				connection.goawayLastStreamId !== undefined &&
				streamId !== undefined &&
				streamId > connection.goawayLastStreamId
			);
		};
		return {
			stream,
			poison: () => this.evict(key, connection),
			isUnprocessedByGoaway,
			isConnectionLost: () => stream.destroyed && connection.session.destroyed,
		};
	}

	/** Number of live pooled connections to an endpoint. */
	connectionCount(origin: string, http2?: Http2Settings): number {
		const key = endpointKey(origin, resolveHttp2Settings(http2));
		return this.endpoints.get(key)?.connections.length ?? 0;
	}

	private openStream(
		key: string,
		connection: PooledConnection,
		headers: OutgoingHttpHeaders,
	): ClientHttp2Stream {
		let stream: ClientHttp2Stream;
		try {
			stream = connection.session.request(headers);
		} catch (err) {
			if (
				connection.session.closed ||
				connection.session.destroyed ||
				(err &&
					typeof err === "object" &&
					"code" in err &&
					err.code === "ERR_HTTP2_GOAWAY_SESSION")
			) {
				this.evict(key, connection);
			}
			throw err;
		}
		clearTimeout(connection.idleTimer);
		if (connection.skippedPing && connection.idleSince !== undefined) {
			// Nothing was heard from the connection while it was idle, and the
			// next keep-alive tick can be a whole interval away. Ping when the
			// interval since it went idle is up, which may be now (C13b).
			connection.skippedPing = false;
			const idleMillis = performance.now() - connection.idleSince;
			clearTimeout(connection.reusePingTimer);
			connection.reusePingTimer = setTimeout(
				() => connection.ping?.(),
				Math.max(0, this.keepAliveIntervalMillis - idleMillis),
			);
			connection.reusePingTimer.unref?.();
		}
		connection.idleSince = undefined;
		connection.session.ref?.();
		connection.activeStreams++;
		stream.once("close", () => {
			connection.activeStreams--;
			if (connection.dead && connection.activeStreams === 0)
				this.evict(key, connection);
			else this.watchIdle(key, connection);
		});
		return stream;
	}

	private async connect(
		key: string,
		endpoint: Endpoint,
		options?: RequestStreamOptions,
	): Promise<PooledConnection> {
		const { origin, settings } = endpoint;
		debug("connecting to %s", origin);
		const http2 = await loadHttp2();
		if (this.destroyed) throw new ClientClosedError();
		if (!endpoint.refCount) throw new AbortedError("HTTP/2 transport closed");
		if (options?.signal?.aborted)
			throw new AbortedError("HTTP/2 request cancelled");
		const windowSize = settings.connectionWindowSize;
		let limit = endpoint.streamsPerConnection;
		const session = http2.connect(origin, {
			// Headroom above the flow-control windows so Node's session memory
			// cap (default 10 MB) does not refuse streams when windows are raised.
			// This is just a heuristic to avoid memory issues in case.
			// Bun doesn't support this setting.
			maxSessionMemory: Math.max(
				10, // default maxSessionMemory
				Math.ceil((windowSize + settings.initialStreamWindowSize) / 2 ** 20) +
					8, // 8 is a fixed overhead
			),
			settings: {
				initialWindowSize: settings.initialStreamWindowSize,
			},
		});

		endpoint.connecting.add(session);
		this.sessions.add(session);
		session.once("close", () => {
			endpoint.connecting.delete(session);
			this.sessions.delete(session);
		});
		const connection: PooledConnection = {
			limit,
			session,
			activeStreams: 0,
			dead: false,
			skippedPing: false,
		};

		const connectPromise = new Promise<PooledConnection>((resolve, reject) => {
			session.once("close", () =>
				reject(new ConnectError("Connection closed during setup")),
			);
			session.on("remoteSettings", (settings) => {
				connection.limit = Math.min(
					limit,
					settings.maxConcurrentStreams ?? limit,
				);
			});
			session.once("remoteSettings", () => resolve(connection));
			session.once("connect", () => {
				if (session.destroyed) return;
				// Without ALPN `h2`, the server would only fail later with a protocol error.
				const alpn = session.alpnProtocol;
				if (
					origin.startsWith("https:") &&
					alpn !== undefined &&
					alpn !== "h2"
				) {
					reject(new Http2UnavailableError(`${origin} does not offer HTTP/2`));
					session.destroy();
					return;
				}
				try {
					session.setLocalWindowSize(windowSize);
				} catch {
					// Without a connection window override, isolate readers.
					limit = 1;
					connection.limit = Math.min(connection.limit, limit);
				}
				this.startKeepAlive(connection);
			});
			session.once("error", (err) => {
				const { code, message } = err as NodeJS.ErrnoException;
				// Node fails the TLS handshake; Bun connects, then reports this.
				const ErrorType =
					code === "ERR_SSL_TLSV1_ALERT_NO_APPLICATION_PROTOCOL" ||
					(code === "ERR_HTTP2_ERROR" && message === "h2 is not supported")
						? Http2UnavailableError
						: ConnectError;
				reject(
					new ErrorType(
						`Failed to connect to ${origin}: ${err instanceof Error ? err.message : String(err)}`,
						err instanceof Error ? { cause: err } : undefined,
					),
				);
			});
		});

		// A connection that errors or shuts down should get no new streams.
		// Its open streams observe the failure through their own events.
		session.on("goaway", (errorCode, lastStreamID) => {
			if (
				connection.goawayLastStreamId === undefined ||
				lastStreamID < connection.goawayLastStreamId
			) {
				connection.goawayLastStreamId = lastStreamID;
			}
			this.evict(key, connection, { close: errorCode === 0 });
		});
		session.on("close", () => this.evict(key, connection));
		session.on("error", () => this.evict(key, connection));

		const connectionTimeout =
			options?.connectionTimeoutMillis ?? DEFAULT_CONNECTION_TIMEOUT_MS;

		let cancelTimeout: (() => void) | undefined;
		const timeoutPromise = new Promise<never>((_, reject) => {
			cancelTimeout = scheduleTimeout(() => {
				if (!session.closed && !session.destroyed) {
					session.destroy();
				}
				reject(
					new ConnectError(`Connection timed out after ${connectionTimeout}ms`),
				);
			}, connectionTimeout);
		});

		let removeAbortListener: (() => void) | undefined;
		const abortPromise = new Promise<never>((_, reject) => {
			if (!options?.signal) return;
			removeAbortListener = onAbort(options.signal, () => {
				reject(new AbortedError("HTTP/2 request cancelled"));
				session.destroy();
			});
		});

		try {
			return await Promise.race([connectPromise, timeoutPromise, abortPromise]);
		} finally {
			cancelTimeout?.();
			// A later abort must not destroy a connection that is back in the pool.
			removeAbortListener?.();
		}
	}

	/**
	 * Ping the connection while it has open streams, and destroy it if a ping
	 * goes unanswered, so streams on a dead connection fail instead of
	 * stalling until TCP gives up and the pool stops handing it out.
	 */
	private startKeepAlive(connection: PooledConnection): void {
		const { session } = connection;
		let pending: NodeJS.Timeout | undefined;
		const ping = () => {
			if (pending) return;
			if (connection.activeStreams === 0) {
				connection.skippedPing = true;
				return;
			}
			pending = setTimeout(() => {
				debug("keep-alive ping timed out, destroying connection");
				session.destroy(
					new ConnectionLostError(
						`HTTP/2 keep-alive ping timed out after ${this.keepAliveTimeoutMillis}ms`,
					),
				);
			}, this.keepAliveTimeoutMillis);
			pending.unref?.();
			const settle = () => {
				clearTimeout(pending);
				pending = undefined;
			};
			try {
				session.ping(settle);
			} catch {
				// Not available in every runtime, or the session is closing.
				settle();
			}
		};
		connection.ping = ping;
		const interval = setInterval(ping, this.keepAliveIntervalMillis);
		interval.unref?.();
		session.once("close", () => {
			clearInterval(interval);
			clearTimeout(connection.reusePingTimer);
			clearTimeout(pending);
		});
	}

	private evict(
		key: string,
		connection: PooledConnection,
		opts?: { close?: boolean },
	): void {
		clearTimeout(connection.idleTimer);
		connection.dead = true;
		const endpoint = this.endpoints.get(key);
		if (endpoint) {
			removeFrom(endpoint.connections, connection);
		}
		if (opts?.close === false || connection.activeStreams > 0) {
			return;
		}
		// Closing sooner can refuse sibling streams that Node has not flushed yet.
		const { session } = connection;
		if (!session.closed && !session.destroyed) {
			session.close();
		}
	}
}

function removeFrom<T>(list: T[], item: T): void {
	const index = list.indexOf(item);
	if (index !== -1) {
		list.splice(index, 1);
	}
}
