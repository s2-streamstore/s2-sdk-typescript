import createDebug from "debug";
import { ValidationError } from "../error.js";
import type { AppendAck } from "../types.js";

const debugTiming = createDebug("s2:timing");

/** Operation kind reported on an {@link AppendTimingEvent}. */
export type AppendTimingOperation = "append" | "appendSession" | "producer";

/** Operation kind reported on a {@link ReadTimingEvent}. */
export type ReadTimingOperation = "read" | "readSession" | "readBatchSession";

/**
 * Per-record monotonic instants captured on a {@link Producer}.
 *
 * Instants are millisecond readings from `performance.now()` (comparable within
 * one JavaScript realm/worker) and satisfy `submittedAt <= acceptedAt <= event.submittedAt`.
 */
export type RecordTiming = {
	/** Assigned sequence number of this record within the acknowledged batch. */
	readonly seqNum: number;
	/** Monotonic instant when `Producer.submit()` (or `writable.write()`) took effect. */
	readonly submittedAt: number;
	/** Monotonic instant when the record was accepted after `maxUnackedBytes` capacity was granted. */
	readonly acceptedAt: number;
};

type AppendTimingEventBase = {
	/** Basin name, when known on the handle. */
	readonly basin?: string;
	/** Stream name. */
	readonly stream: string;
	/** Validated acknowledgment for this batch (`start`, `end`, `tail`). */
	readonly ack: AppendAck;
	/** Total metered bytes of the batch. */
	readonly meteredBytes: number;
	/** Number of records in the batch. */
	readonly numRecords: number;
	/**
	 * Monotonic instant when the batch was submitted:
	 * - on `append()` and `AppendSession`: when `submit()` / `append()` took effect (before capacity wait);
	 * - on `Producer`: when the batch completed (including blocked-dispatch packing) and was handed to the owned `AppendSession`.
	 */
	readonly submittedAt: number;
	/**
	 * Monotonic instant when the batch was accepted after `maxUnackedBytes` capacity was granted
	 * (`submittedAt === acceptedAt` on `append()` and `Producer` batches).
	 */
	readonly acceptedAt: number;
	/**
	 * Monotonic instant captured immediately before the SDK first handed any of
	 * the batch's bytes to the transport on any attempt (on transports that do
	 * not expose body handoff separately, such as plain `fetch`, when the
	 * request is handed to the HTTP stack).
	 */
	readonly firstSentAt: number;
	/**
	 * Monotonic instant captured immediately before the SDK first handed any of
	 * the batch's bytes to the transport on the winning attempt whose ack settled it.
	 */
	readonly sentAt: number;
	/** Monotonic instant when the valid `AppendAck` was received and validated. */
	readonly ackedAt: number;
	/**
	 * Number of attempts on which the batch was handed to the transport (`>= 1`;
	 * counts resends from retries and reconnect handovers).
	 */
	readonly sendAttempts: number;
};

/**
 * Monotonic lifecycle timing event emitted once per durably acknowledged logical
 * batch by {@link TimingConfig.onAppend}.
 *
 * Instants are millisecond readings from `performance.now()` (comparable within
 * one JavaScript realm/worker) and satisfy
 * `submittedAt <= acceptedAt <= firstSentAt <= sentAt <= ackedAt`.
 */
export type AppendTimingEvent =
	| (AppendTimingEventBase & {
			/** Operation that produced this ack (`"append"` or `"appendSession"`). */
			readonly operation: "append" | "appendSession";
			/** Populated on `Producer` events only. */
			readonly records?: undefined;
	  })
	| (AppendTimingEventBase & {
			/** Operation that produced this ack (`"producer"`). */
			readonly operation: "producer";
			/** Per-record timings in batch order. */
			readonly records: readonly RecordTiming[];
	  });

/** Half-open `[start, end)` contiguous sequence-number range. */
export type SeqNumRange = {
	/** First sequence number in the contiguous range (inclusive). */
	readonly start: number;
	/** One past the last sequence number in the contiguous range (exclusive). */
	readonly end: number;
};

/**
 * Monotonic delivery timing event emitted once per decoded non-empty batch by
 * {@link TimingConfig.onRead}.
 *
 * `receivedAt` is a millisecond reading from the same `performance.now()` clock
 * as {@link AppendTimingEvent} (comparable within one JavaScript realm/worker).
 */
export type ReadTimingEvent = {
	/** Operation that delivered this batch (`"read"`, `"readSession"`, or `"readBatchSession"`). */
	readonly operation: ReadTimingOperation;
	/** Basin name, when known on the handle. */
	readonly basin?: string;
	/** Stream name. */
	readonly stream: string;
	/**
	 * Ordered, maximal contiguous half-open `[start, end)` ranges of the batch's
	 * delivered sequence numbers (normally a single range). When
	 * `ignoreCommandRecords` is set, hidden command records are excluded.
	 */
	readonly seqNumRanges: readonly SeqNumRange[];
	/** Count of records in the batch (`>= 1`, excluding records hidden by `ignoreCommandRecords`). */
	readonly numRecords: number;
	/** Total metered bytes of those records. */
	readonly meteredBytes: number;
	/**
	 * 1-based attempt number that delivered this batch, captured before the
	 * retry budget resets (`> 1` on the first batch delivered after one or more
	 * retries).
	 */
	readonly attempt: number;
	/** Monotonic instant when the batch finished decoding (and passed session validation). */
	readonly receivedAt: number;
};

/**
 * Opt-in synchronous timing observer configuration.
 *
 * Inherited by derived handles when left unset (`undefined`), replaced (never
 * chained) when set to a function, and explicitly suppressed (avoiding timing
 * clock reads) when set to `null`.
 */
export type TimingConfig = {
	/**
	 * Synchronous callback invoked once per durably acknowledged logical batch
	 * (`append()`, `AppendSession`, or `Producer`).
	 *
	 * Pass `null` on a derived handle to suppress an inherited callback.
	 */
	readonly onAppend?: ((event: AppendTimingEvent) => void) | null;
	/**
	 * Synchronous callback invoked once per decoded non-empty read batch
	 * (`read()`, `ReadSession`, or `ReadBatchSession`).
	 *
	 * Pass `null` on a derived handle to suppress an inherited callback.
	 */
	readonly onRead?: ((event: ReadTimingEvent) => void) | null;
};

/** @internal Validate `timing` and fill callbacks left unset from `parent`. */
export function resolveTimingConfig(
	timing: TimingConfig | undefined,
	parent?: TimingConfig,
	required = false,
): TimingConfig | undefined {
	if (timing === undefined) {
		if (required) throw new ValidationError("timing must be an object");
		return parent;
	}
	if (!timing || typeof timing !== "object" || Array.isArray(timing)) {
		throw new ValidationError("timing must be an object");
	}
	for (const key of Object.keys(timing)) {
		if (
			key !== "onAppend" &&
			key !== "onRead" &&
			(timing as Record<string, unknown>)[key] !== undefined
		) {
			throw new ValidationError(
				`Invalid timing: unrecognized property ${JSON.stringify(key)}`,
			);
		}
	}
	const { onAppend = parent?.onAppend, onRead = parent?.onRead } = timing;
	for (const [key, callback] of Object.entries({ onAppend, onRead })) {
		if (callback != null && typeof callback !== "function") {
			throw new ValidationError(`timing.${key} must be a function or null`);
		}
	}
	if (!onAppend && !onRead) return undefined;
	return {
		onAppend: onAppend ?? undefined,
		onRead: onRead ?? undefined,
	};
}

function describeObserverError(error: unknown): string {
	if (error instanceof Error) {
		try {
			return typeof error.name === "string" && error.name
				? error.name
				: "Error";
		} catch {
			return "Error";
		}
	}
	return typeof error;
}

/** @internal Invoke an observer; sync and async failures never reach the SDK (T11, E8). */
export function notifyTiming<T>(callback: (event: T) => void, event: T): void {
	const ignore = (error: unknown) => {
		try {
			debugTiming(
				"callback failed (%s); ignoring",
				describeObserverError(error),
			);
		} catch {
			// Debug logging must never escape observer containment.
		}
	};
	try {
		const result: unknown = callback(event);
		if (
			result !== null &&
			(typeof result === "object" || typeof result === "function")
		) {
			// Assimilate through an SDK-owned Promise so `result.then` is read once
			// and an overridden `result.catch` cannot escape.
			new Promise((resolve) => resolve(result)).then(undefined, ignore);
		}
	} catch (error) {
		ignore(error);
	}
}

/** @internal The batch instants of an {@link AppendTimingEvent}. */
export type AppendInstants = Pick<
	AppendTimingEventBase,
	| "submittedAt"
	| "acceptedAt"
	| "firstSentAt"
	| "sentAt"
	| "ackedAt"
	| "sendAttempts"
>;

/** @internal Monotonic clock for one logical append batch (A10). */
export class AppendTimer {
	private firstSentAt?: number;
	private sentAt?: number;
	private sendAttempts = 0;

	constructor(
		readonly submittedAt = performance.now(),
		readonly acceptedAt = submittedAt,
	) {}

	onSend(): void {
		this.sentAt = performance.now();
		this.firstSentAt ??= this.sentAt;
		this.sendAttempts++;
	}

	acked(): AppendInstants {
		if (this.sendAttempts === 0) {
			debugTiming("append settled without onSend hook");
		}
		const { submittedAt, acceptedAt } = this;
		const { firstSentAt = acceptedAt, sentAt = firstSentAt } = this;
		return {
			submittedAt,
			acceptedAt,
			firstSentAt,
			sentAt,
			ackedAt: performance.now(),
			sendAttempts: Math.max(1, this.sendAttempts),
		};
	}
}

/** @internal Ordered, maximal contiguous half-open ranges covering ascending `seqNums`. */
export function seqNumRanges(seqNums: Iterable<number>): SeqNumRange[] {
	const ranges: { start: number; end: number }[] = [];
	for (const seqNum of seqNums) {
		const last = ranges.at(-1);
		if (last?.end === seqNum) last.end++;
		else ranges.push({ start: seqNum, end: seqNum + 1 });
	}
	return ranges;
}
