import {
	AppendInput,
	AppendRecord,
	FencingTokenMismatchError,
	randomToken,
	S2,
	type S2Compression,
	type S2Endpoints,
	type S2EndpointsInit,
	S2Error,
	type S2Stream,
	SeqNumMismatchError,
} from "@s2-dev/streamstore";
import {
	appendFenceCommand,
	dataRecords,
	isFenceRecord,
	persistToS2,
	stoppingGenerationStart,
	terminalFenceToken,
} from "./protocol.js";
import {
	claimSessionGeneration,
	claimSharedGeneration,
	readAvailableDataRecords,
	readLastFence,
	readSessionReplayState,
	replayActiveGenerationStringRecords,
	replaySessionStringRecords,
	type SseOptions,
	type TailedStringRecord,
	tailAsSse,
	tailGenerationStringRecords,
	tailStringRecords,
} from "./shared.js";

export type { SseFrame } from "./shared.js";

const DEFAULT_BATCH_SIZE = 10;
const DEFAULT_LINGER_DURATION = 50;
const DEFAULT_LEASE_DURATION_MS = 60 * 1000;
const STOP_POLL_MS = 1000;

export const DEFAULT_ERROR_TEXT = "An error occurred.";
const STREAM_IN_USE_TEXT = "Stream already in use";

export type ResumableChatMode = "single-use" | "shared" | "session";

interface ResumableChatBaseConfig {
	/**
	 * Keeps S2 persistence alive after the response returns, for example `after`
	 * from `next/server`, `waitUntil` from `@vercel/functions`, or `waitUntil`
	 * from `cloudflare:workers`. Pass `null` on long-running servers.
	 */
	waitUntil: ((promise: Promise<unknown>) => void) | null;
	/** Basin used for resumable streams. */
	basin: string;
	/** Number of chunks to batch together when appending to S2. Defaults to 10. */
	batchSize?: number;
	/** Maximum time to wait before flushing a batch, in milliseconds. Defaults to 50. */
	lingerDuration?: number;
	/**
	 * How to map generations to S2 streams. Defaults to `single-use`.
	 * - `single-use`: each generation gets a dedicated stream.
	 * - `shared`: generations reuse one stream; later writers take over via lease-based fencing.
	 *   Older generations are trimmed on each claim, and replay yields only the active generation.
	 * - `session`: generations append to one durable session log. Replay tails the stream,
	 *   surfacing chunks from every generation as they land.
	 */
	mode?: ResumableChatMode;
	/**
	 * Applies to `shared` and `session`. If an active generation hasn't written
	 * a record for this many milliseconds, the next claim takes it over.
	 * Defaults to 60000.
	 */
	leaseDurationMs?: number;
	/**
	 * Maps an upstream error to the message surfaced to the client when a generation fails mid-stream.
	 * Defaults to returning "An error occurred.".
	 */
	onError?: (error: unknown) => string;
	/** Called when persisting a generation fails. Defaults to `console.error`. */
	onPersistError?: (error: unknown) => void;
}

/** Configuration shared by all resumable chat adapters. */
export type ResumableChatConfig = ResumableChatBaseConfig &
	(
		| {
				/** S2 access token. */
				accessToken: string;
				/** Optional endpoint overrides, for example when using `s2-lite`. */
				endpoints?: S2Endpoints | S2EndpointsInit;
				/** Optional request/response compression (e.g. `"gzip"` or `"zstd"`). */
				compression?: S2Compression;
				s2?: never;
		  }
		| {
				/** Existing S2 client to reuse. The caller owns its lifecycle. */
				s2: S2;
				accessToken?: never;
				endpoints?: never;
				compression?: never;
		  }
	);

/** Chunks to persist, or a function called after the claim with a signal that aborts on stop or takeover. */
export type ResumableSource<T> =
	| AsyncIterable<T>
	| ReadableStream<T>
	| ((
			signal: AbortSignal,
	  ) =>
			| AsyncIterable<T>
			| ReadableStream<T>
			| Promise<AsyncIterable<T> | ReadableStream<T>>);

/** Options for `makeResumable`. */
export interface MakeResumableOptions {
	/**
	 * Which path delivers chunks to the client.
	 * - `response` streams S2 records on the request that starts generation.
	 * - `replay` writes chunks to S2 and returns 202; another route sends them.
	 *
	 * Use `replay` when the start request should not stream the response.
	 *
	 * @default "response"
	 */
	delivery?: "response" | "replay";
	/** Id of the request, such as the last user message id. A retry with the same id rejoins the active generation instead of getting 409. */
	requestId?: string;
}

/** Options for `replay`. */
export interface ReplayOptions {
	/**
	 * Sequence number to start reading from. Only meaningful for
	 * `mode: "session"`, where replay tails a long-lived log.
	 */
	fromSeqNum?: number;
	/**
	 * Only applies to `mode: "session"`. Keep the response open at the tail so
	 * future records from later generations are delivered to other tabs.
	 */
	live?: boolean;
}

/** Server-side helpers for writing and replaying resumable chat streams. */
export interface Chat<T> {
	/**
	 * Persists `source` to S2 and returns the live SSE response for the client.
	 * Returns 409 if the stream is already in use.
	 */
	makeResumable(
		streamName: string,
		source: ResumableSource<T>,
		options?: MakeResumableOptions,
	): Promise<Response>;
	/**
	 * Streams stored chunks as SSE. Returns 204 if there is no active generation,
	 * unless session replay is called with `{ live: true }`.
	 */
	replay(streamName: string, options?: ReplayOptions): Promise<Response>;
	/** Ends the active generation with the adapter's stop events. Returns false if none is active. */
	stop(streamName: string): Promise<boolean>;
	/**
	 * Closes the underlying S2 client when this chat instance created it.
	 * No-op when an external `s2` client was provided in config.
	 */
	close(): Promise<void>;
}

/** Adapter contract for plugging a chunk shape into the shared chat implementation. */
export interface ChatAdapter<T> extends SseOptions {
	/** Synthesize an error chunk to surface upstream failures to the client. */
	makeErrorChunk(err: unknown, onError?: (err: unknown) => string): T;
	/** Stop events, optionally derived from the active generation's stored chunks. */
	stopChunks?:
		| ReadonlyArray<T>
		| ((chunks: AsyncIterable<T>) => Promise<ReadonlyArray<T>>);
	/** Prepare a chunk before storage. */
	prepareForStorage?: (chunk: T) => T;
}

/** Retries of one request share this prefix; each writer adds a unique suffix. */
async function requestFencingTokenPrefix(requestId: string): Promise<string> {
	const digest = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(requestId),
	);
	return `req-${btoa(String.fromCharCode(...new Uint8Array(digest))).slice(0, 24)}-`;
}

function streamInUseResponse(): Response {
	return new Response(STREAM_IN_USE_TEXT, { status: 409 });
}

/**
 * Closes the stream handle (releasing its HTTP/2 session in Node) once the
 * records have been fully consumed, errored, or cancelled.
 */
async function* closeHandleWhenDone(
	handle: S2Stream,
	source: AsyncIterable<TailedStringRecord>,
): AsyncIterable<TailedStringRecord> {
	try {
		yield* source;
	} finally {
		await handle.close();
	}
}

async function replayResponse(
	source: AsyncIterable<TailedStringRecord>,
	options: SseOptions,
	cancelRead?: () => void | Promise<void>,
): Promise<Response> {
	const iterator = source[Symbol.asyncIterator]();
	const first = await iterator.next();
	if (first.done) {
		return new Response(null, {
			status: 204,
			headers: { "Cache-Control": "no-store" },
		});
	}

	let started = false;
	return tailAsSse(
		(async function* () {
			started = true;
			try {
				yield first.value;
				while (true) {
					const next = await iterator.next();
					if (next.done) return;
					yield next.value;
				}
			} finally {
				// Propagate early termination so the source's cleanup runs.
				await iterator.return?.();
			}
		})(),
		options,
		async () => {
			await Promise.all([
				cancelRead?.(),
				started ? undefined : iterator.return?.(),
			]);
		},
	);
}

async function* sourceChunks<T>(
	source: AsyncIterable<T> | ReadableStream<T>,
	signal: AbortSignal,
): AsyncIterable<T> {
	if (!("getReader" in source)) {
		yield* source;
		return;
	}
	// Even streams that implement AsyncIterable need an owned reader to
	// interrupt a pending read when a remote stop arrives during a tool call.
	const reader = source.getReader();
	const cancel = () => {
		void reader.cancel(signal.reason).catch(() => {});
	};
	signal.addEventListener("abort", cancel, { once: true });
	try {
		while (!signal.aborted) {
			const { done, value } = await reader.read();
			if (done) return;
			yield value;
		}
	} finally {
		signal.removeEventListener("abort", cancel);
		cancel();
		reader.releaseLock();
	}
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
	if (ms <= 0 || signal.aborted) return Promise.resolve();
	return new Promise<void>((resolve) => {
		const finish = () => {
			clearTimeout(timer);
			signal.removeEventListener("abort", finish);
			resolve();
		};
		const timer = setTimeout(finish, ms);
		signal.addEventListener("abort", finish, { once: true });
	});
}

export function createChat<T>(
	config: ResumableChatConfig,
	adapter: ChatAdapter<T>,
	injectedS2?: S2,
): Chat<T> {
	const ownedS2 =
		injectedS2 || config.s2
			? undefined
			: new S2({
					accessToken: config.accessToken,
					endpoints: config.endpoints,
					compression: config.compression,
				});
	const s2 = injectedS2 ?? config.s2 ?? ownedS2!;
	const basin = config.basin;
	const batchSize = config.batchSize ?? DEFAULT_BATCH_SIZE;
	const lingerDuration = config.lingerDuration ?? DEFAULT_LINGER_DURATION;
	const mode = config.mode ?? "single-use";
	const leaseDurationMs = config.leaseDurationMs ?? DEFAULT_LEASE_DURATION_MS;
	const errorChunk = (err: unknown): T =>
		adapter.makeErrorChunk(err, config.onError);
	const onPersistError =
		config.onPersistError ??
		((err: unknown) =>
			console.error("[resumable-stream] Persist failed:", err));

	const isShared = mode === "shared" || mode === "session";
	const isSession = mode === "session";
	// Once fenced by a stop or takeover, other failures are consequences of it.
	const isFencingTakeover = (err: unknown): boolean =>
		err instanceof S2Error &&
		err.rootCause() instanceof FencingTokenMismatchError;
	const isClaimConflict = (err: unknown): boolean => {
		const root = err instanceof S2Error ? err.rootCause() : err;
		return (
			root instanceof FencingTokenMismatchError ||
			root instanceof SeqNumMismatchError
		);
	};
	const isExpectedTakeover = (err: unknown): boolean =>
		isFencingTakeover(err) ||
		(err instanceof AggregateError && err.errors.some(isFencingTakeover));
	const toBody = (chunk: T): string =>
		JSON.stringify(
			adapter.prepareForStorage ? adapter.prepareForStorage(chunk) : chunk,
		);
	const streamResponse = (
		handle: S2Stream,
		source: (signal: AbortSignal) => AsyncIterable<TailedStringRecord>,
		prime = false,
	): Response | Promise<Response> => {
		const readAbort = new AbortController();
		const records = closeHandleWhenDone(handle, source(readAbort.signal));
		const respond = prime ? replayResponse : tailAsSse;
		return respond(records, adapter, async () => {
			readAbort.abort();
			// A generator cancelled before its first pull never enters finally.
			await handle.close();
		});
	};

	return {
		async makeResumable(
			streamName: string,
			source: ResumableSource<T>,
			options?: MakeResumableOptions,
		): Promise<Response> {
			const requestPrefix = options?.requestId
				? await requestFencingTokenPrefix(options.requestId)
				: undefined;
			// Fencing tokens are at most 36 bytes; the prefix is 29.
			const fencingToken = requestPrefix
				? `${requestPrefix}${randomToken(3)}`
				: `session-${randomToken(8)}`;
			let generationStartSeqNum = 0;
			let matchSeqNumStart = 1;
			const handle = s2.basin(basin).stream(streamName);
			const delivery = options?.delivery ?? "response";

			const inUse = async (): Promise<Response> => {
				if (!requestPrefix) return streamInUseResponse();
				const rejoinHandle = s2.basin(basin).stream(streamName);
				let streaming = false;
				try {
					const { fence } = await readLastFence(rejoinHandle);
					if (!fence?.active || !fence.body.startsWith(requestPrefix)) {
						return streamInUseResponse();
					}
					if (delivery === "replay") {
						return new Response(null, {
							status: 202,
							headers: { "Cache-Control": "no-store" },
						});
					}
					const response = await streamResponse(rejoinHandle, (signal) =>
						tailGenerationStringRecords(rejoinHandle, fence.seqNum + 1, signal),
					);
					streaming = true;
					return response;
				} finally {
					if (!streaming) await rejoinHandle.close();
				}
			};

			let claimed = false;
			try {
				if (isSession) {
					const claim = await claimSessionGeneration({
						stream: handle,
						fencingToken,
						leaseDurationMs,
						// The recovery batch must fit atomically, regardless of onError.
						takeoverError: () =>
							AppendRecord.string({
								body: toBody(
									adapter.makeErrorChunk(new Error("Generation lease expired")),
								),
							}),
					});
					if (!claim) {
						return inUse();
					}
					generationStartSeqNum = claim.fromSeqNum;
					matchSeqNumStart = claim.matchSeqNumStart;
				} else if (isShared) {
					const claim = await claimSharedGeneration({
						stream: handle,
						fencingToken,
						leaseDurationMs,
					});
					if (!claim) {
						return inUse();
					}
					generationStartSeqNum = claim.fromSeqNum;
					matchSeqNumStart = claim.matchSeqNumStart;
				} else {
					// Single-use: matchSeqNum=0 only succeeds against an empty stream.
					const ack = await appendFenceCommand(handle, "", fencingToken, {
						matchSeqNum: 0,
					});
					generationStartSeqNum = ack.start.seqNum;
					matchSeqNumStart = ack.end.seqNum;
				}
				claimed = true;
			} catch (err) {
				if (isClaimConflict(err)) {
					return inUse();
				}
				throw err;
			} finally {
				if (!claimed) await handle.close();
			}

			const abort = new AbortController();
			const watchAbort = new AbortController();
			let lastWrite = Date.now();
			let finishing = false;
			// Records after our own durable appends can only be a stop or takeover.
			let from = matchSeqNumStart;
			const watchForStop = async () => {
				const watchHandle = s2.basin(basin).stream(streamName);
				try {
					while (
						!finishing &&
						!abort.signal.aborted &&
						!watchAbort.signal.aborted
					) {
						await sleepAbortable(STOP_POLL_MS, watchAbort.signal);
						if (
							finishing ||
							watchAbort.signal.aborted ||
							Date.now() - lastWrite < STOP_POLL_MS
						) {
							continue;
						}
						if (typeof watchHandle.checkTail === "function") {
							const tail = await watchHandle.checkTail().catch(() => undefined);
							if (tail && tail.tail.seqNum <= from) continue;
						}
						const batch = await watchHandle
							.read(
								{ start: { from: { seqNum: from } }, stop: { waitSecs: 0 } },
								{ as: "string" },
							)
							.catch(() => undefined);
						const records = batch?.records ?? [];
						if (records.length === 0) continue;
						from = records.at(-1)!.seqNum + 1;
						if (records.some(isFenceRecord) && !finishing) abort.abort();
					}
				} finally {
					await watchHandle.close();
				}
			};
			const watchPromise =
				typeof source === "function" || "getReader" in source
					? watchForStop()
					: Promise.resolve();

			async function* sourceRecords(): AsyncIterable<AppendRecord> {
				const chunks =
					typeof source === "function" ? await source(abort.signal) : source;
				for await (const chunk of sourceChunks(chunks, abort.signal)) {
					lastWrite = Date.now();
					yield* dataRecords(toBody(chunk));
				}
			}

			const persisted = persistToS2({
				s2,
				basin,
				stream: streamName,
				source: sourceRecords(),
				abortSource: () => abort.abort(),
				onAppended: (seqNum) => {
					lastWrite = Date.now();
					from = Math.max(from, seqNum + 1);
				},
				fencingToken,
				batchSize,
				lingerDuration,
				matchSeqNumStart,
				toRecord: (record) => record,
				finalRecords: (sourceError) => {
					finishing = true;
					watchAbort.abort();
					return sourceError === undefined
						? [
								AppendRecord.fence(
									terminalFenceToken("end", generationStartSeqNum),
								),
							]
						: [
								...dataRecords(JSON.stringify(errorChunk(sourceError))),
								AppendRecord.fence(
									terminalFenceToken("error", generationStartSeqNum),
								),
							];
				},
			})
				.catch((err) => {
					if (isExpectedTakeover(err)) {
						abort.abort();
						return;
					}
					onPersistError(err);
				})
				.finally(async () => {
					finishing = true;
					watchAbort.abort();
					await watchPromise;
				});

			config.waitUntil?.(persisted);

			if (delivery === "replay") {
				await handle.close();
				return new Response(null, {
					status: 202,
					headers: { "Cache-Control": "no-store" },
				});
			}

			return streamResponse(handle, (signal) =>
				tailGenerationStringRecords(handle, matchSeqNumStart, signal),
			);
		},

		async replay(
			streamName: string,
			options?: ReplayOptions,
		): Promise<Response> {
			const handle = s2.basin(basin).stream(streamName);

			if (isSession) {
				if (options?.live) {
					return streamResponse(handle, (signal) =>
						tailStringRecords(handle, options.fromSeqNum, signal),
					);
				}
				const state = await readSessionReplayState(handle).catch(
					async (err) => {
						await handle.close();
						throw err;
					},
				);
				return streamResponse(
					handle,
					(signal) =>
						replaySessionStringRecords(
							handle,
							options?.fromSeqNum,
							state,
							signal,
						),
					!state.hasActiveGeneration,
				);
			}

			const state = await readLastFence(handle).catch(async (err) => {
				await handle.close();
				throw err;
			});
			if (!state.fence?.active) {
				await handle.close();
				return new Response(null, {
					status: 204,
					headers: { "Cache-Control": "no-store" },
				});
			}

			return streamResponse(handle, (signal) =>
				replayActiveGenerationStringRecords(
					handle,
					options?.fromSeqNum,
					signal,
					state,
				),
			);
		},

		async stop(streamName: string): Promise<boolean> {
			const handle = s2.basin(basin).stream(streamName);
			try {
				const { fence, nextSeqNum } = await readLastFence(handle);
				if (!fence?.active) return false;
				let fencingToken = fence.body;
				let untilSeqNum = nextSeqNum;
				if (
					typeof adapter.stopChunks === "function" &&
					stoppingGenerationStart(fencingToken) === undefined
				) {
					fencingToken = `stop-${fence.seqNum.toString(36)}-${randomToken(4)}`;
					const ack = await appendFenceCommand(
						handle,
						fence.body,
						fencingToken,
					);
					untilSeqNum = ack.start.seqNum;
				}
				let stopChunks: ReadonlyArray<T>;
				if (typeof adapter.stopChunks === "function") {
					const records = readAvailableDataRecords(
						handle,
						fence.seqNum + 1,
						untilSeqNum,
					);
					async function* chunks(): AsyncIterable<T> {
						for await (const { body } of records) yield JSON.parse(body) as T;
					}
					stopChunks = await adapter.stopChunks(chunks());
				} else {
					stopChunks = adapter.stopChunks ?? [];
				}
				await handle.append(
					AppendInput.create(
						[
							...stopChunks.flatMap((chunk) => dataRecords(toBody(chunk))),
							AppendRecord.fence(terminalFenceToken("end", fence.seqNum)),
						],
						{ fencingToken },
					),
				);
				return true;
			} catch (err) {
				if (isFencingTakeover(err)) return false;
				throw err;
			} finally {
				await handle.close();
			}
		},

		async close(): Promise<void> {
			await ownedS2?.close();
		},
	};
}
