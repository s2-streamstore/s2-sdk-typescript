import {
	abortedError,
	markReadOnly,
	ProtocolError,
	serverErrorFromResponse,
	transportError,
} from "../error.js";
import {
	type Client,
	createClient,
	createConfig,
} from "../generated/client/index.js";

/**
 * `fetch` that fails with the SDK's own errors: a canceled request with
 * `AbortedError`, a network failure with `ConnectError` or
 * `ConnectionLostError`, and a non-2xx response with `ServerError`.
 *
 * It checks the signal rather than the rejection: on Bun a request's signal
 * is the caller's own, and the rejection does not always name the abort.
 */
async function fetchOrThrow(
	input: RequestInfo | URL,
	init?: RequestInit,
): Promise<Response> {
	const method =
		init?.method ?? (input instanceof Request ? input.method : "GET");
	try {
		let response: Response;
		try {
			// S2 never redirects, and following one would forward headers such as
			// `s2-encryption-key` to another host.
			response = await fetch(input, { ...init, redirect: "manual" });
		} catch (error) {
			const signal =
				init?.signal ?? (input instanceof Request ? input.signal : undefined);
			if (signal?.aborted) {
				throw abortedError(undefined, signal.reason);
			}
			throw transportError(error);
		}
		if (response.type === "opaqueredirect") {
			// A browser hides the status of a redirect it was told not to follow.
			throw new ProtocolError("unexpected HTTP redirect");
		}
		if (!response.ok) {
			throw await serverErrorFromResponse(response);
		}
		return response;
	} catch (error) {
		// A GET only reads, so its failure cannot have had side effects.
		throw method.toUpperCase() === "GET" ? markReadOnly(error) : error;
	}
}

/** A client for the generated API whose requests fail with `S2Error`s. */
export function createApiClient(
	baseUrl: string,
	auth: () => string,
	headers: Record<string, string>,
): Client {
	return createClient(
		createConfig({
			baseUrl,
			auth,
			headers,
			// Cast: some runtimes' `typeof fetch` carries extra members, such as Bun's `preconnect`.
			fetch: fetchOrThrow as typeof fetch,
		}),
	);
}
