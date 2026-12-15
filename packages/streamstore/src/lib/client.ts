import type { S2Compression } from "../common.js";
import {
	abortedError,
	decodeServerError,
	isConnectionError,
	ProtocolError,
	S2Error,
	setStalledHttpError,
	TimeoutError,
} from "../error.js";
import {
	type Client,
	createClient,
	createConfig,
} from "../generated/client/index.js";
import { CLIENT_CLOSE_ABORT, type ClientLifecycle } from "./lifecycle.js";
import {
	canSetUserAgentHeader,
	DEFAULT_USER_AGENT,
	detectRuntime,
} from "./stream/runtime.js";
import {
	acceptEncodingHeader,
	assertCompressionSupported,
	compressIfSmaller,
	decodingSteps,
} from "./stream/transport/s2s/compression.js";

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
	compression: S2Compression,
	signal: AbortSignal | undefined,
): Promise<S2Error> {
	const { status, body, headers } = response;
	if (response.type === "opaqueredirect" || (status >= 300 && status < 400)) {
		void body?.cancel().catch(() => {});
		if (!status) return new ProtocolError("Unexpected opaque HTTP redirect");
		return decodeServerError(status, undefined, headers);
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
		let targetResponse = response;
		if (
			steps > 0 &&
			body &&
			encoding !== null &&
			needsDecoder(encoding, compression)
		) {
			let decoded: ReadableStream<Uint8Array> = body;
			for (let i = 0; i < steps; i++)
				decoded = decodeBody(decoded, compression);
			targetResponse = new Response(decoded, response);
		}
		const bytes = new Uint8Array(await targetResponse.arrayBuffer());
		return decodeServerError(status, bytes, headers);
	} catch {
		if (isCallerAbort(signal)) {
			return abortErrorFromSignal(signal!);
		}
		// Unreadable, truncated, corrupt-encoding, or timed-out non-2xx body falls
		// back to a plain ServerError carrying the HTTP status.
		return fallback;
	} finally {
		signal?.removeEventListener("abort", onAbort);
	}
}

async function checkResponse(
	response: Response,
	compression: S2Compression,
	signal: AbortSignal | undefined,
): Promise<Response> {
	if (
		response.type === "opaqueredirect" ||
		!response.ok ||
		(response.status >= 300 && response.status < 400)
	) {
		throw await readNonOkError(response, compression, signal);
	}
	const { status, body } = response;
	const encoding = response.headers.get("content-encoding");
	if (encoding === null || detectRuntime() === "browser") return response;
	const steps = decodingSteps(encoding, compression);
	if (steps === 0) return response;
	if (steps === undefined) {
		void body?.cancel().catch(() => {});
		throw new ProtocolError("Unexpected response encoding");
	}
	if (!body) return response;
	let decoded: ReadableStream<Uint8Array> = body;
	if (needsDecoder(encoding, compression)) {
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
					if (isConnectionError(error)) throw error;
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
): Promise<Response> {
	let response: Response;
	try {
		if (compression !== "none" && request.body)
			request = await compressRequest(request, compression);
		request.signal?.throwIfAborted();
		// Following a redirect could forward the encryption key to another host.
		if (detectRuntime() === "bun") {
			const init = { redirect: "manual" as const, decompress: false };
			response = await fetch(request, init);
		} else if (
			request.method === "GET" &&
			request.headers.get("accept") === "text/event-stream"
		) {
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
	} catch (error) {
		const signal = request.signal;
		if (signal?.aborted) {
			throw abortErrorFromSignal(signal);
		}
		throw error;
	}
	return await checkResponse(response, compression, request.signal);
}

export type ApiClient = Client & { readonly lifecycle?: ClientLifecycle };

/** A client for the generated API with normalized errors and abort handling. */
export function createApiClient(
	baseUrl: string,
	auth: () => string,
	headers: Record<string, string>,
	compression: S2Compression = "none",
	lifecycle?: ClientLifecycle,
): ApiClient {
	const client = createClient(
		createConfig({
			baseUrl,
			auth,
			redirect: "manual",
			headers: !canSetUserAgentHeader()
				? headers
				: {
						...headers,
						"user-agent": DEFAULT_USER_AGENT,
						"accept-encoding": acceptEncodingHeader(compression),
					},
			// Cast: some runtimes' `typeof fetch` carries extra members, such as Bun's `preconnect`.
			fetch: ((request: Request) =>
				fetchReportingAborts(request, compression)) as typeof fetch,
		}),
	);
	return Object.assign(client, { lifecycle });
}
