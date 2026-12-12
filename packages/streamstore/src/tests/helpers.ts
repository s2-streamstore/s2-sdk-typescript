import {
	createServer,
	type IncomingMessage,
	type Server,
	type ServerResponse,
} from "node:http";
import {
	createServer as createHttp2Server,
	type Http2Server,
	type IncomingHttpHeaders,
	type ServerHttp2Session,
	type ServerHttp2Stream,
} from "node:http2";
import {
	type AddressInfo,
	connect,
	createServer as createNetServer,
	type Server as NetServer,
	type Socket,
} from "node:net";
import { afterEach } from "vitest";
import type { RetryConfig } from "../common.js";
import * as Proto from "../generated/proto/s2.js";
import type { S2 } from "../index.js";
import { AppendSessionImpl } from "../lib/append-session.js";
import { frameMessage } from "../lib/stream/transport/s2s/framing.js";
import type {
	AppendSession,
	AppendSessionOptions,
	SessionTransport,
} from "../lib/stream/types.js";

export const TEST_TIMEOUT_MS = 120_000;

export const sleep = (ms: number) =>
	new Promise((resolve) => setTimeout(resolve, ms));

export const makeBasinName = (prefix: string): string => {
	const suffix = Math.random().toString(36).slice(2, 10);
	return `${prefix}-${suffix}`.slice(0, 48);
};

export const makeStreamName = (prefix: string): string =>
	`${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

export const isFreeTierLimitation = (err: unknown): boolean => {
	const message =
		err && typeof err === "object" && "message" in err
			? String((err as { message?: unknown }).message)
			: "";
	return message.toLowerCase().includes("free tier");
};

export const waitForBasinReady = async (
	s2: S2,
	basin: string,
	deadlineMs = 60_000,
): Promise<void> => {
	const start = Date.now();
	while (Date.now() - start < deadlineMs) {
		try {
			await s2.basins.getConfig({ basin });
			return;
		} catch (err) {
			const status =
				err && typeof err === "object" && "status" in err
					? (err as { status?: number }).status
					: undefined;
			if (status === 503) {
				await sleep(500);
				continue;
			}
			throw err;
		}
	}
	throw new Error(`Timed out waiting for basin ${basin} to become active`);
};

/** Fails instead of hanging if `promise` doesn't settle within `ms`. */
export function withinDeadline<T>(promise: Promise<T>, ms = 2_000): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const deadline = new Promise<never>((_, reject) => {
		timer = setTimeout(
			() => reject(new Error(`did not settle within ${ms}ms`)),
			ms,
		);
	});
	return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

/** Waits until `condition` holds, failing after `timeoutMs`. */
export async function waitFor(
	condition: () => boolean,
	timeoutMs = 5_000,
): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!condition()) {
		if (Date.now() > deadline) {
			throw new Error("condition not met in time");
		}
		await sleep(10);
	}
}

/** A local server on a free port. */
export interface LocalServer {
	origin: string;
	/** Requests not yet closed by either side. */
	open: () => number;
	close: () => Promise<void>;
}

/**
 * Returns a function that registers a cleanup to run after each test, in the
 * order registered. Register servers first, so a client that cannot close
 * cleanly is not left waiting on a live server.
 */
export function cleanupAfterEach(): (cleanup: () => Promise<unknown>) => void {
	const cleanups: Array<() => Promise<unknown>> = [];
	afterEach(async () => {
		for (const cleanup of cleanups.splice(0)) {
			await cleanup().catch(() => {});
		}
	});
	return (cleanup) => {
		cleanups.push(cleanup);
	};
}

/** An s2s frame acking the records from `start` up to `end`. */
export function s2sAckFrame(start: number, end: number): Buffer {
	const position = (seqNum: number) => ({
		seqNum: BigInt(seqNum),
		timestamp: 1n,
	});
	return Buffer.from(
		frameMessage({
			terminal: false,
			body: Proto.AppendAck.toBinary({
				start: position(start),
				end: position(end),
				tail: position(end),
			}),
		}),
	);
}

function listen(server: Server | Http2Server | NetServer): Promise<string> {
	return new Promise((resolve) => {
		server.listen(0, "127.0.0.1", () => {
			const { port } = server.address() as AddressInfo;
			resolve(`http://127.0.0.1:${port}`);
		});
	});
}

/**
 * A plaintext HTTP/2 server that hands each stream to `onStream`. Session and
 * stream errors are ignored, and `close()` destroys open sessions so streams
 * a test holds open don't keep it from closing.
 */
export async function serveHttp2(
	onStream: (stream: ServerHttp2Stream, headers: IncomingHttpHeaders) => void,
	settings?: { maxConcurrentStreams?: number },
): Promise<
	LocalServer & {
		/** Sessions opened so far, closed or not. */
		sessionCount: () => number;
		openSessions: Set<ServerHttp2Session>;
	}
> {
	const server = createHttp2Server({ settings });
	const openSessions = new Set<ServerHttp2Session>();
	let sessionCount = 0;
	let open = 0;
	server.on("sessionError", () => {});
	server.on("session", (session) => {
		sessionCount++;
		openSessions.add(session);
		session.on("error", () => {});
		session.on("close", () => openSessions.delete(session));
	});
	server.on("stream", (stream, headers) => {
		open++;
		stream.on("close", () => open--);
		stream.on("error", () => {});
		onStream(stream, headers);
	});
	return {
		origin: await listen(server),
		sessionCount: () => sessionCount,
		openSessions,
		open: () => open,
		close: () =>
			new Promise<void>((resolve) => {
				for (const session of openSessions) session.destroy();
				server.close(() => resolve());
			}),
	};
}

/**
 * An HTTP/1.1 server that hands each request to `onRequest`. `close()`
 * destroys open responses and connections so requests a test holds open
 * don't keep it from closing.
 *
 * Clients connect through a TCP relay, which is what tells `open()` that a
 * client hung up: Bun's `node:http` before 1.4.0 never emits `"close"` on a
 * response whose client disconnected.
 */
export async function serveHttp1(
	onRequest: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<LocalServer> {
	// Open responses, each with the relay's port on the connection it came in on.
	const responses = new Map<ServerResponse, number | undefined>();
	const server = createServer((req, res) => {
		responses.set(res, req.socket.remotePort);
		res.on("close", () => responses.delete(res));
		onRequest(req, res);
	});
	const { port } = new URL(await listen(server));
	const clients = new Set<Socket>();
	const relay = createNetServer((client) => {
		const upstream = connect(Number(port), "127.0.0.1");
		clients.add(client);
		// Read while connected: Bun drops `localPort` once the socket closes.
		let relayPort: number | undefined;
		upstream.on("connect", () => {
			relayPort = upstream.localPort;
		});
		client.on("error", () => {});
		upstream.on("error", () => {});
		client.on("close", () => {
			clients.delete(client);
			for (const [res, port] of responses) {
				if (port === relayPort) responses.delete(res);
			}
			upstream.destroy();
		});
		upstream.on("close", () => client.destroy());
		client.pipe(upstream);
		upstream.pipe(client);
	});
	return {
		origin: await listen(relay),
		open: () => responses.size,
		close: () =>
			new Promise<void>((resolve) => {
				for (const res of responses.keys()) res.destroy();
				for (const client of clients) client.destroy();
				server.closeAllConnections();
				relay.close(() => server.close(() => resolve()));
			}),
	};
}

/** An append session over `transport`, as `S2Stream.appendSession()` makes. */
export async function makeAppendSession(
	transport: SessionTransport,
	stream: string,
	options?: AppendSessionOptions,
	retry?: RetryConfig,
	signal?: AbortSignal,
): Promise<AppendSession> {
	return new AppendSessionImpl(
		await transport.openAppendAttempt(stream, options),
		options,
		retry,
		{ signal, sessions: transport.sessions },
	);
}
