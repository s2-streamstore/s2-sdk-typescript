import { S2Error } from "./error.js";
import { WriteSnapshots } from "./lib/write-snapshots.js";
import {
	type AppendInput,
	type AppendRecord,
	batchFromOwnedRecords,
	snapshotAppendRecord,
} from "./types.js";

export interface BatchTransformOptions {
	/** Duration in milliseconds to wait before flushing a batch (default: 5ms) */
	lingerDurationMillis?: number;
	/** Maximum number of records in a batch (default: 1000, max: 1000) */
	maxBatchRecords?: number;
	/** Maximum batch size in metered bytes (default: 1 MiB, max: 1 MiB) */
	maxBatchBytes?: number;
	/** Optional fencing token to enforce (remains static across batches) */
	fencingToken?: string;
	/** Optional sequence number to match for first batch (auto-increments for subsequent batches) */
	matchSeqNum?: number;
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
 * const batcher = new BatchTransform<"string">({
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
	private lingerTimer: ReturnType<typeof setTimeout> | null = null;
	private controller: TransformStreamDefaultController<BatchOutput> | null =
		null;
	private readonly maxBatchRecords: number;
	private readonly maxBatchBytes: number;
	private readonly lingerDuration: number;
	private readonly fencingToken?: string;
	private nextMatchSeqNum?: number;

	constructor(args?: BatchTransformOptions) {
		const writes = new WriteSnapshots(
			snapshotAppendRecord,
			() => this.writable.locked,
		);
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
						// The throw errors the stream, so the timer must not fire on it.
						writes.clear();
						this.cancelLingerTimer();
						throw err;
					}
				},
				flush: () => {
					this.flushCurrentBatch();
				},
				cancel: () => {
					writes.clear();
					this.cancelLingerTimer();
				},
			} as Transformer<AppendRecord, BatchOutput> & { cancel: () => void },
			{ size: writes.size },
		);

		// Set controller reference captured during start
		this.controller = controller;

		const {
			maxBatchRecords = 1000,
			maxBatchBytes = 1024 * 1024,
			lingerDurationMillis = 5,
			fencingToken,
			matchSeqNum,
		} = args ?? {};
		// Validate configuration
		if (
			!Number.isFinite(maxBatchRecords) ||
			maxBatchRecords < 1 ||
			maxBatchRecords > 1000
		) {
			throw new S2Error({
				message: `maxBatchRecords must be a finite number between 1 and 1000 (inclusive); got ${maxBatchRecords}`,
				status: 400,
				origin: "sdk",
			});
		}
		const max = 1024 * 1024;
		if (
			!Number.isFinite(maxBatchBytes) ||
			maxBatchBytes < 1 ||
			maxBatchBytes > max
		) {
			throw new S2Error({
				message: `maxBatchBytes must be a finite number between 1 and ${max} (1 MiB) bytes (inclusive); got ${maxBatchBytes}`,
				status: 400,
				origin: "sdk",
			});
		}
		if (!Number.isFinite(lingerDurationMillis) || lingerDurationMillis < 0) {
			throw new S2Error({
				message: `lingerDurationMillis must be a finite number >= 0; got ${lingerDurationMillis}`,
				status: 400,
				origin: "sdk",
			});
		}

		this.maxBatchRecords = maxBatchRecords;
		this.maxBatchBytes = maxBatchBytes;
		this.lingerDuration = lingerDurationMillis;
		this.fencingToken = fencingToken;
		this.nextMatchSeqNum = matchSeqNum;
	}

	private handleRecord(record: AppendRecord): void {
		const recordSize = record.meteredBytes;
		if (recordSize > this.maxBatchBytes) {
			throw new S2Error({
				message: `Record size ${recordSize} bytes exceeds maximum batch size of ${this.maxBatchBytes} bytes`,
				status: 400,
				origin: "sdk",
			});
		}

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

		// Check if we've now reached the limits
		const nowExceedsRecords = this.currentBatch.length >= this.maxBatchRecords;
		const nowExceedsBytes = this.currentBatchSize >= this.maxBatchBytes;

		if (nowExceedsRecords || nowExceedsBytes) {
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
		this.cancelLingerTimer();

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
		this.cancelLingerTimer();

		this.lingerTimer = setTimeout(() => {
			this.lingerTimer = null;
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

	private cancelLingerTimer(): void {
		if (this.lingerTimer) {
			clearTimeout(this.lingerTimer);
			this.lingerTimer = null;
		}
	}
}
