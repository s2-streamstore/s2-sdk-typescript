import createDebug from "debug";
import {
	type Batcher,
	type BatcherOptions,
	bindProducerBatcher,
	validateRecordSize,
} from "./batching.js";
import type { S2RequestOptions } from "./common.js";
import {
	AbortedError,
	abortedFromReason,
	appendSessionClosedError,
	attachErrorContext,
	ProtocolError,
	S2Error,
	SessionClosedError,
	ValidationError,
} from "./error.js";
import { FifoQueue } from "./lib/queue.js";
import {
	type AppendBatchTiming,
	DEFAULT_MAX_UNACKED_BYTES,
	RetryAppendSession,
} from "./lib/retry.js";
import { AckStream } from "./lib/stream/ack-stream.js";
import {
	appendStatus,
	copyAck,
	type ProducerState,
} from "./lib/stream/append-state.js";
import {
	onAbort,
	scopeTicket,
	submitAborted,
	waitForAck,
	waitForAppend,
} from "./lib/stream/append-wait.js";
import type { AppendSession } from "./lib/stream/types.js";
import { invokeTimingCallback, type RecordTiming } from "./lib/timing.js";
import { WriteSnapshots } from "./lib/write-snapshots.js";
import {
	type AppendAck,
	type AppendInput,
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

/** Acknowledgment for one record and its containing batch. */
export interface RecordAck {
	readonly seqNum: number;
	readonly batch: AppendAck;
}

export class RecordSubmitTicket {
	constructor(private readonly ackPromise: Promise<RecordAck>) {
		// Avoid unhandled rejections if the caller never awaits ack().
		this.ackPromise.catch(() => {});
	}

	/**
	 * Wait for the record to become durable. Canceling this wait leaves the
	 * ticket usable and the append running.
	 */
	ack(options?: S2RequestOptions): Promise<RecordAck> {
		return waitForAck(this, this.ackPromise, options?.signal);
	}
}

export interface ProducerOptions extends BatcherOptions {
	/** Limit on unacknowledged metered bytes, including partial batches.
	 * Defaults to 5 MiB. Must be at least 1 MiB and twice maxBatchBytes. */
	readonly maxUnackedBytes?: number;
}

type CapacityWaiter = {
	id: number;
	record: AppendRecord;
	submittedAt: number;
	waitedForCapacity: boolean;
	signal?: AbortSignal;
	detach?: () => void;
	resolve: (ticket: RecordSubmitTicket) => void;
	reject: (error: unknown) => void;
};

/** Record state shared by FIFO batch association and acknowledgement tracking. */
type InflightRecord = {
	submittedAt: number;
	acceptedAt: number;
	ackPromise: Promise<RecordAck>;
	release: () => void;
	resolveAck: (ack: RecordAck) => void;
	rejectAck: (err: S2Error) => void;
};

/**
 * Producer provides per-record append semantics on top of a batched AppendSession.
 *
 * - submit(record) returns a Promise<RecordSubmitTicket> that resolves once the record
 *   has been accepted. Records count toward the byte limit until acknowledged,
 *   including while waiting for a batch to fill.
 * - ticket.ack() returns a Promise<RecordAck> that resolves once the record is durable.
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
 *   console.log("record durable at seq", ack.seqNum);
 * }
 *
 * await producer.close();
 * ```
 */
export interface Producer extends AsyncDisposable {
	/** Yields acknowledgments from first access. Canceling drains accepted records. */
	readonly readable: ReadableStream<RecordAck>;
	/** Writable stream that accepts individual records for batching and appending. */
	readonly writable: WritableStream<AppendRecord>;
	/** Current status and counts, including records still waiting for a batch. */
	state(): ProducerState;
	/**
	 * Submit a single record for appending.
	 *
	 * Waits for capacity, accepts the record and returns its ticket.
	 * Waiting records are admitted in order. Canceling before acceptance
	 * withdraws the record. Once accepted, the signal has no effect.
	 *
	 * @throws S2Error if the Producer has failed, close() was called before this, or `record` has an invalid `timestamp` (only this record is rejected)
	 */
	submit(
		record: AppendRecord,
		options?: S2RequestOptions,
	): Promise<RecordSubmitTicket>;
	/**
	 * Emit the partial batch and wait for all accepted records to be acknowledged.
	 * Await writer.write() first to include queued writes. The signal cancels
	 * only this wait.
	 */
	flush(options?: S2RequestOptions): Promise<void>;
	/**
	 * Close the Producer gracefully.
	 *
	 * Rejects submissions still waiting for capacity. Waits for
	 * accepted records to be acknowledged and reports any failure. Use
	 * writer.close() to drain queued writes first.
	 */
	close(): Promise<void>;
}

/** @internal */
export class ProducerImpl implements Producer {
	readonly #batcher: Batcher;
	readonly #transformWriter: WritableStreamDefaultWriter<AppendRecord>;
	readonly #transformReader: ReadableStreamDefaultReader<AppendInput>;
	readonly #releaseExpiredBatch: () => void;
	readonly #stopBatcher: () => void;
	readonly #batchCompletedAt?: WeakMap<AppendInput, number>;
	readonly #pump: Promise<void>;
	readonly #appendSession: AppendSession;

	/** Yields acknowledgments from first access. Canceling drains accepted records. */
	get readable(): ReadableStream<RecordAck> {
		return this.ackStream.readable;
	}

	readonly writable: WritableStream<AppendRecord>;

	private readonly maxUnackedBytes: number;
	// Only count a reservation in state() after the record passes validation.
	private reservedBytes = 0;
	private readonly reservations = new Map<number, CapacityWaiter>();
	private unackedBytes = 0;
	private ackedRecords = 0;
	private lastAck?: AppendAck;
	private readonly capacityWaiters = new FifoQueue<CapacityWaiter>();
	private readonly inflightRecords: InflightRecord[] = [];
	private readonly pendingAckEntries = new Set<InflightRecord>();
	private writableController: WritableStreamDefaultController | null = null;
	private writableEnded = false;
	// An idle failure after the final ack must not fail a later flush.
	private recordFailed = false;
	private terminalError: S2Error | null = null;
	private readonly ackStream = new AckStream<RecordAck>(() => this.close());

	private readonly debugName: string;
	private submitCounter = 0;
	private operationChain?: Promise<void>;
	private closePromise: Promise<void> | null = null;
	private closed = false;
	private aborted = false;
	private sessionAbortPromise: Promise<void> | null = null;
	private sessionClosePromise: Promise<void> | null = null;
	private readonly writes = new WriteSnapshots(
		snapshotAppendRecord,
		() => !this.writableEnded && this.writable.locked,
	);

	constructor(
		batcher: Batcher,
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
		if (this.maxUnackedBytes < 2 * batcher.maxBatchBytes) {
			throw new ValidationError(
				"maxUnackedBytes must be at least twice maxBatchBytes",
			);
		}

		this.debugName = debugName ?? `producer-${Date.now()}`;
		this.#batcher = batcher;
		this.#transformWriter = batcher.writable.getWriter();
		const batchCompletedAt = session?.onAppend
			? new WeakMap<AppendInput, number>()
			: undefined;
		this.#batchCompletedAt = batchCompletedAt;
		const { reader, releaseExpired, stop } = bindProducerBatcher(
			batcher,
			session ? () => session.isDispatchBlocked : undefined,
			batchCompletedAt
				? (batch) => {
						batchCompletedAt.set(batch, performance.now());
					}
				: undefined,
		);
		this.#transformReader = reader;
		this.#releaseExpiredBatch = releaseExpired;
		this.#stopBatcher = stop;

		this.#appendSession = appendSession;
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
					try {
						await this.submitRecord(this.writes.take(chunk));
					} catch (err) {
						this.endWritable();
						if (err instanceof S2Error) throw attachErrorContext(err, this.op);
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
			{ size: this.writes.size },
		);

		this.#pump = this.runPump();
		if (session) {
			session.onTransportClose = () => this.close();
			session.onAbort((error) => {
				if (this.terminalError || this.aborted) return;
				if (session.state().failure || this.pendingAckEntries.size > 0) {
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

	/** Current status and counts, including records still waiting for a batch. */
	state(): ProducerState {
		const failure = this.terminalError ?? undefined;
		const unackedRecords = failure ? 0 : this.pendingAckEntries.size;
		return {
			...appendStatus(
				this.closePromise !== null || this.aborted,
				unackedRecords,
				failure,
			),
			unackedBytes: failure ? 0 : this.unackedBytes,
			unackedRecords,
			ackedRecords: this.ackedRecords,
			lastAck: this.lastAck && copyAck(this.lastAck),
		};
	}

	/**
	 * Main pump loop: reads batches from transform, submits to session, handles acks.
	 */
	private async runPump(): Promise<void> {
		debugProducer("[%s] pump started", this.debugName);
		const pendingAckHandlers = new Set<Promise<unknown>>();

		try {
			while (true) {
				const { value: batch, done } = await this.#transformReader.read();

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
				const ownedSession =
					this.#appendSession instanceof RetryAppendSession
						? this.#appendSession
						: undefined;
				const onAppend = ownedSession?.onAppend;
				let batchSubmittedAt: number | undefined;
				if (onAppend) {
					let maxAcceptedAt = 0;
					for (const rec of associatedRecords) {
						if (rec.acceptedAt > maxAcceptedAt) {
							maxAcceptedAt = rec.acceptedAt;
						}
					}
					const completedAt =
						this.#batchCompletedAt?.get(batch) ?? performance.now();
					batchSubmittedAt =
						completedAt >= maxAcceptedAt ? completedAt : maxAcceptedAt;
				}

				const onAck = (ack: AppendAck, batchTiming?: AppendBatchTiming) => {
					if (!this.terminalError) {
						this.lastAck = copyAck(ack);
						this.ackedRecords += recordCount;
					}
					// Commit A9 state across all records in the batch before invoking onAppend.
					for (const record of associatedRecords) {
						record.release();
					}
					this.admitWaiters();
					// Recheck A5d dispatch immediately once the owned session is idle,
					// before user callback execution can delay or skew the next batch's
					// completion timestamp.
					if (!this.terminalError) {
						this.#releaseExpiredBatch();
					}

					if (onAppend && batchTiming && ownedSession) {
						const recordAcks: RecordAck[] = new Array(recordCount);
						for (let i = 0; i < recordCount; i++) {
							const recordAck = { seqNum: ack.start.seqNum + i, batch: ack };
							recordAcks[i] = recordAck;
							this.ackStream.enqueue(recordAck);
						}
						const records: RecordTiming[] = associatedRecords.map((rec, i) => ({
							seqNum: ack.start.seqNum + i,
							submittedAt: rec.submittedAt,
							acceptedAt: rec.acceptedAt,
						}));
						invokeTimingCallback(
							onAppend,
							() => ({
								operation: "producer" as const,
								...(ownedSession.op.basin !== undefined
									? { basin: ownedSession.op.basin }
									: {}),
								stream: ownedSession.op.stream ?? "unknown",
								ack: copyAck(ack),
								meteredBytes: batch.meteredBytes,
								numRecords: recordCount,
								submittedAt: batchTiming.submittedAt,
								acceptedAt: batchTiming.acceptedAt,
								firstSentAt: batchTiming.firstSentAt,
								sentAt: batchTiming.sentAt,
								ackedAt: batchTiming.ackedAt,
								sendAttempts: batchTiming.sendAttempts,
								records,
							}),
							"onAppend",
						);
						for (let i = 0; i < recordCount; i++) {
							associatedRecords[i]!.resolveAck(recordAcks[i]!);
						}
					} else {
						for (let i = 0; i < recordCount; i++) {
							const recordAck = { seqNum: ack.start.seqNum + i, batch: ack };
							this.ackStream.enqueue(recordAck);
							associatedRecords[i]!.resolveAck(recordAck);
						}
					}
				};

				let pending: Promise<unknown>;
				try {
					if (ownedSession) {
						const ticket = await ownedSession.submitOwned(
							batch,
							onAck,
							undefined,
							batchSubmittedAt,
						);
						pending = ticket.ack();
					} else {
						const ticket = await this.#appendSession.submit(batch);
						pending = ticket.ack().then((ack) => onAck(ack));
					}
				} catch (err) {
					// Never sent: fail() rejects these with the records still waiting.
					this.inflightRecords.unshift(...associatedRecords);
					this.fail(err);
					break;
				}

				const ackHandler = pending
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
	 * Waiting records are admitted in order. Canceling before acceptance
	 * withdraws the record. Once accepted, the signal has no effect.
	 *
	 * @throws S2Error if the Producer has failed, close() was called before this, or `record` has an invalid `timestamp` (only this record is rejected)
	 */
	async submit(
		record: AppendRecord,
		options?: S2RequestOptions,
	): Promise<RecordSubmitTicket> {
		try {
			if (this.terminalError || this.closePromise || this.aborted)
				throw appendSessionClosedError(this.terminalError ?? undefined);
			return await this.submitRecord(
				snapshotAppendRecord(record),
				options?.signal,
			);
		} catch (error) {
			if (error instanceof S2Error) throw attachErrorContext(error, this.op);
			throw error;
		}
	}

	private get op() {
		return this.#appendSession instanceof RetryAppendSession
			? { ...this.#appendSession.op, operation: "producer" }
			: undefined;
	}

	private get hasAppendTiming(): boolean {
		return (
			this.#appendSession instanceof RetryAppendSession &&
			this.#appendSession.onAppend !== undefined
		);
	}

	private submitRecord(
		record: AppendRecord,
		signal?: AbortSignal,
	): Promise<RecordSubmitTicket> {
		if (this.terminalError || this.aborted || this.closePromise) {
			throw appendSessionClosedError(this.terminalError ?? undefined);
		}
		validateRecordSize(record, this.#batcher.maxBatchBytes);
		if (signal?.aborted) throw submitAborted(signal, this.op);
		const hasTiming = this.hasAppendTiming;
		const submittedAt = hasTiming ? performance.now() : 0;
		const waitedForCapacity = hasTiming
			? !(
					this.capacityWaiters.length === 0 &&
					this.hasCapacity(record) &&
					this.operationChain === undefined
				)
			: false;
		return new Promise((resolve, reject) => {
			const id = ++this.submitCounter;
			const waiter: CapacityWaiter = {
				id,
				record,
				submittedAt,
				waitedForCapacity,
				signal,
				resolve,
				reject,
			};
			this.capacityWaiters.push(waiter);
			if (signal) {
				waiter.detach = onAbort(signal, () => {
					if (this.reservations.delete(id)) {
						this.reservedBytes -= record.meteredBytes;
					} else if (
						!this.capacityWaiters.removeFirst((item) => item === waiter)
					) {
						return;
					}
					reject(submitAborted(signal, this.op));
					this.admitWaiters();
				});
			}
			this.admitWaiters();
		});
	}

	private hasCapacity(record: AppendRecord): boolean {
		return (
			record.meteredBytes <=
			this.maxUnackedBytes - this.unackedBytes - this.reservedBytes
		);
	}

	private admitWaiters(): void {
		if (this.terminalError || this.closePromise || this.aborted) return;
		for (
			let next = this.capacityWaiters.peek();
			next && !next.signal?.aborted && this.hasCapacity(next.record);
			next = this.capacityWaiters.peek()
		) {
			this.capacityWaiters.shift();
			const id = next.id;
			this.reservations.set(id, next);
			this.reservedBytes += next.record.meteredBytes;
			// Queue only the id so canceling a reservation also releases its record.
			void this.enqueueOperation(() => this.accept(id));
		}
	}

	private async accept(id: number): Promise<void> {
		const waiter = this.reservations.get(id);
		if (!waiter) return;
		this.reservations.delete(id);
		this.reservedBytes -= waiter.record.meteredBytes;
		waiter.detach?.();
		try {
			waiter.resolve(
				await this.submitInternal(
					waiter.record,
					id,
					waiter.submittedAt,
					waiter.waitedForCapacity,
				),
			);
		} catch (error) {
			waiter.reject(error);
			this.admitWaiters();
		}
	}

	private rejectCapacityWaiters(keepReserved = false): void {
		const reject = (waiter: CapacityWaiter) => {
			waiter.detach?.();
			waiter.reject(appendSessionClosedError(this.terminalError ?? undefined));
		};
		for (const waiter of this.capacityWaiters) reject(waiter);
		this.capacityWaiters.clear();
		// close() still writes records that already had capacity.
		if (keepReserved) return;
		for (const waiter of this.reservations.values()) reject(waiter);
		this.reservations.clear();
		this.reservedBytes = 0;
	}

	/** The writable has closed, aborted or errored, and will hand over no more records. */
	private endWritable(): void {
		this.writableEnded = true;
		this.writes.clear();
	}

	private submissionError(error: S2Error): SessionClosedError {
		return appendSessionClosedError(error);
	}

	private async submitInternal(
		record: AppendRecord,
		submitId: number,
		submittedAt: number,
		waitedForCapacity: boolean,
	): Promise<RecordSubmitTicket> {
		debugProducer(
			"[%s] submit #%d: inflightRecords=%d",
			this.debugName,
			submitId,
			this.inflightRecords.length,
		);

		const bytes = record.meteredBytes;
		if (this.terminalError) throw this.submissionError(this.terminalError);
		if (this.aborted) throw producerClosedError();
		this.#batcher.validateNext(record);
		const now =
			this.hasAppendTiming && waitedForCapacity
				? performance.now()
				: submittedAt;
		const acceptedAt = now >= submittedAt ? now : submittedAt;

		// Create the ack promise (resolved later by pump)
		let resolveAck!: (ack: RecordAck) => void;
		let rejectAck!: (err: S2Error) => void;
		const ackPromise = new Promise<RecordAck>((resolve, reject) => {
			resolveAck = resolve;
			rejectAck = reject;
		});
		// Suppress unhandled rejection if write fails before we return the ticket
		ackPromise.catch(() => {});
		// Track this record; remove synchronously on settlement so an abort right
		// after the final ack cannot observe stale pending entries.
		const release = () => {
			if (!this.pendingAckEntries.delete(entry)) return;
			this.unackedBytes -= bytes;
		};
		const entry: InflightRecord = {
			submittedAt,
			acceptedAt,
			ackPromise,
			release,
			resolveAck: (ack) => {
				if (this.pendingAckEntries.has(entry)) {
					release();
					this.admitWaiters();
				}
				resolveAck(ack);
			},
			rejectAck: (err) => {
				this.recordFailed = true;
				release();
				this.admitWaiters();
				rejectAck(err);
			},
		};
		this.unackedBytes += bytes;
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
			await this.#transformWriter.write(record);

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
		return scopeTicket(new RecordSubmitTicket(ackPromise), this.op);
	}

	/**
	 * Emit the partial batch and wait for all accepted records to be acknowledged.
	 * Await writer.write() first to include queued writes. The signal cancels
	 * only this wait.
	 */
	flush(options?: S2RequestOptions): Promise<void> {
		if (this.unackedBytes === 0 && this.reservedBytes === 0) {
			return this.recordFailed
				? Promise.reject(this.terminalError)
				: Promise.resolve();
		}
		return waitForAppend(
			this.flushInternal(),
			options?.signal,
			"Flush",
			this.op,
		);
	}

	private async flushInternal(): Promise<void> {
		const { acks, failure } = await this.enqueueOperation(async () => {
			const acks = Array.from(
				this.pendingAckEntries,
				(entry) => entry.ackPromise,
			);
			if (!this.terminalError) {
				try {
					this.#batcher.flush();
				} catch (err) {
					this.fail(err);
				}
			}
			return {
				acks,
				failure: this.recordFailed ? this.terminalError : undefined,
			};
		});
		// Later records can use released capacity while these acks are pending.
		const results = await Promise.allSettled(acks);
		if (failure) throw failure;
		const failed = results.find((result) => result.status === "rejected");
		if (failed) throw this.terminalError ?? failed.reason;
	}

	/**
	 * Close the Producer gracefully.
	 *
	 * Rejects submissions still waiting for capacity. Waits for
	 * accepted records to be acknowledged and reports any failure. Use
	 * writer.close() to drain queued writes first.
	 */
	async close(): Promise<void> {
		if (!this.closePromise) {
			this.rejectCapacityWaiters(true);
			this.closePromise = (this.operationChain ?? Promise.resolve())
				.then(() => this.closeInternal())
				.then(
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
		// Start an uncontended submission before close() or state() can observe it.
		const operationPromise = this.operationChain
			? this.operationChain.then(operation)
			: operation();
		const clear = () => {
			if (this.operationChain === tail) this.operationChain = undefined;
		};
		const tail = operationPromise.then(clear, clear);
		this.operationChain = tail;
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
				if (!this.#appendSession.writable.locked) {
					this.sessionAbortPromise = this.#appendSession.writable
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
		if (!this.#appendSession.state().failure) {
			this.closeSession();
		}
	}

	private closeSession(): Promise<void> {
		if (!this.sessionClosePromise) {
			try {
				this.sessionClosePromise = this.#appendSession.close();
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
			const error = this.#appendSession.state().failure ?? toS2Error(cause);
			this.terminalError =
				error instanceof SessionClosedError
					? (error.failure ??
						new ProtocolError("Append session closed with pending records", {
							cause: error,
						}))
					: error;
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
		this.#stopBatcher();
		this.#transformReader.cancel(error).catch(() => {});

		this.ackStream.finish(error);

		// Unblock any pump parked in appendSession.submit(). On abort, cancel
		// in-flight appends and retries immediately with the caller's abort reason
		// (not a prior local terminalError); on a local failure, close the session
		// so parked capacity waiters reject while accepted batches still settle.
		if (abort) {
			this.abortSession(abort.reason);
		} else if (!this.#appendSession.state().failure) {
			this.closeSession();
		}

		return error;
	}

	private async closeInternal(): Promise<void> {
		debugProducer("[%s] close requested", this.debugName);

		// Close the writer to signal no more records.
		// May fail if the pump already errored and cancelled the transform.
		try {
			await this.#transformWriter.close();
		} catch {
			// Writer already errored from a terminal failure — that's fine.
		}

		// Wait for the pump to finish processing all batches
		await this.#pump;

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

		if (this.terminalError) throw this.terminalError;
	}

	async [Symbol.asyncDispose](): Promise<void> {
		await this.close();
	}
}
