/**
 * S2 delivery durability for TanStack AI's resumable streams.
 *
 * Pass `s2Stream(request)` wherever TanStack takes a durability adapter:
 * `toServerSentEventsResponse(stream, { durability: { adapter } })` on the
 * `POST` and `resumeServerSentEventsResponse({ adapter })` on the `GET`. Each
 * run is one S2 stream, written by a single fenced producer.
 */
import {
	AppendInput,
	AppendRecord,
	FencingTokenMismatchError,
	MAX_APPEND_BYTES,
	MAX_APPEND_RECORDS,
	type ReadRecord,
	ReadUnwrittenError,
	randomToken,
	S2,
	type S2Compression,
	type S2Endpoints,
	type S2EndpointsInit,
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
import { isMissingStreamError, readAvailableDataRecords } from "../shared.js";

/**
 * A position in a run: the S2 sequence number of a chunk's last record, or
 * TanStack's `-1` (from the start) and `now` (from the tail).
 */
export type S2StreamOffset = string;

/** Names a run without a `Request`, for example in a server function. */
export interface S2StreamInit {
	runId: string;
	/** The offset to resume after. Defaults to `null`, a producer. */
	offset?: string | null;
}

export interface S2StreamOptions {
	/** Existing S2 client. The caller owns its lifecycle. */
	s2?: S2;
	/**
	 * Used when `s2` is not given. Defaults to `process.env.S2_ACCESS_TOKEN`.
	 * One client is kept per token, endpoints and compression for the life of
	 * the process; with a token per tenant, pass `s2` instead.
	 */
	accessToken?: string;
	/** Used when `s2` is not given. Defaults to `S2Environment.parse().endpoints`. */
	endpoints?: S2Endpoints | S2EndpointsInit;
	/** Used when `s2` is not given. */
	compression?: S2Compression;
	/** Basin that holds the runs. Defaults to `process.env.S2_BASIN`. */
	basin?: string;
	/** Prefix for each run's stream name. Defaults to `tanstack-ai/runs/`. */
	streamPrefix?: string;
	/**
	 * Aborted with TanStack's `RUN_CANCEL_REASON` when {@link cancelRun} asks
	 * this run to stop, from any host. Pass the same controller to `chat()` and
	 * to the response helper: the model stops, and TanStack ends the run with
	 * its `RUN_ERROR`. Without it, a cancel does not stop the run.
	 */
	abortController?: AbortController;
	/**
	 * How long a run may go without a new record before readers end it with a
	 * `RUN_ERROR`. A live producer appends a heartbeat every third of this
	 * while the model is quiet, so only a dead producer reaches it. Defaults to
	 * 30000.
	 */
	leaseMs?: number;
	/**
	 * How long a join from the start or the tail waits for the run to appear
	 * before failing. Defaults to 1000.
	 */
	firstChunkDeadlineMs?: number;
}

const DEFAULT_STREAM_PREFIX = "tanstack-ai/runs/";
const DEFAULT_LEASE_MS = 30_000;
const DEFAULT_FIRST_CHUNK_DEADLINE_MS = 1_000;
const WATCH_INTERVAL_MS = 1_000;
const JOIN_POLL_MS = 100;
const STALE_CHECK_MS = 5_000;
const RETRY_BACKOFF_MS = [250, 500, 1_000, 2_000, 5_000] as const;
const HEARTBEAT_HEADER = "s2-heartbeat";
const CANCEL_HEADER = "s2-cancel";

const clients = new Map<string, S2>();

function getEnv(): Record<string, string | undefined> | undefined {
	return typeof process !== "undefined" ? process.env : undefined;
}

/** One client per configuration, reused across requests. */
function clientFor(options: S2StreamOptions): S2 {
	if (options.s2) return options.s2;
	const accessToken = options.accessToken ?? getEnv()?.S2_ACCESS_TOKEN;
	if (!accessToken) throw new Error("S2_ACCESS_TOKEN is not set");
	const endpoints = options.endpoints ?? S2Environment.parse().endpoints;
	const key = JSON.stringify([
		accessToken,
		endpoints ?? null,
		options.compression ?? null,
	]);
	let client = clients.get(key);
	if (!client) {
		client = new S2({
			accessToken,
			endpoints,
			compression: options.compression,
		});
		clients.set(key, client);
	}
	return client;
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

function isCancelRequest(
	record: Pick<ReadRecord<"string">, "headers">,
): boolean {
	return (
		record.headers?.length === 1 && record.headers[0]![0] === CANCEL_HEADER
	);
}

/**
 * What a producer's writes fail with once its readers ended the run, having
 * taken it for dead. TanStack reports an `AbortError` as `Request aborted`.
 */
function takenOver(): Error {
	const error = new Error("The run was ended by its readers");
	error.name = "AbortError";
	return error;
}

function isFencedOut(error: unknown): boolean {
	return (
		error instanceof S2Error &&
		error.rootCause() instanceof FencingTokenMismatchError
	);
}

function isConflict(error: unknown): boolean {
	const root = error instanceof S2Error ? error.rootCause() : error;
	return (
		root instanceof FencingTokenMismatchError ||
		root instanceof SeqNumMismatchError
	);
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

/** Splits records into appends within S2's per-append limits. */
function appendBatches(records: ReadonlyArray<AppendRecord>): AppendRecord[][] {
	const batches: AppendRecord[][] = [];
	let batch: AppendRecord[] = [];
	let bytes = 0;
	for (const record of records) {
		if (
			batch.length > 0 &&
			(batch.length === MAX_APPEND_RECORDS ||
				bytes + record.meteredBytes > MAX_APPEND_BYTES)
		) {
			batches.push(batch);
			batch = [];
			bytes = 0;
		}
		batch.push(record);
		bytes += record.meteredBytes;
	}
	if (batch.length > 0) batches.push(batch);
	return batches;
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
		const batch = await stream.read(
			{
				start: { from: { seqNum: next } },
				stop: { limits: { count: to - next }, waitSecs: 0 },
			},
			{ as: "string" },
		);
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

/**
 * Whether the run's own last record completes a chunk that ends the run for
 * good. A multipart chunk is read back whole to tell.
 */
async function endsRun(
	stream: S2Stream,
	own: ReadRecord<"string"> | undefined,
): Promise<boolean> {
	if (!own || isFenceRecord(own) || !own.body) return false;
	let body = own.body;
	const part = partOf(own);
	if (part !== undefined) {
		if (part !== "last") return false;
		const parts = [own.body];
		for (let at = own; ; ) {
			const previous = await previousOwnRecord(stream, at);
			const kind = previous && partOf(previous);
			if (!previous || (kind !== "more" && kind !== "first")) return false;
			parts.push(previous.body);
			if (kind === "first") break;
			at = previous;
		}
		body = parts.reverse().join("");
	} else if (own.headers?.length) {
		return false;
	}
	try {
		return isFinalTerminal(JSON.parse(body) as StreamChunk);
	} catch {
		return false;
	}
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
	/** The last chunk written ends the run for good: only the close is left. */
	finalWritten: boolean;
}

/**
 * TanStack AI delivery durability on S2. One S2 stream per run.
 *
 * - The run comes from the `X-Run-Id` header or the `?runId` query, which
 *   TanStack's clients send. A `Request` that names neither throws.
 * - Offsets are S2 sequence numbers. `read` ends only at the producer's
 *   `close()`, never at a terminal chunk, as TanStack requires.
 * - The producer claims the run with a fencing token, so a second producer for
 *   the same run fails instead of writing over it.
 * - {@link cancelRun} stops a run from any host, through `abortController`.
 * - A producer that dies without `close()` is ended by its readers after
 *   `leaseMs` without a record.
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
	const leaseMs = assertDuration(
		options.leaseMs ?? DEFAULT_LEASE_MS,
		"leaseMs",
	);
	if (leaseMs === 0) throw new RangeError("leaseMs must be greater than 0");
	// Ticks often enough that a quiet producer writes well within each lease.
	const watchMs = Math.min(WATCH_INTERVAL_MS, leaseMs / 3);
	// How often a quiet reader checks whether the run's producer is gone.
	const checkMs = Math.min(leaseMs, STALE_CHECK_MS);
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

	/** Readers ended the run, taking this producer for dead: stop the model. */
	const fenceOut = (state: Producer) => {
		if (state.fencedOut) return;
		state.fencedOut = true;
		state.stopped = true;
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
			landed.some((record) => isFenceRecord(record) && isTerminalFence(record))
		) {
			fenceOut(state);
			throw takenOver();
		}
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

	/** Appends records in order. Returns the sequence number each landed at. */
	const write = async (
		state: Producer,
		records: ReadonlyArray<AppendRecord>,
	): Promise<number[]> => {
		if (state.resync) await catchUp(state);
		const seqNums: number[] = [];
		for (const batch of appendBatches(records)) {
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
					if (isFencedOut(error)) {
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
		while (!state.stopped) {
			await sleep(watchMs);
			if (state.stopped) return;
			if (Date.now() - state.lastWriteAt < watchMs) continue;
			await serialized(async () => {
				if (state.stopped) return;
				const { tail } = await state.stream.checkTail();
				if (tail.seqNum !== state.nextSeqNum) await catchUp(state);
				// After the final chunk only the close is left; readers rely on
				// nothing but cancel requests following that chunk.
				if (state.finalWritten) return;
				if (Date.now() - state.lastWriteAt >= leaseMs / 3) {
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
			nextSeqNum = await appendExactly(stream, [AppendRecord.fence(token)], {
				fencingToken: "",
				matchSeqNum: 0,
			});
		} catch (error) {
			try {
				if (isConflict(error)) {
					const run = await runState(stream);
					throw new Error(
						run?.open === false
							? `Run ${JSON.stringify(runId)} was cancelled or already ended`
							: `Run ${JSON.stringify(runId)} already has a producer`,
						{ cause: error },
					);
				}
				throw error;
			} finally {
				await stream.close();
			}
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
		const records = (await endsRun(stream, state.own))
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
			if (!isConflict(error)) throw error;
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
	): Promise<"open" | "closed" | "expired" | "missing"> => {
		const state = await runState(stream);
		if (state === null) return "missing";
		const stale = Date.now() - state.lastWriteAt >= leaseMs;
		// Its own records are gone: nothing is left to read or to end.
		if (state.own === undefined) return stale ? "expired" : "open";
		if (!state.open && !state.headless) return "closed";
		if (!stale) return "open";
		await reap(stream, state);
		return "closed";
	};

	/** Waits for a joined run to exist. Returns its tail, or undefined if aborted. */
	const waitForRun = async (
		stream: S2Stream,
		signal?: AbortSignal,
	): Promise<number | undefined> => {
		const deadline = Date.now() + firstChunkDeadlineMs;
		for (;;) {
			if (signal?.aborted) return undefined;
			try {
				const { tail } = await stream.checkTail();
				if (tail.seqNum > 0) return tail.seqNum;
			} catch (error) {
				if (!isMissingStreamError(error)) throw error;
			}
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
		let next = fromSeqNum;
		let failures = 0;
		try {
			// A short-lived read, such as a JSON poll, must still end a dead run.
			const status = await checkRun(stream).catch(() => "open" as const);
			if (status === "expired") throw unknownRun();
			for (;;) {
				if (abort.signal.aborted) return;
				const opened = await stream
					.readSession(
						{ start: { from: { seqNum: next } } },
						{ as: "string", signal: abort.signal },
					)
					.then(
						(session) => ({ session }),
						(error: unknown) => ({ error }),
					);
				let failure: unknown;
				if ("error" in opened) {
					failure = opened.error;
				} else {
					const { session } = opened;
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
								const run = await checkRun(stream).catch(() => "open" as const);
								if (run === "expired" || run === "missing") throw unknownRun();
								observedAt = Date.now();
								continue;
							}
							pending = undefined;
							if (result.done) return;
							const record = result.value;
							failures = 0;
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
					} catch (error) {
						failure = error;
					} finally {
						await reader.cancel().catch(() => {});
						reader.releaseLock();
						await Promise.resolve(session[Symbol.asyncDispose]?.()).catch(
							() => {},
						);
					}
				}
				if (abort.signal.aborted) return;
				// The session reports a missing stream on open or on its first read.
				if (isMissingStreamError(failure)) throw unknownRun();
				const retryable = failure instanceof S2Error && failure.isRetryable();
				if (!retryable) throw failure;
				// A transient S2 failure: reopen after the last record delivered.
				failures += 1;
				await sleep(
					RETRY_BACKOFF_MS[Math.min(failures, RETRY_BACKOFF_MS.length) - 1]!,
					abort.signal,
				);
			}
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
				const records: AppendRecord[] = [];
				const lastRecordIndex: number[] = [];
				for (const chunk of chunks) {
					records.push(...dataRecords(JSON.stringify(chunk)));
					lastRecordIndex.push(records.length - 1);
				}
				const seqNums = await write(state, records);
				const lastChunk = chunks.at(-1);
				if (lastChunk) state.finalWritten = isFinalTerminal(lastChunk);
				return lastRecordIndex.map((index) => String(seqNums[index]));
			}),

		close: () =>
			serialized(async () => {
				// Claims the run if nothing was appended, so readers still see an end.
				const state = await ensureProducer();
				state.stopped = true;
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
					const current = await stream.checkTail().then(
						({ tail }) => tail.seqNum,
						(error: unknown) => {
							if (isMissingStreamError(error)) return 0;
							throw error;
						},
					);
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
				const entries: Array<{ offset: S2StreamOffset; chunk: StreamChunk }> =
					[];
				for await (const { body, nextSeqNum } of readAvailableDataRecords(
					stream,
					0,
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
 * Stops a run from any host: the server side of TanStack's `cancelUrl`. It
 * records a cancel request on the run; the producer sees it within about a
 * second and aborts its `abortController` with `RUN_CANCEL_REASON`, and
 * TanStack ends the run with its `RUN_ERROR`, as its own cancel does. A cancel
 * that arrives before the run starts ends it in advance, so the model never
 * runs. Returns `false` if the run had already ended, or its last chunk had;
 * a run whose last chunk was already on its way can still finish.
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
				if (await endsRun(stream, run.own)) return false;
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
							(options.leaseMs ?? DEFAULT_LEASE_MS);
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
				if (!isConflict(error)) throw error;
			}
		}
		throw new Error(
			`Could not cancel run ${JSON.stringify(runId)}: it kept changing`,
		);
	} finally {
		await stream.close();
	}
}
