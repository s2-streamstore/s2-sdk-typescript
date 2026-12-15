import createDebug from "debug";
import {
	type BatchOutput,
	type BatchTransform,
	type BatchTransformOptions,
	validateRecordSize,
} from "./batch-transform.js";
import {
	AbortedError,
	abortedFromReason,
	appendSessionClosedError,
	ProtocolError,
	S2Error,
	SessionClosedError,
	ValidationError,
} from "./error.js";
import { FifoQueue } from "./lib/queue.js";
import { DEFAULT_MAX_UNACKED_BYTES, RetryAppendSession } from "./lib/retry.js";
import { AckStream } from "./lib/stream/ack-stream.js";
import type { AppendSession, BatchSubmitTicket } from "./lib/stream/types.js";
import { WriteSnapshots } from "./lib/write-snapshots.js";
import {
	type AppendAck,
	type AppendRecord,
	snapshotAppendRecord,
} from "./types.js";

const debugProducer = createDebug("s2:producer");

const toS2Error = (err: unknown): S2Error => {
	if (err instanceof S2Error) {
		return err;
	}
	let message = "Unknown error";
	try {
		message = String(err);
	} catch {
		// Keep fallback if err has no string coercion (e.g. null-prototype object).
	}
	return new ProtocolError(
		message,
		err instanceof Error ? { cause: err } : undefined,
	);
};

const producerClosedError = (): SessionClosedError => new SessionClosedError();

export class IndexedAppendAck {
	constructor(
		readonly index: number,
		readonly ack: AppendAck,
	) {}

	batchAppendAck(): AppendAck {
		return this.ack;
	}

	seqNum(): number {
		return this.ack.start.seqNum + this.index;
	}
}

export class RecordSubmitTicket {
	constructor(private readonly ackPromise: Promise<IndexedAppendAck>) {
		// Avoid unhandled rejections if the caller never awaits ack().
		this.ackPromise.catch(() => {});
	}

	/**
	 * Returns a promise that resolves with the IndexedAppendAck once the record is durable.
	 */
	ack(): Promise<IndexedAppendAck> {
		return this.ackPromise;
	}
}

export interface ProducerOptions extends BatchTransformOptions {
	/** Limit on unacknowledged metered bytes, including partial batches.
	 * Defaults to 5 MiB. Must be at least 1 MiB and twice maxBatchBytes. */
	readonly maxUnackedBytes?: number;
}

type CapacityWaiter = {
	record: AppendRecord;
	resolve: (ticket: Promise<RecordSubmitTicket>) => void;
	reject: (error: SessionClosedError) => void;
};

/** Record state shared by FIFO batch association and acknowledgement tracking. */
type InflightRecord = {
	ackPromise: Promise<IndexedAppendAck>;
	resolveAck: (ack: IndexedAppendAck) => void;
	rejectAck: (err: S2Error) => void;
};

/**
 * Producer provides per-record append semantics on top of a batched AppendSession.
 *
 * - submit(record) returns a Promise<RecordSubmitTicket> that resolves once the record
 *   has been accepted. Records count toward the byte limit until acknowledged,
 *   including while waiting for a batch to fill.
 * - ticket.ack() returns a Promise<IndexedAppendAck> that resolves once the record is durable.
 * - flush() emits the current partial batch and waits for accepted records
 *   to become durable, without closing the producer.
 *
 * @example
 * ```ts
 * const producer = await stream.producer();
 * const acks = producer.readable;
 * const writer = producer.writable.getWriter();
 * await writer.write(AppendRecord.string({ body: "hello" }));
 * await writer.close();
 *
 * for await (const ack of acks) {
 *   console.log("record durable at seq", ack.seqNum());
 * }
 *
 * await producer.close();
 * ```
 */
export class Producer implements AsyncDisposable {
	readonly batchTransform: BatchTransform;
	readonly transformWriter: WritableStreamDefaultWriter<AppendRecord>;
	readonly transformReader: ReadableStreamDefaultReader<BatchOutput>;

	readonly pump: Promise<void>;

	readonly appendSession: AppendSession;

	/** Yields acknowledgments from first access. Canceling drains accepted records. */
	get readable(): ReadableStream<IndexedAppendAck> {
		return this.ackStream.readable;
	}

	readonly writable: WritableStream<AppendRecord>;

	private readonly maxUnackedBytes: number;
	private unackedBytes = 0;
	private readonly capacityWaiters = new FifoQueue<CapacityWaiter>();
	private readonly inflightRecords: InflightRecord[] = [];
	private readonly pendingAckEntries = new Set<InflightRecord>();
	private writableController: WritableStreamDefaultController | null = null;
	/** Records the writable has queued, counted when `writer.write()` is called. */
	private writableAccepted = 0;
	/** Records the writable has handed to its sink. */
	private writableReceived = 0;
	private writableEnded = false;
	private writableError?: S2Error;
	private readonly writableWaiters = new Set<() => void>();

	private terminalError: S2Error | null = null;
	private readonly ackStream = new AckStream<IndexedAppendAck>(() =>
		this.close(),
	);

	private readonly debugName: string;
	private submitCounter = 0;
	private operationChain: Promise<void> = Promise.resolve();
	private closePromise: Promise<void> | null = null;
	private closed = false;
	private aborted = false;
	private sessionAbortPromise: Promise<void> | null = null;
	private sessionClosePromise: Promise<void> | null = null;
	/** Writable records past this count were written after close() was called. */
	private closeFence = Number.POSITIVE_INFINITY;
	private readonly writes = new WriteSnapshots(
		snapshotAppendRecord,
		() => !this.writableEnded && this.writable.locked,
	);

	constructor(
		batchTransform: BatchTransform,
		appendSession: AppendSession,
		debugName?: string,
	) {
		const session =
			appendSession instanceof RetryAppendSession ? appendSession : undefined;
		if (session?.onTransportClose) {
			throw new ValidationError(
				"This append session already belongs to a producer",
			);
		}
		this.maxUnackedBytes =
			session?.maxUnackedBytes ?? DEFAULT_MAX_UNACKED_BYTES;
		if (this.maxUnackedBytes < 2 * batchTransform.maxBatchBytes) {
			throw new ValidationError(
				"maxUnackedBytes must be at least twice maxBatchBytes",
			);
		}

		this.debugName = debugName ?? `producer-${Date.now()}`;
		this.batchTransform = batchTransform;
		this.transformWriter = batchTransform.writable.getWriter();
		this.transformReader = batchTransform.readable.getReader();

		this.appendSession = appendSession;
		debugProducer("[%s] created", this.debugName);

		// Create writable stream that accepts individual records
		this.writable = new WritableStream<AppendRecord>(
			{
				start: (controller) => {
					this.writableController = controller;
					// controller.signal aborts immediately even while sink.write() is
					// blocked on backpressure, whereas sink.abort() waits for it.
					controller.signal?.addEventListener(
						"abort",
						() => {
							this.endWritable();
							this.abortInternal(controller.signal.reason);
						},
						{ once: true },
					);
				},
				write: async (chunk) => {
					const afterClose = ++this.writableReceived > this.closeFence;
					try {
						const record = this.writes.take(chunk);
						if (afterClose) throw producerClosedError();
						const submitted = this.submitRecord(record);
						this.notifyWritableWaiters();
						await submitted;
					} catch (err) {
						// Closing can reject a write that never obtained capacity.
						if (
							!afterClose &&
							!this.aborted &&
							!(err instanceof SessionClosedError)
						) {
							this.writableError ??= toS2Error(err);
						}
						this.endWritable();
						throw err;
					}
				},
				close: async () => {
					this.endWritable();
					await this.close();
				},
				abort: async (reason) => {
					this.endWritable();
					this.abortInternal(reason);
					// Wait for teardown without replacing the abort reason (such as a
					// pipeTo source error) with Producer's terminal error.
					await this.close().catch(() => {});
				},
			},
			{
				// writer.write() calls size() synchronously, but the sink sees queued
				// records one at a time, later. close() uses this count to wait for
				// the records written before it.
				size: (chunk) => {
					this.writableAccepted += this.writes.size(chunk);
					return 1;
				},
			},
		);

		this.pump = this.runPump();
		if (session) {
			session.onTransportClose = () => this.close();
			session.onAbort((error) => {
				if (this.terminalError || this.aborted) return;
				if (session.failureCause() || this.pendingAckEntries.size > 0) {
					this.fail(error);
					this.fenceWritable(error);
				} else {
					this.aborted = true;
					this.fenceWritable(producerClosedError());
					void this.close().catch(() => {});
				}
			});
		}
	}

	/**
	 * Main pump loop: reads batches from transform, submits to session, handles acks.
	 */
	private async runPump(): Promise<void> {
		debugProducer("[%s] pump started", this.debugName);
		const pendingAckHandlers = new Set<Promise<void>>();

		try {
			while (true) {
				const { value: batch, done } = await this.transformReader.read();

				// After a failure, fail() has already rejected this batch's records.
				if (done || this.terminalError) {
					debugProducer("[%s] pump done", this.debugName);
					// Await all pending ack handlers before exiting
					if (!this.terminalError && pendingAckHandlers.size > 0) {
						debugProducer(
							"[%s] pump awaiting %d pending acks",
							this.debugName,
							pendingAckHandlers.size,
						);
						await Promise.all(pendingAckHandlers);
					}
					break;
				}

				debugProducer(
					"[%s] pump got batch: records=%d, match_seq_num=%s, inflightRecords=%d",
					this.debugName,
					batch.records.length,
					batch.matchSeqNum ?? "none",
					this.inflightRecords.length,
				);

				// Records map to batches in order. This batch's outcome now settles
				// these.
				const recordCount = batch.records.length;
				if (this.inflightRecords.length < recordCount) {
					throw new ProtocolError(
						`Internal error: flushed ${recordCount} records but only ${this.inflightRecords.length} inflight entries`,
					);
				}
				const associatedRecords = this.inflightRecords.splice(0, recordCount);

				// Submit to AppendSession (blocks on capacity)
				let ticket: BatchSubmitTicket;
				try {
					debugProducer(
						"[%s] pump submitting to session: records=%d, match_seq_num=%s",
						this.debugName,
						batch.records.length,
						batch.matchSeqNum ?? "none",
					);

					ticket = await this.appendSession.submit(batch);

					debugProducer("[%s] pump submit returned ticket", this.debugName);
				} catch (err) {
					// Never sent: fail() rejects these with the records still waiting.
					this.inflightRecords.unshift(...associatedRecords);
					const error = this.fail(err);
					debugProducer(
						"[%s] pump submit error: %s",
						this.debugName,
						error.name,
					);

					break;
				}

				// Handle ack asynchronously (non-blocking), tracked for awaiting
				const ackHandler = ticket
					.ack()
					.then((ack) => {
						debugProducer(
							"[%s] pump ack received: seq_num=%d-%d",
							this.debugName,
							ack.start.seqNum,
							ack.end.seqNum,
						);

						for (const [i, record] of associatedRecords.entries()) {
							const indexedAck = new IndexedAppendAck(i, ack);
							record.resolveAck(indexedAck);
							this.ackStream.enqueue(indexedAck);
						}
					})
					.catch((err) => {
						const error = toS2Error(err);
						for (const record of associatedRecords) {
							record.rejectAck(error);
						}
						this.fail(error);
						debugProducer(
							"[%s] pump ack error: %s",
							this.debugName,
							error.name,
						);
					})
					.finally(() => {
						pendingAckHandlers.delete(ackHandler);
					});
				pendingAckHandlers.add(ackHandler);
			}
		} catch (err) {
			const error = this.fail(err);
			debugProducer("[%s] pump caught error: %s", this.debugName, error.name);
		}
	}

	/**
	 * Submit a single record for appending.
	 *
	 * Waits for capacity, accepts the record and returns its ticket.
	 * Waiting records are admitted in order.
	 *
	 * @throws S2Error if the Producer has failed, close() was called before this, or `record` has an invalid `timestamp` (only this record is rejected)
	 */
	async submit(record: AppendRecord): Promise<RecordSubmitTicket> {
		if (this.terminalError) throw this.submissionError(this.terminalError);
		if (this.closePromise || this.aborted) throw producerClosedError();
		const copy = snapshotAppendRecord(record);
		// A getter on the input can close the producer during the copy.
		if (this.closePromise) throw producerClosedError();
		return this.submitRecord(copy);
	}

	private submitRecord(record: AppendRecord): Promise<RecordSubmitTicket> {
		validateRecordSize(record, this.batchTransform.maxBatchBytes);
		if (this.capacityWaiters.length === 0 && this.hasCapacity(record)) {
			return this.reserve(record);
		}
		if (this.terminalError || this.aborted || this.closePromise) {
			throw appendSessionClosedError(this.terminalError ?? undefined);
		}
		return new Promise((resolve, reject) => {
			this.capacityWaiters.push({ record, resolve, reject });
		});
	}

	private hasCapacity(record: AppendRecord): boolean {
		return record.meteredBytes <= this.maxUnackedBytes - this.unackedBytes;
	}

	private reserve(record: AppendRecord): Promise<RecordSubmitTicket> {
		this.unackedBytes += record.meteredBytes;
		return this.enqueueOperation(() => this.submitInternal(record));
	}

	private releaseCapacity(bytes: number): void {
		this.unackedBytes -= bytes;
		for (
			let next = this.capacityWaiters.peek();
			next && this.hasCapacity(next.record);
			next = this.capacityWaiters.peek()
		) {
			this.capacityWaiters.shift();
			next.resolve(this.reserve(next.record));
		}
	}

	private rejectCapacityWaiters(): void {
		for (const waiter of this.capacityWaiters) {
			waiter.reject(appendSessionClosedError(this.terminalError ?? undefined));
		}
		this.capacityWaiters.clear();
	}

	/** The writable has closed, aborted or errored, and will hand over no more records. */
	private endWritable(): void {
		this.writableEnded = true;
		this.writes.clear();
		this.notifyWritableWaiters();
	}

	private notifyWritableWaiters(): void {
		for (const waiter of this.writableWaiters) {
			waiter();
		}
	}

	/**
	 * Enqueues `operation` once the sink has received every record written to
	 * `writable` before this call, or the writable has ended.
	 */
	private enqueueAfterWritable<T>(operation: () => Promise<T>): Promise<T> {
		const count = this.writableAccepted;
		const received = () => this.writableEnded || this.writableReceived >= count;
		if (received()) {
			return this.enqueueOperation(operation);
		}
		return new Promise<T>((resolve) => {
			const waiter = () => {
				if (received()) {
					this.writableWaiters.delete(waiter);
					resolve(this.enqueueOperation(operation));
				}
			};
			this.writableWaiters.add(waiter);
		});
	}

	private submissionError(error: S2Error): SessionClosedError {
		return appendSessionClosedError(error);
	}

	private async submitInternal(
		record: AppendRecord,
	): Promise<RecordSubmitTicket> {
		const submitId = ++this.submitCounter;

		debugProducer(
			"[%s] submit #%d: inflightRecords=%d",
			this.debugName,
			submitId,
			this.inflightRecords.length,
		);

		const bytes = record.meteredBytes;
		try {
			if (this.terminalError) throw this.submissionError(this.terminalError);
			if (this.aborted) throw producerClosedError();
			this.batchTransform.validateNext(record);
		} catch (error) {
			this.releaseCapacity(bytes);
			throw error;
		}

		// Create the ack promise (resolved later by pump)
		let resolveAck!: (ack: IndexedAppendAck) => void;
		let rejectAck!: (err: S2Error) => void;
		const ackPromise = new Promise<IndexedAppendAck>((resolve, reject) => {
			resolveAck = resolve;
			rejectAck = reject;
		});
		// Suppress unhandled rejection if write fails before we return the ticket
		ackPromise.catch(() => {});
		// Track this record; remove synchronously on settlement so an abort right
		// after the final ack cannot observe stale pending entries.
		const entry: InflightRecord = {
			ackPromise,
			resolveAck: (ack) => {
				if (this.pendingAckEntries.delete(entry)) this.releaseCapacity(bytes);
				resolveAck(ack);
			},
			rejectAck: (err) => {
				if (this.pendingAckEntries.delete(entry)) this.releaseCapacity(bytes);
				rejectAck(err);
			},
		};
		this.pendingAckEntries.add(entry);
		this.inflightRecords.push(entry);

		debugProducer(
			"[%s] submit #%d: pushed to inflightRecords (now %d), writing to transform",
			this.debugName,
			submitId,
			this.inflightRecords.length,
		);

		try {
			// Write to transform - BLOCKS on backpressure
			await this.transformWriter.write(record);

			debugProducer(
				"[%s] submit #%d: write completed",
				this.debugName,
				submitId,
			);
		} catch (err) {
			debugProducer("[%s] submit #%d: write failed", this.debugName, submitId);

			// Also rejects this record, still in inflightRecords.
			const error = this.fail(err);
			throw error;
		}

		// Write succeeded - return ticket immediately
		return new RecordSubmitTicket(ackPromise);
	}

	/**
	 * Emit the current partial batch and wait for all accepted records to
	 * become durable. Records waiting for capacity are excluded.
	 *
	 * An empty flush does not append a batch, and the Producer remains open for
	 * further submissions. Submissions queued after this call are excluded, unless
	 * earlier writes to `writable` were still queued in the stream, in which case
	 * they may be included. If an append included in this flush fails, this
	 * throws the error the Producer failed with.
	 */
	async flush(): Promise<void> {
		const { pending, writableError } = await this.enqueueAfterWritable(
			async () => {
				if (this.terminalError) {
					throw this.terminalError;
				}

				const pendingAckPromises = [...this.pendingAckEntries].map(
					(entry) => entry.ackPromise,
				);
				try {
					this.batchTransform.flush();
				} catch (err) {
					const error = this.fail(err);
					await Promise.allSettled(pendingAckPromises);
					throw error;
				}
				return {
					pending: pendingAckPromises,
					writableError: this.writableError,
				};
			},
		);
		// Later records can use released capacity while these acks are pending.
		const results = await Promise.allSettled(pending);
		const failed = results.find((result) => result.status === "rejected");
		if (failed) throw this.terminalError ?? failed.reason;
		if (writableError) throw writableError;
	}

	/**
	 * Close the Producer gracefully.
	 *
	 * Rejects new submissions and those waiting for capacity. Waits for
	 * accepted records to be acknowledged and reports any failure.
	 */
	async close(): Promise<void> {
		if (!this.closePromise) {
			this.rejectCapacityWaiters();
			this.closeFence = this.writableAccepted;
			this.closePromise = this.enqueueAfterWritable(() =>
				this.closeInternal(),
			).then(
				() => this.fenceWritable(producerClosedError()),
				(err: unknown) => {
					this.fenceWritable(err);
					throw err;
				},
			);
		}
		return this.closePromise;
	}

	/** Ends the writable once the Producer has closed, so writers and pipes into it stop. */
	private fenceWritable(error: unknown): void {
		if (this.writableEnded) {
			return;
		}
		this.endWritable();
		this.writableController?.error(error);
	}

	private enqueueOperation<T>(operation: () => Promise<T>): Promise<T> {
		const operationPromise = this.operationChain.then(operation);
		this.operationChain = operationPromise.then(
			() => undefined,
			() => undefined,
		);
		return operationPromise;
	}

	private abortInternal(reason: unknown): void {
		if (this.aborted || this.closed) {
			return;
		}
		this.aborted = true;
		if (this.pendingAckEntries.size === 0 && !this.terminalError) {
			this.abortSession(reason);
			return;
		}
		this.fail(abortedFromReason("Producer aborted", reason), { reason });
	}

	private abortSession(reason: unknown): void {
		if (!this.sessionAbortPromise) {
			try {
				if (!this.appendSession.writable.locked) {
					this.sessionAbortPromise = this.appendSession.writable
						.abort(reason)
						.catch(() => {});
				}
			} catch {
				// Fall through to closeSession() below.
			}
		}
		// If the session does not report a failure after writable.abort() (e.g. a
		// clean idle abort, a locked writable, or a custom AppendSession without a
		// writable abort handler), close it now so teardown finishes and a parked
		// submit() cannot block the pump.
		if (!this.appendSession.failureCause()) {
			this.closeSession();
		}
	}

	private closeSession(): Promise<void> {
		if (!this.sessionClosePromise) {
			try {
				this.sessionClosePromise = this.appendSession.close();
			} catch (err) {
				this.sessionClosePromise = Promise.reject(err);
			}
			// Avoid unhandled rejections when fail() kicks off shutdown ahead of close().
			this.sessionClosePromise.catch(() => {});
		}
		return this.sessionClosePromise;
	}

	private fail(cause: unknown, abort?: { reason: unknown }): S2Error {
		if (!this.terminalError) {
			// The session's own error, not the SessionClosedError a later batch gets.
			this.terminalError = toS2Error(
				this.appendSession.failureCause() ?? cause,
			);
		}
		const error = this.terminalError;
		this.rejectCapacityWaiters();

		// Sent records settle from their batch's ack. These were never sent.
		if (this.inflightRecords.length > 0) {
			const unsentError = appendSessionClosedError(error);
			for (const record of this.inflightRecords.splice(0)) {
				record.rejectAck(unsentError);
			}
		}
		this.transformReader.cancel(error).catch(() => {});

		this.ackStream.finish(error);

		// Unblock any pump parked in appendSession.submit(). On abort, cancel
		// in-flight appends and retries immediately with the caller's abort reason
		// (not a prior local terminalError); on a local failure, close the session
		// so parked capacity waiters reject while accepted batches still settle.
		if (abort) {
			this.abortSession(abort.reason);
		} else if (!this.appendSession.failureCause()) {
			this.closeSession();
		}

		return error;
	}

	private async closeInternal(): Promise<void> {
		debugProducer("[%s] close requested", this.debugName);

		// Close the writer to signal no more records.
		// May fail if the pump already errored and cancelled the transform.
		try {
			await this.transformWriter.close();
		} catch {
			// Writer already errored from a terminal failure — that's fine.
		}

		// Wait for the pump to finish processing all batches
		await this.pump;

		// Close the underlying session. If the Producer already failed, keep its
		// terminalError rather than letting a secondary session error clobber it
		// or skip cleanup below.
		if (this.sessionAbortPromise) {
			await this.sessionAbortPromise;
		}
		try {
			await this.closeSession();
		} catch (err) {
			if (!this.terminalError) {
				this.fail(err);
			}
		}
		// An abort may also have started while awaiting closeSession() above.
		if (this.sessionAbortPromise) {
			await this.sessionAbortPromise;
		}

		// Reject any remaining inflight records (shouldn't happen in normal operation)
		if (this.inflightRecords.length > 0) {
			this.fail(new AbortedError("Producer closed with pending records"));
		}

		this.ackStream.finish(this.terminalError ?? undefined);
		this.closed = true;
		debugProducer("[%s] close complete", this.debugName);

		const error = this.terminalError ?? this.writableError;
		if (error) throw error;
	}

	async [Symbol.asyncDispose](): Promise<void> {
		await this.close();
	}
}
