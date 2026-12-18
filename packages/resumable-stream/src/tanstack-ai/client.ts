/**
 * Follows a whole TanStack AI thread live from S2, for `useChat({ live: true })`.
 *
 * Every tab or device on the thread sees each run, with its prompt, as it
 * happens. Sending, joining a run and cancelling go through TanStack's own
 * `fetchServerSentEvents`, so the server routes are TanStack's.
 */
import type { StreamChunk } from "@tanstack/ai";
import {
	type FetchConnectionOptions,
	fetchServerSentEvents,
	type SubscribeConnectionAdapter,
} from "@tanstack/ai-client";
import {
	fetchOk,
	isPermanentError,
	pipeSseFrames,
	setUrlSearchParam,
} from "../client-utils.js";

export interface ThreadConnectionOptions extends FetchConnectionOptions {
	/** The thread to follow: the `threadId` you pass to `useChat`. */
	threadId: string;
	/** `GET` route that serves `s2Thread`. It receives `?threadId`. */
	threadUrl: string;
	/**
	 * Start with the transcript so far, and the run in progress, instead of
	 * only what happens next. Use it when nothing else restores the transcript.
	 */
	fromStart?: boolean;
	/** Waits before each reconnect, in ms; the last one repeats. */
	reconnectBackoffMs?: readonly number[];
}

const DEFAULT_BACKOFF_MS = [0, 250, 500, 1000, 2000, 5000] as const;
interface Gate {
	promise: Promise<void>;
	open: () => void;
	fail: (reason: unknown) => void;
}

function gate(): Gate {
	let open!: () => void;
	let fail!: (reason: unknown) => void;
	const promise = new Promise<void>((resolve, reject) => {
		open = resolve;
		fail = reject;
	});
	promise.catch(() => {});
	return { promise, open, fail };
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve) => {
		if (ms <= 0 || signal?.aborted) return resolve();
		const done = () => {
			clearTimeout(timer);
			signal?.removeEventListener("abort", done);
			resolve();
		};
		const timer = setTimeout(done, ms);
		signal?.addEventListener("abort", done, { once: true });
	});
}

/**
 * Tails the thread, reconnecting from the last event id after a drop. Opens
 * `ready` at the first event, which carries the subscription's start.
 */
async function* followThread(
	options: ThreadConnectionOptions,
	signal: AbortSignal | undefined,
	ready: Gate,
): AsyncIterable<StreamChunk> {
	try {
		yield* followThreadOnce(options, signal, ready);
	} catch (error) {
		ready.fail(error);
		throw error;
	} finally {
		ready.fail(new Error("Thread subscription ended"));
	}
}

async function* followThreadOnce(
	options: ThreadConnectionOptions,
	signal: AbortSignal | undefined,
	ready: Gate,
): AsyncIterable<StreamChunk> {
	const doFetch = options.fetchClient ?? globalThis.fetch.bind(globalThis);
	const backoff = options.reconnectBackoffMs ?? DEFAULT_BACKOFF_MS;
	let cursor: string | undefined;
	let attempt = 0;
	while (!signal?.aborted) {
		if (attempt > 0) {
			await sleep(
				backoff[Math.min(attempt - 1, backoff.length - 1)] ?? 0,
				signal,
			);
			if (signal?.aborted) return;
		}
		attempt += 1;
		let url = setUrlSearchParam(
			options.threadUrl,
			"threadId",
			options.threadId,
		);
		if (cursor === undefined && options.fromStart) {
			url = setUrlSearchParam(url, "offset", "-1");
		}
		const headers = new Headers(options.headers);
		if (cursor !== undefined) headers.set("Last-Event-ID", cursor);
		let response: Response;
		try {
			response = await fetchOk(doFetch, url, {
				method: "GET",
				headers: Object.fromEntries(headers),
				credentials: options.credentials ?? "same-origin",
				signal,
			});
		} catch (error) {
			if (signal?.aborted) return;
			if (isPermanentError(error)) throw error;
			continue;
		}
		if (!response.body) continue;
		// Set while suspended at `yield`: an error thrown in by the consumer is
		// theirs to handle, not a dropped connection.
		let atYield = false;
		try {
			for await (const frame of pipeSseFrames(response.body, signal)) {
				if (frame.id) cursor = frame.id;
				if (!frame.data) continue;
				attempt = 0;
				let chunk: StreamChunk;
				try {
					chunk = JSON.parse(frame.data) as StreamChunk;
				} catch {
					continue;
				}
				// The first event, a CUSTOM `s2.thread.ready` or the transcript,
				// carries where the subscription starts.
				if (cursor !== undefined) ready.open();
				atYield = true;
				yield chunk;
				atYield = false;
			}
		} catch (error) {
			if (atYield) throw error;
			if (signal?.aborted) return;
		}
	}
}

/**
 * A TanStack AI subscribe-mode connection that follows a thread recorded with
 * `s2Stream(request, { thread })` and served with `s2Thread`.
 *
 * - `subscribe()` tails the thread: each run, with a `MESSAGES_SNAPSHOT` of
 *   its prompt, from any tab or device.
 * - `send()` POSTs to `url` with TanStack's own request format, and returns as
 *   soon as the run is recorded; its chunks arrive through `subscribe()`.
 * - `joinRun`, `hydrate` and, with `cancelUrl`, `cancelRun` are those of
 *   TanStack's `fetchServerSentEvents(url, options)`.
 */
export function threadConnection(
	url: string,
	options: ThreadConnectionOptions,
): SubscribeConnectionAdapter {
	const http = fetchServerSentEvents(url, options);
	let ready = gate();
	return {
		subscribe(signal) {
			ready = gate();
			return followThread(options, signal, ready);
		},
		async send(messages, data, signal, runContext) {
			// TanStack starts the subscription before sending. Wait until it knows
			// where it starts, so it cannot miss this run however fast it is, and
			// no earlier run can end this send.
			await ready.promise;
			for await (const chunk of http.connect(
				messages,
				data,
				signal,
				runContext,
			)) {
				// The first chunk means the run is recorded. A run that failed to
				// start answers with a RUN_ERROR instead, which never reaches the thread.
				if (chunk.type === "RUN_ERROR") {
					throw new Error(
						(chunk as { message?: string }).message ?? "Run failed to start",
					);
				}
				return;
			}
		},
		joinRun: http.joinRun,
		...(http.hydrate ? { hydrate: http.hydrate } : {}),
		...(http.cancelRun ? { cancelRun: http.cancelRun } : {}),
	};
}
