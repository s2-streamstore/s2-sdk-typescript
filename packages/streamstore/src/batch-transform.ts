import { ValidationError } from "./error.js";
import { integer } from "./internal/numbers.js";
import { scheduleTimeout } from "./internal/timer.js";
import { WriteSnapshots } from "./lib/write-snapshots.js";
import {
	MAX_APPEND_BYTES,
	MAX_APPEND_RECORDS,
	MIN_RECORD_BYTES,
} from "./limits.js";
import {
	type AppendInput,
	type AppendRecord,
	batchFromOwnedRecords,
	snapshotAppendRecord,
	validateFencingToken,
} from "./types.js";

export interface BatchTransformOptions {
	/** Duration in milliseconds to wait before flushing a batch (default: 5ms) */
	lingerDurationMillis?: number;
	/** Maximum records per batch, from 1 to 1000. Defaults to 1000. */
	maxBatchRecords?: number;
	/** Maximum batch size, from 8 metered bytes to 1 MiB. Defaults to 1 MiB. */
	maxBatchBytes?: number;
	/** Optional fencing token to enforce (remains static across batches) */
	fencingToken?: string;
	/** Optional sequence number to match for first batch (auto-increments for subsequent batches) */
	matchSeqNum?: number;
}

/** @internal */
export function validateRecordSize(
	record: AppendRecord,
	maxBatchBytes: number,
): void {
	if (record.meteredBytes > maxBatchBytes) {
		throw new ValidationError(
			`Record size ${record.meteredBytes} bytes exceeds maximum batch size of ${maxBatchBytes} bytes`,
		);
	}
}

/** Batch output type with optional fencing token and matchSeqNum */
export type BatchOutput = AppendInput;

/**
 * A TransformStream that batches AppendRecords based on time, record count, and byte size.
 *
 * Input: AppendRecord (individual records)
 * Output: { records: AppendRecord[], fencingToken?: string, matchSeqNum?: number }
 *
 * @example
 * ```typescript
 * const batcher = new BatchTransform({
 *   lingerDurationMillis: 20,
 *   maxBatchRecords: 100,
 *   maxBatchBytes: 256 * 1024,
 *   matchSeqNum: 0  // Optional: auto-increments per batch
 * });
 *
 * // Pipe through the batcher and session to get acks
 * readable.pipeThrough(batcher).pipeThrough(session).pipeTo(writable);
 *
 * // Or use manually
 * const writer = batcher.writable.getWriter();
 * writer.write(AppendRecord.string({ body: "foo" }));
 * await writer.close();
 *
 * for await (const batch of batcher.readable) {
 *   console.log(`Got batch of ${batch.records.length} records`);
 * }
 * ```
 */
export class BatchTransform extends TransformStream<AppendRecord, BatchOutput> {
	private currentBatch: AppendRecord[] = [];
	private currentBatchSize: number = 0;
	private cancelLingerTimer?: () => void;
	private controller: TransformStreamDefaultController<BatchOutput> | null =
		null;
	private readonly maxBatchRecords: number;
	/** Maximum metered bytes per batch. */
	readonly maxBatchBytes: number;
	private readonly lingerDuration: number;
	private readonly fencingToken?: string;
	private nextMatchSeqNum?: number;

	constructor(args?: BatchTransformOptions) {
		const writes = new WriteSnapshots(
			snapshotAppendRecord,
			() => this.writable.locked,
		);
		const discard = () => {
			writes.clear();
			this.cancelLingerTimer?.();
			this.currentBatch = [];
			this.currentBatchSize = 0;
		};
		let controller!: TransformStreamDefaultController<BatchOutput>;
		super(
			{
				start: (c) => {
					controller = c;
				},
				transform: (chunk) => {
					try {
						this.handleRecord(writes.take(chunk));
					} catch (err) {
						discard();
						throw err;
					}
				},
				flush: () => {
					this.flushCurrentBatch();
				},
				cancel: discard,
			} as Transformer<AppendRecord, BatchOutput> & { cancel: () => void },
			{ size: writes.size },
		);

		// Set controller reference captured during start
		this.controller = controller;

		const {
			maxBatchRecords = MAX_APPEND_RECORDS,
			maxBatchBytes = MAX_APPEND_BYTES,
			lingerDurationMillis = 5,
			fencingToken,
			matchSeqNum,
		} = args ?? {};
		this.maxBatchRecords = integer(
			"maxBatchRecords",
			maxBatchRecords,
			1,
			MAX_APPEND_RECORDS,
		);
		this.maxBatchBytes = integer(
			"maxBatchBytes",
			maxBatchBytes,
			MIN_RECORD_BYTES,
			MAX_APPEND_BYTES,
		);
		if (!Number.isFinite(lingerDurationMillis) || lingerDurationMillis < 0) {
			throw new ValidationError(
				"lingerDurationMillis must be finite and non-negative",
			);
		}
		if (matchSeqNum !== undefined) integer("matchSeqNum", matchSeqNum);
		this.lingerDuration = lingerDurationMillis;
		if (fencingToken !== undefined) validateFencingToken(fencingToken);
		this.fencingToken = fencingToken;
		this.nextMatchSeqNum = matchSeqNum;
	}

	/** @internal Check before a producer accepts the record. */
	validateNext(record: AppendRecord): void {
		if (
			this.nextMatchSeqNum !== undefined &&
			this.nextMatchSeqNum >= Number.MAX_SAFE_INTEGER - this.currentBatch.length
		) {
			throw new ValidationError("Batch end exceeds the safe integer range");
		}
		validateRecordSize(record, this.maxBatchBytes);
	}

	private handleRecord(record: AppendRecord): void {
		this.validateNext(record);
		const recordSize = record.meteredBytes;
		// Start linger timer on first record added to an empty batch
		if (this.currentBatch.length === 0 && this.lingerDuration >= 0) {
			this.startLingerTimer();
		}

		// Check if adding this record would exceed limits
		const wouldExceedRecords =
			this.currentBatch.length + 1 > this.maxBatchRecords;
		const wouldExceedBytes =
			this.currentBatchSize + recordSize > this.maxBatchBytes;

		if (wouldExceedRecords || wouldExceedBytes) {
			this.flushCurrentBatch();
			// Restart linger timer for new batch
			if (this.lingerDuration >= 0) {
				this.startLingerTimer();
			}
		}

		// Add record to current batch
		this.currentBatch.push(record);
		this.currentBatchSize += recordSize;

		if (
			this.currentBatch.length >= this.maxBatchRecords ||
			this.maxBatchBytes - this.currentBatchSize < MIN_RECORD_BYTES
		) {
			this.flushCurrentBatch();
		}
	}

	/**
	 * Emit the current partial batch immediately.
	 *
	 * This does not wait for the batch to be appended or acknowledged. Use
	 * `Producer.flush()` when a durable boundary is required.
	 */
	flush(): void {
		try {
			this.flushCurrentBatch();
		} catch (err) {
			try {
				this.controller?.error(err);
			} catch {
				// Controller may already be closed or errored.
			}
			throw err;
		}
	}

	private flushCurrentBatch(): void {
		this.cancelLingerTimer?.();
		this.cancelLingerTimer = undefined;

		if (this.currentBatch.length === 0) {
			return;
		}

		// Auto-increment matchSeqNum for next batch
		const matchSeqNum = this.nextMatchSeqNum;
		if (this.nextMatchSeqNum !== undefined) {
			this.nextMatchSeqNum += this.currentBatch.length;
		}

		// Emit the batch downstream with optional fencing token and matchSeqNum
		if (this.controller) {
			const batch = batchFromOwnedRecords(
				this.currentBatch,
				this.currentBatchSize,
				matchSeqNum,
				this.fencingToken,
			);
			this.controller.enqueue(batch);
		}

		// Reset batch
		this.currentBatch = [];
		this.currentBatchSize = 0;
	}

	private startLingerTimer(): void {
		this.cancelLingerTimer?.();

		this.cancelLingerTimer = scheduleTimeout(() => {
			this.cancelLingerTimer = undefined;
			if (this.currentBatch.length > 0) {
				try {
					this.flushCurrentBatch();
				} catch (err) {
					if (err instanceof TypeError) {
						// Stream lifecycle issue (closed/errored controller) — safe to discard.
						return;
					}
					// Validation or application error (e.g. S2Error from AppendInput.create) —
					// propagate to the readable side so downstream consumers see the failure.
					try {
						this.controller?.error(err);
					} catch {
						// controller.error() itself may throw if already errored
					}
				}
			}
		}, this.lingerDuration);
	}
}
