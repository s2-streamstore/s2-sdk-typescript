import createDebug from "debug";
import type { RetryConfig, RetryEvent } from "../common.js";
import {
	type AbortedError,
	abortedError,
	describeFailure,
	type FailureContext,
	isReadOnly,
	markReadOnly,
	retryAfterMillis,
	S2Error,
	ServerError,
	TimeoutError,
	ValidationError,
	withPriorUncertainty,
} from "../error.js";
import type { ClientLifecycle } from "./lifecycle.js";
import type { OpenSessions } from "./stream/open-sessions.js";
import { checkInteger, checkMillis } from "./validate.js";

const debugWith = createDebug("s2:retry:with");

/**
 * Default retry configuration.
 */
/** Retry settings with every default filled in. */
export type ResolvedRetryConfig = Required<Omit<RetryConfig, "onRetry">> &
	Pick<RetryConfig, "onRetry">;

export const DEFAULT_RETRY_CONFIG: ResolvedRetryConfig = {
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
	if (merged.onRetry !== undefined && typeof merged.onRetry !== "function") {
		throw new ValidationError("onRetry must be a function");
	}
	if (
		merged.appendRetryPolicy !== "all" &&
		merged.appendRetryPolicy !== "noSideEffects"
	) {
		throw new ValidationError(
			'appendRetryPolicy must be "all" or "noSideEffects"',
		);
	}
}

/**
 * Tells `onRetry` about a failed attempt that is about to be retried. The
 * callback only observes: what it throws or returns never reaches the call
 * or session.
 */
export function notifyRetry(
	config: Pick<RetryConfig, "onRetry">,
	context: FailureContext | undefined,
	event: Pick<RetryEvent, "error" | "attempt" | "maxAttempts" | "delayMillis">,
): void {
	const onRetry = config.onRetry;
	if (!onRetry) {
		return;
	}
	try {
		const returned: unknown = onRetry({
			...event,
			operation: context?.operation ?? "unknown",
			...(context?.basin === undefined ? {} : { basin: context.basin }),
			...(context?.stream === undefined ? {} : { stream: context.stream }),
		});
		// An async callback must not cause an unhandled rejection.
		const then = (returned as { then?: unknown } | null | undefined)?.then;
		if (typeof then === "function") {
			then.call(returned, undefined, () => {});
		}
	} catch (thrown) {
		debugWith("onRetry threw, ignoring: %s", thrown);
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

/** What one attempt of a unary call sends: its signal and the attempt header. */
export type UnaryAttempt = {
	signal: AbortSignal;
	headers: { "s2-attempt": string };
};

export type UnaryCall = {
	/** The caller's signal. Aborting it ends the call without a retry. */
	signal?: AbortSignal;
	/** Ends the call when the client closes. */
	lifecycle?: ClientLifecycle;
	/**
	 * Whether repeating the call after `error` is safe. Reads and calls that
	 * set state always are, which is the default.
	 */
	safeToRepeat?: (config: RetryConfig, error: S2Error) => boolean;
	/**
	 * Remember that a retried attempt may have appended, so a later definite
	 * error is not reported as free of side effects.
	 */
	trackAppendUncertainty?: boolean;
	/** Keep retrying retryable errors past `maxAttempts`. */
	unbounded?: boolean;
	/** Time the server may take on top of `requestTimeoutMillis`. */
	extraTimeoutMillis?: number;
	/** Named in the message of the error the call fails with. */
	context?: FailureContext;
};

/** For a call that changes state and sends no request token. */
export const onlyAfterDefiniteError = (_: RetryConfig, error: S2Error) =>
	error.hasNoSideEffects();

/**
 * Runs a unary call, retrying an attempt whose error is retryable while the
 * retry budget lasts. Each attempt gets its own request timeout.
 *
 * @throws The last attempt's own error
 */
export async function withRetries<T>(
	retryConfig: RetryConfig | undefined,
	fn: (attempt: UnaryAttempt) => Promise<T>,
	call: UnaryCall = {},
): Promise<T> {
	const config = {
		...DEFAULT_RETRY_CONFIG,
		...retryConfig,
	};
	const maxAttempts = Math.max(1, config.maxAttempts);
	const timeoutMillis =
		config.requestTimeoutMillis + (call.extraTimeoutMillis ?? 0);
	const { signal, lifecycle } = call;

	let attempts = 1;
	try {
		lifecycle?.ensureOpen();
		if (signal?.aborted) {
			throw abortedError(undefined, signal.reason);
		}
		return await run();
	} catch (error) {
		throw describeFailure(error, call.context, attempts);
	}

	async function run(): Promise<T> {
		// Set once the caller cancels or the client closes.
		let aborted: AbortedError | undefined;
		const canceled = new AbortController();
		const cancel = (error: AbortedError) => {
			aborted ??= error;
			canceled.abort(aborted);
		};
		const onSignal = () => cancel(abortedError(undefined, signal?.reason));
		signal?.addEventListener("abort", onSignal);
		const unregister = lifecycle?.register(cancel);

		let priorUncertainty = false;
		try {
			for (let retries = 0; ; retries++) {
				attempts = retries + 1;
				const attempt = new AbortController();
				const onCanceled = () => attempt.abort(aborted);
				canceled.signal.addEventListener("abort", onCanceled);
				let timedOut = false;
				// A read's `wait` can make the timeout longer than one timer allows.
				const timer = new AbortController();
				void sleep(timeoutMillis, timer.signal).then(() => {
					if (timer.signal.aborted) return;
					timedOut = true;
					attempt.abort();
				});

				let error: S2Error;
				try {
					const result = await fn({
						signal: attempt.signal,
						headers: { "s2-attempt": String(retries + 1) },
					});
					if (retries > 0) {
						debugWith("succeeded after %d retries", retries);
					}
					return result;
				} catch (thrown) {
					if (aborted) {
						throw withPriorUncertainty(aborted, priorUncertainty);
					}
					// A timeout while reading an error response's body still
					// reports that response.
					if (timedOut && !(thrown instanceof ServerError)) {
						error = new TimeoutError(`no response within ${timeoutMillis} ms`);
						if (thrown instanceof S2Error && isReadOnly(thrown)) {
							markReadOnly(error);
						}
					} else if (thrown instanceof S2Error) {
						error = thrown;
					} else {
						debugWith("non-S2Error thrown, rethrowing immediately: %s", thrown);
						throw thrown;
					}
				} finally {
					timer.abort();
					canceled.signal.removeEventListener("abort", onCanceled);
				}

				const outOfBudget = !call.unbounded && retries + 1 >= maxAttempts;
				if (
					outOfBudget ||
					!isRetryable(error) ||
					!(call.safeToRepeat?.(config, error) ?? true)
				) {
					throw withPriorUncertainty(error, priorUncertainty);
				}
				if (call.trackAppendUncertainty && !error.hasNoSideEffects()) {
					priorUncertainty = true;
				}

				// A server retry-after-ms hint raises the delay, and is not capped
				// by maxBaseDelayMillis.
				const delay = Math.max(
					calculateDelay(
						retries,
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
				notifyRetry(config, call.context, {
					error,
					attempt: retries + 1,
					maxAttempts: call.unbounded ? undefined : maxAttempts,
					delayMillis: delay,
				});
				if (aborted) {
					throw withPriorUncertainty(aborted, priorUncertainty);
				}
				await sleep(delay, canceled.signal);
				if (aborted) {
					throw withPriorUncertainty(aborted, priorUncertainty);
				}
			}
		} finally {
			signal?.removeEventListener("abort", onSignal);
			unregister?.();
		}
	}
}

/** What ends a session early: its caller's signal, or its transport closing. */
export type SessionOptions = {
	/** Named in the message of the error the session fails with. */
	context?: FailureContext;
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
