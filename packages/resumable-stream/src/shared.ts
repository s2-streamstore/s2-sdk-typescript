import {
	AppendInput,
	AppendRecord,
	FencingTokenMismatchError,
	type ReadInput,
	type ReadRecord,
	ReadUnwrittenError,
	S2Error,
	type S2Stream,
	SeqNumMismatchError,
	ServerError,
} from "@s2-dev/streamstore";
import {
	createPartAssembler,
	fenceTokenOf,
	isFenceRecord,
	isTerminalFence,
	isTrimRecord,
	stoppingGenerationStart,
	terminalFenceToken,
	terminalGenerationStart,
} from "./protocol.js";

export interface TailedStringRecord {
	body: string;
	nextSeqNum: number;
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
}

type FencePolicy = "skip" | "stop" | "stop-terminal";

function sseLines(
	record: TailedStringRecord,
	formatter?: (body: string) => SseFrame,
): string {
	if (!formatter) {
		return `id: ${record.nextSeqNum}\ndata: ${record.body}`;
	}
	const frame = formatter(record.body);
	return [
		...(frame.event ? [`event: ${frame.event}`] : []),
		`data: ${frame.data}`,
		`id: ${record.nextSeqNum}`,
	].join("\n");
}

export function tailAsSse(
	source: AsyncIterable<TailedStringRecord>,
	{ responseHeaders, formatSseFrame, sseTerminator }: SseOptions,
	cancelRead?: () => void | Promise<void>,
): Response {
	const iterator = source[Symbol.asyncIterator]();
	const encoder = new TextEncoder();
	let cancelled = false;
	const body = new ReadableStream<Uint8Array>({
		async pull(controller) {
			try {
				const next = await iterator.next();
				if (cancelled) return;
				if (next.done) {
					if (sseTerminator) controller.enqueue(encoder.encode(sseTerminator));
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
	});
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

async function* tailDataRecords(
	stream: S2Stream,
	fromSeqNum: number,
	fencePolicy: FencePolicy,
	signal?: AbortSignal,
): AsyncIterable<TailedStringRecord> {
	const records = readStringRecords(
		stream,
		{ start: { from: { seqNum: fromSeqNum } } },
		signal,
	);
	const assembler = createPartAssembler();
	for await (const record of records) {
		if (isFenceRecord(record)) {
			assembler.reset();
			if (stoppingGenerationStart(record.body) !== undefined) continue;
			if (
				fencePolicy === "stop" ||
				(fencePolicy === "stop-terminal" && isTerminalFence(record))
			) {
				break;
			}
			continue;
		}
		if (isTrimRecord(record) || !record.body) continue;
		const body = assembler.push(record);
		if (body !== undefined) yield { body, nextSeqNum: record.seqNum + 1 };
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
}

/** A write failed because another writer fenced the stream: a stop or a takeover. */
export function isFencingTakeover(error: unknown): boolean {
	return (
		error instanceof S2Error &&
		error.rootCause() instanceof FencingTokenMismatchError
	);
}

/** A fencing takeover, alone or among the failures of a batch. */
export function isExpectedTakeover(error: unknown): boolean {
	return (
		isFencingTakeover(error) ||
		(error instanceof AggregateError && error.errors.some(isFencingTakeover))
	);
}

/** A conditional write lost a race: its fencing token or sequence number moved. */
export function isFencingOrSeqConflict(error: unknown): boolean {
	const root = error instanceof S2Error ? error.rootCause() : error;
	return (
		root instanceof FencingTokenMismatchError ||
		root instanceof SeqNumMismatchError
	);
}

export function isMissingStreamError(error: unknown): boolean {
	if (!(error instanceof ServerError)) return false;
	return (
		error.hasErrorCode("stream_not_found") ||
		error.hasErrorCode("stream_deletion_pending") ||
		(error.status === 404 && error.code === undefined)
	);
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

/**
 * Appends a claim: records whose last fence sets a token unique to this
 * claim, pinned at `matchSeqNum`. The claim counts as made if a retry fails on
 * that token, or if, after a failure that leaves the outcome open, that fence
 * is stored where it would be. Returns where the claim ends.
 */
export async function appendClaim(
	stream: S2Stream,
	records: AppendRecord[],
	options: { fencingToken: string | undefined; matchSeqNum: number },
): Promise<number> {
	let fenceAt = records.length - 1;
	while (fenceAt > 0 && fenceTokenOf(records[fenceAt]!) === undefined) {
		fenceAt -= 1;
	}
	const token = fenceTokenOf(records[fenceAt]!);
	const end = options.matchSeqNum + records.length;
	try {
		const ack = await stream.append(AppendInput.create(records, options));
		return ack.end.seqNum;
	} catch (error) {
		const root = error instanceof S2Error ? error.rootCause() : error;
		if (
			root instanceof FencingTokenMismatchError &&
			root.currentFencingToken === token
		) {
			return end;
		}
		if (
			error instanceof S2Error &&
			!error.hasNoSideEffects() &&
			!isFencingOrSeqConflict(error)
		) {
			const seqNum = options.matchSeqNum + fenceAt;
			const stored = await stream
				.read(
					{
						start: { from: { seqNum } },
						stop: { limits: { count: 1 }, waitSecs: 0 },
					},
					{ as: "string" },
				)
				.then(
					(batch) => batch.records[0],
					() => undefined,
				);
			if (
				stored !== undefined &&
				stored.seqNum === seqNum &&
				isFenceRecord(stored) &&
				stored.body === token
			) {
				return end;
			}
		}
		throw error;
	}
}

/**
 * Claims a stream that no generation holds: one never written, or one whose
 * records are gone, as after retention, and whose last generation ended or,
 * with `leaseDurationMs`, wrote nothing for a whole lease. S2 keeps a stream's
 * fencing token after its records go, so such a claim is made over that token.
 * Returns `null` if the stream is in use.
 */
export async function claimUnusedStream(
	stream: S2Stream,
	fencingToken: string,
	leaseDurationMs?: number,
): Promise<{ fromSeqNum: number; matchSeqNumStart: number } | null> {
	const claim = [AppendRecord.fence(fencingToken)];
	let current = "";
	try {
		const end = await appendClaim(stream, claim, {
			fencingToken: "",
			matchSeqNum: 0,
		});
		return { fromSeqNum: end - 1, matchSeqNumStart: end };
	} catch (error) {
		if (!isFencingOrSeqConflict(error)) throw error;
		const root = error instanceof S2Error ? error.rootCause() : error;
		if (root instanceof FencingTokenMismatchError) {
			current = root.currentFencingToken;
		}
	}
	// Written before: free only once its records are gone and no generation
	// holds it. The claim is pinned at this tail, so nothing can land between
	// these checks and the claim.
	const { tail } = await stream.checkTail();
	const held = current !== "" && !isTerminalFence({ body: current });
	const stale =
		leaseDurationMs !== undefined &&
		Date.now() - tail.timestamp >= leaseDurationMs;
	if (held && !stale) return null;
	if (await readTailRecord(stream)) return null;
	try {
		const end = await appendClaim(stream, claim, {
			fencingToken: current,
			matchSeqNum: tail.seqNum,
		});
		return { fromSeqNum: end - 1, matchSeqNumStart: end };
	} catch (error) {
		if (isFencingOrSeqConflict(error)) return null;
		throw error;
	}
}

export async function claimSharedGeneration({
	stream,
	fencingToken,
	leaseDurationMs,
	now = () => Date.now(),
	trim = true,
}: {
	stream: S2Stream;
	fencingToken: string;
	leaseDurationMs: number;
	/** Time source override for tests. */
	now?: () => number;
	/**
	 * Trim generations older than the previous one after claiming, so slow
	 * readers of the previous generation are not cut off. `false` for session
	 * logs that need to preserve history across generations.
	 *
	 * @default true
	 */
	trim?: boolean;
}): Promise<{
	fromSeqNum: number;
	matchSeqNumStart: number;
} | null> {
	const lastRecord = await readTailRecord(stream);
	if (!lastRecord) {
		return await claimUnusedStream(stream, fencingToken, leaseDurationMs);
	}

	let currentToken: string | null = null;
	let trimBeforeSeqNum: number | undefined;

	if (isFenceRecord(lastRecord) && isTerminalFence(lastRecord)) {
		currentToken = lastRecord.body;
		trimBeforeSeqNum = terminalGenerationStart(lastRecord.body);
	} else {
		// Check liveness from the tail record before scanning older data records.
		if (now() - Number(lastRecord.timestamp) < leaseDurationMs) {
			return null;
		}
		const fence = isFenceRecord(lastRecord)
			? parseFenceRecord(lastRecord)
			: (await readLastFence(stream)).fence;
		if (!fence) return null;
		currentToken = fence.body;
		trimBeforeSeqNum = fence.seqNum;
	}

	const records =
		trim && trimBeforeSeqNum && trimBeforeSeqNum > 0
			? [
					AppendRecord.fence(fencingToken, now()),
					AppendRecord.trim(trimBeforeSeqNum),
				]
			: [AppendRecord.fence(fencingToken, now())];

	// The writer may have resumed or changed during a large fence lookup.
	const end = await appendClaim(stream, records, {
		fencingToken: currentToken ?? undefined,
		matchSeqNum: lastRecord.seqNum + 1,
	});
	return { fromSeqNum: lastRecord.seqNum + 1, matchSeqNumStart: end };
}

export async function claimSessionGeneration({
	stream,
	fencingToken,
	leaseDurationMs,
	takeoverError,
}: {
	stream: S2Stream;
	fencingToken: string;
	/** A client-visible failure for the abandoned generation. */
	takeoverError: () => AppendRecord;
	/** Take over an active generation that hasn't written for this long. */
	leaseDurationMs?: number;
}): Promise<{
	fromSeqNum: number;
	matchSeqNumStart: number;
} | null> {
	const lastRecord = await readTailRecord(stream);
	if (!lastRecord) {
		return await claimUnusedStream(stream, fencingToken, leaseDurationMs);
	}

	if (!isFenceRecord(lastRecord) || !isTerminalFence(lastRecord)) {
		if (
			leaseDurationMs === undefined ||
			Date.now() - Number(lastRecord.timestamp) < leaseDurationMs
		) {
			return null;
		}
		// End the abandoned generation so its readers finish, and claim atomically.
		const fence = isFenceRecord(lastRecord)
			? parseFenceRecord(lastRecord)
			: (await readLastFence(stream)).fence;
		if (!fence?.active) return null;
		const end = await appendClaim(
			stream,
			[
				takeoverError(),
				AppendRecord.fence(terminalFenceToken("error", fence.seqNum)),
				AppendRecord.fence(fencingToken),
			],
			{
				fencingToken: fence.body,
				// The fence lookup may observe a writer newer than our stale tail.
				matchSeqNum: lastRecord.seqNum + 1,
			},
		);
		return { fromSeqNum: end - 1, matchSeqNumStart: end };
	}

	const end = await appendClaim(stream, [AppendRecord.fence(fencingToken)], {
		fencingToken: lastRecord.body,
		matchSeqNum: lastRecord.seqNum + 1,
	});
	return { fromSeqNum: end - 1, matchSeqNumStart: end };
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
		try {
			const session = await stream.readSession(
				{ start: { from: { tailOffset: window } }, stop: { waitSecs: 0 } },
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
			firstSeqNum === prevFirstSeqNum ||
			(prevFirstSeqNum === undefined && count < window)
		) {
			return { fence: null, nextSeqNum };
		}
		prevFirstSeqNum =
			prevFirstSeqNum === undefined
				? firstSeqNum
				: Math.min(prevFirstSeqNum, firstSeqNum);
	}
}

export async function* replayActiveGenerationStringRecords(
	stream: S2Stream,
	fromSeqNum = 0,
	signal?: AbortSignal,
	state?: { fence: LastFence | null; nextSeqNum: number },
): AsyncIterable<TailedStringRecord> {
	const { fence, nextSeqNum } = state ?? (await readLastFence(stream));
	if (!fence?.active) return;

	// Like the POST, stop at a takeover even if the old writer never finished.
	yield* tailGenerationStringRecords(
		stream,
		Math.max(fence.seqNum + 1, cursorWithin(fromSeqNum, nextSeqNum)),
		signal,
	);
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
	fromSeqNum = 0,
	signal?: AbortSignal,
): AsyncIterable<TailedStringRecord> {
	const nextSeqNum =
		fromSeqNum > 0
			? await stream.checkTail().then(
					({ tail }) => tail.seqNum,
					(error: unknown) => {
						if (isMissingStreamError(error)) return 0;
						throw error;
					},
				)
			: 0;
	yield* tailDataRecords(
		stream,
		cursorWithin(fromSeqNum, nextSeqNum),
		"skip",
		signal,
	);
}

export async function readSessionReplayState(
	stream: S2Stream,
): Promise<SessionReplayState> {
	const { fence, nextSeqNum } = await readLastFence(stream);
	return {
		hasActiveGeneration: fence?.active ?? false,
		activeGenerationStartSeqNum: fence?.active ? fence.seqNum : null,
		nextSeqNum,
	};
}

export async function* replaySessionStringRecords(
	stream: S2Stream,
	fromSeqNum = 0,
	state?: SessionReplayState,
	signal?: AbortSignal,
): AsyncIterable<TailedStringRecord> {
	const replayState = state ?? (await readSessionReplayState(stream));
	fromSeqNum = cursorWithin(fromSeqNum, replayState.nextSeqNum);
	if (!replayState.hasActiveGeneration) {
		if (fromSeqNum >= replayState.nextSeqNum) return;
		yield* readAvailableDataRecords(stream, fromSeqNum, undefined, signal);
		return;
	}
	const activeStart = replayState.activeGenerationStartSeqNum ?? fromSeqNum;
	if (fromSeqNum < activeStart) {
		yield* readAvailableDataRecords(stream, fromSeqNum, activeStart, signal);
	}
	yield* tailDataRecords(
		stream,
		Math.max(fromSeqNum, activeStart),
		"stop-terminal",
		signal,
	);
}

export async function* tailGenerationStringRecords(
	stream: S2Stream,
	fromSeqNum: number,
	signal?: AbortSignal,
): AsyncIterable<TailedStringRecord> {
	yield* tailDataRecords(stream, fromSeqNum, "stop", signal);
}
