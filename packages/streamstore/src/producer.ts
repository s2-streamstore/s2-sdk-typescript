import { BatchAccumulator, type BatcherOptions } from "./batching.js";
import type { RetryConfig } from "./common.js";
import {
	abortedFromReason,
	type S2Error,
	s2Error,
	ValidationError,
} from "./error.js";
import { snapshot } from "./internal/snapshot.js";
import { AppendCore, type OpenAppendAttempt } from "./lib/append-core.js";
import {
	DEFAULT_MAX_UNACKED_BYTES,
	SessionStreams,
	validateAppendSessionOptions,
} from "./lib/append-session.js";
import { FifoQueue } from "./lib/queue.js";
import { attachSession, type SessionOptions } from "./lib/retry.js";
import type { ProducerState } from "./lib/stream/types.js";
import { checkMillis } from "./lib/validate.js";
import {
	type AppendAck,
	type AppendRecord,
	MAX_APPEND_BYTES,
	type StreamConfig,
	validateAppendRecord,
} from "./types.js";

const DEFAULT_LINGER_MILLIS = 5;

/** Options for {@link S2Stream.producer}. */
export interface ProducerOptions extends BatcherOptions {
	/**
	 * Metered bytes of accepted, unacknowledged records allowed before
	 * `submit()` waits (default: 5 MiB). At least 1 MiB, and at least twice
	 * `maxBatchBytes`.
	 */
	maxUnackedBytes?: number;
	/**
	 * Stream configuration to apply if the producer creates the stream.
	 * Ignored if the stream already exists.
	 */
	streamConfig?: StreamConfig;
}

/** Checks producer options, so opening a producer fails before any I/O. */
export function validateProducerOptions(options: ProducerOptions = {}): void {
	// Checks the batching options.
	new BatchAccumulator(options);
	if (options.lingerDurationMillis !== undefined) {
		checkMillis("lingerDurationMillis", options.lingerDurationMillis);
	}
	validateAppendSessionOptions(options);
	const maxUnackedBytes = options.maxUnackedBytes ?? DEFAULT_MAX_UNACKED_BYTES;
	const maxBatchBytes = options.maxBatchBytes ?? MAX_APPEND_BYTES;
	if (maxUnackedBytes < 2 * maxBatchBytes) {
		throw new ValidationError(
			"maxUnackedBytes must be at least twice maxBatchBytes",
		);
	}
}

/** The acknowledgement of one record appended through a {@link Producer}. */
export class RecordAck {
	constructor(
		/** The sequence number assigned to the record. */
		readonly seqNum: number,
		/** The acknowledgement of the batch the record was appended in. */
		readonly batch: AppendAck,
	) {}
}

export class RecordSubmitTicket {
	constructor(private readonly ackPromise: Promise<RecordAck>) {
		// Avoid unhandled rejections if the caller never awaits ack().
		this.ackPromise.catch(() => {});
	}

	/**
	 * Returns a promise that resolves with the RecordAck once the record is durable.
	 */
	ack(): Promise<RecordAck> {
		return this.ackPromise;
	}
}

type PendingRecord = {
	resolve: (ack: RecordAck) => void;
	reject: (error: S2Error) => void;
};

/**
 * Appends records one at a time, grouping them into batches on its own
 * append session.
 *
 * - `submit(record)` resolves with a ticket once the record is accepted,
 *   waiting while `maxUnackedBytes` are unacknowledged.
 * - `ticket.ack()` resolves once the record is durable.
 * - A batch is sent once it is full, the next record does not fit, or
 *   `lingerDurationMillis` have passed since its first record.
 * - `flush()` sends the partial batch and waits for every record accepted
 *   before it; `close()` does the same and stops accepting records.
 *
 * @example
 * ```ts
 * const producer = await stream.producer();
 * const ticket = await producer.submit(AppendRecord.string({ body: "hello" }));
 * const ack = await ticket.ack();
 * console.log("record durable at seq", ack.seqNum);
 * await producer.close();
 * ```
 */
export class Producer implements AsyncDisposable {
	private readonly core: AppendCore;
	private readonly streams: SessionStreams<AppendRecord, RecordAck>;
	private readonly release: () => void;

	private readonly accumulator: BatchAccumulator;
	private readonly maxBatchBytes: number;
	private readonly lingerMillis: number;
	private lingerTimer?: ReturnType<typeof setTimeout>;
	/** The `matchSeqNum` of the batch being built, when chaining. */
	private nextMatchSeqNum?: number;

	/** Records of the batch being built. */
	private lingering: PendingRecord[] = [];
	/** Records of each batch handed to the session, oldest first. */
	private readonly submitted = new FifoQueue<PendingRecord[]>();
	private _unackedRecords = 0;
	private _ackedRecords = 0;

	/** @internal Use {@link S2Stream.producer}. */
	constructor(
		openAttempt: OpenAppendAttempt,
		producerOptions?: ProducerOptions,
		retry?: RetryConfig,
		options?: SessionOptions,
	) {
		validateProducerOptions(producerOptions);
		this.accumulator = new BatchAccumulator(producerOptions);
		this.maxBatchBytes = producerOptions?.maxBatchBytes ?? MAX_APPEND_BYTES;
		this.lingerMillis =
			producerOptions?.lingerDurationMillis ?? DEFAULT_LINGER_MILLIS;
		this.nextMatchSeqNum = producerOptions?.matchSeqNum;
		this.core = new AppendCore(openAttempt, {
			maxUnackedBytes:
				producerOptions?.maxUnackedBytes ?? DEFAULT_MAX_UNACKED_BYTES,
			retry,
			context: options?.context,
			onAck: (ack) => this.onAck(ack),
			onClosed: (failure) => this.onClosed(failure),
		});
		this.streams = new SessionStreams({
			submit: (record) => this.submit(record),
			close: () => this.close(),
			abort: (reason) => this.abort(reason),
		});
		this.release = attachSession(
			options,
			(reason) => this.abort(reason),
			() => this.close(),
		);
	}

	/** Acknowledgements of the records appended after this is first read. */
	get readable(): ReadableStream<RecordAck> {
		return this.streams.readable;
	}

	/** Each record written is submitted, in order. */
	get writable(): WritableStream<AppendRecord> {
		return this.streams.writable;
	}

	/**
	 * The producer's status, failure, counters and latest acknowledgement, all
	 * taken at one moment.
	 */
	state(): ProducerState {
		const {
			unackedBatches: _u,
			ackedBatches: _a,
			...rest
		} = this.core.snapshot();
		return {
			...rest,
			unackedRecords: this._unackedRecords,
			ackedRecords: this._ackedRecords,
		};
	}

	/**
	 * Submit a record. Resolves with a ticket once the record is accepted,
	 * which waits while `maxUnackedBytes` are unacknowledged. Aborting
	 * `options.signal` cancels the wait, and the record is not accepted.
	 *
	 * Rejects with a `ValidationError` for an invalid record, leaving the
	 * producer open, and with a `SessionClosedError` once it is closing or
	 * closed.
	 */
	submit(
		record: AppendRecord,
		options?: { signal?: AbortSignal },
	): Promise<RecordSubmitTicket> {
		let bytes: number;
		try {
			validateAppendRecord(record);
			bytes = record.meteredBytes;
			if (bytes > this.maxBatchBytes) {
				throw new ValidationError(
					`record of ${bytes} metered bytes exceeds maximum batch size of ${this.maxBatchBytes} bytes`,
				);
			}
		} catch (error) {
			return Promise.reject(error);
		}
		// Copied before the wait for capacity, during which the caller may
		// change the record.
		const owned = snapshot(record);
		return this.core.acquire(bytes, options?.signal, () => this.accept(owned));
	}

	private accept(record: AppendRecord): RecordSubmitTicket {
		// Checked first, so a record that cannot be accepted leaves the batch
		// being built as it is.
		if (
			this.nextMatchSeqNum !== undefined &&
			this.nextMatchSeqNum + this.accumulator.recordCount + 1 >
				Number.MAX_SAFE_INTEGER
		) {
			throw new ValidationError(
				"matchSeqNum plus the number of records exceeds Number.MAX_SAFE_INTEGER",
			);
		}
		if (!this.accumulator.pushOwned(record)) {
			this.cut();
			this.accumulator.pushOwned(record);
		}
		const ticket = new RecordSubmitTicket(
			new Promise<RecordAck>((resolve, reject) => {
				this.lingering.push({ resolve, reject });
			}),
		);
		this._unackedRecords++;
		if (this.accumulator.isFull) {
			this.cut();
		} else if (this.lingering.length === 1) {
			this.lingerTimer = setTimeout(() => this.cut(), this.lingerMillis);
		}
		return ticket;
	}

	/** Hand the batch being built to the session. */
	private cut(): void {
		clearTimeout(this.lingerTimer);
		this.lingerTimer = undefined;
		const input = this.accumulator.take();
		if (!input) {
			return;
		}
		const records = this.lingering;
		this.lingering = [];
		if (this.nextMatchSeqNum !== undefined) {
			this.nextMatchSeqNum += records.length;
		}
		this.submitted.push(records);
		this.core
			.enqueue({
				recordCount: input.records.length,
				matchSeqNum: input.matchSeqNum,
				meteredBytes: input.meteredBytes,
				body: input,
			})
			.catch((error) => {
				const failure = s2Error(error);
				for (const record of records) {
					record.reject(failure);
				}
			});
	}

	private onAck(ack: AppendAck): void {
		const records = this.submitted.shift() ?? [];
		this._unackedRecords -= records.length;
		this._ackedRecords += records.length;
		for (const [index, record] of records.entries()) {
			const recordAck = new RecordAck(ack.start.seqNum + index, ack);
			record.resolve(recordAck);
			this.streams.push(recordAck);
		}
	}

	private onClosed(failure: S2Error | undefined): void {
		this.release();
		clearTimeout(this.lingerTimer);
		this.lingerTimer = undefined;
		this._unackedRecords = 0;
		this.submitted.clear();
		this.accumulator.clear();
		const lingering = this.lingering;
		this.lingering = [];
		const closed = this.core.closedError();
		for (const record of lingering) {
			record.reject(closed);
		}
		this.streams.end(failure);
	}

	/**
	 * Send the partial batch now, and wait until every record accepted before
	 * this call is acknowledged. Rejects with the producer's failure if one of
	 * them was not.
	 */
	flush(): Promise<void> {
		this.cut();
		return this.core.flush();
	}

	/**
	 * Stop accepting records, send the partial batch, and wait for the accepted
	 * records to settle. Rejects with the producer's failure, if it failed;
	 * every call gives the same result.
	 */
	close(): Promise<void> {
		this.cut();
		return this.core.close();
	}

	private abort(reason: unknown): void {
		this.core.abort(abortedFromReason("producer aborted", reason));
	}

	async [Symbol.asyncDispose](): Promise<void> {
		await this.close();
	}
}
