import createDebug from "debug";
import type { RetryConfig } from "../common.js";
import {
	AbortedError,
	abortedError,
	describeFailure,
	type FailureContext,
	IndefiniteAppendError,
	ProtocolError,
	retryAfterMillis,
	type S2Error,
	SessionClosedError,
	s2Error,
	TimeoutError,
} from "../error.js";
import { snapshot } from "../internal/snapshot.js";
import type { AppendAck, AppendInput } from "../types.js";
import { validateAppendAck } from "./ack.js";
import { FifoQueue } from "./queue.js";
import {
	calculateDelay,
	DEFAULT_RETRY_CONFIG,
	notifyRetry,
	type ResolvedRetryConfig,
} from "./retry.js";
import type { AppendSessionState } from "./stream/types.js";

const debug = createDebug("s2:append");

/** How long an append session keeps a request open with nothing to send. */
const IDLE_REQUEST_TIMEOUT_MILLIS = 90_000;
/** A session acts on reconnect advice at most once in this long. */
const RECONNECT_ADVICE_COOLDOWN_MILLIS = 60_000;

/** What an attempt reports to the session that opened it. */
export interface AppendAttemptEvents {
	/** The server began a `200` response. */
	onOpen(): void;
	/** The server sent an ack. */
	onAck(ack: AppendAck, reconnectAdvised: boolean): void;
	/** The response ended or failed. Nothing is reported after it. */
	onEnd(error: S2Error): void;
}

/**
 * One request of an append session. It reports nothing once `end()` is
 * called, and never throws.
 */
export interface AppendAttempt {
	/**
	 * Whether the request carries one batch, as a `fetch` `POST` does, rather
	 * than any number of pipelined batches.
	 */
	readonly singleBatch: boolean;
	/** Send `batch`, calling `onSent` before any of it can leave. */
	send(batch: AcceptedBatch, onSent: () => void): void;
	/** Send nothing more, but keep receiving acks. */
	finish(): void;
	/** End the request without waiting on the server. */
	end(): void;
}

/** Opens a request whose `s2-attempt` header is `attempt`. */
export type OpenAppendAttempt = ((
	attempt: number,
	events: AppendAttemptEvents,
) => AppendAttempt) & {
	/**
	 * The protobuf encoding of `input`, if the transport can produce it now and
	 * would send `input` that way.
	 */
	encode?: (input: AppendInput) => Uint8Array | undefined;
};

/**
 * A batch a session has accepted. Nothing in it is shared with the caller,
 * so every attempt sends what the caller passed.
 */
export interface AcceptedBatch {
	readonly recordCount: number;
	readonly matchSeqNum?: number;
	readonly meteredBytes: number;
	/** The batch, or its protobuf encoding. */
	readonly body: AppendInput | Uint8Array;
}

/**
 * Take `input` from the caller. Encoding copies it once; a transport that
 * cannot encode yet gets a copy to encode later.
 */
export function acceptBatch(
	input: AppendInput,
	openAttempt: OpenAppendAttempt,
): AcceptedBatch {
	return {
		recordCount: input.records.length,
		matchSeqNum: input.matchSeqNum,
		meteredBytes: input.meteredBytes,
		body: openAttempt.encode?.(input) ?? snapshot(input),
	};
}

type Batch = {
	input: AcceptedBatch;
	/** Sent in the current attempt. */
	sent: boolean;
	/** Sent in an attempt that ended with an error that may have applied it. */
	mayHaveBeenAppended: boolean;
	resolve: (ack: AppendAck) => void;
	reject: (error: S2Error) => void;
};

type Waiter = {
	bytes: number;
	grant: () => void;
	reject: (error: S2Error) => void;
};

type Flush = {
	/** Resolves once this many batches are acked. */
	cut: number;
	resolve: () => void;
	reject: (error: S2Error) => void;
};

export type AppendCoreConfig = {
	maxUnackedBytes: number;
	retry?: RetryConfig;
	/** Named in the message of the error the session fails with. */
	context?: FailureContext;
	/** Called once, when the session closes, before `close()` settles. */
	onClosed?: (failure: S2Error | undefined) => void;
	/** Called for each ack, after the session's state reflects it. */
	onAck?: (ack: AppendAck) => void;
};

function closedError(failure: S2Error | undefined): SessionClosedError {
	return new SessionClosedError("append session is closed", failure);
}

/**
 * The state machine behind `AppendSession` and `Producer`: capacity, ordering,
 * attempts, retries and outcomes. It starts no request until a batch is ready
 * to send.
 */
export class AppendCore {
	private state: "open" | "closing" | "closed" = "open";
	private failure?: S2Error;

	private readonly pending = new FifoQueue<Batch>();
	/** Pending batches not yet handed to the current attempt, in order. */
	private readonly toSend = new FifoQueue<Batch>();
	private readonly waiters = new FifoQueue<Waiter>();
	private flushes: Flush[] = [];

	private _unackedBytes = 0;
	private _ackedBatches = 0;
	private _lastAck?: AppendAck;
	private acceptedBatches = 0;

	private attempt?: AppendAttempt;
	private attemptEvents?: AppendAttemptEvents;
	/** The `s2-attempt` of the current or next request. */
	private attemptNumber = 1;
	private attemptOpen = false;
	private madeProgress = false;
	/** The current attempt takes no new batch, and ends once its acks are in. */
	private handingOver = false;
	private lastAdviceActedAt?: number;

	private retryTimer?: ReturnType<typeof setTimeout>;
	private idleTimer?: ReturnType<typeof setTimeout>;
	private ackTimer?: ReturnType<typeof setTimeout>;
	/** What the ack timer is timing: a batch, or the response's start. */
	private ackTimerFor?: Batch | "open";

	private readonly retry: ResolvedRetryConfig;
	private closeSettle!: {
		resolve: () => void;
		reject: (error: S2Error) => void;
	};
	private readonly closePromise: Promise<void>;

	constructor(
		private readonly openAttempt: OpenAppendAttempt,
		private readonly config: AppendCoreConfig,
	) {
		this.retry = { ...DEFAULT_RETRY_CONFIG };
		for (const [key, value] of Object.entries(config.retry ?? {})) {
			if (value !== undefined) {
				(this.retry as Record<string, unknown>)[key] = value;
			}
		}
		this.closePromise = new Promise((resolve, reject) => {
			this.closeSettle = { resolve, reject };
		});
		// Callers may never call close().
		this.closePromise.catch(() => {});
	}

	/** One consistent view of the session, per A9. */
	snapshot(): AppendSessionState {
		const counters = {
			unackedBytes: this._unackedBytes,
			unackedBatches: this.pending.length,
			ackedBatches: this._ackedBatches,
			lastAck: this._lastAck,
		};
		if (this.state === "closed" && this.failure) {
			return { ...counters, status: "failed", failure: this.failure };
		}
		return { ...counters, status: this.state, failure: undefined };
	}

	/** The error for a call the session will not handle. */
	closedError(): SessionClosedError {
		return closedError(this.failure);
	}

	/**
	 * Wait, in call order, until `bytes` fit under `maxUnackedBytes`, then
	 * reserve them and run `accept` in the same step. If `accept` throws, the
	 * bytes are released and the next waiter is considered at once.
	 */
	acquire<T>(
		bytes: number,
		signal: AbortSignal | undefined,
		accept: () => T,
	): Promise<T> {
		if (this.state !== "open") {
			return Promise.reject(this.closedError());
		}
		if (signal?.aborted) {
			return Promise.reject(abortedError("submit cancelled", signal.reason));
		}
		const acceptNow = (): T => {
			this._unackedBytes += bytes;
			try {
				return accept();
			} catch (error) {
				this._unackedBytes -= bytes;
				throw error;
			}
		};
		if (this.waiters.length === 0 && this.fits(bytes)) {
			try {
				return Promise.resolve(acceptNow());
			} catch (error) {
				return Promise.reject(error);
			}
		}
		return new Promise<T>((resolve, reject) => {
			const onAbort = () => {
				this.waiters.removeFirst((w) => w === waiter);
				reject(abortedError("submit cancelled", signal?.reason));
				this.grantWaiters();
			};
			const waiter: Waiter = {
				bytes,
				grant: () => {
					signal?.removeEventListener("abort", onAbort);
					try {
						resolve(acceptNow());
					} catch (error) {
						reject(error);
					}
				},
				reject: (error) => {
					signal?.removeEventListener("abort", onAbort);
					reject(error);
				},
			};
			this.waiters.push(waiter);
			signal?.addEventListener("abort", onAbort, { once: true });
		});
	}

	/** Release bytes reserved by `acquire` for work that will not be sent. */
	release(bytes: number): void {
		this._unackedBytes -= bytes;
		this.grantWaiters();
	}

	/**
	 * Accept a batch whose bytes `acquire` reserved. The promise settles with
	 * the batch's outcome.
	 */
	enqueue(input: AcceptedBatch): Promise<AppendAck> {
		const outcome = new Promise<AppendAck>((resolve, reject) => {
			const batch: Batch = {
				input,
				sent: false,
				mayHaveBeenAppended: false,
				resolve,
				reject,
			};
			this.pending.push(batch);
			this.toSend.push(batch);
		});
		// Callers may never await the ticket.
		outcome.catch(() => {});
		this.acceptedBatches++;
		this.drive();
		return outcome;
	}

	/** Resolves once every batch accepted so far is acked. */
	flush(): Promise<void> {
		const cut = this.acceptedBatches;
		if (this._ackedBatches >= cut) {
			return Promise.resolve();
		}
		if (this.state === "closed") {
			return Promise.reject(this.failure ?? this.closedError());
		}
		return new Promise((resolve, reject) => {
			this.flushes.push({ cut, resolve, reject });
		});
	}

	close(): Promise<void> {
		if (this.state === "open") {
			this.state = "closing";
			this.rejectWaiters();
			this.drive();
		}
		return this.closePromise;
	}

	/**
	 * Close at once. The session fails with `error` if anything accepted is
	 * still pending, and closes cleanly otherwise.
	 */
	abort(error: AbortedError): void {
		if (this.state === "closed") {
			return;
		}
		if (this._unackedBytes === 0 && this.pending.length === 0) {
			this.finish(undefined);
			return;
		}
		this.fail(error);
	}

	private fits(bytes: number): boolean {
		return this._unackedBytes + bytes <= this.config.maxUnackedBytes;
	}

	private grantWaiters(): void {
		for (
			let next = this.waiters.peek();
			next !== undefined && this.state === "open" && this.fits(next.bytes);
			next = this.waiters.peek()
		) {
			this.waiters.shift();
			next.grant();
		}
	}

	private rejectWaiters(): void {
		const error = this.closedError();
		const waiters = [...this.waiters];
		this.waiters.clear();
		for (const waiter of waiters) {
			waiter.reject(error);
		}
	}

	private inFlight(): boolean {
		return this.pending.some((batch) => batch.sent);
	}

	/** Move the session forward after any change. */
	private drive(): void {
		if (this.state === "closed") {
			return;
		}
		if (this.attempt && this.handingOver && !this.inFlight()) {
			// The advice came with an ack, so this request made progress and the
			// move uses no retry budget.
			this.endAttempt();
		}
		if (this.pending.length === 0) {
			if (this.state === "closing") {
				this.finish(undefined);
				return;
			}
		} else if (!this.attempt && this.retryTimer === undefined) {
			this.startAttempt();
		}
		const attempt = this.attempt;
		if (attempt && !this.handingOver) {
			while (this.toSend.length > 0) {
				if (attempt.singleBatch && this.inFlight()) {
					break;
				}
				const batch = this.toSend.shift()!;
				if (attempt.singleBatch) {
					// A POST may reach the server as soon as it is handed over.
					batch.sent = true;
				}
				attempt.send(batch.input, () => {
					if (this.attempt === attempt) {
						batch.sent = true;
					}
				});
				if (this.attempt !== attempt) {
					return;
				}
			}
		}
		this.updateTimers();
	}

	private startAttempt(): void {
		const number = this.attemptNumber;
		debug("opening request, s2-attempt=%d", number);
		this.attemptOpen = false;
		this.madeProgress = false;
		this.handingOver = false;
		const events: AppendAttemptEvents = {
			onOpen: () => {
				if (this.attemptEvents === events) {
					this.attemptOpen = true;
					this.ackTimerFor = undefined;
					this.updateTimers();
				}
			},
			onAck: (ack, reconnectAdvised) => {
				if (this.attemptEvents === events) {
					this.onAck(ack, reconnectAdvised);
				}
			},
			onEnd: (error) => {
				if (this.attemptEvents === events) {
					this.onAttemptEnd(error);
				}
			},
		};
		this.attemptEvents = events;
		try {
			this.attempt = this.openAttempt(number, events);
		} catch (error) {
			this.attemptEvents = undefined;
			this.fail(s2Error(error));
			return;
		}
		// A POST has no response to wait for before its batch is timed.
		this.attemptOpen = this.attempt.singleBatch;
	}

	/** End the current attempt; its batches are no longer in flight. */
	private endAttempt(): void {
		const attempt = this.attempt;
		this.attempt = undefined;
		this.attemptEvents = undefined;
		this.attemptOpen = false;
		this.handingOver = false;
		attempt?.end();
		this.toSend.clear();
		for (const batch of this.pending) {
			batch.sent = false;
			this.toSend.push(batch);
		}
	}

	private onAck(ack: AppendAck, reconnectAdvised: boolean): void {
		const head = this.pending.peek();
		try {
			validateAppendAck(
				ack,
				head?.sent
					? {
							recordCount: head.input.recordCount,
							matchSeqNum: head.input.matchSeqNum,
						}
					: undefined,
				this._lastAck,
			);
		} catch (error) {
			this.fail(s2Error(error));
			return;
		}
		const batch = this.pending.shift()!;
		this._unackedBytes -= batch.input.meteredBytes;
		this._ackedBatches++;
		this._lastAck = ack;
		// An ack restores the retry budget.
		this.attemptNumber = 1;
		this.madeProgress = true;
		if (this.attempt?.singleBatch) {
			this.endAttempt();
		} else if (reconnectAdvised && !this.handingOver) {
			const now = performance.now();
			if (
				this.lastAdviceActedAt === undefined ||
				now - this.lastAdviceActedAt >= RECONNECT_ADVICE_COOLDOWN_MILLIS
			) {
				this.lastAdviceActedAt = now;
				this.handingOver = true;
				this.attempt?.finish();
			}
		}
		batch.resolve(ack);
		this.config.onAck?.(ack);
		const flushes = this.flushes;
		this.flushes = flushes.filter((flush) => flush.cut > this._ackedBatches);
		for (const flush of flushes) {
			if (flush.cut <= this._ackedBatches) {
				flush.resolve();
			}
		}
		this.grantWaiters();
		this.drive();
	}

	private onAttemptEnd(error: S2Error): void {
		const hadInFlight = this.inFlight();
		const madeProgress = this.madeProgress;
		debug("request ended: %s", error.message);
		// With nothing in flight on a request that got an ack, the ending
		// affects no batch: the next batch opens a new request.
		if (
			madeProgress &&
			!hadInFlight &&
			!(error instanceof ProtocolError) &&
			!(error instanceof TimeoutError)
		) {
			this.endAttempt();
			this.drive();
			return;
		}
		this.failAttempt(error, hadInFlight, madeProgress);
	}

	private failAttempt(
		error: S2Error,
		hadInFlight: boolean,
		madeProgress: boolean,
	): void {
		if (!error.hasNoSideEffects()) {
			for (const batch of this.pending) {
				if (batch.sent) {
					batch.mayHaveBeenAppended = true;
				}
			}
		}
		const safe =
			this.retry.appendRetryPolicy === "all" ||
			error.hasNoSideEffects() ||
			!hadInFlight;
		if (!error.isRetryable() || !safe) {
			this.fail(error, true);
			return;
		}
		// A draining server acked what it took, so a request that got an ack
		// moves without using retry budget or backing off.
		if (madeProgress && isDraining(error)) {
			this.endAttempt();
			this.drive();
			return;
		}
		if (this.attemptNumber >= Math.max(1, this.retry.maxAttempts)) {
			this.fail(error, true);
			return;
		}
		const delay = Math.max(
			calculateDelay(
				this.attemptNumber - 1,
				this.retry.minBaseDelayMillis,
				this.retry.maxBaseDelayMillis,
			),
			retryAfterMillis(error) ?? 0,
		);
		const failedAttempt = this.attemptNumber;
		this.attemptNumber++;
		this.endAttempt();
		debug("retrying in %dms, s2-attempt=%d", delay, this.attemptNumber);
		this.retryTimer = setTimeout(() => {
			this.retryTimer = undefined;
			this.drive();
		}, delay);
		this.updateTimers();
		// Last, so that a callback that closes or aborts the session finds the
		// retry already scheduled.
		notifyRetry(this.retry, this.config.context, {
			error,
			attempt: failedAttempt,
			maxAttempts: Math.max(1, this.retry.maxAttempts),
			delayMillis: delay,
		});
	}

	/**
	 * Close with `error` as the final attempt's error. Unless `marked`, the
	 * batches sent in the current attempt may have been appended.
	 */
	private fail(error: S2Error, marked = false): void {
		if (this.state === "closed") {
			return;
		}
		describeFailure(error, this.config.context, this.attemptNumber);
		if (!marked && !error.hasNoSideEffects()) {
			for (const batch of this.pending) {
				if (batch.sent) {
					batch.mayHaveBeenAppended = true;
				}
			}
		}
		const definite = error.hasNoSideEffects();
		const wrap = () => (definite ? new IndefiniteAppendError(error) : error);
		const failure = this.pending.some((batch) => batch.mayHaveBeenAppended)
			? wrap()
			: error;
		const closed = closedError(failure);
		const outcomes: Array<[Batch, S2Error]> = [];
		let index = 0;
		for (const batch of this.pending) {
			outcomes.push([
				batch,
				batch.mayHaveBeenAppended
					? wrap()
					: index === 0 && definite
						? error
						: closed,
			]);
			index++;
		}
		this.finish(failure, outcomes);
	}

	private finish(
		failure: S2Error | undefined,
		outcomes: Array<[Batch, S2Error]> = [],
	): void {
		this.state = "closed";
		this.failure = failure;
		this._unackedBytes = 0;
		this.pending.clear();
		this.toSend.clear();
		const attempt = this.attempt;
		this.attempt = undefined;
		this.attemptEvents = undefined;
		attempt?.end();
		clearTimeout(this.retryTimer);
		this.retryTimer = undefined;
		this.updateTimers();

		this.config.onClosed?.(failure);
		for (const [batch, error] of outcomes) {
			batch.reject(error);
		}
		this.rejectWaiters();
		const flushes = this.flushes;
		this.flushes = [];
		for (const flush of flushes) {
			if (failure) {
				flush.reject(failure);
			} else {
				flush.resolve();
			}
		}
		if (failure) {
			this.closeSettle.reject(failure);
		} else {
			this.closeSettle.resolve();
		}
	}

	private updateTimers(): void {
		const attempt = this.attempt;
		const idle = attempt !== undefined && this.pending.length === 0;
		if (!idle) {
			clearTimeout(this.idleTimer);
			this.idleTimer = undefined;
		} else if (this.idleTimer === undefined) {
			this.idleTimer = setTimeout(() => {
				this.idleTimer = undefined;
				if (this.attempt === attempt && this.pending.length === 0) {
					debug("closing idle request");
					this.endAttempt();
				}
			}, IDLE_REQUEST_TIMEOUT_MILLIS);
			unref(this.idleTimer);
		}

		// Until the response starts, the request is timed; after that, the
		// oldest pending batch is.
		const timed: Batch | "open" | undefined = !attempt
			? undefined
			: this.attemptOpen
				? this.pending.peek()
				: "open";
		if (timed === this.ackTimerFor) {
			return;
		}
		clearTimeout(this.ackTimer);
		this.ackTimer = undefined;
		this.ackTimerFor = timed;
		if (timed === undefined) {
			return;
		}
		this.ackTimer = setTimeout(() => {
			this.ackTimer = undefined;
			this.ackTimerFor = undefined;
			if (this.attempt !== attempt) {
				return;
			}
			this.failAttempt(
				new TimeoutError(
					timed === "open"
						? "timed out waiting for the append session response"
						: "timed out waiting for an append ack",
				),
				this.inFlight(),
				this.madeProgress,
			);
		}, this.retry.requestTimeoutMillis);
	}
}

function isDraining(error: S2Error): boolean {
	return (
		(error as { status?: number }).status === 503 &&
		(error as { code?: string }).code === "server_draining"
	);
}

function unref(timer: ReturnType<typeof setTimeout>): void {
	(timer as { unref?: () => void }).unref?.();
}
