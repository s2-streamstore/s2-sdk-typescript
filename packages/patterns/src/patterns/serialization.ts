/**
 * High-level serialization helpers that compose the lower-level building blocks:
 *
 * Write path:
 *   Message
 *     -> (serialize) Uint8Array
 *     -> (chunkBytes) Uint8Array[]
 *     -> (frameChunksToRecords) AppendRecord[] with frame headers
 *     -> (injectDedupeHeaders) AppendRecord[] with dedupe headers
 *     -> AppendSession.submit(...)
 *
 * Read path:
 *   ReadSession<"bytes">
 *     -> records filtered by DedupeFilter
 *     -> (FrameAssembler) CompletedFrame (full payload)
 *     -> (deserialize) Message
 *     -> exposed as ReadableStream<Message>.
 *
 * Most users will only need SerializingAppendSession and DeserializingReadSession;
 * low-level helpers remain available via the serialization namespace for advanced use.
 */
import {
	AppendInput,
	AppendRecord,
	AppendSession,
	MAX_APPEND_BYTES,
	MAX_APPEND_RECORDS,
	ReadRecord,
	ReadSession,
	ValidationError,
} from "@s2-dev/streamstore";
import { chunkBytes, MAX_CHUNK_BODY_BYTES } from "./chunking.js";
import { DedupeFilter, injectDedupeHeaders } from "./dedupe.js";
import {
	CompletedFrame,
	DEFAULT_MAX_FRAME_BYTES,
	FrameAssembler,
	FrameSizeError,
	frameChunksToRecords,
} from "./framing.js";

export interface SerializingAppendSessionOptions {
	chunkSize?: number;
	matchSeqNum?: number;
	dedupeSeq?: number;
	/**
	 * Max serialized message size to append. Larger messages throw
	 * {@link FrameSizeError}, since readers reject frames above their own
	 * limit. Defaults to {@link DEFAULT_MAX_FRAME_BYTES} (100 MiB).
	 */
	maxFrameBytes?: number;
}

type MessageRange = {
	start: number;
	end: number;
};

// 9 random bytes encode to 12 base64 chars: the 12-byte header that
// computeOverheads() budgets for, with 72 bits of entropy.
function randomWriterId(): string {
	const bytes = crypto.getRandomValues(new Uint8Array(9));
	return btoa(String.fromCharCode(...bytes));
}

/**
 * Split records, in order, into as few batches as the append limits allow.
 *
 * Not the SDK's `batchRecords`: that needs 0.35.0, and this package's peer
 * range allows older versions.
 */
function* splitBatches(records: AppendRecord[]): Generator<AppendRecord[]> {
	let batch: AppendRecord[] = [];
	let bytes = 0;
	for (const record of records) {
		if (
			batch.length > 0 &&
			(batch.length === MAX_APPEND_RECORDS ||
				bytes + record.meteredBytes > MAX_APPEND_BYTES)
		) {
			yield batch;
			batch = [];
			bytes = 0;
		}
		batch.push(record);
		bytes += record.meteredBytes;
	}
	if (batch.length > 0) yield batch;
}

/**
 * Check whether an error (or its cause chain) is an S2 abort error without
 * requiring runtime exports introduced after `@s2-dev/streamstore` 0.21.0.
 */
function isAbortedError(error: unknown): boolean {
	let current: unknown = error;
	for (let depth = 0; depth < 8 && current instanceof Error; depth += 1) {
		if (
			current.name === "AbortedError" ||
			(current as { code?: unknown }).code === "ABORTED"
		) {
			return true;
		}
		current = (current as { cause?: unknown }).cause;
	}
	return false;
}

/**
 * Whether `error` matches an abort triggered by our own `abort(reason)` call
 * rather than an independent earlier cancellation of the underlying session.
 */
function isOwnAbortError(error: unknown, reason: unknown): boolean {
	if (!isAbortedError(error)) return false;
	if (reason === undefined) {
		return !(error instanceof Error) || error.cause === undefined;
	}
	if (Object.is(error, reason)) return true;
	let current: unknown = error;
	let sawCause = false;
	for (let depth = 0; depth < 8 && current instanceof Error; depth += 1) {
		const cause = (current as { cause?: unknown }).cause;
		if (cause !== undefined) {
			sawCause = true;
			if (Object.is(cause, reason)) return true;
		}
		current = cause;
	}
	// Older `@s2-dev/streamstore` peers (<0.36) construct ABORTED S2Errors
	// without attaching a cause.
	return !sawCause;
}

function matchesAbortReason(error: unknown, reason: unknown): boolean {
	if (Object.is(error, reason)) return true;
	if (reason === undefined) {
		return !(error instanceof Error) || error.cause === undefined;
	}
	let current: unknown = error;
	for (let depth = 0; depth < 8 && current instanceof Error; depth += 1) {
		const cause = (current as { cause?: unknown }).cause;
		if (cause !== undefined && Object.is(cause, reason)) return true;
		current = cause;
	}
	return false;
}

function hasSessionFailed(session: AppendSession): boolean {
	const stateFn = (session as { state?: () => { status?: string } }).state;
	return (
		typeof stateFn === "function" && stateFn.call(session)?.status === "failed"
	);
}

// TODO: rework to use the Producer API
export class SerializingAppendSession<Message> extends WritableStream<Message> {
	private readonly session: AppendSession;
	private readonly serializer: (message: Message) => Uint8Array;
	private readonly chunkSize: number;
	private readonly maxFrameBytes: number;

	private matchSeqNum?: number;
	private dedupeSeq?: number;
	private writerId: string;
	private writer?: WritableStreamDefaultWriter<any>;
	private enqueueChain: Promise<void> = Promise.resolve();
	private queuedCount = 0;
	private aborted = false;
	private abortReason: unknown;

	constructor(
		session: AppendSession,
		serializer: (message: Message) => Uint8Array,
		options?: SerializingAppendSessionOptions,
	) {
		let self: SerializingAppendSession<Message> | null = null;
		let closing = false;
		let abortInitiated = false;
		let hasUnderlyingError = false;
		let writerClosedError: unknown;
		let hasWriterClosedError = false;
		let effectiveAbortReason: unknown;
		let abortPromise: Promise<unknown> | undefined;

		const attachWriterClosed = (writer: WritableStreamDefaultWriter<any>) => {
			void writer.closed.catch((err) => {
				if (!hasWriterClosedError) {
					hasWriterClosedError = true;
					writerClosedError = err;
				}
				if (!abortInitiated) {
					hasUnderlyingError = true;
				}
			});
		};

		const abortUnderlying = (reason: unknown): Promise<unknown> => {
			if (!abortPromise) {
				effectiveAbortReason = reason;
				if (self) {
					self.aborted = true;
					self.abortReason = reason;
					if (hasSessionFailed(self.session)) {
						hasUnderlyingError = true;
					}
				}
				// Acquire and call target.abort(reason) synchronously so no late
				// submit() or write() in the same turn can enqueue after abort() begins.
				let target = self?.writer;
				if (self && !target && !self.session.writable.locked) {
					target = self.session.writable.getWriter();
					self.writer = target;
					attachWriterClosed(target);
				}
				abortInitiated = true;
				abortPromise = target
					? target.abort(reason).then(
							() => undefined,
							(err) => err,
						)
					: Promise.resolve(undefined);
			}
			return abortPromise;
		};
		super({
			start: (controller) => {
				// Abort the underlying session immediately even while write() is
				// blocked on backpressure, whereas sink.abort() waits for write().
				// Never interrupt a close() that is already draining accepted writes.
				controller.signal?.addEventListener(
					"abort",
					() => {
						if (closing) return;
						void abortUnderlying(controller.signal.reason);
					},
					{ once: true },
				);
			},
			write: async (message: Message) => {
				if (!self) {
					throw new Error("SerializingAppendSession sink not initialized");
				}
				const instance = self;
				const records = instance.frameMessage(message);
				await instance.enqueue(async () => {
					instance.stampDedupe(records);
					// Lazily acquire a writer to the underlying AppendSession writable.
					if (!instance.writer) {
						const acquired = instance.session.writable.getWriter();
						attachWriterClosed(acquired);
						instance.writer = acquired;
					}
					const writer = instance.writer;

					// A large message exceeds the batch size limit. One that fits is
					// a single batch, so it is appended whole or not at all.
					for (const batch of splitBatches(records)) {
						const current = instance.matchSeqNum;
						if (current !== undefined) {
							instance.matchSeqNum = current + batch.length;
						}
						await writer.write(
							AppendInput.create(
								batch,
								current !== undefined ? { matchSeqNum: current } : {},
							),
						);
					}
				});
			},
			close: async () => {
				if (!self) return;
				closing = true;
				await self.enqueueChain;
				if (self.writer) {
					await self.writer.close();
				}
				await self.session.close();
			},
			abort: async (reason) => {
				if (!self) return;
				const abortError = await abortUnderlying(reason);
				if (self.writer) {
					await self.writer.closed.catch(() => {});
				}
				const independentWriterFailure =
					hasWriterClosedError &&
					!matchesAbortReason(writerClosedError, effectiveAbortReason);
				await self.enqueueChain;
				try {
					await self.session.close();
				} catch (err) {
					// Wait for teardown without replacing the caller's abort reason
					// (such as a pipeTo signal reason) with our own aborted error,
					// while still surfacing an independent underlying failure.
					if (
						hasUnderlyingError ||
						independentWriterFailure ||
						abortError !== undefined ||
						!isOwnAbortError(err, effectiveAbortReason)
					) {
						throw err;
					}
				}
				if (abortError !== undefined) {
					throw abortError;
				}
			},
		});
		self = this;

		this.session = session;
		this.serializer = serializer;
		this.chunkSize = options?.chunkSize ?? MAX_CHUNK_BODY_BYTES;
		this.maxFrameBytes = options?.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES;
		this.matchSeqNum = options?.matchSeqNum;
		this.dedupeSeq = options?.dedupeSeq;
		this.writerId = randomWriterId();
	}

	private enqueue<T>(fn: () => Promise<T>): Promise<T> {
		const run = this.queuedCount === 0 ? fn() : this.enqueueChain.then(fn);
		this.queuedCount += 1;
		this.enqueueChain = run.then(
			() => {
				this.queuedCount -= 1;
			},
			() => {
				this.queuedCount -= 1;
			},
		);
		return run;
	}

	private nextDedupeSeq(): number | undefined {
		if (this.dedupeSeq === undefined) return undefined;
		const current = this.dedupeSeq;
		this.dedupeSeq = this.dedupeSeq + 1;
		return current;
	}

	private frameMessage(message: Message): AppendRecord[] {
		const serialized = this.serializer(message);
		if (serialized.byteLength === 0) {
			throw new ValidationError(
				"Serialized message is empty; the serializer must produce at least one byte",
			);
		}
		if (serialized.byteLength > this.maxFrameBytes) {
			throw new FrameSizeError(
				`Serialized message is ${serialized.byteLength} bytes, exceeding maxFrameBytes (${this.maxFrameBytes}); readers would reject it. Raise maxFrameBytes on both sessions to allow larger messages`,
			);
		}
		// chunkBytes returns views; copy unconditionally (including for older
		// streamstore peers before #465) so callers can reuse the buffer once
		// submit() returns or once the write() promise resolves.
		const chunks = chunkBytes(serialized, this.chunkSize).map(
			(chunk) => new Uint8Array(chunk),
		);
		return frameChunksToRecords(chunks);
	}

	private stampDedupe(records: AppendRecord[]): void {
		const dedupeSeq = this.nextDedupeSeq();
		if (dedupeSeq !== undefined) {
			this.dedupeSeq = injectDedupeHeaders(records, this.writerId, dedupeSeq);
		}
	}

	private submitRecords(records: AppendRecord[]) {
		this.stampDedupe(records);
		return records.map((record) => {
			const matchSeqNum = this.matchSeqNum;
			if (matchSeqNum !== undefined) this.matchSeqNum = matchSeqNum + 1;
			return this.session.submit(
				AppendInput.create(
					[record],
					matchSeqNum !== undefined ? { matchSeqNum } : {},
				),
			);
		});
	}

	async submit(message: Message): Promise<MessageRange> {
		if (this.aborted) {
			throw this.abortReason instanceof Error
				? this.abortReason
				: new Error("SerializingAppendSession aborted");
		}
		const records = this.frameMessage(message);
		// When no stream write (or queued submit behind one) is active, submit
		// all records synchronously without holding the queue so back-to-back
		// unawaited submit() calls followed by underlying session.close() all
		// land in FIFO order.
		const tickets =
			this.queuedCount === 0
				? await Promise.all(this.submitRecords(records))
				: await this.enqueue(async () => {
						return await Promise.all(this.submitRecords(records));
					});

		const durable = await Promise.all(tickets.map((ticket) => ticket.ack()));
		const start = durable[0]!.start.seqNum;
		const end = durable.at(-1)!.end.seqNum;
		return {
			start,
			end,
		};
	}
}

export interface DeserializingReadSessionOptions {
	enableDedupe?: boolean;
	/**
	 * Max declared frame size to allocate. Frames exceeding this error the
	 * stream with {@link FrameSizeError}. Defaults to
	 * {@link DEFAULT_MAX_FRAME_BYTES} (100 MiB).
	 */
	maxFrameBytes?: number;
}

export class DeserializingReadSession<Message> extends ReadableStream<Message> {
	constructor(
		session: ReadSession<"bytes">,
		deserialize: (payload: Uint8Array) => Message,
		options?: DeserializingReadSessionOptions,
	) {
		let reader: ReadableStreamDefaultReader<ReadRecord<"bytes">>;
		let next: Promise<Message[] | undefined>;
		const assembler = new FrameAssembler({
			maxFrameBytes: options?.maxFrameBytes,
		});
		const dedupe = new DedupeFilter();

		// Reads only until a message completes, so the read session is
		// consumed no faster than this stream. Returns undefined at the end.
		const readMessages = async (): Promise<Message[] | undefined> => {
			while (true) {
				const { done, value: record } = await reader.read();
				if (done) return undefined;

				if (
					options?.enableDedupe !== false &&
					!dedupe.shouldAccept(record.headers as any)
				) {
					continue;
				}

				const frames: CompletedFrame[] = assembler.push({
					headers: (record.headers ?? []) as any,
					body: record.body ?? undefined,
				});
				if (frames.length > 0) {
					return frames.map((frame) => deserialize(frame.payload));
				}
			}
		};

		// Stays one message ahead of the consumer. The end closes this stream at
		// once, but a failure waits in `next` for the consumer's next read:
		// failing this stream any earlier would make leaving their loop throw.
		const readAhead = async (
			controller: ReadableStreamDefaultController<Message>,
		) => {
			next = readMessages();
			try {
				if (await next) return;
				controller.close();
			} catch (e) {
				await reader.cancel(e).catch(() => {});
			}
			reader.releaseLock();
		};

		super(
			{
				start: (controller) => {
					reader = session.getReader();
					void readAhead(controller);
				},
				pull: async (controller) => {
					const messages = await next;
					if (!messages) return;
					for (const message of messages) {
						controller.enqueue(message);
					}
					void readAhead(controller);
				},
				// Through the reader: the session is locked to it, so
				// session.cancel() would reject. Only reading reports a failure.
				cancel: async (reason) => {
					await reader.cancel(reason).catch(() => {});
					reader.releaseLock();
				},
			},
			{ highWaterMark: 0 },
		);
	}
}

// Re-export serialization-related helpers so they can be accessed through the
// serialization module as a single grouped namespace.

export {
	chunkBytes,
	MAX_CHUNK_BODY_BYTES,
} from "./chunking.js";
export {
	DEDUPE_SEQ_HEADER,
	DEDUPE_SEQ_HEADER_BYTES,
	DEDUPE_WRITER_UNIQ_ID,
	FRAME_BYTES_HEADER,
	FRAME_BYTES_HEADER_BYTES,
	FRAME_RECORDS_HEADER,
	FRAME_RECORDS_HEADER_BYTES,
	WRITER_UNIQ_ID,
} from "./constants.js";

export {
	DedupeFilter,
	extractDedupeSeq,
	injectDedupeHeaders,
} from "./dedupe.js";
export {
	type CompletedFrame,
	DEFAULT_MAX_FRAME_BYTES,
	FrameAssembler,
	type FrameAssemblerOptions,
	type FrameMeta,
	FrameSizeError,
	frameChunksToRecords,
} from "./framing.js";
export { decodeU64, encodeU64 } from "./u64.js";
