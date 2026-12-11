import createDebug from "debug";
import type { RetryConfig } from "../common.js";
import {
	type AbortedError,
	ConnectionLostError,
	describeFailure,
	type FailureContext,
	isServerDraining,
	ProtocolError,
	retryAfterMillis,
	type S2Error,
	s2Error,
} from "../error.js";
import type * as API from "../generated/index.js";
import { isCommandRecord, meteredBytes } from "../utils.js";
import {
	calculateDelay,
	DEFAULT_RETRY_CONFIG,
	notifyRetry,
	type ResolvedRetryConfig,
} from "./retry.js";
import type { ReadArgs, ReadRecord } from "./stream/types.js";

const debug = createDebug("s2:read");

/** Reconnect advice is acted on at most once in this long. */
const RECONNECT_ADVICE_COOLDOWN_MILLIS = 60_000;

/** One message of a read response: a record batch, or a heartbeat if empty. */
export type ReadMessage<Format extends "string" | "bytes"> = {
	records: ReadRecord<Format>[];
	tail?: API.StreamPosition;
	reconnectAdvised?: boolean;
};

/** One read request and its response. */
export interface ReadAttempt<Format extends "string" | "bytes"> {
	/**
	 * The next message, or undefined once the response ends cleanly. Rejects
	 * with the error that ended the response.
	 */
	next(): Promise<ReadMessage<Format> | undefined>;
	/** Cancels the request. */
	end(): void;
}

/** Opens a request whose `s2-attempt` header is `attempt`. */
export type OpenReadAttempt<Format extends "string" | "bytes"> = (
	args: ReadArgs<Format>,
	attempt: number,
) => ReadAttempt<Format>;

import type { ReadRetryPolicy } from "../types.js";

export type { ReadRetryPolicy };

export type ReadCoreConfig = {
	retry?: RetryConfig;
	retryPolicy?: ReadRetryPolicy;
	/** Named in the message of the error the session fails with. */
	context?: FailureContext;
	/** Called once, when the session closes. */
	onClosed?: () => void;
};

export type Pulled<T> = { done: false; value: T } | { done: true };

/** A pulled record, or the tail of a heartbeat when the pull asked for them. */
export type PulledEvent<Format extends "string" | "bytes"> =
	| { record: ReadRecord<Format> }
	| { heartbeat: API.StreamPosition };

/**
 * What a pull does with a heartbeat: keep pulling, end because the session
 * is caught up, or return it.
 */
export type PullMode = "records" | "untilCaughtUp" | "events";

const DONE = { done: true } as const;

/**
 * The state machine behind a read session. It fetches only while `pull()` is
 * waiting, hands out one record per pull, and moves to a new request after a
 * retryable failure, resuming where the caller left off.
 */
export class ReadCore<Format extends "string" | "bytes"> {
	private readonly retry: ResolvedRetryConfig;
	private readonly unbounded: boolean;
	private readonly hasStop: boolean;
	private readonly wait?: number;

	private open = true;
	private failure?: S2Error;
	private _nextSeqNum?: number;
	private _lastObservedTail?: API.StreamPosition;
	private _isCaughtUp = false;
	/** Timestamp of the latest record or heartbeat received. */
	private lastTimestamp?: number;

	private buffered: ReadRecord<Format>[] = [];
	private bufferedNext = 0;
	private bufferedTail?: API.StreamPosition;
	/** Tail of a heartbeat the current pull received and has not handled. */
	private heartbeat?: API.StreamPosition;
	/** The buffered batch used up `count` or `bytes`. */
	private exhausted = false;
	private remainingCount?: number;
	private remainingBytes?: number;

	private attempt?: ReadAttempt<Format>;
	private retries = 0;
	private madeProgress = false;
	/** The current request asked for less than the configured `wait`. */
	private reducedWait = false;
	private fetchedOnAttempt = false;
	private idleSince?: number;
	private lastAdviceActedAt?: number;

	private pulling: Promise<unknown> = Promise.resolve();
	/** Wakes a pull that is waiting on the transport or a retry delay. */
	private interrupt?: () => void;

	constructor(
		private readonly openAttempt: OpenReadAttempt<Format>,
		private readonly args: ReadArgs<Format>,
		private readonly config: ReadCoreConfig = {},
	) {
		this.retry = { ...DEFAULT_RETRY_CONFIG, ...config.retry };
		this.unbounded = config.retryPolicy === "unbounded";
		this.remainingCount = args.count;
		this.remainingBytes = args.bytes;
		this.wait = args.wait;
		this.hasStop =
			args.count !== undefined ||
			args.bytes !== undefined ||
			args.until !== undefined ||
			args.wait !== undefined;
		if (args.seq_num !== undefined && !args.clamp) {
			this._nextSeqNum = args.seq_num;
		}
	}

	get isOpen(): boolean {
		return this.open;
	}

	get nextSeqNum(): number | undefined {
		return this._nextSeqNum;
	}

	get lastObservedTail(): API.StreamPosition | undefined {
		return this._lastObservedTail;
	}

	get isCaughtUp(): boolean {
		return this._isCaughtUp;
	}

	/** The error the session failed or was aborted with, if any. */
	get error(): S2Error | undefined {
		return this.failure;
	}

	/**
	 * The next record, or done at a stop condition. With `untilCaughtUp`, also
	 * done as soon as the session is caught up, without fetching. Rejects with
	 * the session's failure.
	 */
	pull(mode: PullMode = "records"): Promise<Pulled<PulledEvent<Format>>> {
		const result = this.pulling.then(() => this.pullOne(mode));
		this.pulling = result.catch(() => {});
		return result;
	}

	/** Caller close: discards fetched records and ends the request. */
	close(): void {
		if (!this.open) {
			return;
		}
		this.settle();
	}

	abort(error: AbortedError): void {
		if (!this.open) {
			return;
		}
		this.failure = describeFailure(error, this.config.context);
		this.settle();
	}

	private settle(): void {
		this.open = false;
		this.buffered = [];
		this.bufferedNext = 0;
		this.endAttempt();
		this.interrupt?.();
		this.config.onClosed?.();
	}

	private finish(failure?: S2Error): void {
		if (!this.open) {
			return;
		}
		this.failure = describeFailure(
			failure,
			this.config.context,
			this.retries + 1,
		);
		this.open = false;
		this.endAttempt();
		this.config.onClosed?.();
	}

	private endAttempt(): void {
		const attempt = this.attempt;
		this.attempt = undefined;
		attempt?.end();
	}

	private async pullOne(mode: PullMode): Promise<Pulled<PulledEvent<Format>>> {
		while (true) {
			// A heartbeat arrives only once every fetched record is handed out.
			const heartbeat = this.heartbeat;
			this.heartbeat = undefined;
			if (heartbeat && mode === "events") {
				return { done: false, value: { heartbeat } };
			}
			if (mode === "untilCaughtUp" && this._isCaughtUp) {
				return DONE;
			}
			if (this.bufferedNext < this.buffered.length) {
				const record = this.deliver();
				if (record) {
					return { done: false, value: { record } };
				}
				continue;
			}
			if (!this.open) {
				// After a caller close reads resolve as done, as on any canceled
				// ReadableStream.
				if (this.failure) {
					throw this.failure;
				}
				return DONE;
			}
			await this.fetch();
		}
	}

	/** Hands out the next buffered record, or nothing for one being ignored. */
	private deliver(): ReadRecord<Format> | undefined {
		const record = this.buffered[this.bufferedNext++]!;
		this._nextSeqNum = record.seq_num + 1;
		this._isCaughtUp =
			this.bufferedTail !== undefined &&
			this._nextSeqNum === this.bufferedTail.seq_num;
		if (this.bufferedNext === this.buffered.length) {
			this.buffered = [];
			this.bufferedNext = 0;
			if (this.exhausted) {
				this.finish();
			}
		}
		if (this.args.ignore_command_records && isCommandRecord(record)) {
			return undefined;
		}
		return record;
	}

	/** Takes one step on the transport: a message, a response end, or a retry. */
	private async fetch(): Promise<void> {
		if (!this.attempt) {
			const args = this.requestArgs();
			debug("opening read request: %o", args);
			this.madeProgress = false;
			this.fetchedOnAttempt = false;
			this.attempt = this.openAttempt(args, this.retries + 1);
		}
		const attempt = this.attempt;
		let message: ReadMessage<Format> | undefined;
		try {
			message = await this.interruptible(attempt.next());
		} catch (error) {
			if (this.attempt === attempt) {
				await this.onError(s2Error(error));
			}
			return;
		}
		// A close or abort while waiting ended the attempt.
		if (this.attempt !== attempt) {
			return;
		}
		if (message === undefined) {
			await this.onCleanEnd();
			return;
		}
		try {
			this.validate(message);
		} catch (error) {
			this.finish(s2Error(error));
			return;
		}
		this.onMessage(message);
	}

	private onMessage(message: ReadMessage<Format>): void {
		const { records, tail } = message;
		this.retries = 0;
		this.madeProgress = true;
		if (tail) {
			this._lastObservedTail = tail;
		}
		if (records.length === 0) {
			// Validation made sure a heartbeat has a tail.
			this._nextSeqNum = tail!.seq_num;
			this.lastTimestamp = tail!.timestamp;
			this._isCaughtUp = true;
			this.heartbeat = tail!;
			this.idleSince ??= performance.now();
		} else {
			this.buffered = records;
			this.bufferedNext = 0;
			this.bufferedTail = tail;
			this._isCaughtUp = false;
			this.lastTimestamp = records.at(-1)!.timestamp;
			this.idleSince = performance.now();
			this.fetchedOnAttempt = true;
			if (this.remainingCount !== undefined) {
				this.remainingCount = Math.max(0, this.remainingCount - records.length);
			}
			if (this.remainingBytes !== undefined) {
				let bytes = 0;
				for (const record of records) {
					bytes += meteredBytes(record);
				}
				this.remainingBytes = Math.max(0, this.remainingBytes - bytes);
			}
			if (this.remainingCount === 0 || this.remainingBytes === 0) {
				this.exhausted = true;
				this.endAttempt();
				return;
			}
		}
		if (message.reconnectAdvised) {
			const now = performance.now();
			if (
				this.lastAdviceActedAt === undefined ||
				now - this.lastAdviceActedAt >= RECONNECT_ADVICE_COOLDOWN_MILLIS
			) {
				debug("reconnect advised, moving to a new request");
				this.lastAdviceActedAt = now;
				this.endAttempt();
			}
		}
	}

	private async onCleanEnd(): Promise<void> {
		if (!this.hasStop) {
			await this.onError(
				new ConnectionLostError("read response ended without a stop condition"),
			);
			return;
		}
		// The request asked for less than the full wait and then served records,
		// so the caller is still owed a full wait from the last record.
		if (
			this.reducedWait &&
			this.fetchedOnAttempt &&
			this._isCaughtUp &&
			this.remainingWait() > 0
		) {
			this.endAttempt();
			this.idleSince = performance.now();
			return;
		}
		this.finish();
	}

	private async onError(error: S2Error): Promise<void> {
		const madeProgress = this.madeProgress;
		this.endAttempt();
		if (!error.isRetryable()) {
			this.finish(error);
			return;
		}
		// A draining server ends a request that got somewhere; moving on is not
		// a retry.
		if (madeProgress && isServerDraining(error)) {
			return;
		}
		if (
			!this.unbounded &&
			this.retries + 1 >= Math.max(1, this.retry.maxAttempts)
		) {
			this.finish(error);
			return;
		}
		const delay = Math.max(
			calculateDelay(
				this.retries,
				this.retry.minBaseDelayMillis,
				this.retry.maxBaseDelayMillis,
			),
			retryAfterMillis(error) ?? 0,
		);
		this.retries++;
		debug("retrying read in %dms after %s", delay, error.message);
		if (!this.open) {
			return;
		}
		notifyRetry(this.retry, this.config.context, {
			error,
			attempt: this.retries,
			maxAttempts: this.unbounded
				? undefined
				: Math.max(1, this.retry.maxAttempts),
			delayMillis: delay,
		});
		// The callback may have closed or aborted the session.
		if (delay > 0 && this.open) {
			await this.interruptible(
				new Promise<void>((resolve) => {
					const timer = setTimeout(resolve, delay);
					this.cancelDelay = () => clearTimeout(timer);
				}),
			);
			this.cancelDelay?.();
			this.cancelDelay = undefined;
		}
	}

	private cancelDelay?: () => void;

	/** Settles with `promise`, or early with undefined on close or abort. */
	private interruptible<T>(promise: Promise<T>): Promise<T | undefined> {
		return new Promise<T | undefined>((resolve, reject) => {
			this.interrupt = () => resolve(undefined);
			promise.then(resolve, reject);
		}).finally(() => {
			this.interrupt = undefined;
		});
	}

	/** Whole seconds of `wait` left on the idle clock. */
	private remainingWait(): number {
		const elapsed =
			this.idleSince === undefined
				? 0
				: (performance.now() - this.idleSince) / 1000;
		return Math.ceil(Math.max(0, this.wait! - elapsed));
	}

	private requestArgs(): ReadArgs<Format> {
		const args = { ...this.args };
		if (this._nextSeqNum !== undefined) {
			args.seq_num = this._nextSeqNum;
			delete args.timestamp;
			delete args.tail_offset;
			delete args.clamp;
		}
		if (this.remainingCount !== undefined) {
			args.count = this.remainingCount;
		}
		if (this.remainingBytes !== undefined) {
			args.bytes = this.remainingBytes;
		}
		this.reducedWait = false;
		if (this.wait !== undefined) {
			args.wait = this.remainingWait();
			this.reducedWait = args.wait < this.wait;
		}
		return args;
	}

	/** Throws `ProtocolError` for a message the session must not accept. */
	private validate({ records, tail }: ReadMessage<Format>): void {
		const next = this._nextSeqNum;
		const lastTail = this._lastObservedTail;
		let cursorSeqNum = next;
		let cursorTimestamp = this.lastTimestamp;
		if (records.length === 0) {
			if (!tail) {
				throw new ProtocolError("read batch has no records and no tail");
			}
		} else {
			for (const record of records) {
				if (cursorSeqNum !== undefined && record.seq_num < cursorSeqNum) {
					throw new ProtocolError(
						`read record seq_num ${record.seq_num} is below the expected ${cursorSeqNum}`,
					);
				}
				if (
					cursorTimestamp !== undefined &&
					record.timestamp < cursorTimestamp
				) {
					throw new ProtocolError(
						`read record timestamp ${record.timestamp} is below the earlier ${cursorTimestamp}`,
					);
				}
				if (!Number.isSafeInteger(record.seq_num + 1)) {
					throw new ProtocolError(
						`read record seq_num ${record.seq_num} has no representable successor`,
					);
				}
				cursorSeqNum = record.seq_num + 1;
				cursorTimestamp = record.timestamp;
			}
		}
		if (!tail) {
			return;
		}
		if (
			(lastTail !== undefined &&
				(tail.seq_num < lastTail.seq_num ||
					tail.timestamp < lastTail.timestamp)) ||
			(cursorSeqNum !== undefined && tail.seq_num < cursorSeqNum) ||
			(cursorTimestamp !== undefined && tail.timestamp < cursorTimestamp)
		) {
			throw new ProtocolError(
				`read tail ${tail.seq_num}@${tail.timestamp} went backwards`,
			);
		}
	}
}
