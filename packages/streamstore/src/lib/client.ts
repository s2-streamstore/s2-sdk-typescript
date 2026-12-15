import type { S2Compression } from "../common.js";
import {
	isConnectionError,
	makeServerError,
	ProtocolError,
	S2Error,
} from "../error.js";
import {
	type Client,
	createClient,
	createConfig,
} from "../generated/client/index.js";
import type { ClientLifecycle } from "./lifecycle.js";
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

function checkResponse(
	response: Response,
	compression: S2Compression,
): Response {
	const { status, body } = response;
	if (response.type === "opaqueredirect" || (status >= 300 && status < 400)) {
		void body?.cancel().catch(() => {});
		if (!status) throw new ProtocolError("Unexpected opaque HTTP redirect");
		throw makeServerError(response, String(status));
	}
	const encoding = response.headers.get("content-encoding");
	if (encoding === null || detectRuntime() === "browser") return response;
	const steps = decodingSteps(encoding, compression);
	if (steps === 0) return response;
	if (steps === undefined) {
		void body?.cancel().catch(() => {});
		if (!response.ok) throw makeServerError(response, String(status));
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
					if (!response.ok) throw makeServerError(response, String(status));
					if (
						error instanceof S2Error ||
						(error instanceof Error && error.name === "AbortError")
					)
						throw error;
					if (isConnectionError(error)) throw error;
					throw new ProtocolError("Invalid compressed response");
				}
			},
			cancel: (reason) => reader.cancel(reason),
		}),
		response,
	);
}

/**
 * `fetch` that rejects with an `AbortError` once its signal has aborted,
 * whatever reason the caller passed to `abort()`, so `s2Error` reports it as
 * `ABORTED`. It maps the rejection rather than relaying the signal: on Bun a
 * request's signal is the caller's own, which may outlive many requests.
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
			if (
				signal.reason instanceof S2Error &&
				signal.reason.code === "REQUEST_TIMEOUT" &&
				signal.reason.origin === "sdk"
			) {
				throw signal.reason;
			}
			throw new DOMException("Request cancelled", "AbortError");
		}
		throw error;
	}
	return checkResponse(response, compression);
}

export type ApiClient = Client & { readonly lifecycle?: ClientLifecycle };

/** A client for the generated API whose aborted requests fail with `ABORTED`. */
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
