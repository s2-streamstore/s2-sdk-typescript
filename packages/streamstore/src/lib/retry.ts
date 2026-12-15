import createDebug from "debug";
import type { RetryConfig } from "../common.js";
import {
	AbortedError,
	abortedError,
	abortedFromReason,
	appendSessionClosedError,
	attachErrorContext,
	ClientClosedError,
	ConnectError,
	ConnectionLostError,
	isReconnectAdvised,
	isServerDraining,
	isUnprocessedHttp2StreamError,
	type OpScope,
	ProtocolError,
	requestTimeoutError,
	retryAfterMillis,
	S2Error,
	ServerError,
	s2Error,
	TimeoutError,
	takeStalledHttpError,
	transportError,
	ValidationError,
	withPriorUncertainty,
} from "../error.js";
import type * as API from "../generated/index.js";
import { validateAppendAck } from "../internal/ack.js";
import { fromAPIStreamPosition } from "../internal/mappers.js";
import { integer, responseInteger } from "../internal/numbers.js";
import { scheduleTimeout } from "../internal/timer.js";
import * as Types from "../types.js";
import { isCommandRecord, meteredBytes } from "../utils.js";
import type { ApiClient } from "./client.js";
import { CLIENT_CLOSE_ABORT } from "./lifecycle.js";
import { FifoQueue } from "./queue.js";
import type { AppendResult, CloseResult } from "./result.js";
import { err, errClose, ok, okClose } from "./result.js";
import {
	type CaughtUpBoundary,
	CaughtUpTracker,
} from "./stream/caught-up-tracker.js";
import type { OpenSessions } from "./stream/open-sessions.js";
import type {
	AcksStream,
	AppendRecord,
	AppendSessionOptions,
	AppendSession as AppendSessionType,
	ReadArgs,
	ReadBatch,
	ReadBatchSession as ReadBatchSessionType,
	ReadRecord,
	ReadSession as ReadSessionType,
	TransportAppendSession,
	TransportReadEvent,
	TransportReadSession,
} from "./stream/types.js";
import { BatchSubmitTicket } from "./stream/types.js";
import { WriteSnapshots } from "./write-snapshots.js";

function copyAck({ start, end, tail }: Types.AppendAck): Types.AppendAck {
	return { start: { ...start }, end: { ...end }, tail: { ...tail } };
}

const debugWith = createDebug("s2:retry:with");

const debugSession = createDebug("s2:retry:session");

/** Type guard for errors with a code property (e.g., Node.js errors). */
function hasErrorCode(err: unknown, code: string): boolean {
	return (
		typeof err === "object" &&
		err !== null &&
		"code" in err &&
		err.code === code
	);
}

/** Type for ReadableStream with optional async iterator support. */
type ReadableStreamWithAsyncIterator<T> = ReadableStream<T> & {
	[Symbol.asyncIterator]?: () => AsyncIterableIterator<T>;
};

/**
 * Convert internal ReadRecord to SDK ReadRecord.
 * Headers are always an array of tuples from both S2S and fetch transports.
 */
function toSDKReadRecord<Format extends "string" | "bytes">(
	record: ReadRecord<Format>,
	format: Format,
): Types.ReadRecord<Format> {
	return {
		seqNum: record.seq_num,
		timestamp: record.timestamp,
		body: (record.body ??
			(format === "string"
				? ""
				: new Uint8Array())) as Types.ReadRecord<Format>["body"],
		headers: (record.headers ?? []) as Types.ReadRecord<Format>["headers"],
	} as Types.ReadRecord<Format>;
}

/**
 * Default retry configuration.
 */
export const DEFAULT_RETRY_CONFIG: Required<RetryConfig> = {
	maxAttempts: 3,
	minBaseDelayMillis: 100,
	maxBaseDelayMillis: 1000,
	appendRetryPolicy: "all",
	requestTimeoutMillis: 5000, // 5 seconds
	connectionTimeoutMillis: 3000, // 3 seconds
};

export function isRetryable(error: S2Error): boolean {
	return error.isRetryable();
}

/**
 * Calculates the delay before the next retry attempt using exponential backoff
 * with additive jitter.
 *
 * Formula:
 *   baseDelay = min(minBaseDelayMillis * 2^attempt, maxBaseDelayMillis)
 *   jitter = random(0, baseDelay)
 *   delay = baseDelay + jitter
 *
 * @param attempt - Zero-based retry attempt number (0 = first retry)
 * @param minBaseDelayMillis - Minimum delay for exponential backoff
 * @param maxBaseDelayMillis - Maximum base delay (actual delay can be up to 2x with jitter)
 */
export function calculateDelay(
	attempt: number,
	minBaseDelayMillis: number,
	maxBaseDelayMillis: number,
): number {
	// Calculate exponential backoff: minDelay * 2^attempt, capped at maxDelay
	const baseDelay = Math.min(
		minBaseDelayMillis * Math.pow(2, attempt),
		maxBaseDelayMillis,
	);

	// Add jitter: random value in [0, baseDelay)
	const jitter = Math.random() * baseDelay;

	// Total delay is base + jitter
	return Math.floor(baseDelay + jitter);
}

/**
 * Sleeps for the specified duration, or until `signal` aborts.
 */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve) => {
		if (signal?.aborted) {
			resolve();
			return;
		}
		const wake = () => {
			cancelTimer();
			signal?.removeEventListener("abort", wake);
			resolve();
		};
		const cancelTimer = scheduleTimeout(wake, ms);
		signal?.addEventListener("abort", wake);
	});
}

type AttemptTimeout = {
	signal: AbortSignal;
	abortPromise: Promise<never>;
	didTimeout: () => boolean;
	abort: () => void;
	error: TimeoutError;
	cleanup: () => void;
};

/**
 * Create a per-attempt AbortSignal that aborts when either `timeoutMillis`
 * elapses or `callerSignal` aborts. Uses a dedicated AbortController rather
 * than `AbortSignal.any` so it works on all Node >= 20 runtimes and removes
 * its listener from `callerSignal` deterministically in `cleanup()`.
 */
function abortFromSignal(signal: AbortSignal | undefined): AbortedError {
	if (signal?.reason === CLIENT_CLOSE_ABORT) {
		return abortedError("Client closed");
	}
	return abortedError("Request cancelled", signal?.reason);
}

function isOutOfBandError(error: S2Error): boolean {
	return (
		error instanceof ValidationError ||
		error instanceof ClientClosedError ||
		error instanceof AbortedError
	);
}

export function createAttemptTimeout(
	timeoutMillis: number,
	callerSignal?: AbortSignal,
): AttemptTimeout {
	const controller = new AbortController();
	const error = requestTimeoutError(timeoutMillis);
	let timedOut = false;
	let cancelTimer: (() => void) | undefined;
	let settled = false;

	let rejectAttempt!: (err: S2Error) => void;
	const abortPromise = new Promise<never>((_, reject) => {
		rejectAttempt = reject;
	});
	// Prevent unhandled rejections if the signal settles after the race finishes.
	abortPromise.catch(() => {});

	const onCallerAbort = () => {
		cancelTimer?.();
		if (!controller.signal.aborted) {
			controller.abort(callerSignal?.reason);
		}
		rejectAttempt(abortFromSignal(callerSignal));
	};

	if (callerSignal) {
		if (callerSignal.aborted) {
			onCallerAbort();
		} else {
			callerSignal.addEventListener("abort", onCallerAbort, { once: true });
		}
	}

	if (Number.isFinite(timeoutMillis) && !controller.signal.aborted) {
		cancelTimer = scheduleTimeout(
			() => {
				if (settled || callerSignal?.aborted) return;
				timedOut = true;
				controller.abort(error);
				rejectAttempt(error);
			},
			Math.max(0, timeoutMillis),
		);
	}

	return {
		signal: controller.signal,
		abortPromise,
		didTimeout: () => timedOut,
		abort: () => controller.abort(),
		error,
		cleanup: () => {
			settled = true;
			cancelTimer?.();
			callerSignal?.removeEventListener("abort", onCallerAbort);
		},
	};
}

/**
 * Executes an async function with automatic retry logic for transient failures.
 *
 * Each attempt is bounded by `requestTimeoutMillis` (plus any
 * `extraTimeoutMillis`, e.g. for long-poll reads) combined with `signal`.
 *
 * @param retryConfig Retry configuration (max attempts, backoff duration, request timeout)
 * @param fn The async function to execute; receives the per-attempt abort signal
 * @param request The client and caller that can cancel the attempt or backoff
 * @param isPolicyCompliant Additional per-error retry gate (append retry policy)
 * @param trackAppendUncertainty When set, remember that a retried attempt may
 *   have taken effect so a later definite error is not reported as side-effect free
 * @param extraTimeoutMillis Additional milliseconds added to `requestTimeoutMillis` for each attempt
 * @returns The result of the function
 * @throws The last error if all retry attempts are exhausted
 */
export async function withRetries<T>(
	retryConfig: RetryConfig | undefined,
	fn: (signal: AbortSignal, headers: { "s2-attempt": string }) => Promise<T>,
	request?: { client?: ApiClient; signal?: AbortSignal; op?: OpScope },
	isPolicyCompliant: (config: RetryConfig, error: S2Error) => boolean = () =>
		true,
	trackAppendUncertainty: boolean = false,
	extraTimeoutMillis: number = 0,
): Promise<T> {
	const { client, signal, op } = request ?? {};
	const run = (activeSignal?: AbortSignal) =>
		runAttempts(
			retryConfig,
			fn,
			activeSignal,
			op,
			isPolicyCompliant,
			trackAppendUncertainty,
			extraTimeoutMillis,
		);
	try {
		return client?.lifecycle
			? await client.lifecycle.run(run, signal)
			: await run(signal);
	} catch (error) {
		if (error instanceof S2Error) {
			throw attachErrorContext(error, op, 1);
		}
		throw error;
	}
}

async function runAttempts<T>(
	retryConfig: RetryConfig | undefined,
	fn: (signal: AbortSignal, headers: { "s2-attempt": string }) => Promise<T>,
	signal: AbortSignal | undefined,
	op: OpScope | undefined,
	isPolicyCompliant: (config: RetryConfig, error: S2Error) => boolean,
	trackAppendUncertainty: boolean,
	extraTimeoutMillis: number,
): Promise<T> {
	const config = {
		...DEFAULT_RETRY_CONFIG,
		...retryConfig,
	};

	// Enforce minimum of 1 attempt (1 = no retries)
	if (config.maxAttempts < 1) config.maxAttempts = 1;

	const baseTimeoutMillis =
		typeof config.requestTimeoutMillis === "number" &&
		!Number.isNaN(config.requestTimeoutMillis)
			? Math.max(0, config.requestTimeoutMillis)
			: DEFAULT_RETRY_CONFIG.requestTimeoutMillis;
	const validExtraTimeoutMillis =
		typeof extraTimeoutMillis === "number" &&
		Number.isFinite(extraTimeoutMillis) &&
		extraTimeoutMillis > 0
			? extraTimeoutMillis
			: 0;
	const timeoutMillis = baseTimeoutMillis + validExtraTimeoutMillis;

	let lastError: S2Error | undefined = undefined;
	let lastAttemptNo = 1;
	let priorUncertainty = false;

	const fail = (error: S2Error, attempts: number): never => {
		const effectiveAttempts = isOutOfBandError(error) ? 1 : attempts;
		const wrapped = withPriorUncertainty(error, priorUncertainty);
		throw attachErrorContext(wrapped, op, effectiveAttempts);
	};

	// attemptNo is 1-based: 1..maxAttempts
	for (let attemptNo = 1; attemptNo <= config.maxAttempts; attemptNo++) {
		if (signal?.aborted) {
			fail(abortFromSignal(signal), 1);
		}

		const attempt = createAttemptTimeout(timeoutMillis, signal);
		let outcome:
			| { ok: true; value: T }
			| { ok: false; error: unknown; timedOut: boolean };
		try {
			const fnPromise = fn(attempt.signal, { "s2-attempt": String(attemptNo) });
			// Avoid unhandled rejections if timeout/abort wins the race before fn settles.
			fnPromise.catch(() => {});
			const value = await Promise.race([fnPromise, attempt.abortPromise]);
			outcome = { ok: true, value };
		} catch (error) {
			outcome = { ok: false, error, timedOut: attempt.didTimeout() };
		} finally {
			attempt.cleanup();
		}

		if (signal?.aborted) {
			fail(abortFromSignal(signal), 1);
		}
		if (outcome.ok) {
			if (attemptNo > 1) {
				debugWith("succeeded after %d retries", attemptNo - 1);
			}
			return outcome.value;
		}

		const error =
			outcome.timedOut && !(outcome.error instanceof ServerError)
				? (takeStalledHttpError(attempt.error) ?? attempt.error)
				: s2Error(outcome.error);

		lastError = error;
		lastAttemptNo = attemptNo;

		// Don't retry if this is the last attempt
		if (attemptNo === config.maxAttempts) {
			debugWith("max attempts exhausted, throwing error");
			break;
		}

		// Check if error is retryable
		if (!isPolicyCompliant(config, lastError) || !isRetryable(lastError)) {
			debugWith("error not retryable, throwing immediately");
			fail(error, attemptNo);
		}

		if (trackAppendUncertainty && !error.hasNoSideEffects()) {
			priorUncertainty = true;
		}

		// Calculate delay and wait before retrying. A server retry-after-ms
		// hint raises it, and is not capped by maxBaseDelayMillis.
		const delay = Math.max(
			calculateDelay(
				attemptNo - 1,
				config.minBaseDelayMillis,
				config.maxBaseDelayMillis,
			),
			retryAfterMillis(error) ?? 0,
		);
		debugWith(
			"retryable error, backing off for %dms, error=%s",
			delay,
			error.name,
		);
		await sleep(delay, signal);
		if (signal?.aborted) {
			fail(abortFromSignal(signal), 1);
		}
	}

	if (lastError !== undefined) {
		fail(lastError, lastAttemptNo);
	}
	throw lastError;
}

/** What ends a session early: its caller's signal, or its transport closing. */
type SessionOptions = {
	signal?: AbortSignal;
	sessions?: OpenSessions;
	op?: OpScope;
};

/**
 * Calls `onAbort` when `options.signal` aborts (or when the client closes), or
 * throws {@link abortedError} if the signal has already aborted, and `onClose`
 * when `options.sessions` close. Returns a function that detaches both.
 */
function attachSession(
	options: SessionOptions | undefined,
	onAbort: (error: AbortedError) => void,
	onClose: () => unknown = () => onAbort(abortedError("Client closed")),
): () => void {
	const signal = options?.signal;
	const op = options?.op;
	if (signal?.aborted) {
		throw attachErrorContext(abortFromSignal(signal), op, 1);
	}
	const onSignalAbort = () => onAbort(abortFromSignal(signal));
	const onLifecycleAbort = () => onAbort(abortedError("Client closed"));
	let unregister: (() => void) | undefined;
	try {
		unregister = options?.sessions?.register(onClose, onLifecycleAbort);
	} catch (error) {
		if (error instanceof S2Error) {
			throw attachErrorContext(error, op, 1);
		}
		throw error;
	}
	signal?.addEventListener("abort", onSignalAbort);
	return () => {
		signal?.removeEventListener("abort", onSignalAbort);
		unregister?.();
	};
}

/** Opens a transport read session. `signal` aborts when the session ends early. */
type ReadSessionGenerator<Format extends "string" | "bytes"> = (
	args: ReadArgs<Format>,
	signal: AbortSignal,
	attempt: number,
) => Promise<TransportReadSession<Format>>;

type BufferedBatch<Format extends "string" | "bytes"> = {
	records: ReadRecord<Format>[];
	next: number;
	tail?: API.StreamPosition;
	tailApplied: boolean;
	boundary?: CaughtUpBoundary;
};

type BatchDeliveryCallbacks<Format extends "string" | "bytes"> = {
	applyTail: (tail: API.StreamPosition | null | undefined) => void;
	advanceRecord: (record: ReadRecord<Format>) => void;
	isFiltered: (record: ReadRecord<Format>) => boolean;
	format: Format;
};

type BatchDeliveryAdapter<Item, Format extends "string" | "bytes"> = {
	load(
		records: ReadRecord<Format>[],
		tail: API.StreamPosition | undefined,
		boundary: CaughtUpBoundary | undefined,
	): void;
	deliverNext(callbacks: BatchDeliveryCallbacks<Format>): Item | undefined;
	hasPending(): boolean;
	clear(): void;
};

function createRecordDeliveryAdapter<
	Format extends "string" | "bytes",
>(): BatchDeliveryAdapter<Types.ReadRecord<Format>, Format> {
	let buffered: BufferedBatch<Format> | undefined;

	return {
		load(records, tail, boundary) {
			buffered = {
				records,
				next: 0,
				...(tail ? { tail } : {}),
				tailApplied: false,
				boundary,
			};
		},
		deliverNext({ applyTail, advanceRecord, isFiltered, format }) {
			const batch = buffered;
			if (!batch) {
				return undefined;
			}

			if (!batch.tailApplied) {
				batch.tailApplied = true;
				applyTail(batch.tail);
			}

			while (batch.next < batch.records.length) {
				const record = batch.records[batch.next++]!;
				advanceRecord(record);
				if (isFiltered(record)) {
					continue;
				}

				let hasMoreVisible = false;
				for (let i = batch.next; i < batch.records.length; i++) {
					if (!isFiltered(batch.records[i]!)) {
						hasMoreVisible = true;
						break;
					}
				}
				if (!hasMoreVisible) {
					while (batch.next < batch.records.length) {
						advanceRecord(batch.records[batch.next++]!);
					}
					buffered = undefined;
					batch.boundary?.markDelivered();
				}

				return toSDKReadRecord(record, format);
			}

			buffered = undefined;
			batch.boundary?.markDelivered();
			return undefined;
		},
		hasPending() {
			return buffered !== undefined;
		},
		clear() {
			buffered = undefined;
		},
	};
}

function createBatchDeliveryAdapter<
	Format extends "string" | "bytes",
>(): BatchDeliveryAdapter<Types.ReadBatch<Format>, Format> {
	let pending:
		| {
				records: ReadRecord<Format>[];
				tail?: API.StreamPosition;
				boundary?: CaughtUpBoundary;
		  }
		| undefined;

	return {
		load(records, tail, boundary) {
			pending = {
				records,
				...(tail ? { tail } : {}),
				boundary,
			};
		},
		deliverNext({ applyTail, advanceRecord, isFiltered, format }) {
			const batch = pending;
			if (!batch) {
				return undefined;
			}
			pending = undefined;

			applyTail(batch.tail);
			const visibleRecords: Types.ReadRecord<Format>[] = [];
			for (const record of batch.records) {
				advanceRecord(record);
				if (!isFiltered(record)) {
					visibleRecords.push(toSDKReadRecord(record, format));
				}
			}
			batch.boundary?.markDelivered();

			if (visibleRecords.length === 0) {
				return undefined;
			}

			return {
				records: visibleRecords,
				...(batch.tail ? { tail: fromAPIStreamPosition(batch.tail) } : {}),
			};
		},
		hasPending() {
			return pending !== undefined;
		},
		clear() {
			pending = undefined;
		},
	};
}

/** Check a whole message before updating any visible state (R6). */
function validateReadBatch(
	records: ReadRecord<"string" | "bytes">[],
	tail: API.StreamPosition | undefined,
	nextSeqNum: number | undefined,
	timestamp: number | undefined,
	lastTail: API.StreamPosition | undefined,
) {
	if (!Array.isArray(records) || (!records.length && !tail)) {
		throw new ProtocolError("Expected read records or a heartbeat with a tail");
	}
	for (const record of records) {
		responseInteger("seq_num", record?.seq_num, Number.MAX_SAFE_INTEGER - 1);
		responseInteger("timestamp", record.timestamp);
		if (nextSeqNum !== undefined && record.seq_num < nextSeqNum)
			throw new ProtocolError(
				"Read sequence number precedes the next expected record",
			);
		if (timestamp !== undefined && record.timestamp < timestamp)
			throw new ProtocolError("Read timestamps decreased");
		nextSeqNum = record.seq_num + 1;
		timestamp = record.timestamp;
	}
	if (tail === undefined) return;
	fromAPIStreamPosition(tail);
	if (
		tail.seq_num < Math.max(nextSeqNum ?? 0, lastTail?.seq_num ?? 0) ||
		tail.timestamp < Math.max(timestamp ?? 0, lastTail?.timestamp ?? 0)
	)
		throw new ProtocolError(
			"Read tail precedes the cursor or the previous tail",
		);
}

abstract class BaseRetryReadSession<
	Item,
	Format extends "string" | "bytes",
> extends ReadableStream<Item> {
	private readonly tracker = new CaughtUpTracker();
	private readonly stop = new AbortController();
	private readonly retry: Required<RetryConfig>;
	private readonly op: OpScope;
	private readonly controller: ReadableStreamDefaultController<Item>;
	private readonly release: () => void;
	private readonly callbacks: BatchDeliveryCallbacks<Format>;
	private reader?: ReadableStreamDefaultReader<TransportReadEvent<Format>>;
	private position?: API.StreamPosition;
	private tail?: API.StreamPosition;
	private failure?: S2Error;
	private retries = 0;
	private madeProgress = false;
	private fetchedRecords = false;
	private reducedWait = false;
	private idleSince?: number;
	private count?: number;
	private bytes?: number;
	private catchingUp = false;
	private pulling = false;

	protected constructor(
		private readonly generator: ReadSessionGenerator<Format>,
		private readonly args: ReadArgs<Format>,
		config: RetryConfig | undefined,
		options: SessionOptions | undefined,
		private readonly delivery: BatchDeliveryAdapter<Item, Format>,
		operation: "readSession" | "readBatchSession",
	) {
		let controller!: ReadableStreamDefaultController<Item>;
		super(
			{
				start: (c) => {
					controller = c;
				},
				pull: () => this.pullNext((item) => controller.enqueue(item), false),
				cancel: () => this.finish(undefined, true),
			},
			{ highWaterMark: 0 },
		);
		this.controller = controller;
		this.retry = { ...DEFAULT_RETRY_CONFIG, ...config };
		this.op = options?.op ?? { operation, readOnly: true };
		this.count = args.count;
		this.bytes = args.bytes;
		this.callbacks = {
			format: (args.as ?? "string") as Format,
			isFiltered: (record) =>
				Boolean(args.ignore_command_records && isCommandRecord(record)),
			applyTail: (tail) => {
				if (tail) this.tail = tail;
			},
			advanceRecord: (record) => {
				this.position = {
					seq_num: record.seq_num + 1,
					timestamp: record.timestamp,
				};
			},
		};
		this.release = attachSession({ ...options, op: this.op }, (error) =>
			this.finish(error),
		);
	}

	private endAttempt() {
		const reader = this.reader;
		this.reader = undefined;
		if (reader) void reader.cancel().catch(() => {});
	}

	private finish(error?: S2Error, cancelled = false) {
		if (!this.isOpen()) return;
		if (error)
			this.failure = attachErrorContext(
				error,
				this.op,
				isOutOfBandError(error) ? 1 : this.retries + 1,
			);
		this.stop.abort(this.failure);
		this.release();
		this.endAttempt();
		this.delivery.clear();
		this.tracker.end(this.failure);
		if (this.failure) this.controller.error(this.failure);
		else if (!cancelled) this.controller.close();
	}

	private remainingWait() {
		const elapsed =
			this.idleSince === undefined
				? 0
				: (performance.now() - this.idleSince) / 1000;
		return Math.ceil(Math.max(0, (this.args.wait ?? 0) - elapsed));
	}

	private requestArgs() {
		const args = { ...this.args };
		const next = this.nextSeqNum();
		if (next !== undefined) {
			args.seq_num = next;
			delete args.timestamp;
			delete args.tail_offset;
			delete args.clamp;
		}
		if (this.count !== undefined) args.count = this.count;
		if (this.bytes !== undefined) args.bytes = this.bytes;
		if (this.args.wait !== undefined) {
			args.wait = this.remainingWait();
			this.reducedWait = args.wait < this.args.wait;
		}
		return args;
	}

	private async retryAfter(error: S2Error) {
		this.endAttempt();
		if (
			this.madeProgress &&
			(isReconnectAdvised(error) || isServerDraining(error))
		)
			return;
		if (
			!error.isRetryable() ||
			(this.args.retry_policy !== "unbounded" &&
				this.retries + 1 >= Math.max(1, this.retry.maxAttempts))
		) {
			this.finish(error);
			return;
		}
		const delay = Math.max(
			calculateDelay(
				this.retries++,
				this.retry.minBaseDelayMillis,
				this.retry.maxBaseDelayMillis,
			),
			retryAfterMillis(error) ?? 0,
		);
		await sleep(delay, this.stop.signal);
	}

	private exhausted() {
		return this.count === 0 || this.bytes === 0;
	}

	private async receive() {
		if (!this.reader) {
			this.madeProgress = false;
			this.fetchedRecords = false;
			try {
				const opened = await this.generator(
					this.requestArgs(),
					this.stop.signal,
					this.retries + 1,
				);
				if (!this.isOpen()) {
					void opened.cancel().catch(() => {});
					return;
				}
				this.reader = opened.getReader();
			} catch (error) {
				if (this.isOpen()) await this.retryAfter(s2Error(error));
				return;
			}
		}
		const result = await this.reader.read().catch((error) => ({
			done: false as const,
			value: { ok: false as const, error: transportError(error) },
		}));
		if (!this.isOpen()) return;
		if (result.done) {
			this.endAttempt();
			if (
				this.args.wait === undefined &&
				this.args.until === undefined &&
				this.count === undefined &&
				this.bytes === undefined
			) {
				await this.retryAfter(
					new ConnectionLostError(
						"Read stream closed unexpectedly without a stop condition",
					),
				);
			} else if (
				this.reducedWait &&
				this.fetchedRecords &&
				this.isCaughtUp() &&
				this.remainingWait() > 0
			) {
				// This request served new records after asking for a shorter wait (R10d).
				this.idleSince = undefined;
			} else this.finish();
			return;
		}
		if (!result.value.ok) {
			await this.retryAfter(result.value.error);
			return;
		}
		return result.value.batch;
	}

	private acceptBatch({ records, tail: rawTail }: ReadBatch<Format>) {
		const tail = rawTail ?? undefined;
		validateReadBatch(
			records,
			tail,
			this.nextSeqNum(),
			this.position?.timestamp,
			this.tail,
		);
		this.retries = 0;
		this.madeProgress = true;
		const boundary = this.tracker.observeBatch({
			recordCount: records.length,
			lastSeqNum: records.at(-1)?.seq_num,
			tail: tail ? fromAPIStreamPosition(tail) : undefined,
		});
		if (!records.length && tail) {
			this.idleSince ??= performance.now();
			this.tail = tail;
			this.position = tail;
			boundary?.markDelivered();
			return;
		}
		this.fetchedRecords = true;
		this.idleSince = performance.now();
		if (this.count !== undefined)
			this.count = Math.max(0, this.count - records.length);
		if (this.bytes !== undefined) {
			for (const record of records)
				this.bytes = Math.max(0, this.bytes - meteredBytes(record));
		}
		if (this.exhausted()) this.endAttempt();
		this.delivery.load(records, tail, boundary);
	}

	private async pullNext(emit: (item: Item) => void, untilCaughtUp: boolean) {
		if (!untilCaughtUp && this.catchingUp) {
			// Rejecting a stream pull errors the stream, so release its request too.
			this.finish(undefined, true);
			throw new TypeError("A read session already has an active consumer");
		}
		this.pulling = true;
		try {
			while (this.isOpen()) {
				if (untilCaughtUp && this.isCaughtUp()) return;
				if (!this.delivery.hasPending()) {
					const batch = await this.receive();
					if (!this.isOpen() || !batch) continue;
					this.acceptBatch(batch);
					if (!this.delivery.hasPending()) continue;
				}
				const item = this.delivery.deliverNext(this.callbacks);
				if (item !== undefined) emit(item);
				if (this.exhausted() && !this.delivery.hasPending()) this.finish();
				if (item !== undefined) return;
			}
		} catch (error) {
			this.finish(s2Error(error));
		} finally {
			this.pulling = false;
		}
		if (this.failure) throw this.failure;
	}

	async *untilCaughtUp(): AsyncIterableIterator<Item> {
		if (
			this.locked ||
			this.catchingUp ||
			this.pulling ||
			(this.controller.desiredSize ?? 0) < 0
		)
			throw new TypeError("A read session already has an active consumer");
		this.catchingUp = true;
		try {
			while (!this.isCaughtUp()) {
				if (this.locked)
					throw new TypeError("A read session already has an active consumer");
				let item: Item | undefined;
				await this.pullNext((value) => {
					item = value;
				}, true);
				if (item === undefined) return;
				yield item;
			}
		} finally {
			this.catchingUp = false;
		}
	}

	isOpen() {
		return !this.stop.signal.aborted;
	}
	nextSeqNum() {
		return (
			this.position?.seq_num ??
			(this.args.clamp ? undefined : this.args.seq_num)
		);
	}
	nextReadPosition() {
		return this.position ? fromAPIStreamPosition(this.position) : undefined;
	}
	lastObservedTail() {
		return this.tail ? fromAPIStreamPosition(this.tail) : undefined;
	}
	isCaughtUp() {
		return this.tracker.isCaughtUp();
	}
	caughtUp() {
		return this.tracker.caughtUp().catch((error) => {
			throw attachErrorContext(error, this.op, 1);
		});
	}

	async [Symbol.asyncDispose]() {
		if (this.locked) this.finish(abortedError());
		else if (this.isOpen()) await this.cancel("disposed");
	}
	// Polyfill for older browsers / Node.js environments
	[Symbol.asyncIterator](): AsyncIterableIterator<Item> {
		const proto =
			ReadableStream.prototype as ReadableStreamWithAsyncIterator<Item>;
		const fn = proto[Symbol.asyncIterator];
		if (typeof fn === "function") {
			try {
				return fn.call(this);
			} catch {
				// Native method may throw "Illegal invocation" when called on subclass
				// Fall through to manual implementation
			}
		}
		const reader = this.getReader();
		return {
			next: async () => {
				const r = await reader.read().catch((error) => {
					reader.releaseLock();
					throw error;
				});
				if (r.done) {
					reader.releaseLock();
					return { done: true, value: undefined };
				}
				return { done: false, value: r.value };
			},
			throw: async (e) => {
				try {
					await reader.cancel(e);
				} catch (err) {
					if (!hasErrorCode(err, "ERR_INVALID_STATE")) throw err;
				}
				reader.releaseLock();
				return { done: true, value: undefined };
			},
			return: async () => {
				try {
					await reader.cancel("done");
				} catch (err) {
					if (!hasErrorCode(err, "ERR_INVALID_STATE")) throw err;
				}
				reader.releaseLock();
				return { done: true, value: undefined };
			},
			[Symbol.asyncIterator]() {
				return this;
			},
		};
	}
}
export class RetryReadSession<Format extends "string" | "bytes" = "string">
	extends BaseRetryReadSession<Types.ReadRecord<Format>, Format>
	implements ReadSessionType<Format>
{
	static async create<Format extends "string" | "bytes" = "string">(
		generator: ReadSessionGenerator<Format>,
		args: ReadArgs<Format> = {},
		config?: RetryConfig,
		options?: SessionOptions,
	): Promise<RetryReadSession<Format>> {
		return new RetryReadSession<Format>(
			generator,
			{ ...args },
			config,
			options,
			createRecordDeliveryAdapter<Format>(),
			"readSession",
		);
	}
}
export class RetryReadBatchSession<Format extends "string" | "bytes" = "string">
	extends BaseRetryReadSession<Types.ReadBatch<Format>, Format>
	implements ReadBatchSessionType<Format>
{
	static async create<Format extends "string" | "bytes" = "string">(
		generator: ReadSessionGenerator<Format>,
		args: ReadArgs<Format> = {},
		config?: RetryConfig,
		options?: SessionOptions,
	): Promise<RetryReadBatchSession<Format>> {
		return new RetryReadBatchSession<Format>(
			generator,
			{ ...args },
			config,
			options,
			createBatchDeliveryAdapter<Format>(),
			"readBatchSession",
		);
	}
}
/**
 * AppendSession wraps an underlying transport AppendSession with automatic retry logic.
 *
 * Architecture:
 * - All writes (submit() and writable.write()) are serialized through inflightQueue
 * - inflightQueue tracks batches that have been submitted but not yet acked
 * - Background ack reader consumes acks and matches them FIFO with inflightQueue
 * - On error, _initSession() recreates session and re-transmits all inflightQueue batches
 * - Ack timeout is fatal: if no ack arrives within the timeout window,
 *   the session aborts and rejects queued writers
 *
 * Flow for a successful append:
 * 1. submit(records) adds batch to inflightQueue with promise resolvers
 * 2. Calls underlying session.submit() to send batch
 * 3. Background reader receives ack, validates record count
 * 4. Resolves promise, removes from inflightQueue, forwards ack to user
 *
 * Flow for a failed append:
 * 1. submit(records) adds batch to inflightQueue
 * 2. Calls underlying session.submit() which fails
 * 3. Checks if retryable (status code, retry policy, idempotency)
 * 4. Calls _initSession() which closes old session, creates new session
 * 5. _initSession() re-transmits ALL batches in inflightQueue (recovery)
 * 6. Background reader receives acks for recovered batches
 * 7. Original submit() call's promise is resolved by background reader
 *
 * Invariants:
 * - Exactly one ack per batch in FIFO order
 * - Ack record count matches batch record count
 * - Acks arrive within requestTimeoutMillis or session is retried
 */
/**
 * New simplified inflight entry for the pump-based architecture.
 * Each entry tracks a batch and its promise from the inner transport session.
 */
type InflightEntry = {
	input: Types.AppendInput;
	expectedCount: number;
	attemptStartedMonotonicMs?: number; // Monotonic timestamp (performance.now) for per-attempt ack timeout anchoring
	innerPromise: Promise<AppendResult>; // Promise from transport session
	settle: (result: AppendResult) => void; // Settles the submit() ticket's ack
	sent: boolean; // May have reached the server in the current attempt
	priorUncertainty: boolean; // An earlier attempt may have taken effect
};

const MIN_MAX_INFLIGHT_BYTES = 1 * 1024 * 1024; // 1 MiB minimum
const DEFAULT_MAX_INFLIGHT_BYTES = 3 * 1024 * 1024; // 3 MiB default

/** How waiting for the head entry ends. */
type HeadResult =
	| { kind: "settled"; value: AppendResult }
	| { kind: "timeout" }
	| { kind: "stopped" };

type CapacityWaiter = {
	input: Types.AppendInput;
	resolve: (ticket: BatchSubmitTicket) => void;
	reject: (error: S2Error) => void;
};

export class RetryAppendSession implements AsyncDisposable, AppendSessionType {
	private readonly requestTimeoutMillis: number;
	private readonly maxQueuedBytes: number;
	private readonly maxInflightBatches?: number;
	private readonly retryConfig: Required<RetryConfig> & {
		requestTimeoutMillis: number;
	};

	private readonly inflight = new FifoQueue<InflightEntry>();
	// Entries to send on the current session, in order; drained by the pump.
	private readonly toSubmit = new FifoQueue<InflightEntry>();
	// Submits waiting for capacity, enqueued in order as it frees up.
	private readonly capacityWaiters = new FifoQueue<CapacityWaiter>();

	private session?: TransportAppendSession;
	private lastSessionError?: S2Error;
	private queuedBytes = 0;
	private consecutiveFailures = 0;
	private currentAttempt = 0;

	private pumpPromise?: Promise<void>;
	// Aborted when the pump stops for good, cutting any backoff short.
	private readonly stopped = new AbortController();
	private closing = false;
	private pumpWakeup?: () => void;
	private closed = false;
	private abortPromise?: Promise<void>;
	private closePromise?: Promise<void>;
	private fatalError?: S2Error;

	private _lastAckedPosition?: Types.AppendAck;
	private idleProtocolError?: S2Error;
	private acksController?: ReadableStreamDefaultController<Types.AppendAck>;
	// Detaches the session from its transport and the caller's signal.
	private readonly release: () => void;

	public readonly readable: ReadableStream<Types.AppendAck>;
	public readonly writable: WritableStream<Types.AppendInput>;

	private readonly streamName: string;
	private readonly op: OpScope;

	private get pumpStopped(): boolean {
		return this.stopped.signal.aborted;
	}

	/**
	 * The error the session failed with, as the acks stream and `close()`
	 * report it, or undefined. It is an {@link IndefiniteAppendError} if
	 * an earlier attempt may have applied an inflight append.
	 */
	failureCause(): S2Error | undefined {
		return this.fatalError;
	}

	/** @internal Notify a producer even when it has no batch in flight. */
	onFailure(fail: (error: S2Error) => void): void {
		const notify = () => {
			if (this.fatalError) fail(this.fatalError);
		};
		if (this.pumpStopped) notify();
		else this.stopped.signal.addEventListener("abort", notify, { once: true });
	}

	constructor(
		private readonly generator: (
			options?: AppendSessionOptions,
		) => Promise<TransportAppendSession>,
		private readonly sessionOptions?: AppendSessionOptions,
		config?: RetryConfig,
		streamName?: string,
		options?: SessionOptions,
	) {
		this.streamName = streamName ?? "unknown";
		this.op = options?.op ?? {
			operation: "appendSession",
			stream: streamName,
			readOnly: false,
		};
		this.retryConfig = {
			...DEFAULT_RETRY_CONFIG,
			...config,
		};
		this.requestTimeoutMillis = this.retryConfig.requestTimeoutMillis;
		try {
			this.maxQueuedBytes = integer(
				"maxInflightBytes",
				this.sessionOptions?.maxInflightBytes ?? DEFAULT_MAX_INFLIGHT_BYTES,
				MIN_MAX_INFLIGHT_BYTES,
			);
			const batches = this.sessionOptions?.maxInflightBatches;
			this.maxInflightBatches =
				batches === undefined
					? undefined
					: integer("maxInflightBatches", batches, 1);
		} catch (error) {
			if (error instanceof S2Error) {
				throw attachErrorContext(error, this.op, 1);
			}
			throw error;
		}

		this.readable = new ReadableStream<Types.AppendAck>({
			start: (controller) => {
				this.acksController = controller;
			},
			cancel: async (reason) => {
				await this.abort(
					abortedFromReason("AppendSession acks cancelled", reason),
				);
			},
		});

		const abortFromWritable = (reason: unknown) =>
			this.abort(abortedFromReason("AppendSession aborted", reason));

		const writes = new WriteSnapshots<Types.AppendInput>(
			Types.snapshotAppendInput,
			() => this.writable.locked,
		);
		this.writable = new WritableStream<Types.AppendInput>(
			{
				start: (controller) => {
					this.onFailure((error) => {
						writes.clear();
						if (!controller.signal?.aborted) controller.error(error);
					});
					// controller.signal aborts immediately even while sink.write() is
					// blocked on submit() capacity, whereas sink.abort() waits for it.
					controller.signal?.addEventListener(
						"abort",
						() => {
							void abortFromWritable(controller.signal.reason);
						},
						{ once: true },
					);
				},
				write: async (chunk) => {
					try {
						await this.submitOwned(writes.take(chunk));
					} catch (error) {
						writes.clear();
						if (error instanceof S2Error) {
							throw attachErrorContext(error, this.op, 1);
						}
						throw error;
					}
				},
				close: () => this.close(),
				abort: (reason) => {
					writes.clear();
					return abortFromWritable(reason);
				},
			},
			{ size: writes.size },
		);

		this.release = attachSession(
			{ ...options, op: this.op },
			(error) => void this.abort(error),
			() => this.close(),
		);
	}

	/**
	 * Create an append session. Closing `options.sessions` closes it as
	 * {@link RetryAppendSession.close} does. Aborting `options.signal` fails it
	 * with {@link abortedError}, without retrying; `create` rejects if the
	 * signal has already aborted. As after any failure, appends it never sent
	 * and later ones reject with {@link appendSessionClosedError}.
	 */
	static async create(
		generator: (
			options?: AppendSessionOptions,
		) => Promise<TransportAppendSession>,
		sessionOptions?: AppendSessionOptions,
		config?: RetryConfig,
		streamName?: string,
		options?: SessionOptions,
	): Promise<RetryAppendSession> {
		return new RetryAppendSession(
			generator,
			sessionOptions,
			config,
			streamName,
			options,
		);
	}

	/**
	 * Submit an append request.
	 * Returns a promise that resolves to a submit ticket once the batch is enqueued (has capacity).
	 * The ticket's ack() can be awaited to get the AppendAck once the batch is durable.
	 * This method applies backpressure and will block if capacity limits are reached.
	 */
	async submit(input: Types.AppendInput): Promise<BatchSubmitTicket> {
		if (this.fatalError || this.closing) {
			throw attachErrorContext(
				appendSessionClosedError(this.fatalError),
				this.op,
				1,
			);
		}
		try {
			return await this.submitOwned(Types.snapshotAppendInput(input));
		} catch (error) {
			if (error instanceof S2Error) {
				throw attachErrorContext(error, this.op, 1);
			}
			throw error;
		}
	}

	private async submitOwned(
		input: Types.AppendInput,
	): Promise<BatchSubmitTicket> {
		if (this.fatalError || this.closing)
			throw attachErrorContext(
				appendSessionClosedError(this.fatalError),
				this.op,
				1,
			);
		// This needs to happen in the sync path.
		this.ensurePump();

		// Behind any earlier submit still waiting, so batches keep their order.
		if (this.capacityWaiters.length === 0 && this.hasCapacity(input)) {
			return this.enqueue(input);
		}
		debugSession(
			"[%s] [CAPACITY] no capacity, waiting for release",
			this.streamName,
		);
		return new Promise((resolve, reject) => {
			this.capacityWaiters.push({ input, resolve, reject });
		});
	}

	private hasCapacity(input: Types.AppendInput): boolean {
		// Admit any batch into an empty session, so one larger than
		// maxInflightBytes reaches the transport and fails, rather than waiting
		// forever and blocking every later submit.
		if (this.inflight.length === 0) {
			return true;
		}
		return (
			this.queuedBytes + input.meteredBytes <= this.maxQueuedBytes &&
			(this.maxInflightBatches === undefined ||
				this.inflight.length < this.maxInflightBatches)
		);
	}

	/** Reserve capacity for `input` and queue it for the pump, in one step. */
	private enqueue(input: Types.AppendInput): BatchSubmitTicket {
		const bytes = input.meteredBytes;
		debugSession(
			"[%s] [SUBMIT] enqueueing %d records (%d bytes), match_seq_num=%s: inflight=%d->%d, queuedBytes=%d->%d",
			this.streamName,
			input.records.length,
			bytes,
			input.matchSeqNum ?? "none",
			this.inflight.length,
			this.inflight.length + 1,
			this.queuedBytes,
			this.queuedBytes + bytes,
		);

		const ack = new Promise<Types.AppendAck>((resolve, reject) => {
			const entry: InflightEntry = {
				input,
				expectedCount: input.records.length,
				innerPromise: new Promise(() => {}), // Never-resolving placeholder
				settle: (result) =>
					result.ok ? resolve(result.value) : reject(result.error),
				sent: false,
				priorUncertainty: false,
			};
			this.inflight.push(entry);
			this.toSubmit.push(entry);
		});
		this.queuedBytes += bytes;
		// Prevent early rejections from surfacing as unhandled when callers delay ack()
		ack.catch(() => {});

		this.pumpWakeup?.();
		return new BatchSubmitTicket(ack, bytes, input.records.length);
	}

	/** Release an acked batch's capacity, enqueueing waiting submits in order. */
	private releaseCapacity(bytes: number): void {
		debugSession(
			"[%s] [CAPACITY] releasing %d bytes: queuedBytes=%d->%d, numWaiters=%d",
			this.streamName,
			bytes,
			this.queuedBytes,
			this.queuedBytes - bytes,
			this.capacityWaiters.length,
		);
		this.queuedBytes -= bytes;

		for (
			let next = this.capacityWaiters.peek();
			next !== undefined && this.hasCapacity(next.input);
			next = this.capacityWaiters.peek()
		) {
			this.capacityWaiters.shift();
			next.resolve(this.enqueue(next.input));
		}
	}

	/** Fail the submits waiting for capacity: the session is closing or failed (#177). */
	private rejectCapacityWaiters(): void {
		if (this.capacityWaiters.length === 0) {
			return;
		}
		const error = attachErrorContext(
			appendSessionClosedError(this.fatalError),
			this.op,
			1,
		);
		for (const waiter of this.capacityWaiters) {
			waiter.reject(error);
		}
		this.capacityWaiters.clear();
	}

	/**
	 * Ensure pump loop is running.
	 */
	private ensurePump(): void {
		if (this.pumpPromise || this.pumpStopped) {
			return;
		}

		this.pumpPromise = this.runPump().catch((e) => {
			debugSession("[%s] pump crashed unexpectedly: %s", this.streamName, e);
			// Should never happen, but a session must fail rather than hang.
			return this.abort(s2Error(e));
		});
	}

	/**
	 * Main pump loop: processes inflight queue, handles acks, retries, and recovery.
	 */
	private async runPump(): Promise<void> {
		debugSession("[%s] pump started", this.streamName);
		let madeProgress = false;

		while (true) {
			debugSession(
				"[%s] [PUMP] loop: inflight=%d, queuedBytes=%d, closing=%s, pumpStopped=%s",
				this.streamName,
				this.inflight.length,
				this.queuedBytes,
				this.closing,
				this.pumpStopped,
			);

			// Check if we should stop
			if (this.pumpStopped) {
				debugSession("[%s] [PUMP] stopped by flag", this.streamName);
				return;
			}

			// Process earlier acks from the same chunk before failing the session.
			if (this.idleProtocolError && !this.inflight.peek()?.sent) {
				await this.abort(this.idleProtocolError);
				return;
			}

			// If closing and queue is empty, stop. close() has failed the
			// submits waiting for capacity.
			if (this.closing && this.inflight.length === 0) {
				debugSession(
					"[%s] [PUMP] closing and queue empty, stopping",
					this.streamName,
				);
				this.stopped.abort();
				return;
			}

			// If no entries, sleep and continue
			if (this.inflight.length === 0) {
				debugSession(
					"[%s] [PUMP] no entries, parking until wakeup",
					this.streamName,
				);
				await new Promise<void>((resolve) => {
					this.pumpWakeup = resolve;
				});
				this.pumpWakeup = undefined;
				continue;
			}

			// Get head entry (we know it exists because we checked length above)
			const head = this.inflight.peek()!;
			debugSession(
				"[%s] [PUMP] processing head: expectedCount=%d, meteredBytes=%d, match_seq_num=%s",
				this.streamName,
				head.expectedCount,
				head.input.meteredBytes,
				head.input.matchSeqNum ?? "none",
			);

			// Ensure session exists
			debugSession("[%s] [PUMP] ensuring session exists", this.streamName);
			await this.ensureSession();
			if (this.pumpStopped) {
				debugSession(
					"[%s] [PUMP] stopped after ensureSession",
					this.streamName,
				);
				return;
			}
			if (!this.session) {
				// Session creation failed - check retryability and max attempts before retrying
				const sessionError =
					this.lastSessionError ??
					new ConnectError("Failed to establish append session");
				const effectiveMax = Math.max(1, this.retryConfig.maxAttempts);
				const allowedRetries = effectiveMax - 1;
				if (
					!isRetryable(sessionError) ||
					this.currentAttempt >= allowedRetries
				) {
					debugSession(
						"[%s] [PUMP] session creation failed (attempt %d/%d), aborting: %s",
						this.streamName,
						this.currentAttempt + 1,
						effectiveMax,
						sessionError.message,
					);
					await this.abort(sessionError, this.currentAttempt + 1);
					return;
				}

				this.consecutiveFailures++;
				this.currentAttempt++;
				const delay = Math.max(
					calculateDelay(
						this.consecutiveFailures - 1,
						this.retryConfig.minBaseDelayMillis,
						this.retryConfig.maxBaseDelayMillis,
					),
					retryAfterMillis(sessionError) ?? 0,
				);
				debugSession(
					"[%s] [PUMP] session creation failed, backing off for %dms (retry %d/%d)",
					this.streamName,
					delay,
					this.currentAttempt,
					allowedRetries,
				);
				await sleep(delay, this.stopped.signal);
				continue;
			}

			// Pipelined on s2s
			this.sendQueued();

			// Wait for head with timeout
			debugSession("[%s] [PUMP] waiting for head result", this.streamName);
			const result = await this.waitForHead(head);
			if (this.pumpStopped || result.kind === "stopped") {
				// abort() may have fired (and reset capacity accounting) while we were
				// parked here; don't process the now-stale result.
				debugSession("[%s] [PUMP] stopped after waitForHead", this.streamName);
				return;
			}
			debugSession(
				"[%s] [PUMP] got result: kind=%s",
				this.streamName,
				result.kind,
			);

			// Convert result to AppendResult (timeout becomes retryable error,
			// unless a non-2xx HTTP response header already arrived whose body stalled)
			let appendResult: AppendResult;
			if (result.kind === "timeout") {
				const stalledHttpError = this.session?.takeStalledHttpError?.();
				if (stalledHttpError) {
					debugSession(
						"[%s] non-2xx response body timed out for head entry: %s",
						this.streamName,
						stalledHttpError.message,
					);
					appendResult = err(stalledHttpError);
				} else {
					// Ack timeout - convert to retryable error that flows through retry logic
					const attemptElapsed =
						head.attemptStartedMonotonicMs != null
							? Math.round(performance.now() - head.attemptStartedMonotonicMs)
							: undefined;
					const error = new TimeoutError(
						`Request timeout after ${attemptElapsed ?? "unknown"}ms (${
							head.expectedCount
						} records, ${head.input.meteredBytes} bytes)`,
					);
					debugSession(
						"[%s] ack timeout for head entry: %s",
						this.streamName,
						error.message,
					);
					appendResult = err(error);
				}
			} else {
				// Promise settled
				appendResult = result.value;
			}

			if (appendResult.ok) {
				const ack = appendResult.value;
				debugSession(
					"[%s] [PUMP] success, got ack: seq_num=%d-%d",
					this.streamName,
					ack.start.seqNum,
					ack.end.seqNum,
				);
				try {
					validateAppendAck(ack, head.input, this._lastAckedPosition);
				} catch (error) {
					await this.abort(s2Error(error), this.currentAttempt + 1);
					return;
				}

				// Callers can mutate the ack returned by a ticket.
				this._lastAckedPosition = copyAck(ack);

				// Resolve submit() caller if present
				head.settle(ok(ack));

				// Emit to readable stream
				try {
					this.acksController?.enqueue(ack);
				} catch (e) {
					debugSession("[%s] failed to enqueue ack: %s", this.streamName, e);
				}

				// Remove from inflight and release capacity
				debugSession(
					"[%s] [PUMP] removing head from inflight, releasing %d bytes",
					this.streamName,
					head.input.meteredBytes,
				);
				this.inflight.shift();
				if (!this.idleProtocolError)
					this.releaseCapacity(head.input.meteredBytes);

				// Fetch sends each batch on a separate request.
				madeProgress = !this.session.singleFlight;
				this.consecutiveFailures = 0;
				this.currentAttempt = 0;
			} else {
				// Error result
				const error = appendResult.error;
				debugSession(
					"[%s] [PUMP] error: name=%s, message=%s",
					this.streamName,
					error.name,
					error.message,
				);

				// Check if retryable
				if (!isRetryable(error)) {
					debugSession("[%s] error not retryable, aborting", this.streamName);
					await this.abort(error, this.currentAttempt + 1);
					return;
				}

				const handover = isReconnectAdvised(error) || isServerDraining(error);
				const draining = madeProgress && handover;

				// Check policy compliance: under noSideEffects, only retry when
				// we can determine no mutation occurred. This is true if either:
				// 1. The error itself guarantees no side effects (e.g. rate_limited, hot_server)
				// 2. No inflight batch may have reached the server in this attempt
				if (
					this.retryConfig.appendRetryPolicy === "noSideEffects" &&
					!error.hasNoSideEffects() &&
					this.inflight.some((entry) => entry.sent)
				) {
					debugSession(
						"[%s] error not policy-compliant (noSideEffects), aborting",
						this.streamName,
					);
					await this.abort(error, this.currentAttempt + 1);
					return;
				}

				// Under noSideEffects, also check that all inflight entries
				// are idempotent. Non-idempotent entries that were already
				// sent may have been processed, and resubmitting would cause
				// duplicates. Drain handoffs and unprocessed HTTP/2 streams
				// (REFUSED_STREAM or stream.id > GOAWAY lastStreamID) are
				// exempt: no unacknowledged batch on the stream was processed.
				if (
					!handover &&
					!isUnprocessedHttp2StreamError(error) &&
					this.retryConfig.appendRetryPolicy === "noSideEffects"
				) {
					const hasNonIdempotentSent = this.inflight.some(
						(entry, index) =>
							index > 0 && entry.sent && entry.input.matchSeqNum === undefined,
					);
					if (hasNonIdempotentSent) {
						debugSession(
							"[%s] non-idempotent pipelined entries already sent, aborting under noSideEffects",
							this.streamName,
						);
						await this.abort(error, this.currentAttempt + 1);
						return;
					}
				}

				const effectiveMax = Math.max(1, this.retryConfig.maxAttempts);
				const allowedRetries = effectiveMax - 1;
				if (!draining && this.currentAttempt >= allowedRetries) {
					debugSession(
						"[%s] max attempts reached (%d), aborting",
						this.streamName,
						effectiveMax,
					);
					await this.abort(error, this.currentAttempt + 1);
					return;
				}

				// Perform recovery
				if (draining) {
					debugSession(
						"[%s] reconnecting append session while server drains",
						this.streamName,
					);
				} else {
					this.consecutiveFailures++;
					this.currentAttempt++;

					debugSession(
						"[%s] performing recovery (retry %d/%d)",
						this.streamName,
						this.currentAttempt,
						allowedRetries,
					);
				}

				madeProgress = false;
				await this.recover(
					!error.hasNoSideEffects(),
					draining ? 0 : undefined,
					draining ? undefined : retryAfterMillis(error),
				);
			}
		}
	}

	/**
	 * Wait for head entry's innerPromise with timeout, sending entries
	 * submitted meanwhile as they arrive.
	 *
	 * Per-attempt ack timeout semantics:
	 * - The deadline is computed from the current attempt's start time using a
	 *   monotonic clock (performance.now) to avoid issues with wall clock adjustments.
	 * - Each retry gets a fresh timeout window (attemptStartedMonotonicMs is reset
	 *   when the entry is resent).
	 * - If attempt start is missing (for backward compatibility), we measure
	 *   from "now" with the full timeout window.
	 */
	private waitForHead(head: InflightEntry): Promise<HeadResult> {
		const attemptStart = head.attemptStartedMonotonicMs ?? performance.now();
		const deadline = attemptStart + this.requestTimeoutMillis;
		const remaining = Math.max(0, Math.ceil(deadline - performance.now()));

		return new Promise((resolve) => {
			let done = false;
			const finish = (result: HeadResult) => {
				if (done) return;
				done = true;
				cancelTimer();
				this.pumpWakeup = undefined;
				resolve(result);
			};
			const cancelTimer = scheduleTimeout(
				() => finish({ kind: "timeout" }),
				remaining,
			);
			void head.innerPromise.then((value) =>
				finish({ kind: "settled", value }),
			);
			// A submit, close() or abort() wakes the pump while it waits.
			this.pumpWakeup = () => {
				if (this.pumpStopped) {
					finish({ kind: "stopped" });
				} else {
					this.sendQueued();
				}
			};
		});
	}

	/**
	 * Recover from a transient error: end the failed attempt and back off. The
	 * pump then opens a new session and resends every inflight entry, in order.
	 *
	 * @param uncertain Whether a batch the failed attempt sent may have taken effect
	 */
	private async recover(
		uncertain: boolean,
		backoffMillis?: number,
		minDelayMillis?: number,
	): Promise<void> {
		debugSession("[%s] starting recovery", this.streamName);

		// End the failed attempt, so it sends nothing more, and keep what it may
		// have done in priorUncertainty.
		if (this.session) {
			try {
				const closeResult = await this.session.close({ cancel: true });
				if (!closeResult.ok) {
					debugSession(
						"[%s] error closing old session during recovery: %s",
						this.streamName,
						closeResult.error.message,
					);
				}
			} catch (e) {
				debugSession(
					"[%s] exception closing old session: %s",
					this.streamName,
					e,
				);
			}
			this.session = undefined;
		}
		this.toSubmit.clear();
		for (const entry of this.inflight) {
			if (entry.sent && uncertain) {
				entry.priorUncertainty = true;
			}
			entry.sent = false;
			this.toSubmit.push(entry);
		}

		// Calculate backoff unless the caller supplied a delay; respect server
		// `retry-after-ms` hints as a lower bound.
		const delay = Math.max(
			backoffMillis ??
				calculateDelay(
					this.consecutiveFailures - 1,
					this.retryConfig.minBaseDelayMillis,
					this.retryConfig.maxBaseDelayMillis,
				),
			minDelayMillis ?? 0,
		);
		debugSession("[%s] backing off for %dms", this.streamName, delay);
		await sleep(delay, this.stopped.signal);
	}

	/** Send queued entries in order. Only s2s supports pipelining. */
	private sendQueued(): void {
		const session = this.session;
		if (!session || this.idleProtocolError) return;
		if (session.singleFlight) {
			const head = this.inflight.peek();
			if (head && this.toSubmit.peek() === head) {
				this.toSubmit.shift();
				this.send(session, head);
			}
			return;
		}
		for (
			let entry = this.toSubmit.shift();
			entry !== undefined;
			entry = this.toSubmit.shift()
		) {
			this.send(session, entry);
		}
	}

	/** Start an attempt to send `entry` on `session`. */
	private send(session: TransportAppendSession, entry: InflightEntry): void {
		debugSession(
			"[%s] sending entry (%d records, %d bytes, match_seq_num=%s)",
			this.streamName,
			entry.expectedCount,
			entry.input.meteredBytes,
			entry.input.matchSeqNum ?? "none",
		);
		entry.attemptStartedMonotonicMs = performance.now();
		// A transport should return errors, but one that throws or rejects must
		// fail this attempt, not the pump or the caller of submit().
		let result: Promise<AppendResult>;
		try {
			result = session.submit(
				entry.input,
				() => {
					entry.sent = true;
				},
				this.currentAttempt + 1,
			);
		} catch (e) {
			result = Promise.reject(e);
		}
		entry.innerPromise = result.catch((e) => err(s2Error(e)));
	}

	/**
	 * Ensure session exists, creating it if necessary.
	 */
	private async ensureSession(): Promise<void> {
		if (this.session) {
			return;
		}

		try {
			debugSession("[%s] creating new transport session", this.streamName);
			const session = await this.generator(this.sessionOptions);
			if (this.pumpStopped) {
				// abort() ran meanwhile, so nothing else would close it.
				await session.close({ cancel: true });
				return;
			}
			this.session = session;
			this.lastSessionError = undefined;
			session.onIdleProtocolError = (error) => {
				if (this.session !== session || this.pumpStopped) return;
				this.idleProtocolError = error;
				this.pumpWakeup?.();
			};
			debugSession("[%s] transport session created", this.streamName);
		} catch (e) {
			const error = s2Error(e);
			this.lastSessionError = error;
			debugSession(
				"[%s] failed to create session: %s",
				this.streamName,
				error.message,
			);
			// Don't set this.session - runPump handles retry or terminal abort
		}
	}

	/**
	 * Abort the session with a fatal error.
	 */
	private abort(rawError: S2Error, attempts: number = 1): Promise<void> {
		if (this.abortPromise) {
			return this.abortPromise;
		}
		if (this.pumpStopped || this.closed) {
			return Promise.resolve(); // Already closed or aborted
		}

		const effectiveAttempts = isOutOfBandError(rawError) ? 1 : attempts;
		const error = attachErrorContext(rawError, this.op, effectiveAttempts);

		debugSession("[%s] aborting session: %s", this.streamName, error.message);
		this.release();

		const anyUncertain = this.inflight.some((entry) => entry.priorUncertainty);
		const sessionError = attachErrorContext(
			withPriorUncertainty(error, anyUncertain),
			this.op,
			effectiveAttempts,
		);
		this.fatalError = sessionError;
		this.stopped.abort();

		// Wake pump if it's sleeping so it can check the pumpStopped flag
		if (this.pumpWakeup) {
			this.pumpWakeup();
		}

		// Resolve all inflight entries with error
		debugSession(
			"[%s] rejecting %d inflight entries",
			this.streamName,
			this.inflight.length,
		);
		const closed = attachErrorContext(
			appendSessionClosedError(sessionError),
			this.op,
			1,
		);
		const oldest = this.inflight.peek();
		const definite = error.hasNoSideEffects();
		for (const entry of this.inflight) {
			// A definite rejection applies only to the oldest pending batch.
			if (entry.priorUncertainty || (entry.sent && !definite)) {
				entry.settle(err(sessionError));
			} else if (entry === oldest && definite) {
				entry.settle(err(error));
			} else {
				entry.settle(err(closed));
			}
		}
		this.inflight.clear();
		this.toSubmit.clear();
		this.queuedBytes = 0;

		// Error the readable stream
		try {
			this.acksController?.error(sessionError);
		} catch (e) {
			debugSession(
				"[%s] failed to error acks controller: %s",
				this.streamName,
				e,
			);
		}

		this.rejectCapacityWaiters();

		// Close inner session, without waiting on the server
		const session = this.session;
		this.session = undefined;
		this.abortPromise = (async () => {
			if (session) {
				debugSession("[%s] closing inner session", this.streamName);
				try {
					await session.close({ cancel: true });
				} catch (e) {
					debugSession(
						"[%s] error closing session during abort: %s",
						this.streamName,
						e,
					);
				}
			}
		})();
		return this.abortPromise;
	}

	/**
	 * Close the append session.
	 * Waits for all pending appends to complete before resolving.
	 * Does not interrupt recovery - allows it to complete.
	 */
	close(): Promise<void> {
		if (!this.closePromise) {
			this.closePromise = this.closeInternal();
		}
		return this.closePromise;
	}

	private async closeInternal(): Promise<void> {
		debugSession("[%s] close requested", this.streamName);
		this.closing = true;

		this.rejectCapacityWaiters();

		// Wake pump if it's sleeping so it can check closing flag
		if (this.pumpWakeup) {
			this.pumpWakeup();
		}

		// Wait for pump to stop (drains inflight queue, including through recovery)
		if (this.pumpPromise) {
			debugSession(
				"[%s] [CLOSE] awaiting pump to drain inflight queue",
				this.streamName,
			);
			await this.pumpPromise;
		}

		if (this.abortPromise) {
			await this.abortPromise;
		}

		// Close inner session
		const session = this.session;
		this.session = undefined;
		if (session) {
			try {
				const result = await session.close();
				if (!result.ok) {
					debugSession(
						"[%s] error closing inner session: %s",
						this.streamName,
						result.error.message,
					);
				}
			} catch (e) {
				debugSession(
					"[%s] exception closing inner session: %s",
					this.streamName,
					e,
				);
			}
		}

		// Close readable stream
		try {
			this.acksController?.close();
		} catch (e) {
			debugSession(
				"[%s] error closing acks controller: %s",
				this.streamName,
				e,
			);
		}

		this.closed = true;
		this.stopped.abort();
		this.release();

		// If fatal error occurred, throw it
		if (this.fatalError) {
			throw this.fatalError;
		}

		debugSession("[%s] close complete", this.streamName);
	}

	async [Symbol.asyncDispose](): Promise<void> {
		await this.close();
	}

	/**
	 * Get a stream of acknowledgements for appends.
	 */
	acks(): AcksStream {
		return this.readable as AcksStream;
	}

	/**
	 * Get the last acknowledged position.
	 */
	lastAckedPosition(): Types.AppendAck | undefined {
		return this._lastAckedPosition && copyAck(this._lastAckedPosition);
	}
}
