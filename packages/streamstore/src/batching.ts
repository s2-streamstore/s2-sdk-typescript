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

export interface BatchOptions {
	/** Maximum records per batch, from 1 to 1000. Defaults to 1000. */
	readonly maxBatchRecords?: number;
	/** Maximum metered bytes per batch, from 8 to 1 MiB. Defaults to 1 MiB. */
	readonly maxBatchBytes?: number;
	/** Fencing token sent with every batch. */
	readonly fencingToken?: string;
	/** Starting sequence number. Advances by the number of records in each batch. */
	readonly matchSeqNum?: number;
}

export interface BatcherOptions extends BatchOptions {
	/** How long a partial batch waits for more records before sending when idle. Defaults to 5 ms.
	 * On single-flight transports (`fetch`), a `Producer` keeps packing an expired partial batch
	 * until earlier batches are acknowledged (including when set to `0`; use `maxBatchRecords: 1`
	 * to force single-record batches). */
	readonly lingerMillis?: number;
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

// Records enter this buffer only after the caller's data has been copied.
class BatchBuffer {
	private records: AppendRecord[] = [];
	meteredBytes = 0;
	readonly maxBatchBytes: number;
	private readonly maxBatchRecords: number;
	private readonly fencingToken?: string;
	private matchSeqNum?: number;

	constructor({
		maxBatchRecords = MAX_APPEND_RECORDS,
		maxBatchBytes = MAX_APPEND_BYTES,
		fencingToken,
		matchSeqNum,
	}: BatchOptions = {}) {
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
		if (fencingToken !== undefined) validateFencingToken(fencingToken);
		if (matchSeqNum !== undefined) integer("matchSeqNum", matchSeqNum);
		this.fencingToken = fencingToken;
		this.matchSeqNum = matchSeqNum;
	}

	get length(): number {
		return this.records.length;
	}

	get isFull(): boolean {
		return (
			this.length === this.maxBatchRecords ||
			this.maxBatchBytes - this.meteredBytes < MIN_RECORD_BYTES
		);
	}

	validateSequence(): void {
		if (
			this.matchSeqNum !== undefined &&
			this.matchSeqNum >= Number.MAX_SAFE_INTEGER - this.length
		) {
			throw new ValidationError("Batch end exceeds the safe integer range");
		}
	}

	tryPush(record: AppendRecord): boolean {
		validateRecordSize(record, this.maxBatchBytes);
		if (
			this.length === this.maxBatchRecords ||
			this.meteredBytes + record.meteredBytes > this.maxBatchBytes
		)
			return false;
		this.validateSequence();
		this.records.push(record);
		this.meteredBytes += record.meteredBytes;
		return true;
	}

	take(): AppendInput | undefined {
		if (!this.length) return;
		const batch = batchFromOwnedRecords(
			this.records,
			this.meteredBytes,
			this.matchSeqNum,
			this.fencingToken,
		);
		if (this.matchSeqNum !== undefined) this.matchSeqNum += this.length;
		this.clear();
		return batch;
	}

	clear(): void {
		this.records = [];
		this.meteredBytes = 0;
	}
}

/** Build batches by hand without a timer. */
export class BatchAccumulator {
	private readonly batch: BatchBuffer;

	constructor(options?: BatchOptions) {
		this.batch = new BatchBuffer(options);
	}

	/** Number of buffered records. */
	get length(): number {
		return this.batch.length;
	}

	get meteredBytes(): number {
		return this.batch.meteredBytes;
	}

	/** True when even an empty record would not fit. */
	get isFull(): boolean {
		return this.batch.isFull;
	}

	/** Returns false if the batch must be taken before retrying this record.
	 * Invalid records throw without changing the batch. */
	tryPush(record: AppendRecord): boolean {
		return this.batch.tryPush(snapshotAppendRecord(record));
	}

	/** Return the batch and advance matchSeqNum, or undefined if empty. */
	take(): AppendInput | undefined {
		return this.batch.take();
	}

	/** Drop the buffered records without advancing matchSeqNum. */
	clear(): void {
		this.batch.clear();
	}
}

/** Split an iterable into batches on demand. Options are checked immediately. */
export function batchRecords(
	records: Iterable<AppendRecord>,
	options?: BatchOptions,
): Generator<AppendInput, void> {
	return split(records, new BatchBuffer(options));
}

function* split(
	records: Iterable<AppendRecord>,
	batch: BatchBuffer,
): Generator<AppendInput, void> {
	for (const input of records) {
		const record = snapshotAppendRecord(input);
		if (!batch.tryPush(record)) {
			yield batch.take()!;
			batch.tryPush(record);
		}
		if (batch.isFull) yield batch.take()!;
	}
	const last = batch.take();
	if (last) yield last;
}

// A producer holds its reader for the whole session. Its pump supplies backpressure.
type ProducerBatcherHooks = {
	bind: (hooks: {
		isBlocked?: () => boolean;
		onBatch?: (batch: AppendInput) => void;
	}) => void;
	releaseExpired: () => void;
	stop: () => void;
};
const owned = new WeakSet<Batcher>();
const producerHooks = new WeakMap<Batcher, ProducerBatcherHooks>();

/** @internal Attach a Producer's A5d dispatch gate, completion observer, and teardown hooks. */
export function bindProducerBatcher(
	batcher: Batcher,
	hooks?: {
		isBlocked?: () => boolean;
		onBatch?: (batch: AppendInput) => void;
	},
): {
	reader: ReadableStreamDefaultReader<AppendInput>;
	releaseExpired: () => void;
	stop: () => void;
} {
	owned.add(batcher);
	const bound = producerHooks.get(batcher);
	if (bound && hooks) bound.bind(hooks);
	return {
		reader: batcher.readable.getReader(),
		releaseExpired: () => bound?.releaseExpired(),
		stop: () => bound?.stop(),
	};
}

/**
 * Group records by size, count and time. Cancel the readable side to stop.
 *
 * @example
 * ```ts
 * await records.pipeThrough(new Batcher({ maxBatchRecords: 100 })).pipeTo(session.writable);
 * ```
 */
export class Batcher extends TransformStream<AppendRecord, AppendInput> {
	private output?: ReadableStream<AppendInput>;
	private readonly onConsumed: () => void;
	override get readable() {
		if (this.output) return this.output;
		if (owned.has(this)) return super.readable;
		const reader = super.readable.getReader();
		// A single slot gives us a pull notification when a queued batch is consumed.
		this.output = new ReadableStream<AppendInput>({
			start(out) {
				void reader.closed.catch((error) => out.error(error));
			},
			pull: async (out) => {
				this.onConsumed();
				const result = await reader.read();
				if (result.done) out.close();
				else out.enqueue(result.value);
			},
			cancel: (reason) => reader.cancel(reason),
		});
		return this.output;
	}

	private readonly batch: BatchBuffer;
	/** Emit any partial batch. Use Producer.flush() to wait for acknowledgment. */
	readonly flush: () => void;

	constructor(options?: BatcherOptions) {
		const batch = new BatchBuffer(options);
		const { lingerMillis = 5 } = options ?? {};
		if (!Number.isFinite(lingerMillis) || lingerMillis < 0) {
			throw new ValidationError("lingerMillis must be finite and non-negative");
		}

		const writes = new WriteSnapshots(
			snapshotAppendRecord,
			() => this.writable.locked,
		);
		let controller!: TransformStreamDefaultController<AppendInput>;
		let cancelTimer: (() => void) | undefined;
		let overflow = false;
		let expired = false;
		let deadline: number | undefined;
		let stopped = false;
		let isDispatchBlocked: (() => boolean) | undefined;
		let onBatch: ((batch: AppendInput) => void) | undefined;
		const discard = () => {
			stopped = true;
			overflow = false;
			expired = false;
			deadline = undefined;
			writes.clear();
			cancelTimer?.();
			cancelTimer = undefined;
			batch.clear();
		};
		const flush = () => {
			cancelTimer?.();
			cancelTimer = undefined;
			expired = false;
			deadline = undefined;
			overflow = false;
			const input = batch.take();
			if (input) {
				onBatch?.(input);
				controller.enqueue(input);
			}
		};
		const releaseExpired = () => {
			const due =
				expired ||
				(deadline !== undefined &&
					(lingerMillis === 0 || performance.now() >= deadline));
			if (stopped || batch.length === 0 || !due || isDispatchBlocked?.())
				return;
			try {
				flush();
			} catch (error) {
				discard();
				try {
					controller.error(error);
				} catch {
					// Stream may already be errored or cancelled during teardown.
				}
			}
		};
		const onLinger = () => {
			cancelTimer = undefined;
			if (stopped || batch.length === 0) return;
			expired = true;
			releaseExpired();
		};
		const emitWhenReady = () => {
			if (batch.isFull) flush();
			else if (batch.length === 1) {
				deadline =
					lingerMillis === 0
						? 0
						: isDispatchBlocked
							? performance.now() + lingerMillis
							: undefined;
				cancelTimer = scheduleTimeout(onLinger, lingerMillis);
			}
		};
		const transformer: Transformer<AppendRecord, AppendInput> & {
			cancel(): void;
		} = {
			start(c) {
				controller = c;
			},
			transform: (chunk) => {
				try {
					const record = writes.take(chunk);
					if (!batch.tryPush(record)) {
						flush();
						batch.tryPush(record);
						if (!this.output) emitWhenReady();
						else overflow = true;
					} else emitWhenReady();
				} catch (error) {
					discard();
					throw error;
				}
			},
			flush,
			cancel: discard,
		};
		super(transformer, { size: writes.size });
		this.onConsumed = () => {
			if (overflow) {
				overflow = false;
				emitWhenReady();
			}
		};
		this.flush = flush;
		this.batch = batch;
		producerHooks.set(this, {
			bind: (hooks) => {
				isDispatchBlocked = hooks.isBlocked;
				onBatch = hooks.onBatch;
			},
			releaseExpired,
			stop: discard,
		});
	}

	get maxBatchBytes(): number {
		return this.batch.maxBatchBytes;
	}

	/** @internal Check before a producer accepts the record, even if it starts a new batch. */
	validateNext(record: AppendRecord): void {
		validateRecordSize(record, this.maxBatchBytes);
		this.batch.validateSequence();
	}
}
