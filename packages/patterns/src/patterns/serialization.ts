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
	BatchSubmitTicket,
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

	constructor(
		session: AppendSession,
		serializer: (message: Message) => Uint8Array,
		options?: SerializingAppendSessionOptions,
	) {
		let self: SerializingAppendSession<Message> | null = null;
		super({
			write: async (message: Message) => {
				if (!self) {
					throw new Error("SerializingAppendSession sink not initialized");
				}
				const records = self.toRecords(message);
				// Lazily acquire a writer to the underlying AppendSession writable.
				const writer = self.writer ?? self.session.writable.getWriter();
				self.writer = writer;

				if (self.matchSeqNum !== undefined) {
					const current = self.matchSeqNum;
					self.matchSeqNum = current + records.length;
					await writer.write(
						AppendInput.create(records, { matchSeqNum: current }),
					);
				} else {
					await writer.write(AppendInput.create(records));
				}
			},
			close: async () => {
				if (!self) return;
				if (self.writer) {
					await self.writer.close();
				}
				await self.session.close();
			},
			abort: async () => {
				if (!self) return;
				if (self.writer) {
					await self.writer.abort();
				}
				await self.session.close();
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

	private nextDedupeSeq(): number | undefined {
		if (this.dedupeSeq === undefined) return undefined;
		const current = this.dedupeSeq;
		this.dedupeSeq = this.dedupeSeq + 1;
		return current;
	}

	private toRecords(message: Message): AppendRecord[] {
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
		const chunks = chunkBytes(serialized, this.chunkSize);
		const records = frameChunksToRecords(chunks);

		const dedupeSeq = this.nextDedupeSeq();
		if (dedupeSeq !== undefined) {
			this.dedupeSeq = injectDedupeHeaders(records, this.writerId, dedupeSeq);
		}

		return records;
	}

	async submit(message: Message): Promise<MessageRange> {
		const records = this.toRecords(message);
		const tickets: BatchSubmitTicket[] = [];
		for (const record of records) {
			const currentMatchSeqNum = this.matchSeqNum;
			if (this.matchSeqNum !== undefined) {
				this.matchSeqNum = this.matchSeqNum + 1;
			}
			tickets.push(
				await this.session.submit(
					AppendInput.create([record], {
						...(currentMatchSeqNum !== undefined
							? { matchSeqNum: currentMatchSeqNum }
							: {}),
					}),
				),
			);
		}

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
		super({
			start: async (controller) => {
				const reader = session.getReader();
				const assembler = new FrameAssembler({
					maxFrameBytes: options?.maxFrameBytes,
				});
				const dedupe = new DedupeFilter();

				try {
					while (true) {
						const { done, value: record } = await reader.read();
						if (done) {
							reader.releaseLock();
							controller.close();
							return;
						}

						if (
							options?.enableDedupe !== false &&
							!dedupe.shouldAccept(record!.headers as any)
						) {
							continue;
						}

						const frames: CompletedFrame[] = assembler.push({
							headers: (record!.headers ?? []) as any,
							body: record!.body ?? undefined,
						});

						for (const frame of frames) {
							const message = deserialize(frame.payload);
							controller.enqueue(message);
						}
					}
				} catch (e) {
					controller.error(e);
					reader.releaseLock();
					await session.cancel(e);
				}
			},
			cancel: async () => {
				await session.cancel();
			},
		});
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
