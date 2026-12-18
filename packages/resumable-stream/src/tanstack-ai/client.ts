/**
 * Connects TanStack AI's `useChat` to a resumable S2 chat endpoint.
 *
 * `send` starts a turn on your server; `subscribe` reads the replay stream so
 * the same turn can keep going after a refresh or reconnect.
 */
import type { ModelMessage, StreamChunk, UIMessage } from "@tanstack/ai";
import type { SubscribeConnectionAdapter } from "@tanstack/ai-client";
import {
	fetchOk,
	type HeadersOption,
	resolveHeaders,
	resolveUrl,
	subscribeSse,
} from "../client-utils.js";

export type { ConnectionAdapter } from "@tanstack/ai-client";

type Messages = ReadonlyArray<UIMessage> | ReadonlyArray<ModelMessage>;

export interface ConnectionOptions {
	/** Endpoint that POSTs `{ messages, data, ...body }` and starts a generation. */
	sendUrl: string | (() => string);
	/**
	 * Endpoint that GETs the SSE replay. String URLs receive `?from=<cursor>`
	 * automatically after chunks have been seen; function URLs receive the cursor.
	 */
	subscribeUrl: string | ((cursor?: number) => string);
	/** Extra headers added to both fetches. May be a (possibly async) factory. */
	headers?: HeadersOption;
	/** Extra fields merged into the POST body alongside `{ messages, data }`. */
	body?:
		| Record<string, unknown>
		| ((
				messages: Messages,
				data?: Record<string, unknown>,
		  ) => Record<string, unknown>);
	/** Custom fetch (testing, custom auth). Defaults to `globalThis.fetch`. */
	fetch?: typeof fetch;
	/** Forwarded to fetch. Defaults to `same-origin`. */
	credentials?: RequestCredentials;
	/**
	 * Backoff schedule (ms) between reconnect attempts on `subscribe`. Index `n`
	 * is the wait before the `n`-th reconnect; the last value is reused after
	 * that. The counter resets on every received event. Pass `[]` to disable
	 * reconnect. Defaults to `[]` so TanStack owns the subscription lifecycle.
	 */
	reconnectBackoffMs?: readonly number[];
}

/**
 * Terminal chunk yielded when a subscription ends without one, for example on
 * HTTP 204 (nothing active to replay).
 *
 * TanStack waits for a terminal chunk after `send()`; without this the
 * subscription ends empty and `streamResponse()` hangs on
 * `await processingComplete`.
 */
function makeSyntheticRunFinished(): StreamChunk {
	return {
		type: "RUN_FINISHED",
		threadId: "s2-replay",
		runId: `s2-replay-${Date.now()}`,
		timestamp: Date.now(),
		finishReason: "stop",
	} as StreamChunk;
}

interface ConnectionState {
	cursor: number | undefined;
	/**
	 * Whether TanStack still waits for a terminal chunk. One subscription can
	 * span several sends, so `send()` sets this too.
	 */
	awaitingTerminal: boolean;
}

async function* subscribeChunks(
	options: ConnectionOptions,
	state: ConnectionState,
	signal: AbortSignal,
): AsyncIterable<StreamChunk> {
	state.awaitingTerminal = true;
	for await (const chunk of subscribeSse<StreamChunk>(
		{
			url: options.subscribeUrl,
			signal,
			fetch: options.fetch,
			headers: options.headers,
			credentials: options.credentials,
			reconnectBackoffMs: options.reconnectBackoffMs ?? [],
		},
		state,
	)) {
		if (chunk.type === "RUN_STARTED") {
			state.awaitingTerminal = true;
		} else if (chunk.type === "RUN_FINISHED" || chunk.type === "RUN_ERROR") {
			state.awaitingTerminal = false;
		}
		yield chunk;
	}
	// A 204, or a body that ends without a terminal chunk (such as an empty
	// live replay before the first write), would otherwise leave TanStack
	// waiting on processingComplete. A reconnect that gets a 204 after the
	// turn's terminal chunk owes nothing more.
	if (!signal.aborted && state.awaitingTerminal) {
		state.awaitingTerminal = false;
		yield makeSyntheticRunFinished();
	}
}

/** Builds a TanStack `SubscribeConnectionAdapter` backed by an S2 replay. */
export function createConnection(
	options: ConnectionOptions,
): SubscribeConnectionAdapter {
	const doFetch = options.fetch ?? globalThis.fetch.bind(globalThis);
	const credentials = options.credentials ?? "same-origin";
	const subscriptionState: ConnectionState = {
		cursor: undefined,
		awaitingTerminal: false,
	};

	return {
		subscribe(signal): AsyncIterable<StreamChunk> {
			return subscribeChunks(
				options,
				subscriptionState,
				signal ?? new AbortController().signal,
			);
		},
		async send(messages, data, signal): Promise<void> {
			const extra =
				typeof options.body === "function"
					? options.body(messages, data)
					: (options.body ?? {});
			// Set before the POST: the turn's chunks can arrive before it returns.
			const awaitingTerminal = subscriptionState.awaitingTerminal;
			subscriptionState.awaitingTerminal = true;
			try {
				await fetchOk(doFetch, resolveUrl(options.sendUrl), {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						...(await resolveHeaders(options.headers)),
					},
					body: JSON.stringify({ messages, data, ...extra }),
					credentials,
					signal,
				});
			} catch (err) {
				// No turn started, so TanStack waits for no terminal chunk from it.
				subscriptionState.awaitingTerminal = awaitingTerminal;
				throw err;
			}
		},
	};
}
