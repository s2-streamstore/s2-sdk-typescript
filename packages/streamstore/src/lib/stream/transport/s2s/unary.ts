/**
 * Unary requests over the client's HTTP/2 connection pool on Node.js and Bun.
 */

import type { OutgoingHttpHeaders } from "node:http";
import { ProtocolError, TimeoutError } from "../../../../error.js";
import type { ClientLifecycle } from "../../../lifecycle.js";
import type { Http2Settings } from "../../types.js";
import {
	clientPool,
	type Http2ConnectionPool,
	Http2UnavailableError,
	http2StreamError,
} from "./pool.js";

const NGHTTP2_CANCEL = 0x8;
// RFC 9113 §8.2.2: connection-specific header fields are not allowed in HTTP/2.
const CONNECTION_HEADERS = new Set([
	"connection",
	"host",
	"keep-alive",
	"te",
	"transfer-encoding",
	"upgrade",
]);

// Origins this pool serves unary calls for. Idle connections close on their
// own, and the pool is destroyed with its client, so they are never detached.
const attached = new WeakMap<Http2ConnectionPool, Set<string>>();

/**
 * Send `request` with `body` as one stream on the client's HTTP/2 pool. The
 * response body is not decoded. Resolves `undefined` when the server does not
 * offer HTTP/2 and `fallback` is set.
 */
export async function requestHttp2(
	request: Request,
	body: Uint8Array | undefined,
	options: {
		lifecycle: ClientLifecycle;
		http2?: Http2Settings;
		connectionTimeoutMillis: number;
		fallback: boolean;
		onSend?: () => void;
	},
): Promise<{ response: Response; poison: () => void } | undefined> {
	const { signal } = request;
	signal.throwIfAborted();

	const url = new URL(request.url);
	const headers: OutgoingHttpHeaders = {
		":method": request.method,
		":path": url.pathname + url.search,
	};
	request.headers.forEach((value, name) => {
		if (!CONNECTION_HEADERS.has(name)) headers[name] = value;
	});
	if (body) headers["content-length"] = body.length;

	const pool = clientPool(options.lifecycle);
	let origins = attached.get(pool);
	if (!origins) attached.set(pool, (origins = new Set()));
	if (!origins.has(url.origin)) {
		pool.attach(url.origin, options.http2);
		origins.add(url.origin);
	}

	let pooled: Awaited<ReturnType<typeof pool.request>>;
	try {
		pooled = await pool.request(url.origin, headers, {
			signal,
			connectionTimeoutMillis: options.connectionTimeoutMillis,
			http2: options.http2,
		});
	} catch (error) {
		if (signal.aborted) throw signal.reason;
		if (options.fallback && error instanceof Http2UnavailableError)
			return undefined;
		throw error;
	}

	const { stream, poison, isUnprocessedByGoaway, isConnectionLost } = pooled;
	const cancel = () => {
		// The connection may be dead, so a retry must not reuse it.
		if (signal.reason instanceof TimeoutError) poison();
		if (!stream.closed) stream.close(NGHTTP2_CANCEL);
	};
	if (signal.aborted) {
		stream.on("error", () => {});
		cancel();
		throw signal.reason;
	}
	options.onSend?.();

	// Like fetch, fail with the abort reason once the request is aborted.
	const fail = (cause?: unknown) =>
		signal.aborted
			? signal.reason
			: http2StreamError(stream, isUnprocessedByGoaway, cause);
	signal.addEventListener("abort", cancel, { once: true });
	const detachAbort = () => signal.removeEventListener("abort", cancel);
	stream.once("close", detachAbort);

	const response = await new Promise<Response>((resolve, reject) => {
		let responded = false;
		const rejectOnce = (cause?: unknown) => {
			if (responded) return;
			responded = true;
			detachAbort();
			reject(fail(cause));
		};
		stream.on("error", rejectOnce);
		stream.once("close", () => rejectOnce());
		stream.once("response", (incoming) => {
			try {
				const status = Number(incoming[":status"]);
				if (!Number.isInteger(status) || status < 200 || status > 599) {
					throw new RangeError(`Invalid HTTP/2 status: ${incoming[":status"]}`);
				}
				const responseHeaders = new Headers();
				for (const [name, value] of Object.entries(incoming)) {
					if (name.startsWith(":") || value === undefined) continue;
					for (const item of Array.isArray(value) ? value : [value])
						responseHeaders.append(name, String(item));
				}
				if (status === 204 || status === 205 || status === 304) {
					const res = new Response(null, { status, headers: responseHeaders });
					responded = true;
					stream.resume();
					resolve(res);
					return;
				}
				// Consume data as it arrives rather than through Readable.toWeb(),
				// which intermittently failed fully received responses with AbortError.
				let done = false;
				const responseBody = new ReadableStream<Uint8Array>({
					start(controller) {
						const finishWithError = (cause?: unknown) => {
							if (done) return;
							done = true;
							detachAbort();
							controller.error(fail(cause));
						};
						stream.on("data", (chunk: Buffer) => {
							if (done) return;
							controller.enqueue(new Uint8Array(chunk));
						});
						stream.once("end", () => {
							if (done) return;
							// A TCP drop or reset can emit "end" without END_STREAM.
							if (
								stream.rstCode ||
								stream.aborted ||
								isConnectionLost() ||
								isUnprocessedByGoaway()
							) {
								finishWithError();
								return;
							}
							done = true;
							detachAbort();
							controller.close();
						});
						stream.on("error", (error) => finishWithError(error));
						stream.once("close", () => finishWithError());
					},
					cancel() {
						done = true;
						detachAbort();
						cancel();
					},
				});
				const res = new Response(responseBody, {
					status,
					headers: responseHeaders,
				});
				responded = true;
				resolve(res);
			} catch (error) {
				if (!responded) {
					responded = true;
					detachAbort();
					cancel();
					reject(
						new ProtocolError("Invalid HTTP/2 response", { cause: error }),
					);
				}
			}
		});
		try {
			if (body !== undefined) stream.end(body);
			else if (!stream.writableEnded) stream.end();
		} catch (error) {
			rejectOnce(error);
		}
	});

	return { response, poison };
}
