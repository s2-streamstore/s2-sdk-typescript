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
