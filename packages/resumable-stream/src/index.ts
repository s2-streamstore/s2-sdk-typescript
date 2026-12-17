import type {
	ReadBatch,
	ReadRecord,
	S2Compression,
	S2Endpoints,
	S2EndpointsInit,
	S2Stream,
} from "@s2-dev/streamstore";
import {
	AppendRecord,
	FencingTokenMismatchError,
	ReadUnwrittenError,
	randomToken,
	S2,
	S2Environment,
	S2Error,
	SeqNumMismatchError,
} from "@s2-dev/streamstore";
import {
	appendFenceCommand,
	createPartAssembler,
	dataRecords,
	isFenceRecord,
	isTerminalFence,
	isTrimRecord,
	persistToS2,
	startStopWatcher,
	terminalFenceToken,
} from "./protocol.js";
import { isMissingStreamError } from "./shared.js";

interface S2Config {
	/**
	 * Access token for S2. Required unless an `s2` client is provided.
	 */
	readonly accessToken?: string;
	/**
	 * Globally unique basin name.
	 */
	readonly basin: string;
	/**
	 * Number of records to batch together when appending to S2.
	 * Defaults to 10 if not set.
	 */
	readonly batchSize: number;
	/**
	 * Maximum time to wait before flushing a batch (in milliseconds).
	 * Defaults to 50 if not set.
	 */
	readonly lingerDuration: number;
	/**
	 * Optional endpoint overrides (e.g. for s2-lite).
	 * Populated from S2_ACCOUNT_ENDPOINT / S2_BASIN_ENDPOINT env vars.
	 */
	readonly endpoints?: S2Endpoints | S2EndpointsInit;
	/**
	 * Optional compression applied to S2 requests.
	 */
	readonly compression?: S2Compression;
}

interface CreateResumableStreamContextBaseOptions {
	/**
	 * Keeps S2 persistence alive after the response returns, for example `after`
	 * from `next/server`, `waitUntil` from `@vercel/functions`, or `waitUntil`
	 * from `cloudflare:workers`. Pass `null` on long-running servers.
	 */
	waitUntil: ((promise: Promise<unknown>) => void) | null;
	/** Basin used for resumable streams. Defaults to `process.env.S2_BASIN`. */
	basin?: string;
	/** Number of records to batch together when appending. Defaults to `S2_BATCH_SIZE` or 10. */
	batchSize?: number;
	/** Maximum time to wait before flushing a batch (ms). Defaults to `S2_LINGER_DURATION_MS` or 50. */
	lingerDuration?: number;
	/** Called when background persistence fails. */
	onPersistError?: (error: unknown) => void;
}

export type CreateResumableStreamContextOptions =
	CreateResumableStreamContextBaseOptions &
		(
			| {
					/** Existing S2 client to reuse. The caller owns its lifecycle. */
					s2: S2;
					accessToken?: never;
					endpoints?: never;
					compression?: never;
			  }
			| {
					s2?: never;
					/** S2 access token. Defaults to `process.env.S2_ACCESS_TOKEN`. */
					accessToken?: string;
					/** Optional endpoint overrides. Defaults to `S2Environment.parse().endpoints`. */
					endpoints?: S2Endpoints | S2EndpointsInit;
					/** Optional request/response compression (e.g. `"gzip"` or `"zstd"`). */
					compression?: S2Compression;
			  }
		);

interface CreateResumableStreamContext {
	waitUntil: ((promise: Promise<unknown>) => void) | null;
	onPersistError?: (error: unknown) => void;
	s2?: S2;
	config?: S2Config;
}

export interface ResumableStreamContext {
	/**
	 * Creates a resumable stream from the provided input stream, or resumes it
	 * if already active. Returns `null` if the stream has already completed.
	 *
	 * @param streamId - Unique identifier for the stream.
	 * @param makeStream - Factory function that creates the ReadableStream to persist.
	 * @param skipCharacters - Optional number of leading UTF-16 code units to skip.
	 * @returns A ReadableStream that can be used to read, or `null`.
	 */
	resumableStream: (
		streamId: string,
		makeStream: () => ReadableStream<string>,
		skipCharacters?: number,
	) => Promise<ReadableStream<string> | null>;
	/**
	 * Creates a new resumable stream (Vercel `resumable-stream` API, used by
	 * Vercel AI SDK's `consumeSseStream`).
	 *
	 * Persists directly from `makeStream()` without buffering an unread tee
	 * branch in memory; the returned `ReadableStream` reads from S2 lazily only
	 * if consumed.
	 *
	 * @param streamId - Unique identifier for the new stream.
	 * @param makeStream - Factory function that creates the ReadableStream to persist.
	 * @param skipCharacters - Optional number of leading UTF-16 code units to skip.
	 */
	createNewResumableStream: (
		streamId: string,
		makeStream: () => ReadableStream<string>,
		skipCharacters?: number,
	) => Promise<ReadableStream<string> | null>;
	/**
	 * Resumes an active stream by its ID (Vercel `resumable-stream` API).
	 * Returns `null` if the stream does not exist or has already completed.
	 *
	 * @param streamId - Unique identifier for the stream to resume.
	 * @param skipCharacters - Optional number of leading UTF-16 code units to skip.
	 */
	resumeExistingStream: (
		streamId: string,
		skipCharacters?: number,
	) => Promise<ReadableStream<string> | null>;
	/**
	 * Probes whether a stream exists without reading its payload (Vercel
	 * `resumable-stream` API).
	 *
	 * @returns `null` if the stream does not exist, `true` if active, or `"DONE"` if completed.
	 */
	hasExistingStream: (streamId: string) => Promise<null | true | "DONE">;
	/**
	 * Resumes a previously created stream by its ID, replaying stored records
	 * from the beginning even if the stream has already completed.
	 *
	 * @param streamId - Unique identifier for the stream to resume.
	 * @param skipCharacters - Optional number of leading UTF-16 code units to skip.
	 * @returns A ReadableStream that can be used to read, or `null`.
	 */
	resumeStream: (
		streamId: string,
		skipCharacters?: number,
	) => Promise<ReadableStream<string> | null>;
	/**
	 * Stops a stream by its ID.
	 * @param streamId - Unique identifier for the stream to stop.
	 */
	stopStream: (streamId: string) => Promise<void>;
	/**
	 * Closes the underlying S2 client when this context created it.
	 * No-op when an external `s2` client was provided in options.
	 */
	close: () => Promise<void>;
}

function generateFencingToken(): string {
	return randomToken(6);
}

function getEnv(): Record<string, string | undefined> | undefined {
	return typeof process !== "undefined" ? process.env : undefined;
}

function getS2Config(options?: CreateResumableStreamContextOptions): S2Config {
	const env = getEnv();
	const accessToken = options?.accessToken ?? env?.S2_ACCESS_TOKEN;
	const basin = options?.basin ?? env?.S2_BASIN;
	const batchSize =
		options?.batchSize ?? Number.parseInt(env?.S2_BATCH_SIZE ?? "10", 10);
	const lingerDuration =
		options?.lingerDuration ??
		Number.parseInt(env?.S2_LINGER_DURATION_MS ?? "50", 10);

	if (!options?.s2 && !accessToken) {
		throw new Error("S2_ACCESS_TOKEN is not set");
	}
	if (!basin) throw new Error("S2_BASIN is not set");

	const endpoints = options?.s2
		? undefined
		: (options?.endpoints ?? S2Environment.parse().endpoints);
	return {
		accessToken,
		basin,
		batchSize,
		lingerDuration,
		endpoints,
		compression: options?.compression,
	};
}

function isFencingTakeover(error: unknown): boolean {
	return (
		error instanceof S2Error &&
		error.rootCause() instanceof FencingTokenMismatchError
	);
}

function isExpectedTakeover(error: unknown): boolean {
	return (
		isFencingTakeover(error) ||
		(error instanceof AggregateError && error.errors.some(isFencingTakeover))
	);
}

function isFencingOrSeqConflict(error: unknown): boolean {
	const root = error instanceof S2Error ? error.rootCause() : error;
	return (
		root instanceof FencingTokenMismatchError ||
		root instanceof SeqNumMismatchError
	);
}

function reportPersistError(
	ctx: CreateResumableStreamContext,
	streamId: string,
	error: unknown,
): void {
	if (isExpectedTakeover(error)) return;
	if (ctx.onPersistError) {
		ctx.onPersistError(error);
	} else {
		console.error(
			"[resumable-stream] Persistence failed for stream:",
			streamId,
			error,
		);
	}
}

async function appendErrorFenceBestEffort(
	s2: S2,
	basin: string,
	streamId: string,
	sessionFencingToken: string,
): Promise<void> {
	const handle = s2.basin(basin).stream(streamId);
	try {
		await appendFenceCommand(
			handle,
			sessionFencingToken,
			terminalFenceToken("error", 0),
		);
	} catch {
		// Best-effort cleanup so later resumers don't tail-follow forever.
	} finally {
		await handle.close?.();
	}
}

async function* chunkedStringRecords(
	source: AsyncIterable<string>,
	onChunk?: () => void,
): AsyncIterable<AppendRecord> {
	for await (const value of source) {
		onChunk?.();
		yield* dataRecords(value);
	}
}

function createLazyTailStream(
	s2: S2,
	basin: string,
	streamId: string,
	fromSeqNum: number,
	skipCharacters?: number,
	options?: {
		onClose?: () => void;
		getError?: () => { value: unknown } | undefined;
	},
): ReadableStream<string> {
	let remainingSkip =
		skipCharacters !== undefined && skipCharacters > 0 ? skipCharacters : 0;
	let handle: S2Stream | undefined;
	let reader: ReadableStreamDefaultReader<ReadRecord<"string">> | undefined;
	let sessionDone = false;
	let cancelled = false;
	let cleanupPromise: Promise<void> | undefined;
	const assembler = createPartAssembler();

	const cleanup = (reason?: unknown) => {
		cleanupPromise ??= (async () => {
			try {
				if (reader && !sessionDone) {
					await reader.cancel(reason).catch(() => {});
				}
			} finally {
				reader?.releaseLock();
				await handle?.close?.();
				options?.onClose?.();
			}
		})();
		return cleanupPromise;
	};

	// highWaterMark: 0 ensures pull() is never triggered if the caller discards
	// the returned stream (as Vercel AI SDK's consumeSseStream does).
	return new ReadableStream<string>(
		{
			async pull(controller) {
				try {
					if (!reader) {
						handle = s2.basin(basin).stream(streamId);
						const session = await handle.readSession(
							{ start: { from: { seqNum: fromSeqNum } } },
							{ as: "string" },
						);
						if (cancelled) {
							await session.cancel().catch(() => {});
							await cleanup();
							return;
						}
						reader = session.getReader();
					}

					while (true) {
						if (cancelled) return;
						const { done, value: record } = await reader.read();
						if (cancelled) return;
						if (done) {
							sessionDone = true;
							controller.close();
							await cleanup();
							return;
						}
						if (isFenceRecord(record)) {
							assembler.reset();
							if (isTerminalFence(record)) {
								if (record.body.startsWith("error-")) {
									const failure = options?.getError?.();
									controller.error(
										failure
											? failure.value
											: new Error("Stream ended with an error"),
									);
								} else {
									controller.close();
								}
								await cleanup();
								return;
							}
							continue;
						}
						if (isTrimRecord(record) || !record.body) continue;
						let body = assembler.push(record);
						if (body === undefined) continue;
						if (remainingSkip > 0) {
							if (body.length <= remainingSkip) {
								remainingSkip -= body.length;
								continue;
							}
							body = body.slice(remainingSkip);
							remainingSkip = 0;
						}
						controller.enqueue(body);
						return;
					}
				} catch (error: unknown) {
					sessionDone = true;
					if (!cancelled) {
						debugLog("Error processing stream:", streamId, error);
						controller.error(error);
					}
					await cleanup();
				}
			},
			async cancel(reason) {
				cancelled = true;
				await cleanup(reason);
			},
		},
		{ highWaterMark: 0 },
	);
}

export function createResumableStreamContext(
	options: CreateResumableStreamContextOptions,
): ResumableStreamContext {
	const config = getS2Config(options);
	const ownedS2 = options.s2
		? undefined
		: new S2({
				accessToken: config.accessToken!,
				endpoints: config.endpoints,
				compression: config.compression,
			});
	const s2 = options.s2 ?? ownedS2!;
	const ctx: CreateResumableStreamContext = {
		waitUntil: options.waitUntil,
		onPersistError: options.onPersistError,
		s2,
		config,
	};

	return {
		resumableStream: async (
			streamId: string,
			makeStream: () => ReadableStream<string>,
			skipCharacters?: number,
		) => {
			return await createResumableStream(
				ctx,
				makeStream,
				streamId,
				skipCharacters,
			);
		},
		createNewResumableStream: async (
			streamId: string,
			makeStream: () => ReadableStream<string>,
			skipCharacters?: number,
		) => {
			return await createNewStream(
				ctx,
				s2,
				config,
				makeStream,
				streamId,
				skipCharacters,
			);
		},
		resumeExistingStream: async (streamId: string, skipCharacters?: number) => {
			const state = await checkExistingStream(s2, config.basin, streamId);
			if (state !== true) return null;
			return await resumeStream(streamId, skipCharacters, s2, config);
		},
		hasExistingStream: async (streamId: string) => {
			return await checkExistingStream(s2, config.basin, streamId);
		},
		resumeStream: async (streamId: string, skipCharacters?: number) => {
			return await resumeStream(streamId, skipCharacters, s2, config);
		},
		stopStream: async (streamId: string) => {
			return await stopStream(streamId, s2, config);
		},
		close: async () => {
			await ownedS2?.close();
		},
	};
}

async function checkExistingStream(
	s2: S2,
	basin: string,
	streamId: string,
): Promise<null | true | "DONE"> {
	const handle = s2.basin(basin).stream(streamId);
	try {
		const lastBatch = await handle.read(
			{
				start: { from: { tailOffset: 1 } },
				stop: { limits: { count: 1 }, waitSecs: 0 },
			},
			{ as: "string" },
		);
		if (!lastBatch.records || lastBatch.records.length === 0) {
			return null;
		}
		return isStreamDone(lastBatch) ? "DONE" : true;
	} catch (error: unknown) {
		if (error instanceof ReadUnwrittenError || isMissingStreamError(error)) {
			return null;
		}
		throw error;
	} finally {
		await handle.close?.();
	}
}

async function createNewStream(
	ctx: CreateResumableStreamContext,
	s2: S2,
	config: S2Config,
	makeStream: () => ReadableStream<string>,
	streamId: string,
	skipCharacters?: number,
): Promise<ReadableStream<string> | null> {
	const { basin, batchSize, lingerDuration } = config;
	const sessionFencingToken = `session-${generateFencingToken()}`;
	const handle = s2.basin(basin).stream(streamId);
	let matchSeqNumStart = 1;
	try {
		const ack = await appendFenceCommand(handle, "", sessionFencingToken, {
			matchSeqNum: 0,
		});
		matchSeqNumStart = ack.end.seqNum;
	} catch (error: unknown) {
		if (isFencingOrSeqConflict(error)) {
			debugLog("Stream already exists:", streamId, error);
			return null;
		}
		console.error(
			"[resumable-stream] Error initializing stream:",
			streamId,
			error,
		);
		return null;
	} finally {
		await handle.close?.();
	}

	let inputStream: ReadableStream<string>;
	try {
		inputStream = makeStream();
		if (!inputStream || typeof inputStream.getReader !== "function") {
			throw new TypeError("makeStream() must return a ReadableStream");
		}
	} catch (error) {
		await appendErrorFenceBestEffort(s2, basin, streamId, sessionFencingToken);
		throw error;
	}

	let persistFailure: { value: unknown } | undefined;
	const abort = new AbortController();
	const stopWatcher = startStopWatcher({
		s2,
		basin,
		stream: streamId,
		fromSeqNum: matchSeqNumStart,
		onStop: () => abort.abort(),
	});
	const persistPromise = persistToS2({
		s2,
		basin,
		stream: streamId,
		source: chunkedStringRecords(
			readableStreamToAsyncIterable(inputStream, abort.signal),
			() => stopWatcher.markWrite(),
		),
		abortSource: () => abort.abort(),
		onAppended: (seqNum) => stopWatcher.markAppended(seqNum),
		fencingToken: sessionFencingToken,
		batchSize,
		lingerDuration,
		matchSeqNumStart,
		toRecord: (record) => record,
		finalRecords: (sourceError) => {
			stopWatcher.stop();
			if (sourceError !== undefined && persistFailure === undefined) {
				persistFailure = { value: sourceError };
			}
			return [
				AppendRecord.fence(
					terminalFenceToken(sourceError !== undefined ? "error" : "end", 0),
				),
			];
		},
		onSeqNumMismatch: () => {
			debugLog("seqNum mismatch, skipping record");
		},
	})
		.catch((error) => {
			if (isExpectedTakeover(error)) {
				abort.abort();
				return;
			}
			reportPersistError(ctx, streamId, error);
		})
		.finally(async () => {
			await stopWatcher.finish();
		});

	ctx.waitUntil?.(persistPromise);
	return createLazyTailStream(
		s2,
		basin,
		streamId,
		matchSeqNumStart,
		skipCharacters,
		{ getError: () => persistFailure },
	);
}

export async function createResumableStream(
	ctx: CreateResumableStreamContext,
	makeStream: () => ReadableStream<string>,
	streamId: string,
	skipCharacters?: number,
): Promise<ReadableStream<string> | null> {
	const config = ctx.config ?? getS2Config();
	const { basin, batchSize, lingerDuration } = config;
	const ownedS2 = ctx.s2
		? undefined
		: new S2({
				accessToken: config.accessToken!,
				endpoints: config.endpoints,
				compression: config.compression,
			});
	const s2 = ctx.s2 ?? ownedS2!;
	const sessionFencingToken = `session-${generateFencingToken()}`;

	const checkHandle = s2.basin(basin).stream(streamId);
	try {
		const lastRecord = await checkHandle.read({
			start: { from: { tailOffset: 1 } },
			stop: { limits: { count: 1 } },
		});

		if (isStreamDone(lastRecord)) {
			debugLog("Stream already ended, not resuming:", streamId);
			await ownedS2?.close();
			return null;
		}
	} catch (error: unknown) {
		if (error instanceof ReadUnwrittenError || isMissingStreamError(error)) {
			debugLog("Got ReadUnwrittenError:", error);
		} else {
			console.error(
				"[resumable-stream] Error checking stream status:",
				streamId,
				error,
			);
			await ownedS2?.close();
			return null;
		}
	} finally {
		await checkHandle.close?.();
	}

	// in case of multiple writers, only one with the given fencing token will succeed
	let matchSeqNumStart = 1;
	const claimHandle = s2.basin(basin).stream(streamId);
	try {
		const ack = await appendFenceCommand(claimHandle, "", sessionFencingToken);
		matchSeqNumStart = ack.end.seqNum;
	} catch (error: unknown) {
		if (isFencingOrSeqConflict(error)) {
			debugLog(
				"Stream already exists, resuming existing stream:",
				streamId,
				error,
			);
			return await resumeStream(streamId, skipCharacters, s2, config, ownedS2);
		}
		console.error(
			"[resumable-stream] Error initializing stream:",
			streamId,
			error,
		);
		await ownedS2?.close();
		return null;
	} finally {
		await claimHandle.close?.();
	}

	// Created only after validation; persist directly to S2 without `.tee()`
	// and release the fence if makeStream() throws so readers do not hang.
	let inputStream: ReadableStream<string>;
	try {
		inputStream = makeStream();
		if (!inputStream || typeof inputStream.getReader !== "function") {
			throw new TypeError("makeStream() must return a ReadableStream");
		}
	} catch (error) {
		await appendErrorFenceBestEffort(s2, basin, streamId, sessionFencingToken);
		await ownedS2?.close();
		throw error;
	}

	let persistDone = false;
	let readerDone = false;
	let persistFailure: { value: unknown } | undefined;
	const closeOwnedIfDone = () => {
		if (ownedS2 && persistDone && readerDone) {
			ownedS2.close();
		}
	};

	const persistStream = async () => {
		const abort = new AbortController();
		const stopWatcher = startStopWatcher({
			s2,
			basin,
			stream: streamId,
			fromSeqNum: matchSeqNumStart,
			onStop: () => abort.abort(),
		});
		try {
			await persistToS2({
				s2,
				basin,
				stream: streamId,
				source: chunkedStringRecords(
					readableStreamToAsyncIterable(inputStream, abort.signal),
					() => stopWatcher.markWrite(),
				),
				abortSource: () => abort.abort(),
				onAppended: (seqNum) => stopWatcher.markAppended(seqNum),
				fencingToken: sessionFencingToken,
				batchSize,
				lingerDuration,
				matchSeqNumStart,
				toRecord: (record) => record,
				finalRecords: (sourceError) => {
					stopWatcher.stop();
					if (sourceError !== undefined && persistFailure === undefined) {
						persistFailure = { value: sourceError };
					}
					return [
						AppendRecord.fence(
							terminalFenceToken(
								sourceError !== undefined ? "error" : "end",
								0,
							),
						),
					];
				},
				onSeqNumMismatch: () => {
					debugLog("seqNum mismatch, skipping record");
				},
			});
		} catch (error) {
			if (isExpectedTakeover(error)) {
				abort.abort();
			} else {
				reportPersistError(ctx, streamId, error);
			}
		} finally {
			await stopWatcher.finish();
			persistDone = true;
			closeOwnedIfDone();
		}
	};

	const persistPromise = persistStream();
	ctx.waitUntil?.(persistPromise);

	return createLazyTailStream(
		s2,
		basin,
		streamId,
		matchSeqNumStart,
		skipCharacters,
		{
			getError: () => persistFailure,
			onClose: ownedS2
				? () => {
						readerDone = true;
						closeOwnedIfDone();
					}
				: undefined,
		},
	);
}

async function resumeStream(
	streamId: string,
	skipCharacters?: number,
	sharedS2?: S2,
	sharedConfig?: S2Config,
	ownedS2ToClose?: S2,
): Promise<ReadableStream<string> | null> {
	const config = sharedConfig ?? getS2Config();
	const ownedS2 =
		ownedS2ToClose ??
		(sharedS2
			? undefined
			: new S2({
					accessToken: config.accessToken!,
					endpoints: config.endpoints,
					compression: config.compression,
				}));
	const s2 = sharedS2 ?? ownedS2!;
	debugLog("Resuming stream:", streamId);
	const handle = s2.basin(config.basin).stream(streamId);

	try {
		const session = await handle.readSession(
			{
				start: { from: { seqNum: 0 } },
			},
			{ as: "string" },
		);
		const reader = session.getReader();
		// A missing stream must resolve to null before we return a response.
		const first = reader.read();
		first.catch(() => {});
		if (session.caughtUp) {
			const caughtUp = session.caughtUp();
			caughtUp.catch(() => {});
			try {
				await Promise.race([first, caughtUp]);
			} catch (error) {
				await reader.cancel().catch(() => {});
				reader.releaseLock();
				throw error;
			}
		}
		let cancelled = false;
		let sessionDone = false;
		let cleanupPromise: Promise<void> | undefined;
		let remainingSkip =
			skipCharacters !== undefined && skipCharacters > 0 ? skipCharacters : 0;
		const assembler = createPartAssembler();
		const cleanup = (reason?: unknown) => {
			cleanupPromise ??= (async () => {
				try {
					if (!sessionDone) await reader.cancel(reason);
				} finally {
					reader.releaseLock();
					await handle.close?.();
					await ownedS2?.close();
				}
			})();
			return cleanupPromise;
		};

		return new ReadableStream({
			async start(controller) {
				try {
					for (let next = first; ; next = reader.read()) {
						const { done, value: record } = await next;
						if (done) {
							sessionDone = true;
							break;
						}
						if (cancelled) break;
						if (isFenceRecord(record)) {
							assembler.reset();
							if (isTerminalFence(record)) break;
							continue;
						}
						if (isTrimRecord(record)) continue;
						if (!record.body) continue;

						let body = assembler.push(record);
						if (body === undefined) continue;
						if (remainingSkip > 0) {
							if (body.length <= remainingSkip) {
								remainingSkip -= body.length;
								continue;
							}
							body = body.slice(remainingSkip);
							remainingSkip = 0;
						}

						try {
							controller.enqueue(body);
						} catch (error: unknown) {
							if (
								error instanceof Error &&
								"code" in error &&
								(error as NodeJS.ErrnoException).code === "ERR_INVALID_STATE"
							) {
								debugLog(
									"Likely page refresh caused stream closure:",
									streamId,
								);
								return;
							}
							throw error;
						}
					}

					if (!cancelled) {
						debugLog("Closing stream due to completion:", streamId);
						controller.close();
					}
				} catch (error: unknown) {
					sessionDone = true;
					if (!cancelled) {
						debugLog("Error processing stream:", streamId, error);
						controller.error(error);
					}
				} finally {
					await cleanup();
				}
			},
			async cancel(reason) {
				cancelled = true;
				await cleanup(reason);
			},
		});
	} catch (error: unknown) {
		if (isMissingStreamError(error)) {
			debugLog("Stream not found:", streamId);
		} else {
			console.error(
				"[resumable-stream] Error reading stream:",
				streamId,
				error,
			);
		}
		await handle.close?.();
		await ownedS2?.close();
		return null;
	}
}

// appends a fence command with the previous fencing token as null
// (overriding the previous fencing token)
async function stopStream(
	streamId: string,
	sharedS2?: S2,
	sharedConfig?: S2Config,
): Promise<void> {
	const config = sharedConfig ?? getS2Config();
	const ownedS2 = sharedS2
		? undefined
		: new S2({
				accessToken: config.accessToken!,
				endpoints: config.endpoints,
				compression: config.compression,
			});
	const s2 = sharedS2 ?? ownedS2!;
	debugLog("Stopping stream:", streamId);
	const handle = s2.basin(config.basin).stream(streamId);

	try {
		await appendFenceCommand(handle, null, terminalFenceToken("end"));
	} catch (error) {
		debugLog("Error stopping stream:", error);
		throw error;
	} finally {
		await handle.close?.();
		await ownedS2?.close();
	}
}

function isStreamDone(readBatch: ReadBatch): boolean {
	if (!readBatch.records || readBatch.records.length === 0) {
		return false;
	}

	const lastRecord = readBatch.records[0];
	if (!isFenceRecord(lastRecord)) {
		return false;
	}

	return isTerminalFence(lastRecord);
}

/** @internal */
export async function* readableStreamToAsyncIterable(
	stream: ReadableStream<string>,
	signal?: AbortSignal,
): AsyncIterable<string> {
	const reader = stream.getReader();
	const cancel = () => {
		void reader.cancel(signal?.reason).catch(() => {});
	};
	if (signal?.aborted) cancel();
	else signal?.addEventListener("abort", cancel, { once: true });
	try {
		while (!signal?.aborted) {
			const { done, value } = await reader.read();
			if (done) return;
			yield value;
		}
	} finally {
		signal?.removeEventListener("abort", cancel);
		// Cancel so the other tee branch's cancel() can resolve.
		cancel();
		reader.releaseLock();
	}
}

function debugLog(...messages: unknown[]) {
	const env = getEnv();
	if (env?.DEBUG || env?.NODE_ENV === "test") {
		console.log(...messages);
	}
}
