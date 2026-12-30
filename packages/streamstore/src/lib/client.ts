import type { S2Compression } from "../common.js";
import {
	abortedError,
	ConnectError,
	decodeServerError,
	isHotServer,
	isServerDraining,
	ProtocolError,
	parseRequestId,
	ResponseTooLargeError,
	S2Error,
	s2Error,
	setStalledHttpError,
	TimeoutError,
	transportError,
} from "../error.js";
import {
	type Client,
	createClient,
	createConfig,
} from "../generated/client/index.js";
import { loadNodeBuiltin } from "../internal/node-builtin.js";
import { scheduleTimeout } from "../internal/timer.js";
import { MAX_RESPONSE_BYTES } from "../limits.js";
import { CLIENT_CLOSE_ABORT, type ClientLifecycle } from "./lifecycle.js";
import {
	formatUserAgent,
	notifyResponse,
	type ResponseCallback,
	type ResponseContext,
} from "./response.js";
import { DEFAULT_RETRY_CONFIG } from "./retry.js";
import { unaryHttp2Settings } from "./stream/http2-settings.js";
import {
	canSetUserAgentHeader,
	detectRuntime,
	supportsHttp2,
} from "./stream/runtime.js";
import {
	acceptEncodingHeader,
	assertCompressionSupported,
	compressIfSmaller,
	DecompressedLimitError,
	decodingSteps,
	decompressFrameBody,
} from "./stream/transport/s2s/compression.js";
import type { Http2Settings, TransportConfig } from "./stream/types.js";

// A replaced global fetch (a mock, polyfill, or instrumentation) keeps unary calls on fetch.
const nativeFetch = globalThis.fetch;
// Origins that did not offer HTTP/2 over TLS, remembered per client.
const http1Origins = new WeakMap<ClientLifecycle, Set<string>>();
let unaryHttp2Module:
	| Promise<typeof import("./stream/transport/s2s/unary.js")>
	| undefined;

type UnaryHttp2 = {
	lifecycle: ClientLifecycle;
	settings: Http2Settings;
	forced: boolean;
};

function prefersHttp2(url: string, http2: UnaryHttp2): boolean {
	if (http2.forced) return true;
	return (
		url.startsWith("https:") &&
		globalThis.fetch === nativeFetch &&
		!http1Origins.get(http2.lifecycle)?.has(new URL(url).origin)
	);
}

function rememberHttp1Origin(lifecycle: ClientLifecycle, origin: string): void {
	let origins = http1Origins.get(lifecycle);
	if (!origins) http1Origins.set(lifecycle, (origins = new Set()));
	origins.add(origin);
}

async function compressRequest(
	request: Request,
	compression: S2Compression,
): Promise<Request> {
	await assertCompressionSupported(compression);
	const bytes = new Uint8Array(await request.arrayBuffer());
	const body = compressIfSmaller(bytes, compression);
	const result = new Request(request, { body: body as BodyInit });
	if (body !== bytes) result.headers.set("content-encoding", compression);
	return result;
}

const MAX_ERROR_BYTES = 1024 * 1024;

function parseContentLength(headers: Headers): number | undefined {
	const raw = headers.get("content-length");
	if (!raw) return undefined;
	const trimmed = raw.trim();
	if (!/^[0-9]+$/.test(trimmed)) return undefined;
	const value = Number(trimmed);
	return Number.isSafeInteger(value) ? value : Number.POSITIVE_INFINITY;
}

// Node fetch can silently accept incomplete compressed bodies. Use the raw
// HTTP response for compressed unary calls so we can check the entire frame.
async function requestEncoded(
	request: Request,
	connectionTimeoutMillis: number,
	onSend?: () => void,
): Promise<Response> {
	const protocol = request.url.startsWith("https:")
		? "node:https"
		: "node:http";
	const http = await loadNodeBuiltin<typeof import("node:http")>(protocol);
	const { Readable } =
		await loadNodeBuiltin<typeof import("node:stream")>("node:stream");
	const data = request.body
		? new Uint8Array(await request.arrayBuffer())
		: undefined;
	request.signal.throwIfAborted();
	const headers: Record<string, string> = {};
	request.headers.forEach((value, name) => {
		headers[name] = value;
	});
	if (data) headers["content-length"] = String(data.length);
	return new Promise((resolve, reject) => {
		const req = http.request(
			request.url,
			{ method: request.method, headers, signal: request.signal },
			(res) => {
				try {
					const status = res.statusCode!;
					const headers = new Headers();
					for (let i = 0; i < res.rawHeaders.length; i += 2)
						headers.append(res.rawHeaders[i]!, res.rawHeaders[i + 1]!);
					const empty = status === 204 || status === 205 || status === 304;
					if (empty) res.resume();
					resolve(
						new Response(
							empty
								? null
								: (Readable.toWeb(res, {
										strategy: { highWaterMark: 1 },
									}) as unknown as ReadableStream<Uint8Array>),
							{ status, headers },
						),
					);
				} catch (error) {
					res.destroy();
					reject(error);
				}
			},
		);
		let sent = false;
		const cancelTimer = scheduleTimeout(() => {
			reject(
				new ConnectError(
					`Connection timed out after ${connectionTimeoutMillis}ms`,
				),
			);
			req.destroy();
		}, connectionTimeoutMillis);
		const send = () => {
			cancelTimer();
			if (req.destroyed) return;
			sent = true;
			onSend?.();
			req.end(data);
		};
		req.once("socket", (socket) => {
			if (!socket.connecting) return send();
			// Wait for TLS before starting the request timeout or sending any data.
			socket.once(
				protocol === "node:https" ? "secureConnect" : "connect",
				send,
			);
		});
		req.once("close", cancelTimer);
		req.on("error", (error) => {
			cancelTimer();
			if (!sent && !request.signal.aborted) {
				reject(new ConnectError("Connection failed", { cause: error }));
			} else {
				reject(error);
			}
		});
	});
}

async function readBody(
	body: ReadableStream<Uint8Array> | null,
	compression: S2Compression,
	steps: number,
	limit: number,
) {
	if (!body) return new Uint8Array();
	const reader = body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			total += value.length;
			if (total > limit) {
				void reader.cancel().catch(() => {});
				throw new ResponseTooLargeError(limit);
			}
			chunks.push(value);
		}
	} finally {
		reader.releaseLock();
	}
	let bytes: Uint8Array;
	if (chunks.length === 1) {
		bytes = chunks[0]!;
	} else {
		bytes = new Uint8Array(total);
		let offset = 0;
		for (const chunk of chunks) {
			bytes.set(chunk, offset);
			offset += chunk.length;
		}
	}
	if (steps) {
		await assertCompressionSupported(compression);
		try {
			for (let i = 0; i < steps; i++)
				bytes = decompressFrameBody(bytes, compression, limit);
		} catch (error) {
			if (error instanceof DecompressedLimitError) {
				throw new ResponseTooLargeError(limit, {
					message: `Decompressed response body exceeds size limit of ${limit} bytes`,
					cause: error.cause ?? error,
				});
			}
			throw new ProtocolError("Invalid or oversized compressed response", {
				cause: error,
			});
		}
	}
	return bytes;
}

function needsDecoder(encoding: string, compression: S2Compression): boolean {
	// Bun returns raw bytes when we set decompress: false. Undici leaves the
	// entire body encoded when any entry in the list is identity.
	if (detectRuntime() === "bun" || encoding.toLowerCase().includes("identity"))
		return true;
	if (compression !== "zstd") return false;
	// Undici added zstd decoding in 7.11.
	const [major = 0, minor = 0] =
		process.versions.undici?.split(".").map(Number) ?? [];
	return major < 7 || (major === 7 && minor < 11);
}

function decodeBody(
	body: ReadableStream<Uint8Array>,
	compression: S2Compression,
): ReadableStream<Uint8Array> {
	const decoder =
		compression === "gzip"
			? new DecompressionStream("gzip")
			: process
					.getBuiltinModule("stream")
					.Duplex.toWeb(
						process.getBuiltinModule("zlib").createZstdDecompress(),
					);
	return body.pipeThrough(
		decoder as unknown as ReadableWritablePair<Uint8Array, Uint8Array>,
	);
}

function isCallerAbort(signal: AbortSignal | undefined): boolean {
	return Boolean(signal?.aborted && !(signal.reason instanceof TimeoutError));
}

function abortErrorFromSignal(signal: AbortSignal): S2Error {
	if (signal.reason instanceof TimeoutError) {
		return signal.reason;
	}
	if (signal.reason === CLIENT_CLOSE_ABORT) {
		return abortedError("Client closed");
	}
	return abortedError("Request cancelled", signal.reason);
}

async function readNonOkError(
	response: Response,
	raw: boolean,
	compression: S2Compression,
	signal: AbortSignal | undefined,
	errorLimit: number,
): Promise<S2Error> {
	const { status, body, headers } = response;
	if (response.type === "opaqueredirect") {
		void body?.cancel().catch(() => {});
		return new ProtocolError("Unexpected opaque HTTP redirect");
	}

	const fallback = decodeServerError(status, undefined, headers);
	const encoding = headers.get("content-encoding");
	let steps = 0;
	if (encoding !== null && detectRuntime() !== "browser") {
		const parsedSteps = decodingSteps(encoding, compression);
		if (parsedSteps === undefined) {
			void body?.cancel().catch(() => {});
			return fallback;
		}
		steps = parsedSteps;
	}
	if (encoding === null) {
		const contentLength = parseContentLength(headers);
		if (contentLength !== undefined && contentLength > errorLimit) {
			void body?.cancel().catch(() => {});
			return fallback;
		}
	}

	const onAbort = () => {
		if (signal?.reason instanceof TimeoutError) {
			setStalledHttpError(signal.reason, fallback);
		}
	};
	if (signal?.aborted) {
		onAbort();
	} else {
		signal?.addEventListener("abort", onAbort, { once: true });
	}
	try {
		const decode = steps > 0 && (raw || needsDecoder(encoding!, compression));
		const bytes = await readBody(
			body,
			compression,
			decode ? steps : 0,
			errorLimit,
		);
		return decodeServerError(status, bytes, headers);
	} catch {
		if (isCallerAbort(signal)) {
			return abortErrorFromSignal(signal!);
		}
		// Unreadable, truncated, corrupt-encoding, oversized, or timed-out non-2xx
		// body falls back to a plain ServerError carrying the HTTP status and requestId.
		return fallback;
	} finally {
		signal?.removeEventListener("abort", onAbort);
	}
}

async function checkResponse(
	response: Response,
	compression: S2Compression,
	request: Request,
	streaming: boolean,
	raw: boolean,
	maxResponseBytes?: number,
): Promise<Response> {
	const responseLimit = maxResponseBytes ?? MAX_RESPONSE_BYTES;
	if (!response.ok) {
		throw await readNonOkError(
			response,
			raw,
			compression,
			request.signal,
			Math.min(responseLimit, MAX_ERROR_BYTES),
		);
	}
	const { status, body } = response;
	const encoding = response.headers.get("content-encoding");
	const steps =
		encoding === null || detectRuntime() === "browser"
			? 0
			: decodingSteps(encoding, compression);
	if (steps === undefined) {
		void body?.cancel().catch(() => {});
		throw new ProtocolError("Unexpected response encoding");
	}
	if (!streaming) {
		if (request.method === "DELETE" && !body) return response;
		if (encoding === null) {
			const contentLength = parseContentLength(response.headers);
			if (contentLength !== undefined && contentLength > responseLimit) {
				void body?.cancel().catch(() => {});
				throw new ResponseTooLargeError(responseLimit);
			}
		}
		const bytes = await readBody(
			body,
			compression,
			raw ? steps : 0,
			responseLimit,
		);
		// Response.text() strips a lone UTF-8 BOM to "", which the generated
		// client's JSON parser treats as {}.
		const isEmpty =
			!bytes.length ||
			(bytes.length === 3 &&
				bytes[0] === 0xef &&
				bytes[1] === 0xbb &&
				bytes[2] === 0xbf);
		if (
			request.method !== "DELETE" &&
			isEmpty &&
			(status !== 200 ||
				request.method !== "GET" ||
				request.headers.get("accept") !== "application/protobuf")
		)
			throw new ProtocolError("Missing response body");
		const headers = new Headers(response.headers);
		headers.set("content-length", String(bytes.length));
		headers.delete("content-encoding");
		return new Response(bytes as BodyInit, { status, headers });
	}
	if (!body || !steps || encoding === null) return response;
	let decoded: ReadableStream<Uint8Array> = body;
	const decode = needsDecoder(encoding, compression);
	if (decode) {
		for (let i = 0; i < steps; i++) decoded = decodeBody(decoded, compression);
	}
	const reader = decoded.getReader();
	return new Response(
		new ReadableStream<Uint8Array>({
			async pull(controller) {
				try {
					const { done, value } = await reader.read();
					if (done) controller.close();
					else controller.enqueue(value);
				} catch (error) {
					if (
						error instanceof S2Error ||
						(error instanceof Error && error.name === "AbortError")
					)
						throw error;
					const failure = decode ? s2Error(error) : transportError(error);
					if (!(failure instanceof ProtocolError)) throw failure;
					throw new ProtocolError(
						`Invalid compressed response (HTTP ${status})`,
						error instanceof Error ? { cause: error } : undefined,
					);
				}
			},
			cancel: (reason) => reader.cancel(reason),
		}),
		response,
	);
}

/**
 * `fetch` that normalizes aborts, timeouts, and non-2xx responses while
 * preserving raw error response bytes before the generated client parses them.
 */
async function fetchReportingAborts(
	request: Request,
	compression: S2Compression,
	connectionTimeoutMillis: number,
	onSend?: () => void,
	http2?: UnaryHttp2,
	onResponse?: ResponseCallback,
	responseContext?: ResponseContext,
	maxResponseBytes?: number,
): Promise<Response> {
	if (compression !== "none" && request.body)
		request = await compressRequest(request, compression);
	const streaming = request.headers.get("accept") === "text/event-stream";
	const runtime = detectRuntime();
	const encoded = runtime === "node" && compression !== "none" && !streaming;
	let raw = encoded || runtime === "bun";
	let response: Response | undefined;
	let poison: (() => void) | undefined;
	try {
		request.signal?.throwIfAborted();
		if (http2 && !streaming && prefersHttp2(request.url, http2)) {
			const body = request.body
				? new Uint8Array(await request.arrayBuffer())
				: undefined;
			unaryHttp2Module ??= import("./stream/transport/s2s/unary.js");
			const { requestHttp2 } = await unaryHttp2Module;
			const result = await requestHttp2(request, body, {
				lifecycle: http2.lifecycle,
				http2: http2.settings,
				connectionTimeoutMillis,
				fallback: !http2.forced,
				onSend,
			});
			if (result) {
				response = result.response;
				poison = result.poison;
				raw = true;
			} else {
				rememberHttp1Origin(http2.lifecycle, new URL(request.url).origin);
				if (body) request = new Request(request, { body: body as BodyInit });
			}
		}
		// Following a redirect could forward the encryption key to another host.
		if (!response && encoded) {
			response = await requestEncoded(request, connectionTimeoutMillis, onSend);
		} else if (!response) {
			request.signal?.throwIfAborted();
			onSend?.();
			if (runtime === "bun") {
				const init = { redirect: "manual" as const, decompress: false };
				response = await fetch(request, init);
			} else if (streaming) {
				// An explicit signal stops Next.js from sharing the response across reads.
				response = await fetch(request.url, {
					headers: request.headers,
					signal: request.signal,
					redirect: "manual",
				});
			} else {
				// Next.js Edge drops the method, headers and body if fetch gets a second argument.
				if (request.redirect !== "manual")
					request = new Request(request, { redirect: "manual" });
				response = await fetch(request);
			}
		}
		if (onResponse && responseContext && response.type !== "opaqueredirect") {
			const requestId = parseRequestId(response.headers);
			notifyResponse(onResponse, {
				operation: responseContext.operation,
				...(responseContext.basin !== undefined
					? { basin: responseContext.basin }
					: {}),
				...(responseContext.stream !== undefined
					? { stream: responseContext.stream }
					: {}),
				attempt: responseContext.attempt,
				status: response.status,
				...(requestId !== undefined ? { requestId } : {}),
			});
			if (isCallerAbort(request.signal)) {
				void response.body?.cancel().catch(() => {});
				throw abortErrorFromSignal(request.signal!);
			}
		}
		return await checkResponse(
			response,
			compression,
			request,
			streaming,
			raw,
			maxResponseBytes,
		);
	} catch (error) {
		if (
			error instanceof S2Error &&
			(isServerDraining(error) || isHotServer(error))
		) {
			poison?.();
		}
		const signal = request.signal;
		if (signal?.aborted && !(error instanceof S2Error)) {
			throw abortErrorFromSignal(signal);
		}
		throw transportError(error);
	}
}

export type ApiClient = Client & {
	readonly lifecycle?: ClientLifecycle;
	/** Start each request timer when the Node socket is ready to send. */
	readonly onSend?: WeakMap<AbortSignal, () => void>;
	/** Timing-only handoff hook for plain fetch (never used for timeout deferral or retry safety). */
	readonly onTimingSend?: WeakMap<AbortSignal, () => void>;
	/** Operation and attempt metadata attached to each attempt's AbortSignal when `onResponse` is active. */
	readonly responseContext?: WeakMap<AbortSignal, ResponseContext>;
};

type ApiClientOptions = Pick<
	TransportConfig,
	| "compression"
	| "connectionTimeoutMillis"
	| "lifecycle"
	| "http2"
	| "forceTransport"
	| "userAgentSuffix"
	| "onResponse"
	| "maxResponseBytes"
>;

type ApiClientFactoryConfig = {
	baseUrl: string;
	auth: () => string;
	headers: Record<string, string>;
	options: ApiClientOptions;
};

const apiClientConfigs = new WeakMap<Client, ApiClientFactoryConfig>();

/** A client for the generated API with normalized errors and abort handling. */
export function createApiClient(
	baseUrl: string,
	auth: () => string,
	headers: Record<string, string>,
	{
		compression = "none",
		connectionTimeoutMillis = DEFAULT_RETRY_CONFIG.connectionTimeoutMillis,
		lifecycle,
		http2,
		forceTransport,
		userAgentSuffix,
		onResponse,
		maxResponseBytes,
	}: ApiClientOptions,
): ApiClient {
	// Runtimes with usable HTTP/2 send unary calls over the client's pool when they can.
	const unaryHttp2: UnaryHttp2 | undefined =
		supportsHttp2() && lifecycle && forceTransport !== "fetch"
			? {
					lifecycle,
					settings: unaryHttp2Settings(http2),
					forced: forceTransport === "s2s",
				}
			: undefined;
	const onSend =
		(compression !== "none" && detectRuntime() === "node") || unaryHttp2
			? new WeakMap<AbortSignal, () => void>()
			: undefined;
	const onTimingSend = onSend
		? undefined
		: new WeakMap<AbortSignal, () => void>();
	const sendHooks = onSend ?? onTimingSend!;
	const responseContext = onResponse
		? new WeakMap<AbortSignal, ResponseContext>()
		: undefined;
	const client = createClient(
		createConfig({
			baseUrl,
			auth,
			redirect: "manual",
			headers: !canSetUserAgentHeader()
				? headers
				: {
						...headers,
						"user-agent": formatUserAgent(userAgentSuffix),
						"accept-encoding": acceptEncodingHeader(compression),
					},
			// Cast: some runtimes' `typeof fetch` carries extra members, such as Bun's `preconnect`.
			fetch: ((request: Request) =>
				fetchReportingAborts(
					request,
					compression,
					connectionTimeoutMillis,
					sendHooks.get(request.signal),
					unaryHttp2,
					onResponse,
					responseContext?.get(request.signal),
					maxResponseBytes,
				)) as typeof fetch,
		}),
	);
	// Request creates a new signal that follows the original attempt signal.
	client.interceptors.request.use((request, options) => {
		if (options.signal && request.signal) {
			const start = sendHooks.get(options.signal);
			if (start) sendHooks.set(request.signal, start);
			const ctx = responseContext?.get(options.signal);
			if (ctx) responseContext?.set(request.signal, ctx);
		}
		return request;
	});
	const apiClient = Object.assign(client, {
		lifecycle,
		onSend,
		onTimingSend,
		responseContext,
	});
	apiClientConfigs.set(apiClient, {
		baseUrl,
		auth,
		headers: { ...headers },
		options: {
			compression,
			connectionTimeoutMillis,
			lifecycle,
			http2,
			forceTransport,
			userAgentSuffix,
			onResponse,
			maxResponseBytes,
		},
	});
	return apiClient;
}

/** Create a sibling API client with overridden auth, User-Agent suffix, or response observer. */
export function cloneApiClient(
	client: Client,
	overrides: {
		auth?: () => string;
		userAgentSuffix?: string;
		onResponse?: ResponseCallback;
	},
): ApiClient | undefined {
	const config = apiClientConfigs.get(client);
	if (!config) return undefined;
	return createApiClient(
		config.baseUrl,
		overrides.auth ?? config.auth,
		config.headers,
		{
			...config.options,
			...("userAgentSuffix" in overrides
				? { userAgentSuffix: overrides.userAgentSuffix }
				: {}),
			...("onResponse" in overrides
				? { onResponse: overrides.onResponse }
				: {}),
		},
	);
}

/** Create a sibling API client with a different auth callback and identical transport settings. */
export function cloneApiClientWithAuth(
	client: Client,
	auth: () => string,
): ApiClient | undefined {
	return cloneApiClient(client, { auth });
}
