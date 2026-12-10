import createDebug from "debug";
import type { RetryConfig } from "../common.js";
import {
	abortedError,
	isReconnectAdvised,
	isServerDraining,
	retryAfterMillis,
	S2Error,
	s2Error,
	ValidationError,
	withPriorUncertainty,
} from "../error.js";
import type * as API from "../generated/index.js";

import * as Types from "../types.js";
import { isCommandRecord, meteredBytes } from "../utils.js";

import type { ClientLifecycle } from "./lifecycle.js";
import { FifoQueue } from "./queue.js";
import {
	type CaughtUpBoundary,
	CaughtUpTracker,
} from "./stream/caught-up-tracker.js";
import type { OpenSessions } from "./stream/open-sessions.js";
import type {
	ReadArgs,
	ReadRecord,
	ReadSession as ReadSessionType,
	TransportReadEvent,
	TransportReadSession,
} from "./stream/types.js";

import { checkInteger, checkMillis } from "./validate.js";

const debugWith = createDebug("s2:retry:with");
const debugRead = createDebug("s2:retry:read");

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
 * Convert generated StreamPosition to SDK StreamPosition.
 */
function toSDKStreamPosition(pos: API.StreamPosition): Types.StreamPosition {
	return {
		seqNum: pos.seq_num,
		timestamp: pos.timestamp,
	};
}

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

/** Checks client timeout and retry settings, with defaults applied. */
export function validateRetryConfig(config: RetryConfig): void {
	const merged = { ...DEFAULT_RETRY_CONFIG };
	for (const [key, value] of Object.entries(config)) {
		if (value !== undefined) {
			(merged as Record<string, unknown>)[key] = value;
		}
	}
	checkInteger("maxAttempts", merged.maxAttempts, { min: 1 });
	checkMillis("minBaseDelayMillis", merged.minBaseDelayMillis);
	checkMillis("maxBaseDelayMillis", merged.maxBaseDelayMillis);
	if (merged.maxBaseDelayMillis < merged.minBaseDelayMillis) {
		throw new ValidationError(
			"maxBaseDelayMillis must be at least minBaseDelayMillis",
		);
	}
	checkMillis("requestTimeoutMillis", merged.requestTimeoutMillis, {
		positive: true,
	});
	checkMillis("connectionTimeoutMillis", merged.connectionTimeoutMillis, {
		positive: true,
	});
	if (
		merged.appendRetryPolicy !== "all" &&
		merged.appendRetryPolicy !== "noSideEffects"
	) {
		throw new ValidationError(
			'appendRetryPolicy must be "all" or "noSideEffects"',
		);
	}
}

/** Whether repeating the failed call might succeed. */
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

const MAX_TIMEOUT_MILLIS = 0x7fffffff;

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
			clearTimeout(timer);
			signal?.removeEventListener("abort", wake);
			resolve();
		};
		// setTimeout fires after 1ms for a delay over 2^31-1 ms, so a longer
		// wait is taken in chunks.
		const tick = () => {
			// Written so that a NaN delay still ends in a timer.
			if (!(ms > MAX_TIMEOUT_MILLIS)) {
				timer = setTimeout(wake, ms);
				return;
			}
			ms -= MAX_TIMEOUT_MILLIS;
			timer = setTimeout(tick, MAX_TIMEOUT_MILLIS);
		};
		let timer: ReturnType<typeof setTimeout>;
		tick();
		signal?.addEventListener("abort", wake);
	});
}

/**
 * Executes an async function with automatic retry logic for transient failures.
 *
 * @param retryConfig Retry configuration (max attempts, backoff duration)
 * @param fn The async function to execute
 * @param signal The caller's abort signal; aborting ends the wait before a retry
 * @param isPolicyCompliant Additional per-error retry gate (append retry policy)
 * @param trackAppendUncertainty When set, remember that a retried attempt may
 *   have taken effect so a later definite error is not reported as side-effect free
 * @returns The result of the function
 * @throws The last error if all retry attempts are exhausted
 */
export async function withRetries<T>(
	retryConfig: RetryConfig | undefined,
	fn: () => Promise<T>,
	signal?: AbortSignal,
	isPolicyCompliant: (config: RetryConfig, error: S2Error) => boolean = () =>
		true,
	trackAppendUncertainty: boolean = false,
): Promise<T> {
	const config = {
		...DEFAULT_RETRY_CONFIG,
		...retryConfig,
	};

	// Enforce minimum of 1 attempt (1 = no retries)
	if (config.maxAttempts < 1) config.maxAttempts = 1;

	let lastError: S2Error | undefined = undefined;
	let priorUncertainty = false;

	// attemptNo is 1-based: 1..maxAttempts
	for (let attemptNo = 1; attemptNo <= config.maxAttempts; attemptNo++) {
		try {
			const result = await fn();
			if (attemptNo > 1) {
				debugWith("succeeded after %d retries", attemptNo - 1);
			}
			return result;
		} catch (error) {
			// withRetry only handles S2Errors (withS2Error should be called first)
			if (!(error instanceof S2Error)) {
				debugWith("non-S2Error thrown, rethrowing immediately: %s", error);
				throw error;
			}

			lastError = error;

			// Don't retry if this is the last attempt
			if (attemptNo === config.maxAttempts) {
				debugWith("max attempts exhausted, throwing error");
				break;
			}

			// Check if error is retryable
			if (!isPolicyCompliant(config, lastError) || !isRetryable(lastError)) {
				debugWith("error not retryable, throwing immediately");
				throw withPriorUncertainty(error, priorUncertainty);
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
				throw withPriorUncertainty(abortedError(), priorUncertainty);
			}
		}
	}

	if (lastError !== undefined) {
		throw withPriorUncertainty(lastError, priorUncertainty);
	}
	throw lastError;
}

/** What ends a session early: its caller's signal, or its transport closing. */
export type SessionOptions = {
	signal?: AbortSignal;
	sessions?: OpenSessions;
	lifecycle?: ClientLifecycle;
};

/**
 * Calls `onAbort` when `options.signal` aborts, or throws {@link abortedError}
 * if it already has, and `onClose` when `options.sessions` close. Returns a
 * function that detaches both.
 */
export function attachSession(
	options: SessionOptions | undefined,
	onAbort: (reason?: unknown) => void,
	onClose: () => unknown = onAbort,
): () => void {
	const signal = options?.signal;
	if (signal?.aborted) {
		throw abortedError();
	}
	const unregisterClient = options?.lifecycle?.register(onAbort);
	const unregister = options?.sessions?.register(onClose);
	const onSignal = () => onAbort(signal?.reason);
	signal?.addEventListener("abort", onSignal);
	return () => {
		signal?.removeEventListener("abort", onSignal);
		unregister?.();
		unregisterClient?.();
	};
}

/** Opens a transport read session. `signal` aborts when the session ends early. */
type ReadSessionGenerator<Format extends "string" | "bytes"> = (
	args: ReadArgs<Format>,
	signal: AbortSignal,
) => Promise<TransportReadSession<Format>>;

type ReadDelivery<Format extends "string" | "bytes"> = {
	records: Types.ReadRecord<Format>[];
	next: number;
	boundary?: CaughtUpBoundary;
	onDrained?: () => void;
};

export class RetryReadSession<Format extends "string" | "bytes" = "string">
	extends ReadableStream<Types.ReadRecord<Format>>
	implements ReadSessionType<Format>
{
	private _nextReadPosition: API.StreamPosition | undefined = undefined;
	private _lastObservedTail: API.StreamPosition | undefined = undefined;
	private _lastTailAtMs: number | undefined = undefined;

	private _recordsRead: number = 0;
	private _bytesRead: number = 0;

	private readonly caughtUpTracker: CaughtUpTracker;
	private readonly abortController: AbortController;

	/**
	 * Open a read session. The transport session is created eagerly, so
	 * `create` rejects if it cannot connect.
	 *
	 * Once `options.signal` aborts, at any point, the session ends with
	 * {@link abortedError}: `create` rejects with it, or reads throw it.
	 * An abort is never retried. Closing `options.sessions` aborts the
	 * session the same way.
	 */
	static async create<Format extends "string" | "bytes" = "string">(
		generator: ReadSessionGenerator<Format>,
		args: ReadArgs<Format> = {},
		config?: RetryConfig,
		options?: SessionOptions,
	) {
		const retryConfig = {
			...DEFAULT_RETRY_CONFIG,
			...config,
		};

		// Ends this session. Transport attempts get its signal so an abort
		// also cancels a request that is still connecting.
		const abort = new AbortController();
		const release = attachSession(options, () => abort.abort());

		try {
			let attempt = 0;
			while (true) {
				if (abort.signal.aborted) {
					throw abortedError();
				}
				let session: TransportReadSession<Format>;
				try {
					session = await generator(args, abort.signal);
				} catch (err) {
					if (abort.signal.aborted) {
						throw abortedError();
					}
					const error = s2Error(err);
					const draining = isServerDraining(error);

					const effectiveMax = Math.max(1, retryConfig.maxAttempts);
					if (isRetryable(error) && (draining || attempt < effectiveMax - 1)) {
						const delay = draining
							? 0
							: calculateDelay(
									attempt,
									retryConfig.minBaseDelayMillis,
									retryConfig.maxBaseDelayMillis,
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
					throw error;
				}
				if (abort.signal.aborted) {
					await session.cancel("aborted").catch(() => {});
					throw abortedError();
				}
				return new RetryReadSession<Format>(
					args,
					generator,
					config,
					session,
					abort,
					release,
				);
			}
		} catch (err) {
			release();
			throw err;
		}
	}

	private constructor(
		args: ReadArgs<Format>,
		generator: ReadSessionGenerator<Format>,
		config: RetryConfig | undefined,
		initialSession: TransportReadSession<Format>,
		abort: AbortController,
		release: () => void,
	) {
		const abortSignal = abort.signal;
		const retryConfig = {
			...DEFAULT_RETRY_CONFIG,
			...config,
		};
		const format = (args?.as ?? "string") as Format;
		const caughtUpTracker = new CaughtUpTracker();
		let session: TransportReadSession<Format> | undefined = initialSession;
		let currentReader:
			| ReadableStreamDefaultReader<TransportReadEvent<Format>>
			| undefined;
		let cancelled = false;
		const deliveries = new FifoQueue<ReadDelivery<Format>>();
		let wakePull: (() => void) | undefined;
		let resolvePendingDelivery: (() => void) | undefined;
		let pumpDone = false;
		let pumpError: S2Error | undefined;
		// The pump stops quietly: a cancel needs no error, and an abort has
		// already failed the pump.
		const stopped = () => cancelled || abortSignal.aborted;

		const wake = () => {
			const resolve = wakePull;
			wakePull = undefined;
			resolve?.();
		};
		const enqueueBatch = async (
			records: Types.ReadRecord<Format>[],
			boundary?: CaughtUpBoundary,
		) => {
			if (!boundary) {
				if (records.length > 0) {
					deliveries.push({ records, next: 0 });
					wake();
				}
				return;
			}
			await new Promise<void>((onDrained) => {
				resolvePendingDelivery = onDrained;
				if (records.length === 0 && deliveries.length === 0) {
					boundary.markDelivered();
					onDrained();
					return;
				}
				deliveries.push({
					records,
					next: 0,
					boundary,
					onDrained,
				});
				wake();
			});
			resolvePendingDelivery = undefined;
		};
		const failPump = (
			error: S2Error,
			options?: { discardBuffered?: boolean },
		) => {
			if (!options?.discardBuffered && pumpError) {
				return;
			}
			if (options?.discardBuffered) {
				deliveries.clear();
			}
			caughtUpTracker.end(error);
			pumpError = error;
			resolvePendingDelivery?.();
			wake();
			if (options?.discardBuffered) {
				release();
			}
		};
		const handlePumpError = (error: unknown) => {
			if (!cancelled) {
				failPump(s2Error(error));
			}
		};
		const cancelTransport = async (reason: unknown) => {
			try {
				// Cancel through the locked reader so the transport stream closes.
				if (currentReader) {
					await currentReader.cancel(reason);
				} else {
					await session?.cancel(reason);
				}
			} catch (err) {
				if (!hasErrorCode(err, "ERR_INVALID_STATE")) {
					throw err;
				}
			}
		};
		// Also after the pump is done or failed: records it fetched may still be unread.
		abortSignal.addEventListener("abort", () => {
			if (cancelled) {
				return;
			}
			failPump(abortedError(), { discardBuffered: true });
			void cancelTransport("aborted").catch(() => {});
		});

		const pump = async () => {
			let nextArgs = { ...args } as ReadArgs<Format>;
			const baselineCount = args?.count;
			const baselineBytes = args?.bytes;
			const baselineWait = args?.wait;
			let attempt = 0;

			while (true) {
				if (stopped()) {
					return;
				}

				if (!session) {
					debugRead("starting read session with args: %o", nextArgs);

					try {
						session = await generator(nextArgs, abortSignal);
						if (stopped()) {
							try {
								await session.cancel?.("cancelled");
							} catch {}
							return;
						}
					} catch (err) {
						if (stopped()) {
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
								: calculateDelay(
										attempt,
										retryConfig.minBaseDelayMillis,
										retryConfig.maxBaseDelayMillis,
									);
							debugRead(
								"connection error, will retry after %dms, error=%s",
								delay,
								error.name,
							);
							await sleep(delay, abortSignal);
							if (!draining) {
								attempt++;
							}
							continue;
						}

						debugRead("connection error not retryable: %s", error);
						failPump(error);
						return;
					}
				}

				const reader = session.getReader();
				currentReader = reader;

				while (true) {
					if (stopped()) {
						return;
					}
					let read: Awaited<ReturnType<typeof reader.read>>;
					try {
						read = await reader.read();
					} catch (err) {
						const error = s2Error(err);
						debugRead(
							"transport stream threw, normalized error=%s message=%s",
							error.name,
							error.message,
						);
						read = {
							done: false,
							value: { ok: false, error },
						};
					}
					if (abortSignal.aborted) {
						return;
					}
					const { done, value: result } = read;
					try {
						const tail = session.lastObservedTail?.();
						if (tail) {
							this._lastObservedTail = tail;
							this._lastTailAtMs = performance.now();
						}
					} catch {}
					if (done || cancelled) {
						reader.releaseLock();
						currentReader = undefined;
						caughtUpTracker.end();
						pumpDone = true;
						wake();
						return;
					}

					if (!result.ok) {
						reader.releaseLock();
						currentReader = undefined;
						const error = result.error;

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
								// Only one start position may be set.
								delete nextArgs.timestamp;
								delete nextArgs.tail_offset;
							}
							const delay = draining
								? 0
								: calculateDelay(
										attempt,
										retryConfig.minBaseDelayMillis,
										retryConfig.maxBaseDelayMillis,
									);
							if (baselineCount !== undefined) {
								nextArgs.count = Math.max(0, baselineCount - this._recordsRead);
							}
							if (baselineBytes !== undefined) {
								nextArgs.bytes = Math.max(0, baselineBytes - this._bytesRead);
							}
							// Avoid a useless reconnect for a read that was already
							// satisfied when the advice arrived.
							if (draining && (nextArgs.count === 0 || nextArgs.bytes === 0)) {
								debugRead("read limits reached on server advice");
								try {
									await session.cancel?.("limits reached");
								} catch {}
								session = undefined;
								caughtUpTracker.end();
								pumpDone = true;
								wake();
								return;
							}
							// After observing a tail, subtract elapsed time and retry delay.
							if (baselineWait !== undefined) {
								if (this._lastTailAtMs !== undefined) {
									const elapsedSeconds =
										(performance.now() - this._lastTailAtMs) / 1000;
									nextArgs.wait = Math.max(
										0,
										Math.floor(baselineWait - (elapsedSeconds + delay / 1000)),
									);
								} else {
									nextArgs.wait = baselineWait;
								}
							}
							caughtUpTracker.reconnect();

							try {
								await session.cancel?.("retry");
							} catch {}

							session = undefined;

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
							await sleep(delay, abortSignal);
							if (!draining) {
								attempt++;
							}
							break;
						}

						debugRead("error in retry loop: %s", error);
						failPump(error);
						return;
					}

					const { records, tail } = result.batch;
					// Any batch — records or an empty heartbeat tail — proves the
					// session is healthy and restores the retry budget.
					attempt = 0;
					const lastRecord = records.at(-1);
					const boundary = caughtUpTracker.observeBatch({
						recordCount: records.length,
						lastSeqNum: lastRecord?.seq_num,
						tail: tail ? toSDKStreamPosition(tail) : undefined,
					});
					// An empty batch with a tail still resolves a timestamp or
					// tail-relative start. Anchoring here keeps a reconnect from
					// evaluating the original start against a newer tail and
					// skipping or re-reading records appended in between.
					if (records.length === 0 && tail) {
						this._nextReadPosition = {
							seq_num: tail.seq_num,
							timestamp: tail.timestamp,
						};
					}
					const visibleRecords: Types.ReadRecord<Format>[] = [];
					for (const record of records) {
						this._nextReadPosition = {
							seq_num: record.seq_num + 1,
							timestamp: record.timestamp,
						};
						this._recordsRead++;
						this._bytesRead += meteredBytes(record);
						if (!(args?.ignore_command_records && isCommandRecord(record))) {
							visibleRecords.push(toSDKReadRecord(record, format));
						}
					}
					await enqueueBatch(visibleRecords, boundary);
				}
			}
		};
		const finishDelivery = (delivery: ReadDelivery<Format>) => {
			delivery.boundary?.markDelivered();
			delivery.onDrained?.();
		};

		super(
			{
				start: () => {
					queueMicrotask(() => void pump().catch(handlePumpError));
				},
				pull: async (controller) => {
					while (!cancelled) {
						if (abortSignal.aborted) {
							controller.error(pumpError ?? abortedError());
							return;
						}
						const delivery = deliveries.peek();
						if (delivery) {
							let delivered = false;
							if (delivery.next < delivery.records.length) {
								controller.enqueue(delivery.records[delivery.next++]!);
								delivered = true;
							}
							if (delivery.next === delivery.records.length) {
								deliveries.shift();
								finishDelivery(delivery);
							}
							if (delivered) {
								while (deliveries.peek()?.records.length === 0) {
									finishDelivery(deliveries.shift()!);
								}
								return;
							}
							continue;
						}
						if (pumpError) {
							controller.error(pumpError);
							release();
							return;
						}
						if (pumpDone) {
							controller.close();
							release();
							return;
						}
						await new Promise<void>((resolve) => {
							wakePull = resolve;
						});
					}
				},
				cancel: async (reason) => {
					cancelled = true;
					caughtUpTracker.end();
					pumpDone = true;
					deliveries.clear();
					resolvePendingDelivery?.();
					resolvePendingDelivery = undefined;
					wake();
					release();
					await cancelTransport(reason);
				},
			},
			{ highWaterMark: 0 },
		);
		this.caughtUpTracker = caughtUpTracker;
		this.abortController = abort;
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
	[Symbol.asyncIterator](): AsyncIterableIterator<Types.ReadRecord<Format>> {
		const proto = ReadableStream.prototype as ReadableStreamWithAsyncIterator<
			Types.ReadRecord<Format>
		>;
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
			? toSDKStreamPosition(this._lastObservedTail)
			: undefined;
	}

	nextReadPosition(): Types.StreamPosition | undefined {
		return this._nextReadPosition
			? toSDKStreamPosition(this._nextReadPosition)
			: undefined;
	}

	isCaughtUp(): boolean {
		return this.caughtUpTracker.isCaughtUp();
	}

	caughtUp(): Promise<Types.StreamPosition> {
		return this.caughtUpTracker.caughtUp();
	}
}
