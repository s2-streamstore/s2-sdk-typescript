import createDebug from "debug";
import type { RetryConfig } from "../common.js";
import {
	abortedError,
	retryAfterMillis,
	S2Error,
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
