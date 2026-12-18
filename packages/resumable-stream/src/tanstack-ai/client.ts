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

async function* subscribeChunks(
	options: ConnectionOptions,
	state: { cursor: number | undefined },
	signal: AbortSignal,
): AsyncIterable<StreamChunk> {
	// Tracked across reconnects: one after RUN_FINISHED can get a 204, which
	// must not add a second terminal chunk.
	let sawTerminal = false;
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
			sawTerminal = false;
		} else if (chunk.type === "RUN_FINISHED" || chunk.type === "RUN_ERROR") {
			sawTerminal = true;
		}
		yield chunk;
	}
	// A 204, or a body that ends without a terminal chunk (such as an empty
	// live replay before the first write), would otherwise leave TanStack
	// waiting on processingComplete.
	if (!signal.aborted && !sawTerminal) yield makeSyntheticRunFinished();
}

/** Builds a TanStack `SubscribeConnectionAdapter` backed by an S2 replay. */
export function createConnection(
	options: ConnectionOptions,
): SubscribeConnectionAdapter {
	const doFetch = options.fetch ?? globalThis.fetch.bind(globalThis);
	const credentials = options.credentials ?? "same-origin";
	const subscriptionState: { cursor: number | undefined } = {
		cursor: undefined,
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
		},
	};
}
