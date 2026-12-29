import {
	AppendInput,
	AppendRecord,
	FencingTokenMismatchError,
	type ReadInput,
	type ReadRecord,
	type ReadSession,
	ReadUnwrittenError,
	S2Error,
	type S2Stream,
	SeqNumMismatchError,
} from "@s2-dev/streamstore";
import { SSE_EXPIRED_EVENT, UNVERIFIED_INCARNATION } from "./client-utils.js";
import {
	createPartAssembler,
	fenceTokenOf,
	isExpectedTakeover,
	isFenceRecord,
	isFencingOrSeqConflict,
	isFencingTakeover,
	isMissingStreamError,
	isTerminalFence,
	isTrimRecord,
	raceWithTimeout,
	stoppingGenerationStart,
	TIMED_OUT,
	terminalFenceToken,
	terminalGenerationStart,
} from "./protocol.js";

export {
	isExpectedTakeover,
	isFencingOrSeqConflict,
	isFencingTakeover,
	isMissingStreamError,
};

const STALE_CHECK_MAX_MS = 5_000;
const CURSOR_RE = /^(?:([0-9a-f]+|unknown):)?(\d+)$/;

export class StreamExpiredError extends Error {
	constructor(message = "Stream expired") {
		super(message);
		this.name = "StreamExpiredError";
	}
}

export interface TailedStringRecord {
	body: string;
	nextSeqNum: number;
	/** Optional opaque SSE `id:` cursor (e.g. `<incarnation>:<nextSeqNum>` in session mode). */
	cursor?: string;
}

export interface SseFrame {
	event?: string;
	data: string;
}

export interface SseOptions {
	responseHeaders: Readonly<Record<string, string>>;
	formatSseFrame?: (storedBody: string) => SseFrame;
	/** Protocol marker sent only on clean EOF, never stored as a chunk. */
	sseTerminator?: string;
	/**
	 * Optional predicate checked when the source iterator finishes; when true,
	 * emits a terminal `s2-expired` SSE control event instead of `sseTerminator`
	 * so reconnecting subscribers stop rather than splicing streams.
	 */
	isExpired?: () => boolean;
}

/** Converts a `ReadableStream` or `AsyncIterable` into an abort-cancellable async iterable. */
export async function* toAbortableAsyncIterable<T>(
	source: AsyncIterable<T> | ReadableStream<T>,
	signal?: AbortSignal,
): AsyncIterable<T> {
	if (!("getReader" in source)) {
		if (!signal) {
			yield* source;
			return;
		}
		const iterator = source[Symbol.asyncIterator]();
		let done = false;
		let wake: (() => void) | undefined;
		const onAbort = () => {
			wake?.();
			if (done) return;
			done = true;
			// Never awaited: return() can queue behind a stalled next() or hang itself.
			void (async () => iterator.return?.())().catch(() => {});
		};
		if (signal.aborted) onAbort();
		else signal.addEventListener("abort", onAbort, { once: true });
		try {
			while (!signal.aborted) {
				let result: IteratorResult<T> | undefined;
				try {
					result = await new Promise<IteratorResult<T> | undefined>(
						(resolve, reject) => {
							wake = () => resolve(undefined);
							Promise.resolve(iterator.next()).then(resolve, reject);
						},
					);
				} catch (err) {
					done = true;
					throw err;
				} finally {
					wake = undefined;
				}
				if (result?.done) done = true;
				if (!result || result.done || signal.aborted) return;
				yield result.value;
			}
		} finally {
			try {
				if (!done) {
					done = true;
					await new Promise<void>((resolve, reject) => {
						wake = () => resolve();
						Promise.resolve(iterator.return?.()).then(() => resolve(), reject);
					});
				}
			} finally {
				wake = undefined;
				signal.removeEventListener("abort", onAbort);
			}
		}
		return;
	}
	// Even streams that implement AsyncIterable need an owned reader to
	// interrupt a pending read when a remote stop arrives during an idle wait.
	const reader = source.getReader();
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
		cancel();
		reader.releaseLock();
	}
}

/** Stable 16-hex-char incarnation identifier derived from record 0's claim token (SPEC D2). */
export async function incarnationIdForToken(token: string): Promise<string> {
	const digest = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(token),
	);
	return Array.from(new Uint8Array(digest).subarray(0, 8), (b) =>
		b.toString(16).padStart(2, "0"),
	).join("");
}

export function formatCursor(nextSeqNum: number, incarnation?: string): string {
	return incarnation ? `${incarnation}:${nextSeqNum}` : String(nextSeqNum);
}

export function parseCursor(
	cursor: number | string | undefined,
): { incarnation?: string; seqNum: number } | undefined {
	if (cursor === undefined) return undefined;
	if (typeof cursor === "number") {
		return Number.isSafeInteger(cursor) && cursor >= 0
			? { seqNum: cursor }
			: undefined;
	}
	const match = CURSOR_RE.exec(cursor);
	if (!match) return undefined;
	const seqNum = Number(match[2]);
	if (!Number.isSafeInteger(seqNum) || seqNum < 0) return undefined;
	return { incarnation: match[1], seqNum };
}

export function isUnverifiedCursor(
	cursor: number | string | undefined,
): boolean {
	return parseCursor(cursor)?.incarnation === UNVERIFIED_INCARNATION;
}

export async function readStreamIncarnation(
	stream: S2Stream,
	signal?: AbortSignal,
): Promise<string | undefined> {
	if (typeof stream.read !== "function") return undefined;
	const batch = await stream
		.read(
			{
				start: { from: { seqNum: 0 }, clamp: true },
				stop: { limits: { count: 1 }, waitSecs: 0 },
			},
			{ as: "string", signal },
		)
		.catch((error: unknown) => {
			if (isMissingStreamError(error) || error instanceof ReadUnwrittenError) {
				return null;
			}
			throw error;
		});
	const first = batch?.records[0];
	if (!first || first.seqNum !== 0 || !isFenceRecord(first)) {
		return undefined;
	}
	return await incarnationIdForToken(first.body);
}

function resolveSessionStart(
	from: number | string | undefined,
	incarnation: string | undefined,
	nextSeqNum: number,
): number {
	const parsed = parseCursor(from);
	if (!parsed) return 0;
	if (parsed.incarnation !== undefined && parsed.incarnation !== incarnation) {
		return 0;
	}
	return cursorWithin(parsed.seqNum, nextSeqNum);
}

function sseLines(
	record: TailedStringRecord,
	formatter?: (body: string) => SseFrame,
): string {
	const id = record.cursor ?? String(record.nextSeqNum);
	if (!formatter) {
		return `id: ${id}\ndata: ${record.body}`;
	}
	const frame = formatter(record.body);
	return [
		...(frame.event ? [`event: ${frame.event}`] : []),
		`data: ${frame.data}`,
		`id: ${id}`,
	].join("\n");
}

export function tailAsSse(
	source: AsyncIterable<TailedStringRecord>,
	{ responseHeaders, formatSseFrame, sseTerminator, isExpired }: SseOptions,
	cancelRead?: () => void | Promise<void>,
): Response {
	const iterator = source[Symbol.asyncIterator]();
	const encoder = new TextEncoder();
	let cancelled = false;
	const body = new ReadableStream<Uint8Array>(
		{
			async pull(controller) {
				try {
					const next = await iterator.next();
					if (cancelled) return;
					if (next.done) {
						if (isExpired?.()) {
							controller.enqueue(
								encoder.encode(`event: ${SSE_EXPIRED_EVENT}\ndata:\n\n`),
							);
						} else if (sseTerminator) {
							controller.enqueue(encoder.encode(sseTerminator));
						}
						controller.close();
						return;
					}
					controller.enqueue(
						encoder.encode(`${sseLines(next.value, formatSseFrame)}\n\n`),
					);
				} catch (err) {
					if (!cancelled) controller.error(err);
					await Promise.resolve(iterator.return?.()).catch(() => {});
				}
			},
			async cancel() {
				cancelled = true;
				// Generator.return() alone queues behind an idle read's pending next().
				const cancelledRead = Promise.resolve(cancelRead?.()).catch(() => {});
				await Promise.all([
					cancelledRead,
					Promise.resolve(iterator.return?.()).catch(() => {}),
				]);
			},
		},
		{ highWaterMark: 0 },
	);
	return new Response(body, { headers: responseHeaders });
}

async function* readStringRecords(
	stream: S2Stream,
	input: ReadInput,
	signal?: AbortSignal,
): AsyncIterable<ReadRecord<"string">> {
	signal?.throwIfAborted();
	let delivered = false;
	try {
		const session = await stream.readSession(input, { as: "string", signal });
		const reader = session.getReader();
		const cancel = () => {
			// Cancel the owned reader even if the transport has not attached its signal yet.
			void reader.cancel(signal?.reason).catch(() => {});
		};
		signal?.addEventListener("abort", cancel, { once: true });
		if (signal?.aborted) cancel();
		try {
			while (true) {
				const next = await reader.read();
				if (next.done) return;
				delivered = true;
				yield next.value;
			}
		} finally {
			signal?.removeEventListener("abort", cancel);
			await reader.cancel().catch(() => {});
			reader.releaseLock();
			await Promise.resolve(session[Symbol.asyncDispose]?.()).catch(() => {});
		}
	} catch (error) {
		if (delivered || !isMissingStreamError(error)) throw error;
	}
}

export async function* readAvailableDataRecords(
	stream: S2Stream,
	fromSeqNum: number,
	untilSeqNum = Number.POSITIVE_INFINITY,
	signal?: AbortSignal,
): AsyncIterable<TailedStringRecord> {
	const records = readStringRecords(
		stream,
		{
			start: { from: { seqNum: fromSeqNum }, clamp: true },
			stop: { waitSecs: 0 },
		},
		signal,
	);
	const assembler = createPartAssembler();
	for await (const record of records) {
		if (record.seqNum >= untilSeqNum) break;
		if (isFenceRecord(record)) {
			assembler.reset();
			continue;
		}
		if (isTrimRecord(record) || !record.body) {
			continue;
		}
		const body = assembler.push(record);
		if (body !== undefined) yield { body, nextSeqNum: record.seqNum + 1 };
	}
}

export interface SessionReplayState {
	hasActiveGeneration: boolean;
	activeGenerationStartSeqNum: number | null;
	nextSeqNum: number;
	activeFence?: LastFence | null;
	incarnation?: string;
}

export interface OpenGenerationOptions {
	fromSeqNum: number;
	expectedClaimSeqNum?: number;
	expectedClaimToken?: string;
	signal?: AbortSignal;
}

export interface OpenedGenerationSession {
	session: ReadSession<"string">;
	reader: ReadableStreamDefaultReader<ReadRecord<"string">>;
	claimSeqNum: number;
	claimToken: string;
	claimTimestamp: number;
	abort: AbortController;
	cleanup: (reason?: unknown) => Promise<void>;
}

export interface ConsumeGenerationOptions {
	streamName?: string;
	deliverFromSeqNum?: number;
	onForeignClaim: "error" | "end";
	onErrorFence: "throw" | "end";
	getError?: () => { value: unknown } | undefined;
	leaseDurationMs?: number;
	reapErrorRecords?: () => ReadonlyArray<AppendRecord>;
	incarnation?: string;
	now?: () => number;
}

export interface ReadGenerationOptions extends ConsumeGenerationOptions {
	claimSeqNum: number;
	claimToken: string;
	signal?: AbortSignal;
}

/**
 * Opens one S2 read session at `fromSeqNum` and verifies the opening claim
 * fence (SPEC 6.5 R1, R2, R7, R9, R10). Returns `null` if the stream is
 * missing, empty, or the claim record has expired or does not match.
 */
export async function openGenerationSession(
	stream: S2Stream,
	options: OpenGenerationOptions,
): Promise<OpenedGenerationSession | null> {
	options.signal?.throwIfAborted();
	const abort = new AbortController();
	const forwardAbort = () => abort.abort(options.signal?.reason);
	options.signal?.addEventListener("abort", forwardAbort, { once: true });
	if (options.signal?.aborted) forwardAbort();

	let session: ReadSession<"string">;
	try {
		session = await stream.readSession(
			{
				start: { from: { seqNum: options.fromSeqNum } },
				retryPolicy: "unbounded",
			},
			{ as: "string", signal: abort.signal },
		);
	} catch (error) {
		options.signal?.removeEventListener("abort", forwardAbort);
		if (isMissingStreamError(error)) return null;
		throw error;
	}

	if (abort.signal.aborted) {
		options.signal?.removeEventListener("abort", forwardAbort);
		await session.cancel?.().catch(() => {});
		await Promise.resolve(session[Symbol.asyncDispose]?.()).catch(() => {});
		return null;
	}

	const reader = session.getReader();
	const cancelReader = () => {
		void reader.cancel(abort.signal.reason).catch(() => {});
	};
	abort.signal.addEventListener("abort", cancelReader, { once: true });

	let cleanupPromise: Promise<void> | undefined;
	const cleanup = (reason?: unknown) => {
		cleanupPromise ??= (async () => {
			options.signal?.removeEventListener("abort", forwardAbort);
			abort.signal.removeEventListener("abort", cancelReader);
			abort.abort(reason);
			try {
				await reader.cancel(reason).catch(() => {});
			} finally {
				reader.releaseLock();
				await Promise.resolve(session[Symbol.asyncDispose]?.()).catch(() => {});
			}
		})();
		return cleanupPromise;
	};

	const caughtUp = session.caughtUp?.();
	caughtUp?.catch(() => {});
	const first = reader.read();
	first.catch(() => {});

	let result: Awaited<typeof first> | undefined;
	try {
		if (caughtUp) {
			result = await Promise.race([first, caughtUp.then(() => undefined)]);
			// A single-record [claim] batch settles caughtUp before enqueueing the
			// record in the same turn; re-check so a settled read always wins (R2).
			if (result === undefined) {
				result = await Promise.race([first, Promise.resolve(undefined)]);
			}
		} else {
			result = await first;
		}
	} catch (error) {
		await cleanup();
		if (abort.signal.aborted) return null;
		if (isMissingStreamError(error)) return null;
		throw error;
	}

	const firstRecord = result && !result.done ? result.value : undefined;
	const valid =
		firstRecord !== undefined &&
		isFenceRecord(firstRecord) &&
		!isTerminalFence(firstRecord) &&
		stoppingGenerationStart(firstRecord.body) === undefined &&
		(options.expectedClaimSeqNum === undefined ||
			firstRecord.seqNum === options.expectedClaimSeqNum) &&
		(options.expectedClaimToken === undefined ||
			firstRecord.body === options.expectedClaimToken);

	if (!valid) {
		await cleanup();
		return null;
	}

	return {
		session,
		reader,
		claimSeqNum: firstRecord.seqNum,
		claimToken: firstRecord.body,
		claimTimestamp: Number(firstRecord.timestamp),
		abort,
		cleanup,
	};
}

async function hasRecordAt(
	stream: S2Stream,
	seqNum: number,
	signal?: AbortSignal,
): Promise<boolean> {
	if (typeof stream.read !== "function") return true;
	const batch = await stream
		.read(
			{
				start: { from: { seqNum } },
				stop: { limits: { count: 1 }, waitSecs: 0 },
			},
			{ as: "string", signal },
		)
		.catch((error: unknown) => {
			if (isMissingStreamError(error) || error instanceof ReadUnwrittenError) {
				return null;
			}
			throw error;
		});
	return batch?.records[0]?.seqNum === seqNum;
}

async function hasClaimAt(
	stream: S2Stream,
	claimSeqNum: number,
	claimToken: string,
	signal?: AbortSignal,
): Promise<boolean> {
	if (typeof stream.read !== "function") return true;
	const batch = await stream
		.read(
			{
				start: { from: { seqNum: claimSeqNum } },
				stop: { limits: { count: 1 }, waitSecs: 0 },
			},
			{ as: "string", signal },
		)
		.catch((error: unknown) => {
			if (isMissingStreamError(error) || error instanceof ReadUnwrittenError) {
				return null;
			}
			throw error;
		});
	const first = batch?.records[0];
	return (
		first !== undefined &&
		first.seqNum === claimSeqNum &&
		isFenceRecord(first) &&
		first.body === claimToken
	);
}

async function reapIfStale(
	stream: S2Stream,
	{
		claimSeqNum,
		claimToken,
		activeToken,
		next,
		leaseDurationMs,
		reapErrorRecords,
		alreadyTerminated,
		now,
		signal,
	}: {
		claimSeqNum: number;
		claimToken?: string;
		activeToken: string;
		next: number;
		leaseDurationMs: number;
		reapErrorRecords?: () => ReadonlyArray<AppendRecord>;
		alreadyTerminated?: boolean;
		now: () => number;
		signal?: AbortSignal;
	},
): Promise<"open" | "reaped" | "terminated" | "expired"> {
	if (typeof stream.checkTail !== "function") return "open";
	let tail: { seqNum: number; timestamp: number };
	try {
		({ tail } = await stream.checkTail({ signal }));
	} catch (error) {
		if (signal?.aborted) return "open";
		if (isMissingStreamError(error)) return "expired";
		if (error instanceof S2Error && error.isRetryable()) return "open";
		throw error;
	}
	if (tail.seqNum === 0 || tail.seqNum < next) return "expired";
	// Verify our opening claim fence is still intact at `claimSeqNum`: if the
	// stream was trimmed past it or deleted and recreated, fail closed instead
	// of hanging at a new incarnation's tail (SPEC R3, I5, I6, D4).
	if (claimToken !== undefined) {
		try {
			if (!(await hasClaimAt(stream, claimSeqNum, claimToken, signal))) {
				return "expired";
			}
		} catch (error) {
			if (signal?.aborted) return "open";
			if (error instanceof S2Error && error.isRetryable()) return "open";
			throw error;
		}
	}
	// If tail moved past `next` while we are idle, verify `next` is still
	// readable: if records at `next` expired after a reconnect, S2 clamped our
	// read session to tail and will never deliver `next` (SPEC R3, I5, I6).
	if (tail.seqNum > next) {
		try {
			if (!(await hasRecordAt(stream, next, signal))) return "expired";
		} catch (error) {
			if (signal?.aborted) return "open";
			if (error instanceof S2Error && error.isRetryable()) return "open";
			throw error;
		}
	}
	if (alreadyTerminated || now() - tail.timestamp < leaseDurationMs) {
		return "open";
	}

	const records: AppendRecord[] = [
		...(reapErrorRecords ? reapErrorRecords() : []),
		AppendRecord.fence(terminalFenceToken("error", claimSeqNum)),
	];
	try {
		await stream.append(
			AppendInput.create(records, {
				fencingToken: activeToken,
				matchSeqNum: tail.seqNum,
			}),
		);
		return "reaped";
	} catch (error) {
		if (signal?.aborted) return "open";
		if (isMissingStreamError(error)) return "expired";
		if (isFencingOrSeqConflict(error)) {
			const root = error instanceof S2Error ? error.rootCause() : undefined;
			if (
				root instanceof FencingTokenMismatchError &&
				root.currentFencingToken === ""
			) {
				return "expired";
			}
			if (root instanceof FencingTokenMismatchError) {
				// Re-check tail and readability at `next` after a token conflict:
				// if another reader reaped or a stop landed at >= next (and `next` is
				// still readable), our read session will deliver it; otherwise expired.
				const after = await stream.checkTail({ signal }).catch((err) => {
					if (isMissingStreamError(err)) return null;
					return undefined;
				});
				if (after === null || (after && after.tail.seqNum <= next)) {
					return "expired";
				}
				if (after && after.tail.seqNum > next) {
					const readable = await hasRecordAt(stream, next, signal).catch(
						() => true,
					);
					if (!readable) return "expired";
				}
				if (isTerminalFence({ body: root.currentFencingToken })) {
					return "terminated";
				}
			}
			return "open";
		}
		if (error instanceof S2Error && error.isRetryable()) return "open";
		throw error;
	}
}

/**
 * Pull-based single-generation reader state machine (SPEC 6.5 R3–R10 and 6.6).
 * Always cleans up `opened` when done, errored, or cancelled.
 */
export async function* consumeGenerationSession(
	stream: S2Stream,
	opened: OpenedGenerationSession,
	options: ConsumeGenerationOptions,
): AsyncIterable<TailedStringRecord> {
	const expiredError = () =>
		new StreamExpiredError(
			options.streamName
				? `Stream ${options.streamName} expired`
				: "Stream expired",
		);
	const now = options.now ?? Date.now;
	const leaseDurationMs = options.leaseDurationMs;
	const checkMs =
		leaseDurationMs !== undefined && leaseDurationMs > 0
			? Math.min(leaseDurationMs, STALE_CHECK_MAX_MS)
			: undefined;
	const assembler = createPartAssembler();
	let next = opened.claimSeqNum + 1;
	let activeToken = opened.claimToken;
	let lastRecordTimestamp = opened.claimTimestamp;
	let observedAt = now();
	let checkedAfterCaughtUp = false;
	let terminated = false;
	let seenReconnects = opened.session.reconnects?.() ?? 0;

	let pending: ReturnType<typeof opened.reader.read> | undefined;
	try {
		while (!opened.abort.signal.aborted) {
			pending ??= opened.reader.read();
			let result: Awaited<typeof pending> | typeof TIMED_OUT;
			if (checkMs !== undefined) {
				const alreadyStaleAtTail =
					!terminated &&
					(opened.session.isCaughtUp?.() ?? false) &&
					!checkedAfterCaughtUp &&
					lastRecordTimestamp > 0 &&
					now() - lastRecordTimestamp >= leaseDurationMs!;
				if (alreadyStaleAtTail) checkedAfterCaughtUp = true;
				const waitMs = alreadyStaleAtTail
					? 0
					: Math.max(0, checkMs - (now() - observedAt));
				result = await raceWithTimeout(pending, waitMs, opened.abort.signal);
			} else {
				result = await pending;
			}

			if (opened.abort.signal.aborted) return;

			if (result === TIMED_OUT) {
				const status = await reapIfStale(stream, {
					claimSeqNum: opened.claimSeqNum,
					claimToken: opened.claimToken,
					activeToken,
					next,
					leaseDurationMs: leaseDurationMs!,
					reapErrorRecords: options.reapErrorRecords,
					alreadyTerminated: terminated,
					now,
					signal: opened.abort.signal,
				});
				if (opened.abort.signal.aborted) return;
				if (status === "expired") throw expiredError();
				if (status === "reaped" || status === "terminated") {
					terminated = true;
				}
				observedAt = now();
				continue;
			}

			pending = undefined;
			if (result.done) return;

			// If the underlying read session reconnected, verify the opening claim
			// fence is still intact at `claimSeqNum` before accepting any record
			// from the new connection. A stream deleted and recreated resets seqNums
			// to 0, so reconnecting by seqNum alone could deliver records from a new
			// incarnation (SPEC A5, I5, D4).
			const currentReconnects = opened.session.reconnects?.() ?? 0;
			if (currentReconnects !== seenReconnects) {
				seenReconnects = currentReconnects;
				const intact = await hasClaimAt(
					stream,
					opened.claimSeqNum,
					opened.claimToken,
					opened.abort.signal,
				);
				if (opened.abort.signal.aborted) return;
				if (!intact) throw expiredError();
			}

			const record = result.value;
			observedAt = now();
			lastRecordTimestamp = Number(record.timestamp);

			// R3: contiguity check.
			if (record.seqNum !== next) {
				throw expiredError();
			}
			next = record.seqNum + 1;

			// R5 & R6: fences.
			if (isFenceRecord(record)) {
				assembler.reset();
				if (stoppingGenerationStart(record.body) === opened.claimSeqNum) {
					activeToken = record.body;
					continue;
				}
				if (isTerminalFence(record)) {
					if (
						record.body.startsWith("error-") &&
						options.onErrorFence === "throw"
					) {
						const failure = options.getError?.();
						throw failure
							? failure.value
							: new Error("Stream ended with an error");
					}
					return;
				}
				if (options.onForeignClaim === "error") {
					throw expiredError();
				}
				return;
			}

			// R4: skip trims and empty-body control records before reassembly.
			if (isTrimRecord(record) || !record.body) continue;

			const body = assembler.push(record);
			if (body === undefined) continue;

			const nextSeqNum = record.seqNum + 1;
			if (
				options.deliverFromSeqNum !== undefined &&
				nextSeqNum <= options.deliverFromSeqNum
			) {
				continue;
			}
			yield options.incarnation
				? {
						body,
						nextSeqNum,
						cursor: formatCursor(nextSeqNum, options.incarnation),
					}
				: { body, nextSeqNum };
		}
	} catch (error) {
		if (opened.abort.signal.aborted) return;
		throw error;
	} finally {
		await opened.cleanup();
	}
}

/**
 * Lazily opens and reads a single generation (SPEC 6.5 R1–R10 and 6.6).
 * Opens no S2 read session until first pulled.
 */
export async function* readGenerationRecords(
	stream: S2Stream,
	options: ReadGenerationOptions,
): AsyncIterable<TailedStringRecord> {
	const opened = await openGenerationSession(stream, {
		fromSeqNum: options.claimSeqNum,
		expectedClaimSeqNum: options.claimSeqNum,
		expectedClaimToken: options.claimToken,
		signal: options.signal,
	});
	if (!opened) {
		if (options.signal?.aborted) return;
		throw new StreamExpiredError(
			options.streamName
				? `Stream ${options.streamName} expired`
				: "Stream expired",
		);
	}
	yield* consumeGenerationSession(stream, opened, options);
}

/** Resolves the opening claim fence `(seqNum, token)` for an active fence (handling transient `stop-` fences). */
export async function resolveOpeningClaim(
	stream: S2Stream,
	fence: LastFence,
): Promise<{ seqNum: number; token: string } | null> {
	if (!fence.active) return null;
	if (stoppingGenerationStart(fence.body) === undefined) {
		return { seqNum: fence.seqNum, token: fence.body };
	}
	if (typeof stream.read !== "function") return null;
	const batch = await stream
		.read(
			{
				start: { from: { seqNum: fence.seqNum } },
				stop: { limits: { count: 1 }, waitSecs: 0 },
			},
			{ as: "string" },
		)
		.catch((error: unknown) => {
			if (isMissingStreamError(error) || error instanceof ReadUnwrittenError) {
				return null;
			}
			throw error;
		});
	const opening = batch?.records[0];
	if (
		!opening ||
		opening.seqNum !== fence.seqNum ||
		!isFenceRecord(opening) ||
		isTerminalFence(opening) ||
		stoppingGenerationStart(opening.body) !== undefined
	) {
		return null;
	}
	return { seqNum: opening.seqNum, token: opening.body };
}

async function readTailRecord(
	stream: S2Stream,
): Promise<ReadRecord<"string"> | null> {
	const batch = await stream
		.read(
			{
				start: { from: { tailOffset: 1 } },
				stop: { limits: { count: 1 }, waitSecs: 0 },
			},
			{ as: "string" },
		)
		.catch((error: unknown) => {
			if (isMissingStreamError(error) || error instanceof ReadUnwrittenError) {
				return null;
			}
			throw error;
		});
	return batch?.records.at(-1) ?? null;
}

function parseFenceRecord(
	record: Pick<ReadRecord<"string">, "seqNum" | "body">,
): LastFence {
	const active = !isTerminalFence(record);
	return {
		seqNum: active
			? (stoppingGenerationStart(record.body) ?? record.seqNum)
			: (terminalGenerationStart(record.body) ?? record.seqNum),
		body: record.body,
		active,
	};
}

/** Where a claim landed. */
export interface Claim {
	/** The claim fence's position: where the generation starts. */
	fromSeqNum: number;
	/** The position after the claim, where the writer appends next. */
	matchSeqNumStart: number;
}

/**
 * What a claim may take (SPEC.md 6.1). `single`: a stream that holds one
 * generation, as a generic stream or a `single-use` chat. `shared` and
 * `session`: streams that hold generations one after another.
 */
export type ClaimLayout = "single" | "shared" | "session";

export interface ClaimOptions {
	layout: ClaimLayout;
	/** The new generation's token, unique to this claim. */
	token: string;
	/**
	 * How long a held generation may go without a new record before a claim
	 * takes it over. Without it, a held stream stays in use.
	 */
	leaseDurationMs?: number;
	/** `session`: the error chunk that ends a generation taken over. */
	takeoverError?: () => AppendRecord;
	/** Time source override for tests. */
	now?: () => number;
}

/** A claim's view of a stream. */
interface StreamView {
	/** The last record, if any is readable. */
	last?: ReadRecord<"string">;
	/** The next position, and the S2 timestamp of the last record. */
	tail: { seqNum: number; timestamp: number };
}

/** Enough to see each change a claim races with, and still settle. */
const CLAIM_ATTEMPTS = 6;

const isHeld = (token: string) =>
	token !== "" && !isTerminalFence({ body: token });

/**
 * Claims a stream for a new generation, as SPEC.md 6.1 lays out. Resolves to
 * where the claim landed, or to `null` if the stream is in use, and throws
 * only S2's errors. Each claim is an append conditional on the token and tail
 * it saw, so it never acts on a stale view: after a conflict, it looks again.
 */
export async function claimStream(
	stream: S2Stream,
	options: ClaimOptions,
): Promise<Claim | null> {
	// S2's token, as a conflict reported it: all a claim has when no fence is
	// readable.
	let known: string | undefined;
	// Most single-generation streams are new: try the empty stream first.
	let assumed = options.layout === "single";
	let view: StreamView | undefined = assumed
		? { tail: { seqNum: 0, timestamp: 0 } }
		: undefined;
	let deleted: unknown;
	for (let attempt = 0; attempt < CLAIM_ATTEMPTS; attempt += 1) {
		// A held stream with no lease can't be taken: no need to look.
		if (
			known !== undefined &&
			isHeld(known) &&
			options.leaseDurationMs === undefined
		) {
			return null;
		}
		try {
			view ??= await observeStream(stream);
			// A stream with no records has never been fenced, whatever it was.
			if (view.tail.seqNum === 0) known = undefined;
			const plan = await planClaim(stream, view, known, options);
			if (!plan) return null;
			const outcome = await appendClaim(stream, plan.records, {
				fencingToken: plan.expect,
				matchSeqNum: view.tail.seqNum,
			});
			if (outcome.claimed) {
				return { fromSeqNum: outcome.at, matchSeqNumStart: outcome.end };
			}
			known = outcome.token ?? known;
			// If nothing was readable on a non-empty stream, the token was all the
			// claim lacked; an absent stream (seq 0) or recreated stream (token "")
			// moved on and must be observed again.
			const keep =
				!assumed &&
				!view.last &&
				view.tail.seqNum > 0 &&
				Boolean(outcome.token);
			if (!keep) view = undefined;
			deleted = undefined;
		} catch (error) {
			if (!isMissingStreamError(error)) throw error;
			// Deleted along the way: start over.
			deleted = error;
			known = undefined;
			view = undefined;
		}
		assumed = false;
	}
	if (deleted) throw deleted;
	return null;
}

/**
 * The stream's last record and tail. When no record is readable, the tail
 * comes from a second call; a record appended in between changes the token or
 * refreshes the tail's timestamp, so a claim still can't take a live stream.
 */
async function observeStream(stream: S2Stream): Promise<StreamView> {
	let missing = false;
	const batch = await stream
		.read(
			{
				start: { from: { tailOffset: 1 } },
				stop: { limits: { count: 1 }, waitSecs: 0 },
			},
			{ as: "string" },
		)
		.catch((error: unknown) => {
			missing = isMissingStreamError(error);
			if (missing || error instanceof ReadUnwrittenError) return null;
			throw error;
		});
	const last = batch?.records.at(-1);
	if (last) {
		return {
			last,
			tail: { seqNum: last.seqNum + 1, timestamp: Number(last.timestamp) },
		};
	}
	const absent = { tail: { seqNum: 0, timestamp: 0 } };
	if (missing) return absent;
	return await stream.checkTail().catch((error: unknown) => {
		if (isMissingStreamError(error)) return absent;
		throw error;
	});
}

/** What to append to claim the stream as seen, or `null` if it is in use. */
async function planClaim(
	stream: S2Stream,
	{ last, tail }: StreamView,
	known: string | undefined,
	{
		layout,
		token,
		leaseDurationMs,
		takeoverError,
		now = Date.now,
	}: ClaimOptions,
): Promise<{ expect: string; records: AppendRecord[] } | null> {
	const claim = AppendRecord.fence(token);
	const stale =
		leaseDurationMs !== undefined && now() - tail.timestamp >= leaseDurationMs;
	// One generation, still readable: never claimed again. A trim is foreign,
	// so look past one for the generation's fences.
	if (
		last &&
		layout === "single" &&
		(!isTrimRecord(last) || (await readLastFence(stream)).fence)
	) {
		return null;
	}
	if (!last || layout === "single") {
		// New, or the generation's records expired. S2 keeps the last token (A2).
		const current = known ?? "";
		if (isHeld(current) && !stale) return null;
		return { expect: current, records: [claim] };
	}
	// A record from a live writer: no need to find its fence.
	if (!isFenceRecord(last) && !isTrimRecord(last) && !stale) return null;
	const fence = isFenceRecord(last)
		? parseFenceRecord(last)
		: (await readLastFence(stream)).fence;
	// Without a readable fence, as when its generation's start expired, the
	// token comes from a conflict.
	const current = fence?.body ?? known ?? "";
	if (!isHeld(current)) {
		// Ended. Shared keeps the generation just ended, and trims older ones.
		const start = terminalGenerationStart(current);
		return {
			expect: current,
			records:
				layout === "shared" && start
					? [claim, AppendRecord.trim(start)]
					: [claim],
		};
	}
	if (!stale) return null;
	// Abandoned for a whole lease: take it over.
	const start = fence?.seqNum;
	if (layout === "session") {
		// End it first, so its readers finish: in the same append.
		return {
			expect: current,
			records: [
				...(takeoverError ? [takeoverError()] : []),
				AppendRecord.fence(terminalFenceToken("error", start)),
				claim,
			],
		};
	}
	return {
		expect: current,
		records: start ? [claim, AppendRecord.trim(start)] : [claim],
	};
}

export type ClaimOutcome =
	| { claimed: true; at: number; end: number }
	| { claimed: false; token?: string; conflict: S2Error };

/** Whether the fence with `token` is stored at `seqNum`. */
async function isStoredAt(
	stream: S2Stream,
	seqNum: number,
	token: string | undefined,
): Promise<boolean> {
	const batch = await stream
		.read(
			{
				start: { from: { seqNum } },
				stop: { limits: { count: 1 }, waitSecs: 0 },
			},
			{ as: "string" },
		)
		.catch((error: unknown) => {
			if (isMissingStreamError(error) || error instanceof ReadUnwrittenError) {
				return null;
			}
			throw error;
		});
	const record = batch?.records[0];
	return (
		record?.seqNum === seqNum && isFenceRecord(record) && record.body === token
	);
}

/**
 * Appends a claim: records whose last fence sets a token unique to it,
 * conditional on the token and position it expects. Resolves to `claimed: true`
 * when durable at `at`, or `claimed: false` with the current token S2 reported
 * if another mutation won. Throws if the outcome remains unknown.
 */
export async function appendClaim(
	stream: S2Stream,
	records: AppendRecord[],
	options: { fencingToken: string; matchSeqNum: number },
): Promise<ClaimOutcome> {
	let fenceAt = records.length - 1;
	while (fenceAt > 0 && fenceTokenOf(records[fenceAt]!) === undefined) {
		fenceAt -= 1;
	}
	const token = fenceTokenOf(records[fenceAt]!);
	const claimed = {
		claimed: true,
		at: options.matchSeqNum + fenceAt,
		end: options.matchSeqNum + records.length,
	} as const;
	for (let attempt = 0; ; attempt += 1) {
		try {
			await stream.append(AppendInput.create(records, options));
			return claimed;
		} catch (error) {
			const root = error instanceof S2Error ? error.rootCause() : error;
			if (root instanceof FencingTokenMismatchError) {
				const current = root.currentFencingToken;
				// Tokens are unique: S2 holding this claim's token means the claim
				// landed, whole, where it expected (A1, A3), even if the reply to
				// that attempt was lost.
				if (current === token) return claimed;
				// A stop or an end may have followed an attempt that landed unseen,
				// within a lease no other claim can: look where it would be.
				const ending =
					isTerminalFence({ body: current }) || current.startsWith("stop-");
				if (ending && (await isStoredAt(stream, claimed.at, token))) {
					return claimed;
				}
				return { claimed: false, token: current, conflict: root };
			}
			if (root instanceof SeqNumMismatchError) {
				return { claimed: false, conflict: root };
			}
			// The outcome is unknown. The same append, sent again, settles it.
			if (
				attempt > 0 ||
				(error instanceof S2Error && error.hasNoSideEffects())
			) {
				throw error;
			}
		}
	}
}

export interface LastFence {
	seqNum: number;
	body: string;
	active: boolean;
}

export async function readLastFence(
	stream: S2Stream,
): Promise<{ fence: LastFence | null; nextSeqNum: number }> {
	let prevFirstSeqNum: number | undefined;
	let tailNextSeqNum = 0;

	// Probe the tail record first so idle streams (ending in a terminal fence)
	// and freshly claimed streams resolve in one tiny read without downloading
	// preceding multi-MiB payloads.
	if (typeof stream.read === "function") {
		const lastRecord = await readTailRecord(stream);
		if (!lastRecord) return { fence: null, nextSeqNum: 0 };
		tailNextSeqNum = lastRecord.seqNum + 1;
		if (isFenceRecord(lastRecord)) {
			return {
				fence: parseFenceRecord(lastRecord),
				nextSeqNum: tailNextSeqNum,
			};
		}
		if (lastRecord.seqNum === 0) {
			return { fence: null, nextSeqNum: tailNextSeqNum };
		}
		prevFirstSeqNum = lastRecord.seqNum;
	}

	for (let window = 64; ; window *= 4) {
		let fence: LastFence | null = null;
		let count = 0;
		let firstSeqNum: number | undefined;
		let nextSeqNum = tailNextSeqNum;
		const startSeqNum =
			prevFirstSeqNum !== undefined
				? Math.max(0, prevFirstSeqNum - window)
				: undefined;
		const stop =
			startSeqNum !== undefined && prevFirstSeqNum !== undefined
				? { limits: { count: prevFirstSeqNum - startSeqNum }, waitSecs: 0 }
				: { waitSecs: 0 };
		try {
			const session = await stream.readSession(
				{
					start:
						startSeqNum !== undefined
							? { from: { seqNum: startSeqNum }, clamp: true }
							: { from: { tailOffset: window } },
					stop,
				},
				{ as: "string" },
			);
			try {
				for await (const record of session) {
					if (firstSeqNum === undefined) firstSeqNum = record.seqNum;
					if (
						prevFirstSeqNum !== undefined &&
						record.seqNum >= prevFirstSeqNum
					) {
						break;
					}
					count += 1;
					nextSeqNum = Math.max(nextSeqNum, record.seqNum + 1);
					if (isFenceRecord(record)) {
						fence = parseFenceRecord(record);
					}
				}
			} finally {
				await Promise.resolve(session[Symbol.asyncDispose]?.()).catch(() => {});
			}
		} catch (error: unknown) {
			if (
				count === 0 &&
				(isMissingStreamError(error) || error instanceof ReadUnwrittenError)
			) {
				return { fence: null, nextSeqNum: tailNextSeqNum };
			}
			throw error;
		}
		if (fence) return { fence, nextSeqNum };
		if (
			firstSeqNum === undefined ||
			firstSeqNum === 0 ||
			(startSeqNum !== undefined &&
				(startSeqNum === 0 || firstSeqNum > startSeqNum)) ||
			(prevFirstSeqNum !== undefined && firstSeqNum >= prevFirstSeqNum) ||
			(prevFirstSeqNum === undefined && count < window)
		) {
			return { fence: null, nextSeqNum };
		}
		prevFirstSeqNum = firstSeqNum;
	}
}

export interface SessionReadOptions {
	leaseDurationMs?: number;
	reapErrorRecords?: () => ReadonlyArray<AppendRecord>;
	now?: () => number;
	onIncarnationMismatch?: () => void;
}

export async function* replayActiveGenerationStringRecords(
	stream: S2Stream,
	fromSeqNum: number | string = 0,
	signal?: AbortSignal,
	state?: { fence: LastFence | null; nextSeqNum: number },
	options?: SessionReadOptions,
): AsyncIterable<TailedStringRecord> {
	const { fence, nextSeqNum } = state ?? (await readLastFence(stream));
	if (!fence?.active) return;
	const claim = await resolveOpeningClaim(stream, fence);
	if (!claim) return;

	const parsed = parseCursor(fromSeqNum);
	const startSeq = Math.max(
		claim.seqNum + 1,
		parsed ? cursorWithin(parsed.seqNum, nextSeqNum) : 0,
	);
	yield* readGenerationRecords(stream, {
		claimSeqNum: claim.seqNum,
		claimToken: claim.token,
		deliverFromSeqNum: startSeq,
		onForeignClaim: "end",
		onErrorFence: "end",
		leaseDurationMs: options?.leaseDurationMs,
		reapErrorRecords: options?.reapErrorRecords,
		now: options?.now,
		signal,
	});
}

/** A cursor past the tail is from a deleted and recreated stream: start over. */
function cursorWithin(fromSeqNum: number, nextSeqNum: number): number {
	return !Number.isSafeInteger(fromSeqNum) ||
		fromSeqNum < 0 ||
		fromSeqNum > nextSeqNum
		? 0
		: fromSeqNum;
}

export async function* tailStringRecords(
	stream: S2Stream,
	fromSeqNum: number | string = 0,
	signal?: AbortSignal,
	options?: SessionReadOptions,
): AsyncIterable<TailedStringRecord> {
	signal?.throwIfAborted();
	if (isUnverifiedCursor(fromSeqNum)) return;
	const parsed = parseCursor(fromSeqNum);
	let incarnation = await readStreamIncarnation(stream, signal);
	let yieldedUnverified =
		parsed !== undefined &&
		parsed.incarnation === undefined &&
		parsed.seqNum > 0;
	let nextSeqNum = 0;
	if (parsed && (parsed.seqNum > 0 || parsed.incarnation !== undefined)) {
		if (typeof stream.checkTail === "function") {
			nextSeqNum = await stream.checkTail({ signal }).then(
				({ tail }) => tail.seqNum,
				(error: unknown) => {
					if (isMissingStreamError(error)) return 0;
					throw error;
				},
			);
		}
	}
	const startSeq = resolveSessionStart(fromSeqNum, incarnation, nextSeqNum);

	let activeFence: { seqNum: number; token: string } | undefined;
	if (
		startSeq > 0 &&
		options?.leaseDurationMs !== undefined &&
		options.leaseDurationMs > 0
	) {
		const { fence } = await readLastFence(stream);
		if (fence?.active) {
			activeFence = { seqNum: fence.seqNum, token: fence.body };
		}
	}

	const abort = new AbortController();
	const forwardAbort = () => abort.abort(signal?.reason);
	signal?.addEventListener("abort", forwardAbort, { once: true });
	if (signal?.aborted) forwardAbort();

	const now = options?.now ?? Date.now;
	const leaseDurationMs = options?.leaseDurationMs;
	const checkMs =
		leaseDurationMs !== undefined && leaseDurationMs > 0
			? Math.min(leaseDurationMs, STALE_CHECK_MAX_MS)
			: undefined;
	const assembler = createPartAssembler();
	let delivered = false;
	let next = startSeq;
	let observedAt = now();
	try {
		const session = await stream.readSession(
			{ start: { from: { seqNum: startSeq } }, retryPolicy: "unbounded" },
			{ as: "string", signal: abort.signal },
		);
		const reader = session.getReader();
		const cancelReader = () => {
			void reader.cancel(abort.signal.reason).catch(() => {});
		};
		abort.signal.addEventListener("abort", cancelReader, { once: true });
		if (abort.signal.aborted) cancelReader();
		let pending: ReturnType<typeof reader.read> | undefined;
		let seenReconnects = session.reconnects?.() ?? 0;
		try {
			while (!abort.signal.aborted) {
				pending ??= reader.read();
				const result =
					checkMs !== undefined && activeFence !== undefined
						? await raceWithTimeout(
								pending,
								Math.max(0, checkMs - (now() - observedAt)),
								abort.signal,
							)
						: await pending;
				if (abort.signal.aborted) return;
				if (result === TIMED_OUT) {
					if (activeFence) {
						await reapIfStale(stream, {
							claimSeqNum: activeFence.seqNum,
							activeToken: activeFence.token,
							next,
							leaseDurationMs: leaseDurationMs!,
							reapErrorRecords: options?.reapErrorRecords,
							now,
							signal: abort.signal,
						});
					}
					observedAt = now();
					continue;
				}
				pending = undefined;
				if (result.done) return;
				const currentReconnects = session.reconnects?.() ?? 0;
				if (currentReconnects !== seenReconnects) {
					seenReconnects = currentReconnects;
					// Verify incarnation on reconnect once the tail has progressed or
					// already observed record 0. Fail closed if record 0 cannot be
					// verified on the reconnected stream (including unknown-to-unknown,
					// SPEC A5/I5/D4), except when receiving the initial record 0 of a
					// fresh stream before any delivery.
					if (
						typeof stream.read === "function" &&
						(incarnation !== undefined ||
							delivered ||
							startSeq > 0 ||
							result.value.seqNum > 0)
					) {
						const currentIncarnation = await readStreamIncarnation(
							stream,
							abort.signal,
						);
						if (abort.signal.aborted) return;
						if (
							currentIncarnation === undefined ||
							currentIncarnation !== incarnation
						) {
							// Only emit a terminal expiry signal when the client holds no
							// verified `<incarnation>:<seqNum>` cursor; verified cursors
							// reconnect and restart from 0 on the new incarnation (SPEC D2).
							if (yieldedUnverified) {
								options?.onIncarnationMismatch?.();
							}
							return;
						}
					}
				}
				delivered = true;
				const record = result.value;
				next = record.seqNum + 1;
				observedAt = now();
				if (isFenceRecord(record)) {
					assembler.reset();
					if (record.seqNum === 0 && !incarnation) {
						incarnation = await incarnationIdForToken(record.body);
					}
					if (isTerminalFence(record)) {
						activeFence = undefined;
					} else {
						const stopStart = stoppingGenerationStart(record.body);
						activeFence = {
							seqNum: stopStart ?? record.seqNum,
							token: record.body,
						};
					}
					continue;
				}
				if (isTrimRecord(record) || !record.body) continue;
				const body = assembler.push(record);
				if (body !== undefined) {
					const nextSeqNumOut = record.seqNum + 1;
					yieldedUnverified = incarnation === undefined;
					yield {
						body,
						nextSeqNum: nextSeqNumOut,
						cursor: formatCursor(
							nextSeqNumOut,
							incarnation ?? UNVERIFIED_INCARNATION,
						),
					};
				}
			}
		} finally {
			abort.signal.removeEventListener("abort", cancelReader);
			await reader.cancel().catch(() => {});
			reader.releaseLock();
			await Promise.resolve(session[Symbol.asyncDispose]?.()).catch(() => {});
		}
	} catch (error) {
		if (abort.signal.aborted) return;
		if (delivered || !isMissingStreamError(error)) throw error;
	} finally {
		signal?.removeEventListener("abort", forwardAbort);
		abort.abort();
	}
}

export async function readSessionReplayState(
	stream: S2Stream,
): Promise<SessionReplayState> {
	const [{ fence, nextSeqNum }, incarnation] = await Promise.all([
		readLastFence(stream),
		readStreamIncarnation(stream),
	]);
	return {
		hasActiveGeneration: fence?.active ?? false,
		activeGenerationStartSeqNum: fence?.active ? fence.seqNum : null,
		nextSeqNum,
		activeFence: fence,
		incarnation,
	};
}

export async function* replaySessionStringRecords(
	stream: S2Stream,
	fromSeqNum: number | string = 0,
	state?: SessionReplayState,
	signal?: AbortSignal,
	options?: SessionReadOptions,
): AsyncIterable<TailedStringRecord> {
	if (isUnverifiedCursor(fromSeqNum)) return;
	const replayState = state ?? (await readSessionReplayState(stream));
	const incarnation = replayState.incarnation;
	const startSeq = resolveSessionStart(
		fromSeqNum,
		incarnation,
		replayState.nextSeqNum,
	);
	const cursorIncarnation = incarnation ?? UNVERIFIED_INCARNATION;
	const withCursor = (record: TailedStringRecord): TailedStringRecord => ({
		...record,
		cursor: formatCursor(record.nextSeqNum, cursorIncarnation),
	});

	if (!replayState.hasActiveGeneration) {
		if (startSeq >= replayState.nextSeqNum) return;
		for await (const record of readAvailableDataRecords(
			stream,
			startSeq,
			undefined,
			signal,
		)) {
			yield withCursor(record);
		}
		return;
	}
	const activeStart = replayState.activeGenerationStartSeqNum ?? startSeq;
	if (startSeq < activeStart) {
		for await (const record of readAvailableDataRecords(
			stream,
			startSeq,
			activeStart,
			signal,
		)) {
			yield withCursor(record);
		}
	}

	const activeFence =
		replayState.activeFence ?? (await readLastFence(stream)).fence;
	const claim = activeFence?.active
		? await resolveOpeningClaim(stream, activeFence)
		: null;
	if (!claim) return;
	yield* readGenerationRecords(stream, {
		claimSeqNum: claim.seqNum,
		claimToken: claim.token,
		deliverFromSeqNum: Math.max(startSeq, claim.seqNum + 1),
		onForeignClaim: "end",
		onErrorFence: "end",
		leaseDurationMs: options?.leaseDurationMs,
		reapErrorRecords: options?.reapErrorRecords,
		incarnation: cursorIncarnation,
		now: options?.now,
		signal,
	});
}
