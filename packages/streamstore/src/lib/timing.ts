import createDebug from "debug";
import { ValidationError } from "../error.js";
import type { AppendAck } from "../types.js";

const debugTiming = createDebug("s2:timing");

/** Operation kind reported on an {@link AppendTimingEvent} (A10). */
export type AppendTimingOperation = "append" | "appendSession" | "producer";

/** Operation kind reported on a {@link ReadTimingEvent} (R11). */
export type ReadTimingOperation = "read" | "readSession" | "readBatchSession";

/**
 * Per-record monotonic instants captured on a {@link Producer} (A10).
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

/**
 * Monotonic lifecycle timing event emitted once per durably acknowledged logical
 * batch by {@link TimingConfig.onAppend} (A10).
 *
 * Instants are millisecond readings from `performance.now()` (comparable within
 * one JavaScript realm/worker) and satisfy
 * `submittedAt <= acceptedAt <= firstSentAt <= sentAt <= ackedAt`.
 */
export type AppendTimingEvent = {
	/** Operation that produced this ack (`"append"`, `"appendSession"`, or `"producer"`). */
	readonly operation: AppendTimingOperation;
	/** Basin name, when known on the handle. */
	readonly basin?: string;
	/** Stream name. */
	readonly stream: string;
	/** Validated acknowledgment for this batch (`start`, `end`, `tail`). */
	readonly ack: AppendAck;
	/** Total metered bytes of the batch (D3). */
	readonly meteredBytes: number;
	/** Number of records in the batch. */
	readonly numRecords: number;
	/**
	 * Monotonic instant when the batch was submitted:
	 * - on `append()` and `AppendSession`: when `submit()` / `append()` took effect (before capacity wait);
	 * - on `Producer`: when the batch completed under A5 / A5d and was handed to the owned `AppendSession`.
	 */
	readonly submittedAt: number;
	/**
	 * Monotonic instant when the batch was accepted after A4a capacity was granted
	 * (`submittedAt === acceptedAt` on `append()` and `Producer` batches).
	 */
	readonly acceptedAt: number;
	/**
	 * Monotonic instant captured immediately before the SDK first handed any of
	 * the batch's bytes to the transport on any attempt (on unary calls and
	 * `fetch`, handoff to the HTTP stack).
	 */
	readonly firstSentAt: number;
	/**
	 * Monotonic instant captured immediately before the SDK first handed any of
	 * the batch's bytes to the transport on the winning attempt whose ack settled it.
	 */
	readonly sentAt: number;
	/** Monotonic instant when the valid `AppendAck` was received and passed A1 validation. */
	readonly ackedAt: number;
	/**
	 * Number of attempts on which the batch was handed to the transport (`>= 1`;
	 * counts resends from both retries and T6b handovers).
	 */
	readonly sendAttempts: number;
	/** Per-record timings in batch order (populated on `Producer` only). */
	readonly records?: readonly RecordTiming[];
};

/** Half-open `[start, end)` contiguous sequence-number range (R11). */
export type SeqNumRange = {
	/** First sequence number in the contiguous range (inclusive). */
	readonly start: number;
	/** One past the last sequence number in the contiguous range (exclusive). */
	readonly end: number;
};

/**
 * Monotonic delivery timing event emitted once per decoded non-empty batch by
 * {@link TimingConfig.onRead} (R11).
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
	/** Total metered bytes of those records (D3). */
	readonly meteredBytes: number;
	/**
	 * 1-based attempt number (`T4`, `E7`) that delivered this batch, captured
	 * before `T5a` resets the session budget (`> 1` on the first batch delivered
	 * after one or more retries).
	 */
	readonly attempt: number;
	/** Monotonic instant when the batch finished decoding (and passed R6 validation on sessions). */
	readonly receivedAt: number;
};

/**
 * Opt-in synchronous timing observer configuration (A10, R11).
 *
 * Inherited by derived handles when left unset (`undefined`), replaced (never
 * chained) when set to a function, and explicitly suppressed with zero timing
 * overhead when set to `null` (C13).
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

/** @internal Normalized timing callbacks with `null` already resolved to `undefined`. */
export type ResolvedTimingConfig = {
	readonly onAppend?: (event: AppendTimingEvent) => void;
	readonly onRead?: (event: ReadTimingEvent) => void;
};

/** @internal Validate and merge a {@link TimingConfig} override against an optional parent. */
export function resolveTimingConfig(
	timing: TimingConfig | undefined,
	parent?: ResolvedTimingConfig,
): ResolvedTimingConfig | undefined {
	if (timing === undefined) {
		return parent;
	}
	if (!timing || typeof timing !== "object" || Array.isArray(timing)) {
		throw new ValidationError("timing must be an object");
	}
	const { onAppend: rawAppend, onRead: rawRead } = timing;
	if (
		rawAppend !== undefined &&
		rawAppend !== null &&
		typeof rawAppend !== "function"
	) {
		throw new ValidationError(
			"timing.onAppend must be a function, null, or undefined",
		);
	}
	if (
		rawRead !== undefined &&
		rawRead !== null &&
		typeof rawRead !== "function"
	) {
		throw new ValidationError(
			"timing.onRead must be a function, null, or undefined",
		);
	}
	const onAppend =
		rawAppend === undefined
			? parent?.onAppend
			: rawAppend === null
				? undefined
				: rawAppend;
	const onRead =
		rawRead === undefined
			? parent?.onRead
			: rawRead === null
				? undefined
				: rawRead;
	if (!onAppend && !onRead) {
		return undefined;
	}
	return { onAppend, onRead };
}

/** @internal Invoke an opt-in timing callback safely per T11/E8/A10/R11. */
export function invokeTimingCallback<T>(
	callback: ((event: T) => void) | undefined,
	makeEvent: () => NoInfer<T>,
	label: "onAppend" | "onRead",
): void {
	if (!callback) return;
	const event = makeEvent();
	try {
		const result: unknown = callback(event);
		if (
			result !== null &&
			(typeof result === "object" || typeof result === "function") &&
			typeof (result as { then?: unknown }).then === "function"
		) {
			void Promise.resolve(result).catch((err) => {
				debugTiming("%s async callback rejected; ignoring: %O", label, err);
			});
		}
	} catch (err) {
		debugTiming("%s callback threw; ignoring: %O", label, err);
	}
}

/** @internal Log at debug level when a defensive monotonic fallback clamp is used. */
export function logTimingFallback(reason: string): void {
	debugTiming("timing fallback applied: %s", reason);
}

/** @internal Build ordered maximal contiguous half-open `[start, end)` ranges from non-empty sorted records. */
export function computeSeqNumRanges(
	records: readonly { readonly seq_num?: number; readonly seqNum?: number }[],
): SeqNumRange[] {
	const ranges: SeqNumRange[] = [];
	let start = -1;
	let end = -1;
	for (const record of records) {
		const seq = record.seq_num ?? record.seqNum!;
		if (start === -1) {
			start = seq;
			end = seq + 1;
		} else if (seq === end) {
			end = seq + 1;
		} else {
			ranges.push({ start, end });
			start = seq;
			end = seq + 1;
		}
	}
	if (start !== -1) {
		ranges.push({ start, end });
	}
	return ranges;
}
