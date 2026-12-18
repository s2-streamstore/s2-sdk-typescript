/**
 * S2 storage for TanStack AI's resumable streams: {@link s2Stream}, a
 * durability adapter, and {@link cancelRun}, the server side of `cancelUrl`.
 */
import {
	AppendInput,
	AppendRecord,
	batchRecords,
	FencingTokenMismatchError,
	MAX_APPEND_RECORDS,
	type ReadRecord,
	ReadUnwrittenError,
	randomToken,
	S2,
	S2Environment,
	S2Error,
	type S2Stream,
	SeqNumMismatchError,
} from "@s2-dev/streamstore";
import {
	RUN_CANCEL_REASON,
	resolveResumeRunId,
	type StreamChunk,
	type StreamDurability,
} from "@tanstack/ai";
import {
	appendExactly,
	createPartAssembler,
	dataRecords,
	isFenceRecord,
	isTerminalFence,
	isTrimRecord,
	partOf,
	terminalFenceToken,
} from "../protocol.js";
import {
	appendClaim,
	isFencingOrSeqConflict,
	isFencingTakeover,
	isMissingStreamError,
	readAvailableDataRecords,
} from "../shared.js";

/**
 * Where to resume a run: the S2 sequence number of a chunk's last record, or
 * TanStack's `"-1"` (the start) or `"now"` (the end).
 */
export type S2StreamOffset = string;

/** A run named without a `Request`, as in a server function. */
export interface S2StreamInit {
	/** The run's ID. */
	runId: string;
	/**
	 * Where to resume. Without one, the call produces the run.
	 * @defaultValue `null`
	 */
	offset?: string | null;
}

/** Options for {@link s2Stream} and {@link cancelRun}. */
export interface S2StreamOptions {
	/**
	 * The S2 client to use. You own its lifecycle.
	 * @defaultValue one client for the process, from `S2_ACCESS_TOKEN` and `S2Environment`
	 */
	s2?: S2;
	/**
	 * The basin that holds the runs.
	 * @defaultValue `process.env.S2_BASIN`
	 */
	basin?: string;
	/**
	 * Prefix of each run's stream name, followed by the run ID.
	 * @defaultValue `"tanstack-ai/runs/"`
	 */
	streamPrefix?: string;
	/**
	 * Where a run is produced: aborted with TanStack's `RUN_CANCEL_REASON` when
	 * {@link cancelRun} stops the run. Pass the same controller to `chat()` and
	 * to the response helper. Without it, a cancel does not stop the run.
	 */
	abortController?: AbortController;
	/**
	 * How long a run may go without a record before a reader ends it. A live
	 * producer heartbeats every third of this while the model is quiet.
	 * @defaultValue `30000`
	 */
	leaseDurationMs?: number;
	/**
	 * How long a join waits for a run to appear.
	 * @defaultValue `1000`
	 */
	firstChunkDeadlineMs?: number;
}

const DEFAULT_STREAM_PREFIX = "tanstack-ai/runs/";
const DEFAULT_LEASE_MS = 30_000;
const DEFAULT_FIRST_CHUNK_DEADLINE_MS = 1_000;
const WATCH_INTERVAL_MS = 1_000;
const JOIN_POLL_MS = 100;
const STALE_CHECK_MS = 5_000;
const HEARTBEAT_HEADER = "s2-heartbeat";
const CANCEL_HEADER = "s2-cancel";
/** Follows the chunk that ends a run for good, in the same append. */
const FINAL_HEADER = "s2-final";

let defaultClient: S2 | undefined;

function getEnv(): Record<string, string | undefined> | undefined {
	return typeof process !== "undefined" ? process.env : undefined;
}

/** The caller's client, or one client from the environment for the process. */
function clientFor(options: S2StreamOptions): S2 {
	if (options.s2) return options.s2;
	if (!defaultClient) {
		const accessToken = getEnv()?.S2_ACCESS_TOKEN;
		if (!accessToken) throw new Error("S2_ACCESS_TOKEN is not set");
		defaultClient = new S2({
			accessToken,
			endpoints: S2Environment.parse().endpoints,
		});
	}
	return defaultClient;
}

function basinFor(options: S2StreamOptions) {
	const basin = options.basin ?? getEnv()?.S2_BASIN;
	if (!basin) throw new Error("S2_BASIN is not set");
	return clientFor(options).basin(basin);
}

function streamFor(runId: string, options: S2StreamOptions): S2Stream {
	const prefix = options.streamPrefix ?? DEFAULT_STREAM_PREFIX;
	return basinFor(options).stream(`${prefix}${runId}`);
}

function assertId(id: string, name = "runId"): string {
	if (id.length === 0 || /[\r\n]/.test(id)) {
		throw new Error(
			`Invalid ${name} (must be non-empty and contain no CR/LF): ${JSON.stringify(id)}`,
		);
	}
	return id;
}

function parseOffset(offset: string): number | "-1" | "now" {
	if (offset === "-1" || offset === "now") return offset;
	const seqNum = /^\d+$/.test(offset) ? Number(offset) : Number.NaN;
	if (!Number.isSafeInteger(seqNum)) {
		throw new Error(`Invalid S2 stream offset: ${JSON.stringify(offset)}`);
	}
	return seqNum;
}

function readResumeOffset(request: Request): string | null {
	const header = request.headers.get("Last-Event-ID");
	if (header) return header;
	try {
		return new URL(request.url).searchParams.get("offset");
	} catch {
		return null;
	}
}

function runErrorRecords(message: string, code: string): AppendRecord[] {
	const chunk = {
		type: "RUN_ERROR",
		timestamp: Date.now(),
		message,
		code,
		error: { message, code },
	} as StreamChunk;
	return [
		...dataRecords(JSON.stringify(chunk)),
		AppendRecord.fence(terminalFenceToken("error")),
	];
}

/** A record that carries no chunk, only a signal in its one header. */
function controlRecord(header: string): AppendRecord {
	return AppendRecord.string({ body: "", headers: [[header, ""]] });
}

function isControl(
	record: Pick<ReadRecord<"string">, "headers">,
	header: string,
): boolean {
	return record.headers?.length === 1 && record.headers[0]![0] === header;
}

function isCancelRequest(
	record: Pick<ReadRecord<"string">, "headers">,
): boolean {
	return isControl(record, CANCEL_HEADER);
}

/** The run's last chunk ended it; only the close may be missing. */
function isFinalMarker(
	record: Pick<ReadRecord<"string">, "headers"> | undefined,
): boolean {
	return record !== undefined && isControl(record, FINAL_HEADER);
}

/**
 * Error raised on producer writes once readers have reaped an abandoned run.
 * TanStack reports an `AbortError` as `Request aborted`.
 */
function takenOver(): Error {
	const error = new Error("The run was ended by its readers");
	error.name = "AbortError";
	return error;
}

/** Resolves after `ms`, or as soon as `signal` aborts. */
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve) => {
		if (signal?.aborted) return resolve();
		const done = () => {
			clearTimeout(timer);
			signal?.removeEventListener("abort", done);
			resolve();
		};
		const timer = setTimeout(done, Math.max(0, ms));
		(timer as { unref?: () => void }).unref?.();
		signal?.addEventListener("abort", done, { once: true });
	});
}

/** The next sequence number and the last record's S2 timestamp. */
async function tailPosition(
	stream: S2Stream,
): Promise<{ seqNum: number; timestamp: number }> {
	return await stream.checkTail().then(
		({ tail }) => ({ seqNum: tail.seqNum, timestamp: tail.timestamp }),
		(error: unknown) => {
			if (isMissingStreamError(error)) return { seqNum: 0, timestamp: 0 };
			throw error;
		},
	);
}

/**
 * The record at `seqNum`, or `undefined` if it is gone. One record is at most
 * 1 MiB, so it always fits in one read.
 */
async function recordAt(
	stream: S2Stream,
	seqNum: number,
): Promise<ReadRecord<"string"> | undefined> {
	const records = await stream
		.read(
			{
				start: { from: { seqNum } },
				stop: { limits: { count: 1 }, waitSecs: 0 },
			},
			{ as: "string" },
		)
		.then(
			(batch) => batch.records,
			(error: unknown) => {
				if (
					isMissingStreamError(error) ||
					error instanceof ReadUnwrittenError
				) {
					return [];
				}
				throw error;
			},
		);
	return records[0]?.seqNum === seqNum ? records[0] : undefined;
}

/** Every record from `from` up to `to`, over as many reads as that takes. */
async function recordsBetween(
	stream: S2Stream,
	from: number,
	to: number,
): Promise<ReadRecord<"string">[]> {
	const records: ReadRecord<"string">[] = [];
	for (let next = from; next < to; ) {
		const batch = await stream
			.read(
				{
					start: { from: { seqNum: next } },
					stop: { limits: { count: to - next }, waitSecs: 0 },
				},
				{ as: "string" },
			)
			.catch((error: unknown) => {
				if (error instanceof ReadUnwrittenError) return { records: [] };
				throw error;
			});
		const last = batch.records.at(-1);
		if (!last) break;
		records.push(...batch.records.filter((record) => record.seqNum < to));
		next = last.seqNum + 1;
	}
	return records;
}

/**
 * Whether a chunk ends a run for good, the same rule TanStack core uses: a
 * `RUN_ERROR`, or a `RUN_FINISHED` that is not an intermediate tool-call turn.
 */
function isFinalTerminal(chunk: StreamChunk): boolean {
	if (chunk.type === "RUN_ERROR") return true;
	if (chunk.type !== "RUN_FINISHED") return false;
	const finished = chunk as {
		finishReason?: string;
		outcome?: { type?: string };
		metadata?: { tanstack?: { finishReason?: string; loopStopped?: boolean } };
	};
	if (finished.outcome?.type === "interrupt") return true;
	const tanstack = finished.metadata?.tanstack;
	if (tanstack?.loopStopped === true) return true;
	return (finished.finishReason ?? tanstack?.finishReason) !== "tool_calls";
}

/**
 * Records others append to a run without its fencing token, so anywhere in
 * it, even after its end: trims, and cancel requests.
 */
function isForeign(record: ReadRecord<"string">): boolean {
	return isTrimRecord(record) || isCancelRequest(record);
}

/**
 * The run's own record at or before `record`, past any foreign records,
 * however many. `undefined` if it is gone. Each step is one small read, and a
 * run rarely has more than one foreign record in a row.
 */
async function ownRecordFrom(
	stream: S2Stream,
	record: ReadRecord<"string"> | undefined,
): Promise<ReadRecord<"string"> | undefined> {
	let at = record;
	while (at && isForeign(at)) {
		at = at.seqNum > 0 ? await recordAt(stream, at.seqNum - 1) : undefined;
	}
	return at;
}

/** The run's own record before `record`. */
async function previousOwnRecord(
	stream: S2Stream,
	record: ReadRecord<"string">,
): Promise<ReadRecord<"string"> | undefined> {
	if (record.seqNum === 0) return undefined;
	return await ownRecordFrom(stream, await recordAt(stream, record.seqNum - 1));
}

interface RunState {
	/** The producer's fencing token, while the run is open. */
	token: string | undefined;
	open: boolean;
	/** The next sequence number. */
	tail: number;
	/** When the last record was stored, by S2's clock. */
	lastWriteAt: number;
	/** The last record, if it is still stored. */
	last: ReadRecord<"string"> | undefined;
	/** The run's own last record, past foreign ones, if it is still stored. */
	own: ReadRecord<"string"> | undefined;
	/**
	 * The claim or the run's own records are gone: retention or a trim removed
	 * them.
	 */
	headless: boolean;
}

/**
 * A run's state from a few small reads, however large its records: the tail
 * gives the last write's time, the run's own last record says whether it
 * ended, and the claim is record 0. `null` if the run does not exist or holds
 * nothing.
 */
async function runState(stream: S2Stream): Promise<RunState | null> {
	const { seqNum: tail, timestamp: lastWriteAt } = await tailPosition(stream);
	if (tail === 0) return null;
	const last = await recordAt(stream, tail - 1);
	const own = await ownRecordFrom(stream, last);
	const state: RunState = {
		token: undefined,
		open: false,
		tail,
		lastWriteAt,
		last,
		own,
		headless: false,
	};
	if (!own) return { ...state, headless: true };
	if (isFenceRecord(own) && isTerminalFence(own)) return state;
	const claim = own.seqNum === 0 ? own : await recordAt(stream, 0);
	if (!claim || !isFenceRecord(claim)) return { ...state, headless: true };
	return { ...state, token: claim.body, open: true };
}

function assertDuration(value: number, name: string): number {
	if (!Number.isFinite(value) || value < 0) {
		throw new RangeError(
			`${name} must be a finite, non-negative number of milliseconds: ${value}`,
		);
	}
	return value;
}

interface Producer {
	stream: S2Stream;
	token: string;
	nextSeqNum: number;
	/** A write's outcome was unknown: read the tail before the next one. */
	resync: boolean;
	lastWriteAt: number;
	stopped: boolean;
	fencedOut: boolean;
	cancelRequested: boolean;
	/** The run's final chunk is stored: only the close is left. */
	finalWritten: boolean;
	watchAbort: AbortController;
}

/**
 * A TanStack `StreamDurability` that stores each run in its own S2 stream.
 *
 * Pass it as `durability.adapter` where a run is produced, and as `adapter`
 * where one is joined. It works with TanStack's SSE, NDJSON and JSON response
 * helpers. A second producer for the same run fails instead of writing over
 * it, and a run whose producer dies is ended by its readers after `leaseDurationMs`.
 *
 * @param source - The `Request`, which carries the run ID (`X-Run-Id` or
 *   `?runId`) and where to resume (`Last-Event-ID` or `?offset`), or a
 *   {@link S2StreamInit}.
 * @param options - Where runs are stored, and how they are stopped and ended.
 * @returns The durability adapter for this run.
 * @throws If `source` names no run, or an offset or option is invalid.
 *
 * @example
 * ```ts
 * // POST: produce the run.
 * const abortController = new AbortController();
 * const adapter = s2Stream(request, { abortController });
 * return toServerSentEventsResponse(
 *   chat({ adapter: model, messages, abortController }),
 *   { abortController, durability: { adapter } },
 * );
 *
 * // GET: join it.
 * return resumeServerSentEventsResponse({ adapter: s2Stream(request) });
 * ```
 */
export function s2Stream(
	source: Request | S2StreamInit,
	options: S2StreamOptions = {},
): StreamDurability<S2StreamOffset> {
	const resumeOffset =
		source instanceof Request
			? readResumeOffset(source)
			: (source.offset ?? null);
	if (resumeOffset !== null) parseOffset(resumeOffset);
	const requestedRunId =
		source instanceof Request ? resolveResumeRunId(source) : source.runId;
	if (requestedRunId === null) {
		throw new Error(
			"a runId is required: send it as an X-Run-Id header or a ?runId query param",
		);
	}
	const runId = assertId(requestedRunId);
	const leaseDurationMs = assertDuration(
		options.leaseDurationMs ?? DEFAULT_LEASE_MS,
		"leaseDurationMs",
	);
	if (leaseDurationMs === 0) {
		throw new RangeError("leaseDurationMs must be greater than 0");
	}
	// Ticks often enough that a quiet producer writes well within each lease.
	const watchMs = Math.min(WATCH_INTERVAL_MS, leaseDurationMs / 3);
	// How often a quiet reader checks whether the run's producer is gone.
	const checkMs = Math.min(leaseDurationMs, STALE_CHECK_MS);
	const firstChunkDeadlineMs = assertDuration(
		options.firstChunkDeadlineMs ?? DEFAULT_FIRST_CHUNK_DEADLINE_MS,
		"firstChunkDeadlineMs",
	);

	let opChain: Promise<unknown> = Promise.resolve();
	const serialized = <R>(fn: () => Promise<R>): Promise<R> => {
		const next = opChain.then(fn, fn);
		opChain = next.catch(() => {});
		return next;
	};

	let producer: Promise<Producer> | undefined;

	/** Readers reaped the run after its lease expired: abort the model. */
	const fenceOut = (state: Producer) => {
		if (state.fencedOut) return;
		state.fencedOut = true;
		state.stopped = true;
		state.watchAbort.abort();
		options.abortController?.abort(RUN_CANCEL_REASON);
	};

	/**
	 * Stops the model, as TanStack's own cancel does. TanStack then appends the
	 * run's `RUN_ERROR` and closes it through this adapter.
	 */
	const requestCancel = (state: Producer) => {
		// Once the run's final chunk is written, a cancel cannot change it.
		if (state.cancelRequested || state.stopped || state.finalWritten) return;
		state.cancelRequested = true;
		options.abortController?.abort(RUN_CANCEL_REASON);
	};

	/**
	 * Counts the records this producer did not: cancel requests, or its own
	 * from an append whose outcome it could not learn. Throws if the run ended.
	 */
	const catchUp = async (state: Producer) => {
		const { seqNum: tail } = await tailPosition(state.stream);
		// At most one append of its own plus cancel requests: a small read.
		const landed =
			tail < state.nextSeqNum
				? undefined
				: await recordsBetween(state.stream, state.nextSeqNum, tail);
		if (
			!landed ||
			landed.length !== tail - state.nextSeqNum ||
			landed.some((record) => isFenceRecord(record) && isTerminalFence(record))
		) {
			fenceOut(state);
			throw takenOver();
		}
		// Its final chunk landed although the append reported a failure.
		if (landed.some(isFinalMarker)) state.finalWritten = true;
		if (landed.some(isCancelRequest)) requestCancel(state);
		state.nextSeqNum = tail;
		state.resync = false;
	};

	/**
	 * Whether cancel requests or trims took the place a batch was appended at.
	 * If so, the batch cannot have landed: it goes after them.
	 */
	const skipForeignRecords = async (
		state: Producer,
		error: unknown,
	): Promise<boolean> => {
		const root = error instanceof S2Error ? error.rootCause() : undefined;
		if (!(root instanceof SeqNumMismatchError)) return false;
		const count = root.assignableSeqNum - state.nextSeqNum;
		if (count <= 0 || count > MAX_APPEND_RECORDS) return false;
		const between = await state.stream
			.read(
				{
					start: { from: { seqNum: state.nextSeqNum } },
					stop: { limits: { count }, waitSecs: 0 },
				},
				{ as: "string" },
			)
			.then(
				(batch) => batch.records,
				() => [],
			);
		if (
			between.length !== count ||
			!between.every(
				(record) => isCancelRequest(record) || isTrimRecord(record),
			)
		) {
			return false;
		}
		state.nextSeqNum = root.assignableSeqNum;
		if (between.some(isCancelRequest)) requestCancel(state);
		return true;
	};

	/**
	 * Appends records in order. Returns the sequence number each landed at.
	 * With `pairLast`, the last two records always land in the same append.
	 */
	const write = async (
		state: Producer,
		records: ReadonlyArray<AppendRecord>,
		pairLast = false,
	): Promise<number[]> => {
		if (state.resync) await catchUp(state);
		const split = (part: ReadonlyArray<AppendRecord>) =>
			[...batchRecords(part)].map((input) => input.records);
		let batches = split(records);
		if (pairLast && batches.at(-1)!.length < 2) {
			batches = [...split(records.slice(0, -2)), records.slice(-2)];
		}
		const seqNums: number[] = [];
		for (const batch of batches) {
			for (;;) {
				const start = state.nextSeqNum;
				try {
					state.nextSeqNum = await appendExactly(state.stream, batch, {
						fencingToken: state.token,
						matchSeqNum: start,
					});
					for (let i = 0; i < batch.length; i += 1) seqNums.push(start + i);
					break;
				} catch (error) {
					if (isFencingTakeover(error)) {
						fenceOut(state);
						throw takenOver();
					}
					if (await skipForeignRecords(state, error)) continue;
					state.resync = true;
					throw error;
				}
			}
			state.lastWriteAt = Date.now();
		}
		return seqNums;
	};

	// While the run is open: notice a cancel request from any host, and
	// heartbeat so readers can tell a quiet model from a dead producer.
	const watch = async (state: Producer) => {
		while (!state.stopped && !state.watchAbort.signal.aborted) {
			const remaining = Math.max(0, watchMs - (Date.now() - state.lastWriteAt));
			await sleep(remaining || watchMs, state.watchAbort.signal);
			if (state.stopped || state.watchAbort.signal.aborted) return;
			if (Date.now() - state.lastWriteAt < watchMs) continue;
			await serialized(async () => {
				if (state.stopped || state.watchAbort.signal.aborted) return;
				const { tail } = await state.stream.checkTail({
					signal: state.watchAbort.signal,
				});
				if (state.stopped || state.watchAbort.signal.aborted) return;
				if (tail.seqNum !== state.nextSeqNum) await catchUp(state);
				// After the final chunk only the close is left; readers rely on
				// nothing but cancel requests following that chunk.
				if (state.finalWritten) return;
				if (Date.now() - state.lastWriteAt >= leaseDurationMs / 3) {
					await write(state, [controlRecord(HEARTBEAT_HEADER)]);
				}
			}).catch(() => {});
		}
	};

	/** Claims the run for this producer, so no other producer can write it. */
	const claim = async (): Promise<Producer> => {
		const stream = streamFor(runId, options);
		const token = `run-${randomToken(8)}`;
		let nextSeqNum: number;
		try {
			const claim = await appendClaim(stream, [AppendRecord.fence(token)], {
				fencingToken: "",
				matchSeqNum: 0,
			});
			if (!claim.claimed) {
				const run = await runState(stream);
				throw new Error(
					run?.open === false
						? `Run ${JSON.stringify(runId)} was cancelled or already ended`
						: `Run ${JSON.stringify(runId)} already has a producer`,
					{ cause: claim.conflict },
				);
			}
			nextSeqNum = claim.end;
		} catch (error) {
			await stream.close();
			throw error;
		}
		const state: Producer = {
			stream,
			token,
			nextSeqNum,
			resync: false,
			lastWriteAt: Date.now(),
			stopped: false,
			fencedOut: false,
			cancelRequested: false,
			finalWritten: false,
			watchAbort: new AbortController(),
		};
		void watch(state);
		return state;
	};
	const ensureProducer = () => {
		producer ??= claim();
		return producer;
	};

	/**
	 * Ends a run whose producer is gone, exactly once: with a `RUN_ERROR`, or,
	 * if its last chunk already ended it, with just the close it never wrote.
	 */
	const reap = async (stream: S2Stream, state: RunState) => {
		if (!state.own || (!state.open && !state.headless)) return;
		const records = isFinalMarker(state.own)
			? [AppendRecord.fence(terminalFenceToken("end"))]
			: runErrorRecords("Run producer stopped responding", "producer_lost");
		try {
			// The sequence-number check is the guard: nothing was written since
			// the run went quiet. A run whose claim is gone has no token to add.
			await stream.append(
				AppendInput.create(records, {
					fencingToken: state.token,
					matchSeqNum: state.tail,
				}),
			);
		} catch (error) {
			// Someone else wrote first: the producer, or another reader.
			if (!isFencingOrSeqConflict(error)) throw error;
		}
	};

	/**
	 * Ends the run if nothing was stored for a whole lease. A live producer
	 * writes at least every third of one, so only a dead producer is ended.
	 * Judged by S2's stored timestamps, not by how long a reader has waited, so
	 * short polls and proxies that cut connections still end dead runs. Also
	 * says whether the run is gone.
	 */
	const checkRun = async (
		stream: S2Stream,
	): Promise<{
		status: "open" | "closed" | "expired" | "missing";
		/** Where a run that was already closed ends. */
		end?: number;
	}> => {
		const state = await runState(stream);
		if (state === null) return { status: "missing" };
		const stale = Date.now() - state.lastWriteAt >= leaseDurationMs;
		// Its own records are gone: nothing is left to read or to end.
		if (state.own === undefined) {
			return { status: stale ? "expired" : "open" };
		}
		if (!state.open && !state.headless) {
			return { status: "closed", end: state.own.seqNum };
		}
		if (!stale) return { status: "open" };
		await reap(stream, state);
		return { status: "closed" };
	};

	/**
	 * A check that S2 could not answer for now leaves the run open: the next
	 * one decides. Any other failure, such as a missing permission, ends the
	 * read with it rather than leaving the reader waiting.
	 */
	const stillOpen = (error: unknown) => {
		if (error instanceof S2Error && error.isRetryable()) {
			return { status: "open" as const, end: undefined };
		}
		throw error;
	};

	/** Waits for a joined run to exist. Returns its tail, or undefined if aborted. */
	const waitForRun = async (
		stream: S2Stream,
		signal?: AbortSignal,
	): Promise<number | undefined> => {
		const deadline = Date.now() + firstChunkDeadlineMs;
		for (;;) {
			if (signal?.aborted) return undefined;
			const { seqNum } = await tailPosition(stream);
			if (seqNum > 0) return seqNum;
			if (Date.now() >= deadline) {
				throw new Error(
					`S2 stream run produced no data within ${firstChunkDeadlineMs}ms: ${JSON.stringify(runId)}`,
				);
			}
			await sleep(JOIN_POLL_MS, signal);
		}
	};

	const unknownRun = () =>
		new Error(`Unknown or expired S2 stream run: ${JSON.stringify(runId)}`);

	/**
	 * Tails the run from `fromSeqNum` until its close. A failed S2 read is
	 * retried from the next record for as long as the reader is there; the
	 * liveness check ends a run whose producer is gone.
	 */
	async function* tail(
		stream: S2Stream,
		fromSeqNum: number,
		signal?: AbortSignal,
	): AsyncIterable<{ offset: S2StreamOffset; chunk: StreamChunk }> {
		const abort = new AbortController();
		const forwardAbort = () => abort.abort(signal?.reason);
		signal?.addEventListener("abort", forwardAbort, { once: true });
		if (signal?.aborted) forwardAbort();
		const assembler = createPartAssembler();
		const timedOut = Symbol("timeout");
		try {
			// A short-lived read, such as a JSON poll, must still end a dead run.
			const run = await checkRun(stream).catch(stillOpen);
			if (run.status === "expired") throw unknownRun();
			// Already past the end of a closed run: nothing follows.
			if (run.end !== undefined && fromSeqNum > run.end) return;
			let next = fromSeqNum;
			if (abort.signal.aborted) return;
			const session = await stream.readSession(
				{ start: { from: { seqNum: fromSeqNum } }, retryPolicy: "unbounded" },
				{ as: "string", signal: abort.signal },
			);
			const reader = session.getReader();
			let observedAt = Date.now();
			let pending: ReturnType<typeof reader.read> | undefined;
			try {
				for (;;) {
					pending ??= reader.read();
					const timer = new AbortController();
					const forwardTimer = () => timer.abort();
					abort.signal.addEventListener("abort", forwardTimer, {
						once: true,
					});
					let result: Awaited<typeof pending> | typeof timedOut;
					try {
						result = await Promise.race([
							pending,
							sleep(checkMs - (Date.now() - observedAt), timer.signal).then(
								(): typeof timedOut => timedOut,
							),
						]);
					} finally {
						timer.abort();
						abort.signal.removeEventListener("abort", forwardTimer);
					}
					if (abort.signal.aborted) return;
					if (result === timedOut) {
						// Quiet for a while: end the run if its producer is gone.
						const run = await checkRun(stream).catch(stillOpen);
						if (run.status === "expired" || run.status === "missing") {
							throw unknownRun();
						}
						if (run.end !== undefined && next > run.end) return;
						observedAt = Date.now();
						continue;
					}
					pending = undefined;
					if (result.done) return;
					const record = result.value;
					next = record.seqNum + 1;
					observedAt = Date.now();
					if (isFenceRecord(record)) {
						assembler.reset();
						if (isTerminalFence(record)) return;
						continue;
					}
					// Heartbeats and cancel requests have no body.
					if (isTrimRecord(record) || !record.body) continue;
					const body = assembler.push(record);
					if (body === undefined) continue;
					yield {
						offset: String(record.seqNum),
						chunk: JSON.parse(body) as StreamChunk,
					};
				}
			} finally {
				await reader.cancel().catch(() => {});
				reader.releaseLock();
				await Promise.resolve(session[Symbol.asyncDispose]?.()).catch(() => {});
			}
		} catch (error) {
			if (abort.signal.aborted) return;
			if (isMissingStreamError(error)) throw unknownRun();
			throw error;
		} finally {
			signal?.removeEventListener("abort", forwardAbort);
			abort.abort();
		}
	}

	/**
	 * Where a join at "now" starts: the tail, or the first part of a chunk
	 * still being written, so the join gets that chunk whole, as its offset is
	 * after "now". `undefined` if the run is already closed.
	 */
	const joinPoint = async (
		stream: S2Stream,
		current: number,
	): Promise<number | undefined> => {
		const own = await ownRecordFrom(
			stream,
			await recordAt(stream, current - 1),
		);
		if (own && isFenceRecord(own) && isTerminalFence(own)) return undefined;
		// Trims and cancel requests can land between the parts of one chunk.
		let at = own;
		while (at && partOf(at) === "more")
			at = await previousOwnRecord(stream, at);
		return at && partOf(at) === "first" ? at.seqNum : current;
	};

	return {
		resumeFrom: () => resumeOffset,

		append: (chunks) =>
			serialized(async () => {
				const state = await ensureProducer();
				if (state.fencedOut) throw takenOver();
				if (state.resync) await catchUp(state);
				// A run ends once: nothing follows its final chunk, not even a
				// RUN_ERROR for an append that failed after that chunk landed.
				if (state.finalWritten) {
					throw new Error(`Run ${JSON.stringify(runId)} already ended`);
				}
				const lastChunk = chunks.at(-1);
				const final = lastChunk !== undefined && isFinalTerminal(lastChunk);
				const marker = controlRecord(FINAL_HEADER);
				const records: AppendRecord[] = [];
				const lastRecordIndex: number[] = [];
				for (const chunk of chunks) {
					// The final chunk's last record leaves room for the marker.
					const spare = final && chunk === lastChunk ? marker.meteredBytes : 0;
					records.push(...dataRecords(JSON.stringify(chunk), spare));
					lastRecordIndex.push(records.length - 1);
				}
				// The marker lands in the same append as the record that completes
				// the final chunk, so a finished run is told by its last record.
				if (final) records.push(marker);
				const seqNums = await write(state, records, final);
				if (final) state.finalWritten = true;
				return lastRecordIndex.map((index) => String(seqNums[index]));
			}),

		close: () =>
			serialized(async () => {
				// Claims the run if nothing was appended, so readers still see an end.
				const state = await ensureProducer();
				state.stopped = true;
				state.watchAbort.abort();
				try {
					if (state.fencedOut) return;
					try {
						await write(state, [AppendRecord.fence(terminalFenceToken("end"))]);
					} catch (error) {
						if (state.fencedOut) return;
						const run = await runState(state.stream);
						// Its readers already ended the run.
						if (!run?.open || run.token !== state.token) return;
						// Still this producer's: close it with a check on the token only,
						// which neither a lost reply nor a stale position can defeat. A
						// retry after this close landed fails on the token it set.
						const end = AppendRecord.fence(terminalFenceToken("end"));
						try {
							await state.stream.append(
								AppendInput.create([end], { fencingToken: state.token }),
							);
						} catch (retryError) {
							const root =
								retryError instanceof S2Error
									? retryError.rootCause()
									: undefined;
							const landed =
								root instanceof FencingTokenMismatchError &&
								root.currentFencingToken === end.body;
							if (!landed) throw retryError;
						}
					}
				} finally {
					await state.stream.close();
				}
			}),

		read: async function* (offset, signal) {
			const position = parseOffset(offset);
			const stream = streamFor(runId, options);
			try {
				if (position === "now") {
					// "now" is the tail when the read starts. A run that has not
					// started yet is read from its start, as memoryStream does.
					const { seqNum: current } = await tailPosition(stream);
					if (current > 0) {
						const start = await joinPoint(stream, current);
						// Already closed at "now": nothing follows.
						if (start === undefined) return;
						yield* tail(stream, start, signal);
						return;
					}
				}
				if (position === "-1" || position === "now") {
					if ((await waitForRun(stream, signal)) === undefined) return;
					yield* tail(stream, 0, signal);
				} else {
					yield* tail(stream, position + 1, signal);
				}
			} finally {
				await stream.close();
			}
		},

		snapshot: async () => {
			const stream = streamFor(runId, options);
			try {
				// The run as it stands now: a retried read must not add chunks
				// appended after this point.
				const { seqNum: until } = await tailPosition(stream);
				const entries: Array<{ offset: S2StreamOffset; chunk: StreamChunk }> =
					[];
				if (until === 0) return entries;
				for await (const { body, nextSeqNum } of readAvailableDataRecords(
					stream,
					0,
					until,
				)) {
					entries.push({
						offset: String(nextSeqNum - 1),
						chunk: JSON.parse(body) as StreamChunk,
					});
				}
				return entries;
			} finally {
				await stream.close();
			}
		},
	};
}

/**
 * Stops a run from any server: the server side of TanStack's `cancelUrl`.
 *
 * Records a cancel request on the run. The producer sees it within about a
 * second and aborts its `abortController` with `RUN_CANCEL_REASON`, and
 * TanStack ends the run with its `RUN_ERROR`. A cancel that arrives before the
 * run starts ends it in advance, so the model never runs.
 *
 * @param runId - The run to stop.
 * @param options - The `s2`, `basin` and `streamPrefix` the run is stored with.
 * @returns `true` if the cancel was recorded while the run was going, `false`
 *   if the run had already ended. A run whose last chunk was already on its
 *   way can still finish.
 *
 * @example
 * ```ts
 * // POST /api/chat/cancel
 * const { runId } = await request.json();
 * await cancelRun(runId);
 * return new Response(null, { status: 204 });
 * ```
 */
export async function cancelRun(
	runId: string,
	options: S2StreamOptions = {},
): Promise<boolean> {
	const stream = streamFor(assertId(runId), options);
	try {
		// Each retry follows a change in the run: it started or it ended.
		for (let attempt = 0; attempt < 8; attempt++) {
			const run = await runState(stream);
			try {
				if (run === null) {
					// Not started: end it before a producer can claim it.
					await appendExactly(
						stream,
						runErrorRecords("Request aborted", "aborted"),
						{ fencingToken: "", matchSeqNum: 0 },
					);
					return true;
				}
				// Its last chunk already ended it: too late, whatever its claim.
				if (isFinalMarker(run.own)) return false;
				const pending = run.last !== undefined && isCancelRequest(run.last);
				if (run.headless) {
					// Its claim is gone, as when retention is shorter than the run, so
					// there is no token to write under. If it still writes (its own
					// last record is not an end), append right after the tail: the
					// request cannot follow an end.
					const writing =
						run.own !== undefined &&
						!isFenceRecord(run.own) &&
						Date.now() - run.lastWriteAt <
							(options.leaseDurationMs ?? DEFAULT_LEASE_MS);
					if (!writing) return false;
					if (pending) return true;
					await stream.append(
						AppendInput.create([controlRecord(CANCEL_HEADER)], {
							matchSeqNum: run.tail,
						}),
					);
					return true;
				}
				if (!run.open || run.token === undefined) return false;
				if (pending) return true;
				// Under the producer's token, so it lands only while the run is open.
				await stream.append(
					AppendInput.create([controlRecord(CANCEL_HEADER)], {
						fencingToken: run.token,
					}),
				);
				return true;
			} catch (error) {
				// The run started or ended meanwhile: look again.
				if (!isFencingOrSeqConflict(error)) throw error;
			}
		}
		throw new Error(
			`Could not cancel run ${JSON.stringify(runId)}: it kept changing`,
		);
	} finally {
		await stream.close();
	}
}
