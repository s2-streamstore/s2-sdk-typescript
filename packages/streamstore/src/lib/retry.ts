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
const debugRead = createDebug("s2:retry:read");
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

function createAttemptTimeout(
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
	fn: (signal: AbortSignal) => Promise<T>,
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
	fn: (signal: AbortSignal) => Promise<T>,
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
			const fnPromise = fn(attempt.signal);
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

		let error: unknown = outcome.error;
		if (outcome.timedOut && !(error instanceof ServerError)) {
			error = takeStalledHttpError(attempt.error) ?? attempt.error;
		}

		// withRetry only handles S2Errors (withS2Error should be called first)
		if (!(error instanceof S2Error)) {
			debugWith("non-S2Error thrown, rethrowing immediately: %s", error);
			throw error;
		}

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

/**
 * Eagerly open the initial transport read session with retry and abort handling,
 * constructing the session synchronously right after the final abort check so
 * no microtask gap exists before the abort listener is attached.
 */
async function openInitialTransportSession<
	Session,
	Format extends "string" | "bytes",
>(
	generator: ReadSessionGenerator<Format>,
	args: ReadArgs<Format>,
	config: RetryConfig | undefined,
	options: SessionOptions | undefined,
	defaultOperation: "readSession" | "readBatchSession",
	construct: (
		session: TransportReadSession<Format>,
		abort: AbortController,
		release: () => void,
		op: OpScope,
	) => Session,
): Promise<Session> {
	const retryConfig = {
		...DEFAULT_RETRY_CONFIG,
		...config,
	};
	const op: OpScope = options?.op ?? {
		operation: defaultOperation,
		readOnly: true,
	};
	const resolvedOptions: SessionOptions = { ...options, op };

	// Ends this session. Transport attempts get its signal so an abort
	// also cancels a request that is still connecting.
	const abort = new AbortController();
	let abortErr: AbortedError | undefined;
	const triggerAbort = (error: AbortedError) => {
		abortErr ??= error;
		abort.abort(error);
	};
	const release = attachSession(resolvedOptions, triggerAbort);

	const getAbortError = () =>
		attachErrorContext(abortErr ?? abortedError(), op, 1);

	try {
		let attempt = 0;
		while (true) {
			if (abort.signal.aborted) {
				throw getAbortError();
			}
			let session: TransportReadSession<Format>;
			try {
				session = await generator(args, abort.signal);
			} catch (err) {
				if (abort.signal.aborted) {
					throw getAbortError();
				}
				const error = s2Error(err);
				const draining = isServerDraining(error);

				const effectiveMax = Math.max(1, retryConfig.maxAttempts);
				if (isRetryable(error) && (draining || attempt < effectiveMax - 1)) {
					const delay = draining
						? 0
						: Math.max(
								calculateDelay(
									attempt,
									retryConfig.minBaseDelayMillis,
									retryConfig.maxBaseDelayMillis,
								),
								retryAfterMillis(error) ?? 0,
							);
					debugRead(
						"connection error in create, will retry after %dms, error=%s",
						delay,
						error.name,
					);
					await sleep(delay, abort.signal);
					if (!draining) {
						attempt++;
					}
					continue;
				}

				// Not retryable or attempts exhausted
				throw attachErrorContext(
					error,
					op,
					isOutOfBandError(error) ? 1 : attempt + 1,
				);
			}
			if (abort.signal.aborted) {
				await session.cancel("aborted").catch(() => {});
				throw getAbortError();
			}
			return construct(session, abort, release, op);
		}
	} catch (err) {
		release();
		throw err;
	}
}

abstract class BaseRetryReadSession<
	Item,
	Format extends "string" | "bytes" = "string",
> extends ReadableStream<Item> {
	private _nextReadPosition: API.StreamPosition | undefined = undefined;
	private _lastObservedTail: API.StreamPosition | undefined = undefined;
	private _lastTailAtMs: number | undefined = undefined;

	private _recordsRead: number = 0;
	private _bytesRead: number = 0;

	private readonly caughtUpTracker: CaughtUpTracker;
	private readonly abortController: AbortController;
	private readonly readOp: OpScope;

	protected constructor(
		args: ReadArgs<Format>,
		generator: ReadSessionGenerator<Format>,
		config: RetryConfig | undefined,
		initialSession: TransportReadSession<Format>,
		abort: AbortController,
		release: () => void,
		delivery: BatchDeliveryAdapter<Item, Format>,
		op?: OpScope,
	) {
		const abortSignal = abort.signal;
		const readOp: OpScope = op ?? {
			operation: "readSession",
			readOnly: true,
		};
		const getAbortError = (): S2Error => {
			const reason = abortSignal.reason;
			const err = reason instanceof AbortedError ? reason : abortedError();
			return attachErrorContext(err, readOp, 1);
		};
		const retryConfig = {
			...DEFAULT_RETRY_CONFIG,
			...config,
		};
		const format = (args?.as ?? "string") as Format;
		const caughtUpTracker = new CaughtUpTracker();
		const stopController = new AbortController();
		let session: TransportReadSession<Format> | undefined = initialSession;
		let currentReader:
			| ReadableStreamDefaultReader<TransportReadEvent<Format>>
			| undefined;
		let streamController: ReadableStreamDefaultController<Item> | undefined;
		let cancelled = false;
		let terminal = false;

		const nextArgs = { ...args } as ReadArgs<Format>;
		const baselineCount = args?.count;
		const baselineBytes = args?.bytes;
		const baselineWait = args?.wait;
		const hasStopOption =
			baselineCount !== undefined ||
			baselineBytes !== undefined ||
			args?.until !== undefined ||
			baselineWait !== undefined;
		let attempt = 0;

		const stopped = () => cancelled || abortSignal.aborted;

		const limitsReached = () =>
			(baselineCount !== undefined &&
				baselineCount > 0 &&
				this._recordsRead >= baselineCount) ||
			(baselineBytes !== undefined &&
				baselineBytes > 0 &&
				this._bytesRead >= baselineBytes);

		const cancelTransport = async (reason: unknown) => {
			const reader = currentReader;
			const activeSession = session;
			currentReader = undefined;
			session = undefined;
			try {
				// Cancel through the locked reader so the transport stream closes.
				if (reader) {
					await reader.cancel(reason);
				} else if (activeSession) {
					await activeSession.cancel(reason);
				}
			} catch (err) {
				if (!hasErrorCode(err, "ERR_INVALID_STATE")) {
					throw err;
				}
			}
		};

		const applyTail = (tail: API.StreamPosition | null | undefined) => {
			if (!tail) {
				return;
			}
			this._lastTailAtMs = performance.now();
			if (
				!this._lastObservedTail ||
				tail.seq_num > this._lastObservedTail.seq_num ||
				(tail.seq_num === this._lastObservedTail.seq_num &&
					tail.timestamp >= this._lastObservedTail.timestamp)
			) {
				this._lastObservedTail = tail;
			}
		};

		const advanceRecord = (record: ReadRecord<Format>) => {
			this._nextReadPosition = {
				seq_num: record.seq_num + 1,
				timestamp: record.timestamp,
			};
			this._recordsRead++;
			this._bytesRead += meteredBytes(record);
		};

		const isFiltered = (record: ReadRecord<Format>) =>
			Boolean(args?.ignore_command_records && isCommandRecord(record));

		const deliveryCallbacks: BatchDeliveryCallbacks<Format> = {
			applyTail,
			advanceRecord,
			isFiltered,
			format,
		};

		const onAbort = () => {
			if (cancelled || terminal) {
				return;
			}
			failTerminal(getAbortError());
			void cancelTransport("aborted").catch(() => {});
		};

		const detach = () => {
			abortSignal.removeEventListener("abort", onAbort);
			release();
		};

		const failTerminal = (
			error: S2Error,
			controller?: ReadableStreamDefaultController<Item>,
		) => {
			if (terminal) {
				return;
			}
			terminal = true;
			delivery.clear();
			caughtUpTracker.end(error);
			stopController.abort();
			detach();
			try {
				(controller ?? streamController)?.error(error);
			} catch {}
		};

		const finishClean = (controller: ReadableStreamDefaultController<Item>) => {
			if (terminal) {
				return;
			}
			terminal = true;
			delivery.clear();
			caughtUpTracker.end();
			stopController.abort();
			detach();
			try {
				controller.close();
			} catch {}
		};

		const finishCleanAfterCancel = async (
			controller: ReadableStreamDefaultController<Item>,
			reason: string,
		) => {
			if (terminal) {
				return;
			}
			terminal = true;
			delivery.clear();
			caughtUpTracker.end();
			stopController.abort();
			detach();
			await cancelTransport(reason).catch(() => {});
			try {
				controller.close();
			} catch {}
		};

		abortSignal.addEventListener("abort", onAbort, { once: true });

		super(
			{
				start: (controller) => {
					streamController = controller;
				},
				pull: async (controller) => {
					while (true) {
						if (abortSignal.aborted) {
							failTerminal(getAbortError(), controller);
							return;
						}
						if (cancelled || terminal) {
							return;
						}

						const nextItem = delivery.deliverNext(deliveryCallbacks);
						if (nextItem !== undefined) {
							controller.enqueue(nextItem);
							if (!delivery.hasPending() && limitsReached()) {
								await finishCleanAfterCancel(controller, "limits reached");
							}
							return;
						}
						if (!delivery.hasPending() && limitsReached()) {
							await finishCleanAfterCancel(controller, "limits reached");
							return;
						}

						if (!session) {
							debugRead("starting read session with args: %o", nextArgs);
							try {
								const opened = await generator(nextArgs, stopController.signal);
								if (stopped() || terminal) {
									try {
										await opened.cancel?.("cancelled");
									} catch {}
									if (abortSignal.aborted) {
										failTerminal(getAbortError(), controller);
									}
									return;
								}
								session = opened;
							} catch (err) {
								if (stopped() || terminal) {
									if (abortSignal.aborted) {
										failTerminal(getAbortError(), controller);
									}
									return;
								}
								const error = s2Error(err);
								const draining = isServerDraining(error);
								const effectiveMax = Math.max(1, retryConfig.maxAttempts);
								if (
									isRetryable(error) &&
									(draining || attempt < effectiveMax - 1)
								) {
									const delay = draining
										? 0
										: Math.max(
												calculateDelay(
													attempt,
													retryConfig.minBaseDelayMillis,
													retryConfig.maxBaseDelayMillis,
												),
												retryAfterMillis(error) ?? 0,
											);
									debugRead(
										"connection error, will retry after %dms, error=%s",
										delay,
										error.name,
									);
									await sleep(delay, stopController.signal);
									if (!draining) {
										attempt++;
									}
									continue;
								}

								debugRead("connection error not retryable: %s", error);
								failTerminal(
									attachErrorContext(
										error,
										readOp,
										isOutOfBandError(error) ? 1 : attempt + 1,
									),
									controller,
								);
								return;
							}
						}

						const reader =
							currentReader ?? (currentReader = session.getReader());
						let read: Awaited<ReturnType<typeof reader.read>>;
						try {
							read = await reader.read();
						} catch (err) {
							const error = s2Error(err);
							debugRead(
								"transport stream threw, normalized name=%s message=%s",
								error.name,
								error.message,
							);
							read = {
								done: false,
								value: { ok: false, error },
							};
						}

						if (abortSignal.aborted) {
							failTerminal(getAbortError(), controller);
							return;
						}
						if (cancelled || terminal) {
							return;
						}

						let result: TransportReadEvent<Format>;
						if (read.done) {
							if (hasStopOption) {
								reader.releaseLock();
								currentReader = undefined;
								session = undefined;
								finishClean(controller);
								return;
							}
							result = {
								ok: false,
								error: new ConnectionLostError(
									"Read stream closed unexpectedly without a stop condition",
								),
							};
						} else {
							result = read.value;
						}

						if (!result.ok) {
							reader.releaseLock();
							currentReader = undefined;
							const error = result.error;

							// Avoid a useless reconnect if limits were already satisfied.
							if (limitsReached()) {
								debugRead("read limits already reached");
								await finishCleanAfterCancel(controller, "limits reached");
								return;
							}

							// Planned drain handoffs do not consume retry attempts.
							const draining =
								isReconnectAdvised(error) || isServerDraining(error);
							const effectiveMax = Math.max(1, retryConfig.maxAttempts);
							if (
								isRetryable(error) &&
								(draining || attempt < effectiveMax - 1)
							) {
								const retryFromSeqNum =
									this._nextReadPosition?.seq_num ?? nextArgs.seq_num;
								if (this._nextReadPosition) {
									nextArgs.seq_num = this._nextReadPosition.seq_num;
									// Only one start position may be set, and clamp is never
									// re-evaluated once resolved.
									delete nextArgs.timestamp;
									delete nextArgs.tail_offset;
									delete nextArgs.clamp;
								}
								const delay = draining
									? 0
									: Math.max(
											calculateDelay(
												attempt,
												retryConfig.minBaseDelayMillis,
												retryConfig.maxBaseDelayMillis,
											),
											retryAfterMillis(error) ?? 0,
										);
								if (baselineCount !== undefined) {
									nextArgs.count = Math.max(
										0,
										baselineCount - this._recordsRead,
									);
								}
								if (baselineBytes !== undefined) {
									nextArgs.bytes = Math.max(0, baselineBytes - this._bytesRead);
								}
								// After observing a tail, subtract elapsed time and retry delay.
								if (baselineWait !== undefined) {
									if (this._lastTailAtMs !== undefined) {
										const elapsedSeconds =
											(performance.now() - this._lastTailAtMs) / 1000;
										nextArgs.wait = Math.max(
											0,
											Math.floor(
												baselineWait - (elapsedSeconds + delay / 1000),
											),
										);
									} else {
										nextArgs.wait = baselineWait;
									}
								}
								caughtUpTracker.reconnect();

								const activeSession = session;
								session = undefined;
								try {
									await activeSession?.cancel?.("retry");
								} catch {}

								if (draining) {
									debugRead(
										"reconnecting read session while server drains, next_seq_num=%s records_read=%d",
										retryFromSeqNum ?? "unknown",
										this._recordsRead,
									);
								} else {
									debugRead(
										"will retry after %dms, error=%s attempt=%d/%d next_seq_num=%s records_read=%d",
										delay,
										error.name,
										attempt + 1,
										effectiveMax - 1,
										retryFromSeqNum ?? "unknown",
										this._recordsRead,
									);
								}
								await sleep(delay, stopController.signal);
								if (!draining) {
									attempt++;
								}
								continue;
							}

							debugRead("error in retry loop: %s", error);
							const activeSession = session;
							session = undefined;
							try {
								await activeSession?.cancel?.("error");
							} catch {}
							failTerminal(
								attachErrorContext(
									error,
									readOp,
									isOutOfBandError(error) ? 1 : attempt + 1,
								),
								controller,
							);
							return;
						}

						const records = result.batch.records;
						const tail = result.batch.tail ?? undefined;
						try {
							if (records.length === 0 && !tail)
								throw new ProtocolError("Read batch was empty with no tail");
							if (tail) fromAPIStreamPosition(tail);
							for (const record of records) {
								responseInteger(
									"seq_num",
									record?.seq_num,
									Number.MAX_SAFE_INTEGER - 1,
								);
								responseInteger("timestamp", record.timestamp);
							}
						} catch (error) {
							const protocolError = attachErrorContext(
								s2Error(error),
								readOp,
								attempt + 1,
							);
							reader.releaseLock();
							currentReader = undefined;
							const activeSession = session;
							session = undefined;
							try {
								await activeSession?.cancel?.("protocol error");
							} catch {}
							failTerminal(protocolError, controller);
							return;
						}

						// Any valid batch — records or an empty heartbeat tail — proves
						// the session is healthy and restores the retry budget.
						attempt = 0;
						const lastRecord = records.at(-1);
						const boundary = caughtUpTracker.observeBatch({
							recordCount: records.length,
							lastSeqNum: lastRecord?.seq_num,
							tail: tail ? fromAPIStreamPosition(tail) : undefined,
						});
						if (records.length === 0) {
							// An empty heartbeat with a tail still resolves a timestamp or
							// tail-relative start. Anchoring here keeps a reconnect from
							// evaluating the original start against a newer tail and
							// skipping or re-reading records appended in between.
							if (tail) {
								applyTail(tail);
								this._nextReadPosition = {
									seq_num: tail.seq_num,
									timestamp: tail.timestamp,
								};
							}
							boundary?.markDelivered();
							continue;
						}

						delivery.load(records, tail, boundary);
					}
				},
				cancel: async (reason) => {
					cancelled = true;
					terminal = true;
					delivery.clear();
					caughtUpTracker.end();
					stopController.abort();
					detach();
					await cancelTransport(reason);
				},
			},
			{ highWaterMark: 0 },
		);
		this.caughtUpTracker = caughtUpTracker;
		this.abortController = abort;
		this.readOp = readOp;
	}

	async [Symbol.asyncDispose]() {
		// A locked stream can't be cancelled, so abort the session instead.
		if (this.locked) {
			this.abortController.abort();
			return;
		}
		await this.cancel("disposed");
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
				const r = await reader.read();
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

	lastObservedTail(): Types.StreamPosition | undefined {
		return this._lastObservedTail
			? fromAPIStreamPosition(this._lastObservedTail)
			: undefined;
	}

	nextReadPosition(): Types.StreamPosition | undefined {
		return this._nextReadPosition
			? fromAPIStreamPosition(this._nextReadPosition)
			: undefined;
	}

	isCaughtUp(): boolean {
		return this.caughtUpTracker.isCaughtUp();
	}

	caughtUp(): Promise<Types.StreamPosition> {
		return this.caughtUpTracker.caughtUp().catch((error) => {
			if (error instanceof S2Error) {
				throw attachErrorContext(error, this.readOp, 1);
			}
			throw error;
		});
	}
}

export class RetryReadSession<Format extends "string" | "bytes" = "string">
	extends BaseRetryReadSession<Types.ReadRecord<Format>, Format>
	implements ReadSessionType<Format>
{
	/**
	 * Open a per-record read session. The transport session is created eagerly, so
	 * `create` rejects if it cannot connect.
	 *
	 * Once `options.signal` aborts, at any point, the session ends with
	 * {@link abortedError}: `create` rejects with it, or reads throw it.
	 * An abort is never retried. Closing `options.sessions` aborts the
	 * session the same way.
	 */
	static create<Format extends "string" | "bytes" = "string">(
		generator: ReadSessionGenerator<Format>,
		args: ReadArgs<Format> = {},
		config?: RetryConfig,
		options?: SessionOptions,
	): Promise<RetryReadSession<Format>> {
		return openInitialTransportSession(
			generator,
			args,
			config,
			options,
			"readSession",
			(session, abort, release, op) =>
				new RetryReadSession<Format>(
					args,
					generator,
					config,
					session,
					abort,
					release,
					op,
				),
		);
	}

	private constructor(
		args: ReadArgs<Format>,
		generator: ReadSessionGenerator<Format>,
		config: RetryConfig | undefined,
		initialSession: TransportReadSession<Format>,
		abort: AbortController,
		release: () => void,
		op?: OpScope,
	) {
		super(
			args,
			generator,
			config,
			initialSession,
			abort,
			release,
			createRecordDeliveryAdapter<Format>(),
			op,
		);
	}
}

export class RetryReadBatchSession<Format extends "string" | "bytes" = "string">
	extends BaseRetryReadSession<Types.ReadBatch<Format>, Format>
	implements ReadBatchSessionType<Format>
{
	/**
	 * Open a batch read session yielding whole non-empty batches as delivered by
	 * the server. The transport session is created eagerly, so `create` rejects
	 * if it cannot connect.
	 *
	 * Once `options.signal` aborts, at any point, the session ends with
	 * {@link abortedError}: `create` rejects with it, or reads throw it.
	 * An abort is never retried. Closing `options.sessions` aborts the
	 * session the same way.
	 */
	static create<Format extends "string" | "bytes" = "string">(
		generator: ReadSessionGenerator<Format>,
		args: ReadArgs<Format> = {},
		config?: RetryConfig,
		options?: SessionOptions,
	): Promise<RetryReadBatchSession<Format>> {
		return openInitialTransportSession(
			generator,
			args,
			config,
			options,
			"readBatchSession",
			(session, abort, release, op) =>
				new RetryReadBatchSession<Format>(
					args,
					generator,
					config,
					session,
					abort,
					release,
					op,
				),
		);
	}

	private constructor(
		args: ReadArgs<Format>,
		generator: ReadSessionGenerator<Format>,
		config: RetryConfig | undefined,
		initialSession: TransportReadSession<Format>,
		abort: AbortController,
		release: () => void,
		op?: OpScope,
	) {
		super(
			args,
			generator,
			config,
			initialSession,
			abort,
			release,
			createBatchDeliveryAdapter<Format>(),
			op,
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
				const draining = isServerDraining(sessionError);
				if (
					!isRetryable(sessionError) ||
					(!draining && this.currentAttempt >= allowedRetries)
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

				if (!draining) {
					this.consecutiveFailures++;
					this.currentAttempt++;
				}
				const delay = draining
					? 0
					: Math.max(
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

				// Reset consecutive failures on success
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

				// Planned drain handoffs. Both errors guarantee no side effects: an
				// advised session refuses new input without writing it, and a
				// draining server acknowledges everything it accepted before ending
				// the session, so anything still unacknowledged was never
				// registered. If the server's drain window lapses instead, the
				// connection drops without `server_draining` and the ordinary
				// ambiguous-disconnect handling below applies.
				const draining = isReconnectAdvised(error) || isServerDraining(error);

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
					!draining &&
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

				// Planned drain handoffs do not consume retry attempts. Repeated
				// handoffs stay bounded because the draining connection has been
				// dropped from the pool and the server refuses new connections once
				// it drains, so a fresh dial either lands elsewhere or fails with an
				// ordinary, budgeted error.
				// Check max attempts (total attempts include initial; retries = max - 1)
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

				await this.recover(
					!draining && !error.hasNoSideEffects(),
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
			result = session.submit(entry.input, () => {
				entry.sent = true;
			});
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
		// Only appends that may have reached the server get the session's error.
		const unsent = attachErrorContext(
			appendSessionClosedError(sessionError),
			this.op,
			1,
		);
		for (const entry of this.inflight) {
			entry.settle(
				err(
					entry.sent || entry.priorUncertainty
						? attachErrorContext(
								withPriorUncertainty(error, entry.priorUncertainty),
								this.op,
								effectiveAttempts,
							)
						: unsent,
				),
			);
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
