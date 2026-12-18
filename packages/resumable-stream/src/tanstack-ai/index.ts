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
	ServerError,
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
	terminalFenceToken,
} from "../protocol.js";
import {
	isMissingStreamError,
	readAvailableDataRecords,
	readLastFence,
} from "../shared.js";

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
	/** Used when `s2` is not given. Defaults to `process.env.S2_ACCESS_TOKEN`. */
	accessToken?: string;
	/** Used when `s2` is not given. Defaults to `S2Environment.parse().endpoints`. */
	endpoints?: S2Endpoints | S2EndpointsInit;
	/** Used when `s2` is not given. */
	compression?: S2Compression;
	/** Basin that holds the runs. Defaults to `process.env.S2_BASIN`. */
	basin?: string;
	/**
	 * Prefix for stream names: runs go under `<prefix>runs/` and threads under
	 * `<prefix>threads/`. Defaults to `tanstack-ai/`.
	 */
	streamPrefix?: string;
	/**
	 * For a producer: also lists the run on its thread, so {@link s2Thread}
	 * subscribers, such as other tabs, follow it live. `messages` are the
	 * request's AG-UI messages (the POST body's `messages`); subscribers get
	 * them as a `MESSAGES_SNAPSHOT` before the run, so they see the prompt too.
	 */
	thread?: { threadId: string; messages?: ReadonlyArray<unknown> };
	/**
	 * Aborted with TanStack's `RUN_CANCEL_REASON` when {@link cancelRun} ends
	 * this run, from any host. Pass the same controller to `chat()` and to the
	 * response helper so the model call stops too.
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

const DEFAULT_STREAM_PREFIX = "tanstack-ai/";
const DEFAULT_LEASE_MS = 30_000;
const DEFAULT_FIRST_CHUNK_DEADLINE_MS = 1_000;
const WATCH_INTERVAL_MS = 1_000;
const JOIN_POLL_MS = 100;
const HEARTBEAT_HEADER = "s2-heartbeat";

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

function streamName(
	kind: "runs" | "threads",
	id: string,
	options: S2StreamOptions,
): string {
	return `${options.streamPrefix ?? DEFAULT_STREAM_PREFIX}${kind}/${id}`;
}

function streamFor(runId: string, options: S2StreamOptions): S2Stream {
	return basinFor(options).stream(streamName("runs", runId, options));
}

function assertId(id: string, name = "runId"): string {
	if (id.length === 0 || /[\r\n]/.test(id)) {
		throw new Error(
			`Invalid ${name} (must be non-empty and contain no CR/LF): ${JSON.stringify(id)}`,
		);
	}
	return id;
}

/** Whether records fit one append, so they land together. */
function fitsOneAppend(records: ReadonlyArray<AppendRecord>): boolean {
	return (
		records.length <= MAX_APPEND_RECORDS &&
		records.reduce((bytes, record) => bytes + record.meteredBytes, 0) <=
			MAX_APPEND_BYTES
	);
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

function isHeartbeat(record: Pick<ReadRecord<"string">, "headers">): boolean {
	return (
		record.headers?.length === 1 && record.headers[0]![0] === HEARTBEAT_HEADER
	);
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

interface Producer {
	stream: S2Stream;
	token: string;
	nextSeqNum: number;
	lastWriteAt: number;
	stopped: boolean;
	fencedOut: boolean;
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
 * - {@link cancelRun} ends a run from any host; `abortController` lets the
 *   producer stop the model when that happens.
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
	const leaseMs = options.leaseMs ?? DEFAULT_LEASE_MS;
	// Ticks often enough that a quiet producer writes well within each lease.
	const watchMs = Math.min(WATCH_INTERVAL_MS, leaseMs / 3);
	const firstChunkDeadlineMs =
		options.firstChunkDeadlineMs ?? DEFAULT_FIRST_CHUNK_DEADLINE_MS;

	let opChain: Promise<unknown> = Promise.resolve();
	const serialized = <R>(fn: () => Promise<R>): Promise<R> => {
		const next = opChain.then(fn, fn);
		opChain = next.catch(() => {});
		return next;
	};

	let producer: Promise<Producer> | undefined;

	const fenceOut = (state: Producer) => {
		if (state.fencedOut) return;
		state.fencedOut = true;
		state.stopped = true;
		options.abortController?.abort(RUN_CANCEL_REASON);
	};

	const write = async (
		state: Producer,
		records: ReadonlyArray<AppendRecord>,
	): Promise<void> => {
		for (const batch of appendBatches(records)) {
			try {
				state.nextSeqNum = await appendExactly(state.stream, batch, {
					fencingToken: state.token,
					matchSeqNum: state.nextSeqNum,
				});
			} catch (error) {
				if (isFencedOut(error)) fenceOut(state);
				throw error;
			}
			state.lastWriteAt = Date.now();
		}
	};

	// While the run is open: notice a cancel from another host, and heartbeat
	// so readers can tell a quiet model from a dead producer.
	const watch = async (state: Producer) => {
		while (!state.stopped) {
			await sleep(watchMs);
			if (state.stopped) return;
			if (Date.now() - state.lastWriteAt < watchMs) continue;
			await serialized(async () => {
				if (state.stopped) return;
				const { tail } = await state.stream.checkTail();
				if (tail.seqNum > state.nextSeqNum) {
					// Someone else wrote: a cancel or a reaper fenced this run out.
					const { fence } = await readLastFence(state.stream);
					if (fence && fence.body !== state.token) fenceOut(state);
					return;
				}
				if (Date.now() - state.lastWriteAt >= leaseMs / 3) {
					await write(state, [
						AppendRecord.string({
							body: "",
							headers: [[HEARTBEAT_HEADER, ""]],
						}),
					]);
				}
			}).catch(() => {});
		}
	};

	/** Lists the run on its thread, in one append so concurrent runs cannot split it. */
	const listOnThread = async (
		thread: NonNullable<S2StreamOptions["thread"]>,
	) => {
		const stream = basinFor(options).stream(
			streamName("threads", assertId(thread.threadId, "threadId"), options),
		);
		const timestamp = Date.now();
		let records = dataRecords(
			JSON.stringify({ runId, timestamp, messages: thread.messages }),
		);
		// A history too large for one append is left out; the run still lists.
		if (!fitsOneAppend(records)) {
			records = dataRecords(JSON.stringify({ runId, timestamp }));
		}
		try {
			await stream.append(AppendInput.create(records));
		} finally {
			await stream.close();
		}
	};

	const claim = async (): Promise<Producer> => {
		const stream = streamFor(runId, options);
		const token = `run-${randomToken(8)}`;
		let nextSeqNum: number;
		try {
			nextSeqNum = await appendExactly(
				stream,
				[AppendRecord.fence(token, Date.now())],
				{ fencingToken: "", matchSeqNum: 0 },
			);
		} catch (error) {
			try {
				if (isConflict(error)) {
					const { fence } = await readLastFence(stream);
					throw new Error(
						fence?.active === false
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
		if (options.thread) {
			try {
				await listOnThread(options.thread);
			} catch (error) {
				// Unlisted, thread subscribers would never see it: end it instead.
				await stream
					.append(
						AppendInput.create(
							[AppendRecord.fence(terminalFenceToken("error"))],
							{ fencingToken: token },
						),
					)
					.catch(() => {});
				await stream.close();
				throw error;
			}
		}
		const state: Producer = {
			stream,
			token,
			nextSeqNum,
			lastWriteAt: Date.now(),
			stopped: false,
			fencedOut: false,
		};
		void watch(state);
		return state;
	};
	const ensureProducer = () => {
		producer ??= claim();
		return producer;
	};

	/** Ends a run whose producer stopped writing for a whole lease. */
	const reap = async (stream: S2Stream, tail: number) => {
		const { fence } = await readLastFence(stream);
		if (!fence?.active) return;
		try {
			await stream.append(
				AppendInput.create(
					runErrorRecords("Run producer stopped responding", "producer_lost"),
					{ fencingToken: fence.body, matchSeqNum: tail },
				),
			);
		} catch (error) {
			// Someone else wrote first: the producer, or another reader.
			if (!isConflict(error)) throw error;
		}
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

	async function* tail(
		stream: S2Stream,
		fromSeqNum: number,
		signal?: AbortSignal,
	): AsyncIterable<{ offset: S2StreamOffset; chunk: StreamChunk }> {
		const abort = new AbortController();
		const forwardAbort = () => abort.abort(signal?.reason);
		signal?.addEventListener("abort", forwardAbort, { once: true });
		if (signal?.aborted) forwardAbort();
		const opened = await stream
			.readSession(
				{ start: { from: { seqNum: fromSeqNum } } },
				{ as: "string", signal: abort.signal },
			)
			.then(
				(session) => ({ session }),
				(error: unknown) => ({ error }),
			);
		if ("error" in opened) {
			signal?.removeEventListener("abort", forwardAbort);
			if (abort.signal.aborted) return;
			if (isMissingStreamError(opened.error)) {
				throw new Error(
					`Unknown or expired S2 stream run: ${JSON.stringify(runId)}`,
				);
			}
			throw opened.error;
		}
		const { session } = opened;
		const reader = session.getReader();
		const assembler = createPartAssembler();
		let observedTail = fromSeqNum;
		let observedAt = Date.now();
		let delivered = false;
		let pending: ReturnType<typeof reader.read> | undefined;
		try {
			const timedOut = Symbol("timeout");
			for (;;) {
				pending ??= reader.read();
				const timer = new AbortController();
				const forwardTimer = () => timer.abort();
				abort.signal.addEventListener("abort", forwardTimer, { once: true });
				let result: Awaited<typeof pending> | typeof timedOut;
				try {
					result = await Promise.race([
						pending,
						sleep(leaseMs - (Date.now() - observedAt), timer.signal).then(
							(): typeof timedOut => timedOut,
						),
					]);
				} catch (error) {
					if (abort.signal.aborted) return;
					// The session reports a missing stream on its first read.
					if (!delivered && isMissingStreamError(error)) {
						throw new Error(
							`Unknown or expired S2 stream run: ${JSON.stringify(runId)}`,
						);
					}
					throw error;
				} finally {
					timer.abort();
					abort.signal.removeEventListener("abort", forwardTimer);
				}
				if (abort.signal.aborted) return;
				if (result === timedOut) {
					// No record for a whole lease. A live producer heartbeats, so
					// unless the tail moved, it is gone: end the run for every reader.
					try {
						const { tail: current } = await stream.checkTail();
						if (current.seqNum === observedTail) {
							await reap(stream, current.seqNum);
						}
						observedTail = current.seqNum;
					} catch {
						// A failed check is retried after the next lease.
					}
					observedAt = Date.now();
					continue;
				}
				pending = undefined;
				if (result.done) return;
				const record = result.value;
				delivered = true;
				observedTail = record.seqNum + 1;
				observedAt = Date.now();
				if (isFenceRecord(record)) {
					assembler.reset();
					if (isTerminalFence(record)) return;
					continue;
				}
				if (isTrimRecord(record) || isHeartbeat(record) || !record.body) {
					continue;
				}
				const body = assembler.push(record);
				if (body === undefined) continue;
				yield {
					offset: String(record.seqNum),
					chunk: JSON.parse(body) as StreamChunk,
				};
			}
		} finally {
			signal?.removeEventListener("abort", forwardAbort);
			abort.abort();
			await reader.cancel().catch(() => {});
			reader.releaseLock();
			await Promise.resolve(session[Symbol.asyncDispose]?.()).catch(() => {});
		}
	}

	return {
		resumeFrom: () => resumeOffset,

		append: (chunks) =>
			serialized(async () => {
				const state = await ensureProducer();
				const records: AppendRecord[] = [];
				const lastRecordIndex: number[] = [];
				for (const chunk of chunks) {
					records.push(...dataRecords(JSON.stringify(chunk)));
					lastRecordIndex.push(records.length - 1);
				}
				const firstSeqNum = state.nextSeqNum;
				await write(state, records);
				return lastRecordIndex.map((index) => String(firstSeqNum + index));
			}),

		close: () =>
			serialized(async () => {
				// Claims the run if nothing was appended, so readers still see an end.
				const state = await ensureProducer();
				state.stopped = true;
				try {
					if (!state.fencedOut) {
						await write(state, [AppendRecord.fence(terminalFenceToken("end"))]);
					}
				} catch (error) {
					// A cancel or a reaper already ended the run.
					const { fence } = await readLastFence(state.stream);
					if (fence?.active !== false) throw error;
				} finally {
					await state.stream.close();
				}
			}),

		read: async function* (offset, signal) {
			const position = parseOffset(offset);
			const stream = streamFor(runId, options);
			try {
				if (position === "-1" || position === "now") {
					const current = await waitForRun(stream, signal);
					if (current === undefined) return;
					if (position === "now") {
						const { fence, nextSeqNum } = await readLastFence(stream);
						if (fence && !fence.active && fence.seqNum === nextSeqNum - 1) {
							return;
						}
					}
					yield* tail(stream, position === "-1" ? 0 : current, signal);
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
 * Ends a run from any host: appends a terminal `RUN_ERROR` and fences out its
 * producer, whose `abortController` then aborts with `RUN_CANCEL_REASON`.
 * Call it from the route behind TanStack's `cancelUrl`. A cancel that arrives
 * before the run starts ends it in advance, so the model never runs. Returns
 * `false` if the run already ended.
 */
export async function cancelRun(
	runId: string,
	options: S2StreamOptions = {},
): Promise<boolean> {
	const stream = streamFor(assertId(runId), options);
	try {
		const records = runErrorRecords("Request aborted", "aborted");
		const endToken = records.at(-1)!.body;
		const { fence } = await readLastFence(stream);
		if (fence && !fence.active) return false;
		try {
			await stream.append(
				AppendInput.create(
					records,
					fence
						? { fencingToken: fence.body }
						: // Not started yet: end it before its producer can claim it.
							{ fencingToken: "", matchSeqNum: 0 },
				),
			);
			return true;
		} catch (error) {
			const root = error instanceof S2Error ? error.rootCause() : undefined;
			// A retry after this cancel landed fails on the token it set.
			if (
				root instanceof FencingTokenMismatchError &&
				root.currentFencingToken === endToken
			) {
				return true;
			}
			if (!isConflict(error)) throw error;
			// The producer claimed it, or it ended, in the meantime.
			const { fence: current } = await readLastFence(stream);
			if (fence === null && current?.active) return cancelRun(runId, options);
			return false;
		}
	} finally {
		await stream.close();
	}
}

/** Names a thread without a `Request`. */
export interface S2ThreadInit {
	threadId: string;
	/** The offset to resume after. Defaults to the run in progress. */
	offset?: string | null;
}

interface ThreadPointer {
	runId: string;
	/** When the run was listed. */
	timestamp?: number;
	messages?: ReadonlyArray<unknown>;
}

type ThreadPosition =
	| { kind: "start" }
	| { kind: "now" }
	| { kind: "at"; pointer: number; run: number };

function parseThreadOffset(offset: string): ThreadPosition {
	if (offset === "-1") return { kind: "start" };
	if (offset === "now") return { kind: "now" };
	const match = /^(\d+)\.(\d+)$/.exec(offset);
	const pointer = Number(match?.[1]);
	const run = Number(match?.[2]);
	if (!Number.isSafeInteger(pointer) || !Number.isSafeInteger(run)) {
		throw new Error(`Invalid S2 thread offset: ${JSON.stringify(offset)}`);
	}
	return { kind: "at", pointer, run };
}

function snapshotChunk(pointer: ThreadPointer): StreamChunk {
	return {
		type: "MESSAGES_SNAPSHOT",
		messages: pointer.messages,
		timestamp: pointer.timestamp,
	} as StreamChunk;
}

/**
 * A read-only view of a whole thread, for TanStack's live subscribe mode:
 * every run that {@link s2Stream} listed on it with `thread`, in the order
 * they started, as they happen. Serve it on a `GET` with
 * `resumeServerSentEventsResponse({ adapter: s2Thread(request) })`, and
 * follow it with `threadConnection` from `./tanstack-ai/client`.
 *
 * - The thread comes from the `?threadId` query.
 * - A run starts with a `MESSAGES_SNAPSHOT` of its request's messages, when
 *   the producer passed them, then the run's own chunks.
 * - Offsets are `<thread position>.<run offset>`. Without one, reading starts
 *   at the run in progress, or at the next run. `-1` replays the whole thread.
 * - Runs arrive one after another; a run that starts while another is in
 *   progress follows once that one ends.
 */
export function s2Thread(
	source: Request | S2ThreadInit,
	options: S2StreamOptions = {},
): StreamDurability<S2StreamOffset> {
	const resumeOffset =
		source instanceof Request
			? readResumeOffset(source)
			: (source.offset ?? null);
	const offset = resumeOffset ?? "now";
	parseThreadOffset(offset);
	let requestedThreadId: string | null;
	if (source instanceof Request) {
		try {
			requestedThreadId = new URL(source.url).searchParams.get("threadId");
		} catch {
			requestedThreadId = null;
		}
	} else {
		requestedThreadId = source.threadId;
	}
	if (!requestedThreadId) {
		throw new Error(
			"a threadId is required: send it as a ?threadId query param",
		);
	}
	const threadId = assertId(requestedThreadId, "threadId");
	const name = streamName("threads", threadId, options);

	/** Where reading starts without an offset: the run in progress, or the next. */
	const startOfActiveRun = async (thread: S2Stream): Promise<number> => {
		const batch = await thread
			.read(
				{
					start: { from: { tailOffset: 1 } },
					stop: { limits: { count: 1 }, waitSecs: 0 },
				},
				{ as: "string" },
			)
			.catch((error: unknown) => {
				if (
					isMissingStreamError(error) ||
					error instanceof ReadUnwrittenError
				) {
					return null;
				}
				throw error;
			});
		const last = batch?.records.at(-1);
		if (!last) return 0;
		const { runId } = JSON.parse(last.body) as ThreadPointer;
		const run = streamFor(runId, options);
		try {
			const { fence } = await readLastFence(run);
			return fence?.active ? last.seqNum : last.seqNum + 1;
		} finally {
			await run.close();
		}
	};

	/** Tails the thread's pointers, creating the stream so a new thread can be followed. */
	async function* pointers(
		thread: S2Stream,
		fromSeqNum: number,
		signal?: AbortSignal,
	): AsyncIterable<{ position: number; pointer: ThreadPointer }> {
		for (;;) {
			if (signal?.aborted) return;
			const opened = await thread
				.readSession(
					{ start: { from: { seqNum: fromSeqNum } } },
					{ as: "string", signal },
				)
				.then(
					(session) => ({ session }),
					(error: unknown) => ({ error }),
				);
			let missing = "error" in opened;
			if (!missing && "session" in opened) {
				const reader = opened.session.getReader();
				try {
					for (;;) {
						const { done, value } = await reader.read();
						if (done) return;
						if (isFenceRecord(value) || isTrimRecord(value) || !value.body) {
							continue;
						}
						yield {
							position: value.seqNum,
							pointer: JSON.parse(value.body) as ThreadPointer,
						};
					}
				} catch (error) {
					if (signal?.aborted) return;
					if (!isMissingStreamError(error)) throw error;
					missing = true;
				} finally {
					await reader.cancel().catch(() => {});
					reader.releaseLock();
				}
			} else if ("error" in opened) {
				if (signal?.aborted) return;
				if (!isMissingStreamError(opened.error)) throw opened.error;
			}
			if (missing) {
				await basinFor(options)
					.streams.create({ stream: name })
					.catch((error: unknown) => {
						const exists =
							error instanceof ServerError &&
							error.hasErrorCode("resource_already_exists");
						if (!exists) throw error;
					});
			}
		}
	}

	async function* runEntries(
		position: number,
		pointer: ThreadPointer,
		runOffset: string | undefined,
		signal?: AbortSignal,
	): AsyncIterable<{ offset: S2StreamOffset; chunk: StreamChunk }> {
		if (runOffset === undefined && pointer.messages) {
			yield { offset: `${position}.0`, chunk: snapshotChunk(pointer) };
		}
		const run = streamFor(pointer.runId, options);
		try {
			// A run that expired since it was listed is skipped.
			const { fence } = await readLastFence(run);
			if (!fence) return;
		} finally {
			await run.close();
		}
		for await (const entry of s2Stream({ runId: pointer.runId }, options).read(
			runOffset ?? "-1",
			signal,
		)) {
			yield { offset: `${position}.${entry.offset}`, chunk: entry.chunk };
		}
	}

	return {
		resumeFrom: () => offset,

		append: () =>
			Promise.reject(
				new Error("s2Thread is read-only; record runs with s2Stream"),
			),

		close: () => Promise.resolve(),

		read: async function* (from, signal) {
			const position = parseThreadOffset(from);
			const thread = basinFor(options).stream(name);
			try {
				const startAt =
					position.kind === "start"
						? 0
						: position.kind === "now"
							? await startOfActiveRun(thread)
							: position.pointer;
				const seen = new Set<string>();
				for await (const { position: at, pointer } of pointers(
					thread,
					startAt,
					signal,
				)) {
					// A listing retried after a lost reply appears twice.
					if (seen.has(pointer.runId)) continue;
					seen.add(pointer.runId);
					const runOffset =
						position.kind === "at" && at === position.pointer
							? String(position.run)
							: undefined;
					yield* runEntries(at, pointer, runOffset, signal);
					if (signal?.aborted) return;
				}
			} finally {
				await thread.close();
			}
		},

		snapshot: async () => {
			const thread = basinFor(options).stream(name);
			const entries: Array<{ offset: S2StreamOffset; chunk: StreamChunk }> = [];
			try {
				const seen = new Set<string>();
				for await (const { body, nextSeqNum } of readAvailableDataRecords(
					thread,
					0,
				)) {
					const pointer = JSON.parse(body) as ThreadPointer;
					if (seen.has(pointer.runId)) continue;
					seen.add(pointer.runId);
					const position = nextSeqNum - 1;
					if (pointer.messages) {
						entries.push({
							offset: `${position}.0`,
							chunk: snapshotChunk(pointer),
						});
					}
					for (const entry of await s2Stream(
						{ runId: pointer.runId },
						options,
					).snapshot()) {
						entries.push({
							offset: `${position}.${entry.offset}`,
							chunk: entry.chunk,
						});
					}
				}
				return entries;
			} finally {
				await thread.close();
			}
		},
	};
}
