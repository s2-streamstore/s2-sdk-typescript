import type {
	ReadBatch,
	ReadRecord,
	ReadStart,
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
	terminalFenceToken,
} from "./protocol.js";
import {
	claimStream,
	isExpectedTakeover,
	isMissingStreamError,
	readLastFence,
} from "./shared.js";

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
	 * Duration (in milliseconds) a generation may remain idle before it is
	 * considered abandoned.
	 */
	readonly leaseDurationMs: number;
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
	/**
	 * Duration (in milliseconds) a generation may remain idle before it is
	 * considered abandoned, allowing its stream to be claimed again once its
	 * records expire. Defaults to 60000.
	 */
	leaseDurationMs?: number;
	/**
	 * Called when background persistence fails, or when
	 * `createNewResumableStream` cannot claim its stream. Defaults to `console.error`.
	 */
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
	s2: S2;
	config: S2Config;
}

/**
 * A `null` result describes only stream state. S2 errors, such as
 * authentication, missing basin, network, or 5xx errors, reject. The exception
 * is `createNewResumableStream`, which reports them to `onPersistError` and
 * returns `null`.
 */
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
	 * Returns `null` if the stream already exists. S2 errors are reported to
	 * `onPersistError` and also return `null`, because the AI SDK does not await
	 * `consumeSseStream`.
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

const DEFAULT_LEASE_DURATION_MS = 60_000;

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
		leaseDurationMs: options?.leaseDurationMs ?? DEFAULT_LEASE_DURATION_MS,
		endpoints,
		compression: options?.compression,
	};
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
	generationStart: number,
): Promise<void> {
	const handle = s2.basin(basin).stream(streamId);
	try {
		await appendFenceCommand(
			handle,
			sessionFencingToken,
			terminalFenceToken("error", generationStart),
		);
	} catch {
		// Best-effort cleanup so later resumers don't tail-follow forever.
	} finally {
		await handle.close?.();
	}
}

async function* chunkedStringRecords(
	source: AsyncIterable<string>,
): AsyncIterable<AppendRecord> {
	for await (const value of source) {
		yield* dataRecords(value);
	}
}

/**
 * Reads one generation, from the claim at `fromSeqNum - 1` that carries
 * `claimToken`. Anything else there, a gap, or a later generation's fence
 * means its records expired, and the read fails with "expired".
 */
function createLazyTailStream(
	s2: S2,
	basin: string,
	streamId: string,
	fromSeqNum: number,
	claimToken: string,
	skipCharacters?: number,
	options?: {
		getError?: () => { value: unknown } | undefined;
	},
): ReadableStream<string> {
	let remainingSkip =
		skipCharacters !== undefined && skipCharacters > 0 ? skipCharacters : 0;
	let next = fromSeqNum - 1;
	let handle: S2Stream | undefined;
	let reader: ReadableStreamDefaultReader<ReadRecord<"string">> | undefined;
	let caughtUp: Promise<unknown> | undefined;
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
			}
		})();
		return cleanupPromise;
	};

	const readRecord = async () => {
		const read = reader!.read();
		if (next !== fromSeqNum - 1 || !caughtUp) return await read;
		read.catch(() => {});
		const raced = await Promise.race([read, caughtUp.then(() => undefined)]);
		if (raced !== undefined) return raced;
		// A single-record [claim] batch settles caughtUp before enqueueing the
		// record in the same turn; re-check so settled records always win.
		return await Promise.race([read, Promise.resolve(undefined)]);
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
							{ start: { from: { seqNum: fromSeqNum - 1 } } },
							{ as: "string" },
						);
						if (cancelled) {
							await session.cancel().catch(() => {});
							await cleanup();
							return;
						}
						caughtUp = session.caughtUp?.();
						caughtUp?.catch(() => {});
						reader = session.getReader();
					}

					while (true) {
						if (cancelled) return;
						const result = await readRecord();
						if (cancelled) return;
						if (result === undefined) {
							await cleanup();
							if (!cancelled) {
								controller.error(new Error(`Stream ${streamId} expired`));
							}
							return;
						}
						const { done, value: record } = result;
						if (done) {
							sessionDone = true;
							await cleanup();
							if (!cancelled) {
								if (next === fromSeqNum - 1) {
									controller.error(new Error(`Stream ${streamId} expired`));
								} else {
									controller.close();
								}
							}
							return;
						}
						// A gap means this generation's records expired, and a fence that
						// does not end it opens a later one, after the ID was reused.
						const isOwnClaim =
							record.seqNum === fromSeqNum - 1 &&
							isFenceRecord(record) &&
							record.body === claimToken;
						if (
							record.seqNum !== next ||
							(record.seqNum === fromSeqNum - 1 && !isOwnClaim) ||
							(isFenceRecord(record) && !isTerminalFence(record) && !isOwnClaim)
						) {
							await cleanup();
							if (!cancelled) {
								controller.error(new Error(`Stream ${streamId} expired`));
							}
							return;
						}
						next = record.seqNum + 1;
						caughtUp = undefined;
						if (isOwnClaim) continue;
						if (isFenceRecord(record)) {
							await cleanup();
							if (!cancelled) {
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
							}
							return;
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
					await cleanup();
					if (!cancelled) {
						debugLog("Error processing stream:", streamId, error);
						controller.error(error);
					}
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
			const generation = await readGeneration(s2, config.basin, streamId);
			if (!generation || generation.done) return null;
			return await resumeStream(
				streamId,
				skipCharacters,
				s2,
				config,
				generation,
			);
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
		if (!lastBatch.records || lastBatch.records.length === 0) return null;
		const lastRecord = lastBatch.records[0]!;
		if (isTrimRecord(lastRecord)) {
			const { fence } = await readLastFence(handle);
			if (!fence) return null;
			return fence.active ? true : "DONE";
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

/** A generic stream's generation: where its claim is, the claim's token, and whether it ended. */
interface Generation {
	seqNum: number;
	token: string;
	done: boolean;
}

/** Reads the generation a generic stream holds, or `null` if missing or its claim expired. */
async function readGeneration(
	s2: S2,
	basin: string,
	streamId: string,
): Promise<Generation | null> {
	const handle = s2.basin(basin).stream(streamId);
	const readOne = (start: ReadStart) =>
		handle
			.read(
				{ start, stop: { limits: { count: 1 }, waitSecs: 0 } },
				{ as: "string" },
			)
			.then(
				(batch) => batch.records[0],
				(error: unknown) => {
					if (
						error instanceof ReadUnwrittenError ||
						isMissingStreamError(error)
					) {
						return undefined;
					}
					throw error;
				},
			);
	try {
		const first = await readOne({ from: { seqNum: 0 }, clamp: true });
		const last = first && (await readOne({ from: { tailOffset: 1 } }));
		if (!first || !last) return null;
		// Fail closed if the claim fence itself expired or only trims remain (R7).
		if (!isFenceRecord(first) || isTerminalFence(first)) return null;
		let done = isFenceRecord(last) && isTerminalFence(last);
		if (isTrimRecord(last)) {
			const { fence } = await readLastFence(handle);
			if (!fence) return null;
			done = !fence.active;
		}
		return {
			seqNum: first.seqNum,
			token: first.body,
			done,
		};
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
	let handle: S2Stream | undefined;
	let matchSeqNumStart = 1;
	try {
		// Inside the try: basin() and stream() throw ValidationError synchronously.
		handle = s2.basin(basin).stream(streamId);
		const claim = await claimStream(handle, {
			layout: "single",
			token: sessionFencingToken,
			leaseDurationMs: config.leaseDurationMs,
		});
		if (!claim) {
			debugLog("Stream already exists:", streamId);
			return null;
		}
		matchSeqNumStart = claim.matchSeqNumStart;
	} catch (error: unknown) {
		// The AI SDK calls `consumeSseStream` without awaiting it, so a rejection
		// here would be unhandled. Report the error and return null instead.
		reportPersistError(ctx, streamId, error);
		return null;
	} finally {
		await handle?.close?.();
	}

	let inputStream: ReadableStream<string>;
	try {
		inputStream = makeStream();
		if (!inputStream || typeof inputStream.getReader !== "function") {
			throw new TypeError("makeStream() must return a ReadableStream");
		}
	} catch (error) {
		await appendErrorFenceBestEffort(
			s2,
			basin,
			streamId,
			sessionFencingToken,
			matchSeqNumStart - 1,
		);
		throw error;
	}

	let persistFailure: { value: unknown } | undefined;
	const persistPromise = persistToS2({
		s2,
		basin,
		stream: streamId,
		source: chunkedStringRecords(readableStreamToAsyncIterable(inputStream)),
		fencingToken: sessionFencingToken,
		batchSize,
		lingerDuration,
		matchSeqNumStart,
		toRecord: (record) => record,
		finalRecords: (sourceError) => {
			if (sourceError !== undefined && persistFailure === undefined) {
				persistFailure = { value: sourceError };
			}
			return [
				AppendRecord.fence(
					terminalFenceToken(
						sourceError !== undefined ? "error" : "end",
						matchSeqNumStart - 1,
					),
				),
			];
		},
	}).catch((error) => {
		reportPersistError(ctx, streamId, error);
	});

	ctx.waitUntil?.(persistPromise);
	return createLazyTailStream(
		s2,
		basin,
		streamId,
		matchSeqNumStart,
		sessionFencingToken,
		skipCharacters,
		{ getError: () => persistFailure },
	);
}

async function createResumableStream(
	ctx: CreateResumableStreamContext,
	makeStream: () => ReadableStream<string>,
	streamId: string,
	skipCharacters?: number,
): Promise<ReadableStream<string> | null> {
	const { s2, config } = ctx;
	const { basin, batchSize, lingerDuration } = config;
	const sessionFencingToken = `session-${generateFencingToken()}`;

	const checkHandle = s2.basin(basin).stream(streamId);
	try {
		const lastRecord = await checkHandle.read({
			start: { from: { tailOffset: 1 } },
			stop: { limits: { count: 1 } },
		});

		if (isStreamDone(lastRecord)) {
			debugLog("Stream already ended, not resuming:", streamId);
			return null;
		}
	} catch (error: unknown) {
		if (error instanceof ReadUnwrittenError || isMissingStreamError(error)) {
			debugLog("Got ReadUnwrittenError:", error);
		} else {
			throw error;
		}
	} finally {
		await checkHandle.close?.();
	}

	// Of several writers, only one claims the stream; the others resume it.
	let matchSeqNumStart = 1;
	const claimHandle = s2.basin(basin).stream(streamId);
	try {
		const claim = await claimStream(claimHandle, {
			layout: "single",
			token: sessionFencingToken,
			leaseDurationMs: config.leaseDurationMs,
		});
		if (!claim) {
			debugLog("Stream already exists, resuming existing stream:", streamId);
			const generation = await readGeneration(s2, basin, streamId);
			if (!generation || generation.done) return null;
			return await resumeStream(
				streamId,
				skipCharacters,
				s2,
				config,
				generation,
			);
		}
		matchSeqNumStart = claim.matchSeqNumStart;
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
		await appendErrorFenceBestEffort(
			s2,
			basin,
			streamId,
			sessionFencingToken,
			matchSeqNumStart - 1,
		);
		throw error;
	}

	let persistFailure: { value: unknown } | undefined;

	const persistStream = async () => {
		try {
			await persistToS2({
				s2,
				basin,
				stream: streamId,
				source: chunkedStringRecords(
					readableStreamToAsyncIterable(inputStream),
				),
				fencingToken: sessionFencingToken,
				batchSize,
				lingerDuration,
				matchSeqNumStart,
				toRecord: (record) => record,
				finalRecords: (sourceError) => {
					if (sourceError !== undefined && persistFailure === undefined) {
						persistFailure = { value: sourceError };
					}
					return [
						AppendRecord.fence(
							terminalFenceToken(
								sourceError !== undefined ? "error" : "end",
								matchSeqNumStart - 1,
							),
						),
					];
				},
			});
		} catch (error) {
			reportPersistError(ctx, streamId, error);
		}
	};

	const persistPromise = persistStream();
	ctx.waitUntil?.(persistPromise);

	return createLazyTailStream(
		s2,
		basin,
		streamId,
		matchSeqNumStart,
		sessionFencingToken,
		skipCharacters,
		{ getError: () => persistFailure },
	);
}

/**
 * Reads one generation: `generation`, from its claim, or else the one the
 * stream starts with. It returns `null` if that claim is gone or carries
 * another token, as after expiry and reuse or deletion and recreation, and
 * the read ends at any later generation's claim.
 */
async function resumeStream(
	streamId: string,
	skipCharacters: number | undefined,
	s2: S2,
	config: S2Config,
	generation?: Generation,
): Promise<ReadableStream<string> | null> {
	const fromSeqNum = generation?.seqNum ?? 0;
	debugLog("Resuming stream:", streamId);
	const handle = s2.basin(config.basin).stream(streamId);

	try {
		const session = await handle.readSession(
			{
				start: { from: { seqNum: fromSeqNum } },
			},
			{ as: "string" },
		);
		const reader = session.getReader();
		// A missing stream must resolve to null before we return a response.
		const first = reader.read();
		first.catch(() => {});
		// Without a way to tell an empty read, wait for the first record when it
		// has to be checked.
		let firstRecord: ReadRecord<"string"> | undefined;
		let caughtUpTailSeqNum: number | undefined;
		try {
			const caughtUp = session.caughtUp?.();
			caughtUp?.catch(() => {});
			let result = caughtUp
				? await Promise.race([
						first,
						caughtUp.then((pos) => {
							caughtUpTailSeqNum = pos?.seqNum;
							return undefined;
						}),
					])
				: generation !== undefined
					? await first
					: undefined;
			// A single-record [claim] batch settles caughtUp before enqueueing the
			// record in the same turn; re-check so a settled read always wins.
			if (result === undefined && caughtUp !== undefined) {
				result = await Promise.race([first, Promise.resolve(undefined)]);
			}
			firstRecord = result?.done ? undefined : result?.value;
		} catch (error) {
			await reader.cancel().catch(() => {});
			reader.releaseLock();
			throw error;
		}
		// Fail closed if the identified generation expired/changed, OR if an
		// unbounded resumeStream() hit an expired stream (tail > 0, no records).
		const expiredWithoutGeneration =
			generation === undefined &&
			firstRecord === undefined &&
			caughtUpTailSeqNum !== undefined &&
			caughtUpTailSeqNum > 0;
		if (
			expiredWithoutGeneration ||
			(generation !== undefined &&
				(!firstRecord ||
					firstRecord.seqNum !== generation.seqNum ||
					!isFenceRecord(firstRecord) ||
					firstRecord.body !== generation.token))
		) {
			debugLog("The generation expired:", streamId);
			await reader.cancel().catch(() => {});
			reader.releaseLock();
			await handle.close?.();
			return null;
		}
		let cancelled = false;
		let sessionDone = false;
		let openingSeqNum: number | undefined;
		let expectedNext: number | undefined;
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
						if (expectedNext !== undefined && record.seqNum !== expectedNext) {
							throw new Error(`Stream ${streamId} expired`);
						}
						expectedNext = record.seqNum + 1;
						openingSeqNum ??= record.seqNum;
						if (isFenceRecord(record)) {
							assembler.reset();
							if (isTerminalFence(record)) break;
							// Another generation's claim: this one is over.
							if (record.seqNum !== openingSeqNum) break;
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
		await handle.close?.();
		if (isMissingStreamError(error)) {
			debugLog("Stream not found:", streamId);
			return null;
		}
		throw error;
	}
}

// Appends a final fence with no fencing token, overriding the writer's.
async function stopStream(
	streamId: string,
	s2: S2,
	config: S2Config,
): Promise<void> {
	debugLog("Stopping stream:", streamId);
	const handle = s2.basin(config.basin).stream(streamId);

	try {
		await appendFenceCommand(handle, null, terminalFenceToken("end"));
	} catch (error) {
		debugLog("Error stopping stream:", error);
		throw error;
	} finally {
		await handle.close?.();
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

async function* readableStreamToAsyncIterable(
	stream: ReadableStream<string>,
): AsyncIterable<string> {
	const reader = stream.getReader();
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) return;
			yield value;
		}
	} finally {
		// Cancel so the other tee branch's cancel() can resolve.
		reader.cancel().catch(() => {});
		reader.releaseLock();
	}
}

function debugLog(...messages: unknown[]) {
	const env = getEnv();
	if (env?.DEBUG || env?.NODE_ENV === "test") {
		console.log(...messages);
	}
}
