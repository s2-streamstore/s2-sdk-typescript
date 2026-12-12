import { ValidationError } from "./error.js";
import { snapshot } from "./internal/snapshot.js";
import { checkInteger, checkMillis } from "./lib/validate.js";
import {
	AppendInput,
	type AppendRecord,
	MAX_APPEND_BYTES,
	MAX_APPEND_RECORDS,
	MAX_FENCING_TOKEN_BYTES,
	MIN_RECORD_BYTES,
	validateAppendRecord,
} from "./types.js";
import { utf8ByteLength } from "./utils.js";

/** How records are grouped into batches. */
export interface BatchingOptions {
	/** Maximum number of records in a batch (default: 1000, max: 1000) */
	maxBatchRecords?: number;
	/** Maximum batch size in metered bytes (default: 1 MiB, max: 1 MiB) */
	maxBatchBytes?: number;
	/** Fencing token set on every batch. */
	fencingToken?: string;
	/**
	 * Sequence number the first batch must be assigned. Each later batch
	 * expects the sequence number following the batch before it.
	 */
	matchSeqNum?: number;
}

export interface BatcherOptions extends BatchingOptions {
	/**
	 * How long a partial batch waits for more records, in milliseconds, counted
	 * from its first record (default: 5).
	 */
	lingerDurationMillis?: number;
}

/**
 * Builds one batch at a time from records pushed into it. It has no timer and
 * does no I/O.
 *
 * @example
 * ```typescript
 * const accumulator = new BatchAccumulator({ maxBatchRecords: 100 });
 * for (const record of records) {
 *   if (!accumulator.push(record)) {
 *     await stream.append(accumulator.take()!);
 *     accumulator.push(record);
 *   }
 * }
 * const last = accumulator.take();
 * if (last) await stream.append(last);
 * ```
 */
export class BatchAccumulator {
	private readonly maxBatchRecords: number;
	private readonly maxBatchBytes: number;
	private readonly fencingToken?: string;
	private nextMatchSeqNum?: number;
	private records: AppendRecord[] = [];
	private bytes = 0;

	/** @throws {ValidationError} If an option is out of range */
	constructor(options: BatchingOptions = {}) {
		if (options.maxBatchRecords !== undefined) {
			checkInteger("maxBatchRecords", options.maxBatchRecords, {
				min: 1,
				max: MAX_APPEND_RECORDS,
			});
		}
		if (options.maxBatchBytes !== undefined) {
			// A record meters at least 8 bytes, so a smaller batch could hold none.
			checkInteger("maxBatchBytes", options.maxBatchBytes, {
				min: MIN_RECORD_BYTES,
				max: MAX_APPEND_BYTES,
			});
		}
		if (options.matchSeqNum !== undefined) {
			checkInteger("matchSeqNum", options.matchSeqNum);
		}
		if (
			options.fencingToken !== undefined &&
			utf8ByteLength(options.fencingToken) > MAX_FENCING_TOKEN_BYTES
		) {
			throw new ValidationError(
				"fencing token must not exceed 36 bytes in length",
			);
		}
		this.maxBatchRecords = options.maxBatchRecords ?? MAX_APPEND_RECORDS;
		this.maxBatchBytes = options.maxBatchBytes ?? MAX_APPEND_BYTES;
		this.fencingToken = options.fencingToken;
		this.nextMatchSeqNum = options.matchSeqNum;
	}

	/** Number of records in the batch being built. */
	get recordCount(): number {
		return this.records.length;
	}

	/** Metered bytes of the batch being built. */
	get meteredBytes(): number {
		return this.bytes;
	}

	/** Whether the batch being built can take no further record. */
	get isFull(): boolean {
		return (
			this.records.length >= this.maxBatchRecords ||
			this.maxBatchBytes - this.bytes < MIN_RECORD_BYTES
		);
	}

	/**
	 * Adds a record to the batch being built.
	 *
	 * @returns `false` if the record does not fit in the batch being built. The
	 * record was not added: call {@link take} and push the record again.
	 * @throws {ValidationError} If the record is invalid, is larger than
	 * `maxBatchBytes`, or would move the batch's end past
	 * `Number.MAX_SAFE_INTEGER`. The batch being built is unchanged.
	 */
	push(record: AppendRecord): boolean {
		return this.add(record, true);
	}

	/**
	 * As {@link push}, for a record that the caller can no longer change.
	 *
	 * @internal
	 */
	pushOwned(record: AppendRecord): boolean {
		return this.add(record, false);
	}

	private add(record: AppendRecord, copy: boolean): boolean {
		validateAppendRecord(record);
		const size = record.meteredBytes;
		if (size > this.maxBatchBytes) {
			throw new ValidationError(
				`record of ${size} metered bytes exceeds maximum batch size of ${this.maxBatchBytes} bytes`,
			);
		}
		if (
			this.records.length > 0 &&
			(this.records.length >= this.maxBatchRecords ||
				this.bytes + size > this.maxBatchBytes)
		) {
			return false;
		}
		if (
			this.nextMatchSeqNum !== undefined &&
			this.nextMatchSeqNum + this.records.length + 1 > Number.MAX_SAFE_INTEGER
		) {
			throw new ValidationError(
				"matchSeqNum plus the number of records exceeds Number.MAX_SAFE_INTEGER",
			);
		}
		this.records.push(copy ? snapshot(record) : record);
		this.bytes += size;
		return true;
	}

	/**
	 * Returns the batch being built and starts a new one, or returns
	 * `undefined` if no record was pushed.
	 */
	take(): AppendInput | undefined {
		if (this.records.length === 0) {
			return undefined;
		}
		const batch = AppendInput.create(this.records, {
			fencingToken: this.fencingToken,
			matchSeqNum: this.nextMatchSeqNum,
		});
		if (this.nextMatchSeqNum !== undefined) {
			this.nextMatchSeqNum += this.records.length;
		}
		this.clear();
		return batch;
	}

	/** Drops the records pushed so far. `matchSeqNum` does not advance. */
	clear(): void {
		this.records = [];
		this.bytes = 0;
	}
}

/**
 * Lazily groups records into batches. A batch is yielded once it is full or
 * the next record does not fit, and the last partial batch when `records`
 * ends. An invalid record throws and drops the partial batch.
 *
 * @throws {ValidationError} If an option is out of range, before reading `records`
 */
export function batchRecords(
	records: Iterable<AppendRecord>,
	options: BatchingOptions = {},
): Generator<AppendInput, void, undefined> {
	const accumulator = new BatchAccumulator(options);
	return (function* () {
		for (const record of records) {
			if (!accumulator.push(record)) {
				yield accumulator.take()!;
				accumulator.push(record);
			}
			if (accumulator.isFull) {
				yield accumulator.take()!;
			}
		}
		const last = accumulator.take();
		if (last) {
			yield last;
		}
	})();
}

/**
 * A transform from records to batches, for `pipeThrough()`.
 *
 * A batch is emitted once it is full, the next record does not fit, or
 * `lingerDurationMillis` has passed since its first record. While an emitted
 * batch has not been read, the batcher accepts no further record. Closing
 * `writable` emits the partial batch. An invalid record, aborting `writable`
 * or cancelling `readable` ends the batcher and drops the partial batch.
 *
 * @example
 * ```typescript
 * const batcher = new Batcher({ lingerDurationMillis: 20, maxBatchRecords: 100 });
 * await records.pipeThrough(batcher).pipeTo(session.writable);
 * ```
 */
export class Batcher
	implements ReadableWritablePair<AppendInput, AppendRecord>
{
	readonly readable: ReadableStream<AppendInput>;
	readonly writable: WritableStream<AppendRecord>;

	private readonly accumulator: BatchAccumulator;
	private readonly lingerMillis: number;
	private lingerTimer?: ReturnType<typeof setTimeout>;
	private readableController!: ReadableStreamDefaultController<AppendInput>;
	private writableController!: WritableStreamDefaultController;
	/** A reader is waiting for a batch. */
	private demand = false;
	/** A completed batch no reader has taken yet. */
	private emitted?: { batch: AppendInput; taken: () => void };
	/** Settles when the batch in `emitted` is taken or the batcher ends. */
	private emitting: Promise<void> = Promise.resolve();
	private ended = false;
	private endReason: unknown;

	/** @throws {ValidationError} If an option is out of range */
	constructor(options: BatcherOptions = {}) {
		this.accumulator = new BatchAccumulator(options);
		if (options.lingerDurationMillis !== undefined) {
			checkMillis("lingerDurationMillis", options.lingerDurationMillis);
		}
		this.lingerMillis = options.lingerDurationMillis ?? 5;

		this.readable = new ReadableStream<AppendInput>(
			{
				start: (controller) => {
					this.readableController = controller;
				},
				pull: () => {
					const emitted = this.emitted;
					if (emitted) {
						this.emitted = undefined;
						this.readableController.enqueue(emitted.batch);
						emitted.taken();
					} else {
						this.demand = true;
					}
				},
				cancel: (reason) => {
					this.end(reason);
					this.writableController.error(reason);
				},
			},
			// No queue: a batch counts as read only when a reader takes it.
			{ highWaterMark: 0 },
		);

		this.writable = new WritableStream<AppendRecord>({
			start: (controller) => {
				this.writableController = controller;
				// The sink's abort() waits for a write in progress, which may itself
				// be waiting for a reader; the signal fires at once. Bun below 1.4.0
				// has no signal.
				controller.signal?.addEventListener("abort", () =>
					this.fail(controller.signal.reason),
				);
			},
			write: async (record) => {
				try {
					await this.emitting;
					this.throwIfEnded();
					if (!this.accumulator.push(record)) {
						await this.emit();
						this.throwIfEnded();
						this.accumulator.push(record);
					}
					if (this.accumulator.isFull) {
						await this.emit();
						this.throwIfEnded();
					} else if (this.accumulator.recordCount === 1) {
						this.startLinger();
					}
				} catch (error) {
					this.fail(error);
					throw error;
				}
			},
			close: async () => {
				await this.emitting;
				await this.emit();
				this.throwIfEnded();
				this.end(undefined);
				this.readableController.close();
			},
			abort: (reason) => {
				this.fail(reason);
			},
		});
	}

	/** Hands the partial batch to the reader, resolving once it is taken. */
	private emit(): Promise<void> {
		this.stopLinger();
		const batch = this.accumulator.take();
		if (!batch) {
			return Promise.resolve();
		}
		if (this.demand) {
			this.demand = false;
			this.readableController.enqueue(batch);
			return Promise.resolve();
		}
		this.emitting = new Promise<void>((taken) => {
			this.emitted = { batch, taken };
		});
		return this.emitting;
	}

	private startLinger(): void {
		this.stopLinger();
		this.lingerTimer = setTimeout(() => {
			this.lingerTimer = undefined;
			void this.emit();
		}, this.lingerMillis);
	}

	private stopLinger(): void {
		if (this.lingerTimer !== undefined) {
			clearTimeout(this.lingerTimer);
			this.lingerTimer = undefined;
		}
	}

	/** Stops the batcher and drops everything not yet read. */
	private end(reason: unknown): void {
		this.ended = true;
		this.endReason = reason;
		this.stopLinger();
		this.accumulator.clear();
		const emitted = this.emitted;
		this.emitted = undefined;
		emitted?.taken();
	}

	private fail(error: unknown): void {
		if (!this.ended) {
			this.end(error);
			this.readableController.error(error);
		}
	}

	private throwIfEnded(): void {
		if (this.ended) {
			throw this.endReason;
		}
	}
}
