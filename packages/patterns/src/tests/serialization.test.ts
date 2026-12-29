import {
	AppendAck,
	AppendInput,
	AppendRecord,
	meteredBytes,
} from "@s2-dev/streamstore";
import { describe, expect, it } from "vitest";
import { MAX_RECORD_BYTES } from "../patterns/chunking.js";
import {
	FRAME_BYTES_HEADER_BYTES,
	FRAME_RECORDS_HEADER_BYTES,
} from "../patterns/constants.js";
import {
	DedupeFilter,
	extractDedupeSeq,
	injectDedupeHeaders,
} from "../patterns/dedupe.js";
import {
	FrameAssembler,
	FrameSizeError,
	makeFrameHeaders,
} from "../patterns/framing.js";
import {
	DeserializingReadSession,
	SerializingAppendSession,
} from "../patterns/serialization.js";
import { decodeU64 } from "../patterns/u64.js";

class FakeAppendSession {
	submitted: { record: AppendRecord; matchSeqNum?: number }[] = [];
	private nextSeqNum = 0;

	readonly writable = new WritableStream<AppendInput>({
		write: async (input) => {
			await this.submit(input);
		},
	});

	async close(): Promise<void> {}

	async submit(input: AppendInput): Promise<any> {
		const batch = Array.isArray(input.records)
			? input.records
			: [input.records];

		for (const r of batch) {
			this.submitted.push({
				record: r,
				matchSeqNum: input.matchSeqNum,
			});
		}

		const count = batch.length;
		const startSeq = this.nextSeqNum;
		const endSeq = startSeq + count;
		const timestamp = 0 as any;

		this.nextSeqNum = endSeq;

		// Minimal AppendAck shape used by SerializingAppendSession.submit
		const ack = {
			start: { seq_num: startSeq, timestamp },
			end: { seq_num: endSeq, timestamp },
			tail: { seq_num: endSeq, timestamp },
		} as AppendAck;

		const bytes = batch.reduce(
			(total, record) => total + meteredBytes(record),
			0,
		);

		return {
			ack: async () => ack,
			bytes,
			numRecords: batch.length,
		};
	}
}

function headerValueBytes(
	headers: [Uint8Array, Uint8Array][],
	keyBytes: Uint8Array,
): Uint8Array | undefined {
	for (const [k, v] of headers) {
		if (k.length !== keyBytes.length) continue;
		let match = true;
		for (let i = 0; i < k.length; i += 1) {
			if (k[i] !== keyBytes[i]) {
				match = false;
				break;
			}
		}
		if (match) return v;
	}
	return undefined;
}

function toByteHeaders(
	headers: AppendRecord["headers"],
): [Uint8Array, Uint8Array][] {
	const enc = new TextEncoder();
	if (!headers) return [];
	return (headers as Array<[string | Uint8Array, string | Uint8Array]>).map(
		([k, v]) => {
			const kb = typeof k === "string" ? enc.encode(k) : (k as Uint8Array);
			const vb = typeof v === "string" ? enc.encode(v) : (v as Uint8Array);
			return [kb, vb];
		},
	);
}

// The read sources below wait a task per record and end after this many, so
// a reader that does not stop fails its test instead of running on.
const SOURCE_RECORDS = 200;
const nextTask = () => new Promise((resolve) => setTimeout(resolve, 0));

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();
// Bun < 1.4.0 omits WritableStreamDefaultController.signal, so abort() cannot
// fire synchronously or interrupt a write() blocked inside the sink.
const hasWritableAbortSignal = (() => {
	let supported = false;
	new WritableStream({
		start(controller) {
			supported = controller.signal !== undefined;
		},
	});
	return supported;
})();

type Message = {
	id: number;
	text: string;
	tags?: string[];
};

async function runTests(): Promise<void> {
	const msg1: Message = {
		id: 1,
		text: "hello world",
		tags: ["a", "b"],
	};
	const msg2: Message = {
		id: 2,
		text: "another message",
		tags: ["x"],
	};
	const messages: Message[] = [msg1, msg2];

	const msg1Bytes = textEncoder.encode(JSON.stringify(msg1));
	const msg2Bytes = textEncoder.encode(JSON.stringify(msg2));

	const fakeSession = new FakeAppendSession();
	const chunkSize = 4;

	const session = new SerializingAppendSession<Message>(
		fakeSession as any,
		(m) => textEncoder.encode(JSON.stringify(m)),
		{ chunkSize, matchSeqNum: 10, dedupeSeq: 0 },
	);

	for (const m of messages) {
		await session.submit(m);
	}

	const submitted = fakeSession.submitted;

	const expectedChunksMsg1 = Math.ceil(msg1Bytes.byteLength / chunkSize);
	const expectedChunksMsg2 = Math.ceil(msg2Bytes.byteLength / chunkSize);
	const totalChunks = expectedChunksMsg1 + expectedChunksMsg2;

	// Total records should match expected chunk counts for both messages.
	expect(submitted.length).toBe(totalChunks);

	// matchSeqNum should start at 10 and increment per record.
	const matchSeqNums = submitted.map((s) => s.matchSeqNum);
	expect(matchSeqNums).toEqual(
		Array.from({ length: totalChunks }, (_v, i) => 10 + i),
	);

	// Every record should have a dedupe header (writer id + sequence)
	// where the writer id is constant for the session and the sequence
	// increments from 0.
	const dedupeMeta = submitted.map((s) =>
		extractDedupeSeq(s.record.headers as any),
	);
	expect(dedupeMeta.length).toBe(totalChunks);
	let writerId: string | undefined;
	for (let i = 0; i < dedupeMeta.length; i += 1) {
		const value = dedupeMeta[i];
		expect(value).toBeDefined();
		const [w, seq] = value!;
		if (writerId === undefined) {
			writerId = w;
		} else {
			expect(w).toBe(writerId);
		}
		expect(seq).toBe(i);
	}

	// First record of each message should carry frame headers describing
	// the total bytes and number of records in that frame.
	const records = submitted.map((s) => s.record);

	const msg1Records = records.slice(0, expectedChunksMsg1);
	const msg2Records = records.slice(expectedChunksMsg1);

	const headers0 = toByteHeaders(msg1Records[0]!.headers);
	const frameBytes0 = headerValueBytes(headers0, FRAME_BYTES_HEADER_BYTES)!;
	const frameRecords0 = headerValueBytes(headers0, FRAME_RECORDS_HEADER_BYTES)!;

	expect(Number(decodeU64(frameBytes0))).toBe(msg1Bytes.byteLength);
	expect(Number(decodeU64(frameRecords0))).toBe(expectedChunksMsg1);

	const headers3 = toByteHeaders(msg2Records[0]!.headers);
	const frameBytes3 = headerValueBytes(headers3, FRAME_BYTES_HEADER_BYTES)!;
	const frameRecords3 = headerValueBytes(headers3, FRAME_RECORDS_HEADER_BYTES)!;

	expect(Number(decodeU64(frameBytes3))).toBe(msg2Bytes.byteLength);
	expect(Number(decodeU64(frameRecords3))).toBe(expectedChunksMsg2);

	// All records should respect the S2 per-record size limit.
	for (const r of records) {
		const size = meteredBytes(r);
		expect(size).toBeLessThanOrEqual(MAX_RECORD_BYTES);
	}

	// Read-side 1: use DeserializingReadSession end-to-end.
	const readStream = new ReadableStream<any>({
		start(controller) {
			for (const rec of records) {
				controller.enqueue({
					headers: rec.headers ?? [],
					body: rec.body ?? undefined,
				});
			}
			controller.close();
		},
	});

	const deserializing = new DeserializingReadSession<Message>(
		readStream as any,
		(bytes) => JSON.parse(textDecoder.decode(bytes)) as Message,
	);

	const decodedViaSession: Message[] = [];
	const reader = deserializing.getReader();
	while (true) {
		const { done, value } = await reader.read();
		if (done) break;
		decodedViaSession.push(value as Message);
	}

	expect(decodedViaSession.length).toBe(messages.length);
	expect(decodedViaSession[0]).toEqual(msg1);
	expect(decodedViaSession[1]).toEqual(msg2);

	// Read-side 2: use low-level helpers with duplicates and an incomplete frame.
	const withDuplicatesAndTruncation = [
		...records,
		...records, // full duplicate stream
	];
	withDuplicatesAndTruncation.pop(); // drop last record -> incomplete frame

	const assembler2 = new FrameAssembler();
	const dedupe2 = new DedupeFilter();
	const decoded2: Message[] = [];

	for (const rec of withDuplicatesAndTruncation) {
		if (!dedupe2.shouldAccept(rec.headers as any)) {
			continue;
		}
		const frames = assembler2.push({
			headers: (rec.headers ?? []) as any,
			body: rec.body ?? undefined,
		});
		for (const frame of frames) {
			const parsed = JSON.parse(textDecoder.decode(frame.payload)) as Message;
			decoded2.push(parsed);
		}
	}

	expect(decoded2.length).toBe(messages.length);
	expect(decoded2[0]).toEqual(msg1);
	expect(decoded2[1]).toEqual(msg2);
}

describe("serialization patterns", () => {
	it("writes frames with dedupe and matchSeqNum and reconstructs on read", async () => {
		await runTests();
	});

	it("dedupes per writer id and sequence", () => {
		const mkRecord = (): AppendRecord => ({ body: new Uint8Array() });

		const writer1Batch1: AppendRecord[] = [mkRecord(), mkRecord()];
		injectDedupeHeaders(writer1Batch1, "writer-1", 0);

		// Duplicate of the first batch from the same writer.
		const writer1Batch1Dup = writer1Batch1;

		// New writer starting from seq 0 should be treated as a new stream.
		const writer2Batch: AppendRecord[] = [mkRecord(), mkRecord()];
		injectDedupeHeaders(writer2Batch, "writer-2", 0);

		const allRecords = [...writer1Batch1, ...writer1Batch1Dup, ...writer2Batch];

		const dedupe = new DedupeFilter();
		const accepted: AppendRecord[] = [];
		for (const rec of allRecords) {
			if (dedupe.shouldAccept(rec.headers as any)) {
				accepted.push(rec);
			}
		}

		// First writer batch (2 records) + new writer batch (2 records) should be kept.
		// Exact duplicate batch from the same writer should be dropped.
		expect(accepted.length).toBe(4);

		const acceptedMeta = accepted.map((rec) =>
			extractDedupeSeq(rec.headers as any),
		);
		expect(acceptedMeta).toEqual([
			["writer-1", 0],
			["writer-1", 1],
			["writer-2", 0],
			["writer-2", 1],
		]);
	});

	it("FrameAssembler throws on frames declaring more than maxFrameBytes", () => {
		const assembler = new FrameAssembler({ maxFrameBytes: 16 });

		expect(() =>
			assembler.push({
				headers: makeFrameHeaders(17, 1) as any,
				body: new Uint8Array(17),
			}),
		).toThrow(FrameSizeError);

		// The assembler stays usable for subsequent valid frames.
		const frames = assembler.push({
			headers: makeFrameHeaders(4, 1) as any,
			body: new Uint8Array([1, 2, 3, 4]),
		});
		expect(frames.length).toBe(1);
	});

	it("SerializingAppendSession rejects messages larger than maxFrameBytes", async () => {
		const fakeSession = new FakeAppendSession();
		const session = new SerializingAppendSession<string>(
			fakeSession as any,
			(m) => textEncoder.encode(m),
			{ maxFrameBytes: 8 },
		);

		await expect(session.submit("way too large")).rejects.toThrow(
			FrameSizeError,
		);
		expect(fakeSession.submitted.length).toBe(0);

		await expect(session.submit("ok")).resolves.toBeDefined();
	});

	it("errors the writable stream permanently on an oversized message", async () => {
		const session = new SerializingAppendSession<string>(
			new FakeAppendSession() as any,
			(m) => textEncoder.encode(m),
			{ maxFrameBytes: 8 },
		);
		const writer = session.getWriter();

		await expect(writer.write("way too large")).rejects.toThrow(FrameSizeError);
		// Unlike submit(), the stream interface stays errored for later writes.
		await expect(writer.write("ok")).rejects.toThrow(FrameSizeError);
	});

	// Detail bug_b426f8e1: write() put every record of a message in one batch,
	// which fails once the message is over the batch limit. One batch per
	// record would work, but is about 10x slower with small chunks.
	it("writes a message larger than one batch in as few batches as fit", async () => {
		const fakeSession = new FakeAppendSession();
		const session = new SerializingAppendSession<Uint8Array>(
			fakeSession as any,
			(m) => m,
			{ matchSeqNum: 5, chunkSize: 400 * 1024 },
		);
		const payload = new Uint8Array(MAX_RECORD_BYTES * 2 + 1).fill(7);

		await new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(payload);
				controller.close();
			},
		}).pipeTo(session);

		// Six records, of which two fit in a batch.
		expect(fakeSession.submitted.map((s) => s.matchSeqNum)).toEqual([
			5, 5, 7, 7, 9, 9,
		]);
		const assembler = new FrameAssembler();
		const frames = fakeSession.submitted.flatMap((s) =>
			assembler.push({
				headers: (s.record.headers ?? []) as any,
				body: s.record.body as Uint8Array,
			}),
		);
		expect(frames.length).toBe(1);
		// Not toEqual: on arrays this size it runs out of memory.
		expect(Buffer.compare(frames[0]!.payload, payload)).toBe(0);
	});

	// Detail bug_2d2b7682: cancel() went to the session, which its own reader
	// had locked, so it threw and left the session open.
	it("cancels the read session when a consumer stops early", async () => {
		let cancelled = false;
		let sent = 0;
		const source = new ReadableStream<any>({
			async pull(controller) {
				await nextTask();
				if ((sent += 1) > SOURCE_RECORDS) return controller.close();
				controller.enqueue({
					headers: makeFrameHeaders(1, 1),
					body: new Uint8Array([1]),
				});
			},
			cancel() {
				cancelled = true;
			},
		});
		const deserializing = new DeserializingReadSession<number>(
			source as any,
			(bytes) => bytes[0]!,
		);

		for await (const message of deserializing) {
			expect(message).toBe(1);
			break;
		}
		expect(cancelled).toBe(true);
	});

	// Detail bug_bbdd03c6: the session read records as fast as they
	// came, so a slow consumer of a long stream buffered all of it.
	it("reads no further than the consumer has asked for", async () => {
		let produced = 0;
		const source = new ReadableStream<any>(
			{
				async pull(controller) {
					await nextTask();
					if (produced >= SOURCE_RECORDS) return controller.close();
					produced += 1;
					controller.enqueue({
						headers: makeFrameHeaders(1, 1),
						body: new Uint8Array([1]),
					});
				},
			},
			{ highWaterMark: 0 },
		);
		const deserializing = new DeserializingReadSession<number>(
			source as any,
			(bytes) => bytes[0]!,
		);

		const reader = deserializing.getReader();
		await reader.read();
		// Any reading ahead would happen in these turns.
		for (let i = 0; i < 50; i += 1) {
			await nextTask();
		}
		expect(produced).toBeLessThanOrEqual(2);
		await reader.cancel();
	});

	it("lets a consumer leave its loop after the read session has failed", async () => {
		let source!: ReadableStreamDefaultController<any>;
		const session = new ReadableStream<any>({
			start(controller) {
				source = controller;
				controller.enqueue({
					headers: makeFrameHeaders(1, 1),
					body: new Uint8Array([1]),
				});
			},
		});
		const deserializing = new DeserializingReadSession<number>(
			session as any,
			(bytes) => bytes[0]!,
		);

		for await (const message of deserializing) {
			expect(message).toBe(1);
			source.error(new Error("aborted"));
			await nextTask();
			break;
		}
	});

	it("closes after the last message without another read", async () => {
		const session = new ReadableStream<any>({
			start(controller) {
				controller.enqueue({
					headers: makeFrameHeaders(1, 1),
					body: new Uint8Array([1]),
				});
				controller.close();
			},
		});
		const reader = new DeserializingReadSession<number>(
			session as any,
			(bytes) => bytes[0]!,
		).getReader();

		expect(await reader.read()).toEqual({ done: false, value: 1 });
		await reader.closed;
		await nextTask();
		expect(session.locked).toBe(false);
	});

	it("DeserializingReadSession errors on oversized frames instead of dropping them", async () => {
		const readStream = new ReadableStream<any>({
			start(controller) {
				controller.enqueue({
					headers: makeFrameHeaders(32, 1),
					body: new Uint8Array(32),
				});
				controller.close();
			},
		});

		const deserializing = new DeserializingReadSession<string>(
			readStream as any,
			(bytes) => textDecoder.decode(bytes),
			{ maxFrameBytes: 16 },
		);

		const reader = deserializing.getReader();
		await expect(reader.read()).rejects.toThrow(FrameSizeError);
	});

	// Detail bug_83d92f08: aborting SerializingAppendSession re-threw the
	// underlying session's ABORTED error from close() and discarded the abort
	// reason (breaking pipeTo({ signal }) and writer.abort(reason)).
	it("fulfills abort() and preserves the caller's abort reason across pipeTo", async () => {
		const makeAbortedError = (cause?: unknown) =>
			Object.assign(new Error("AppendSession aborted", { cause }), {
				name: "AbortedError",
				code: "ABORTED",
			});

		const abortReasons: unknown[] = [];
		let closed = false;
		let fatalError: Error | undefined;
		const underlying = {
			writable: new WritableStream<AppendInput>({
				write: async () => {},
				abort: async (reason) => {
					abortReasons.push(reason);
					fatalError = makeAbortedError(reason);
				},
			}),
			close: async () => {
				closed = true;
				if (fatalError) throw fatalError;
			},
			submit: async () => {
				throw new Error("not used");
			},
		};

		const session = new SerializingAppendSession<string>(
			underlying as any,
			(m) => textEncoder.encode(m),
		);
		const writer = session.getWriter();
		await writer.write("hello");

		const reason = new Error("user cancelled");
		await expect(writer.abort(reason)).resolves.toBeUndefined();
		expect(abortReasons).toEqual([reason]);
		expect(closed).toBe(true);

		// Also verify pipeTo({ signal }) rejects with the signal's reason, not
		// the underlying session's aborted error, when aborted before any write.
		const pipeReasons: unknown[] = [];
		let pipeFatal: Error | undefined;
		const pipeUnderlying = {
			writable: new WritableStream<AppendInput>({
				write: async () => {},
				abort: async (r) => {
					pipeReasons.push(r);
					pipeFatal = makeAbortedError(r);
				},
			}),
			close: async () => {
				if (pipeFatal) throw pipeFatal;
			},
			submit: async () => {
				throw new Error("not used");
			},
		};
		const pipeSession = new SerializingAppendSession<string>(
			pipeUnderlying as any,
			(m) => textEncoder.encode(m),
		);
		const ac = new AbortController();
		const signalReason = new Error("stop pipe");
		const source = new ReadableStream<string>({
			start() {},
		});
		const piping = source.pipeTo(pipeSession, { signal: ac.signal });
		ac.abort(signalReason);
		await expect(piping).rejects.toBe(signalReason);
		expect(pipeReasons).toEqual([signalReason]);
	});

	it("does not interrupt an in-flight close() when abort() arrives while draining", async () => {
		let releaseDrain!: () => void;
		const draining = new Promise<void>((resolve) => {
			releaseDrain = resolve;
		});
		let closeStarted!: () => void;
		const closeInFlight = new Promise<void>((resolve) => {
			closeStarted = resolve;
		});
		let underlyingAborted = false;
		let drainFinished = false;
		const underlying = {
			writable: new WritableStream<AppendInput>({
				// Mirror RetryAppendSession: react to controller.signal immediately.
				start(controller) {
					controller.signal?.addEventListener(
						"abort",
						() => {
							underlyingAborted = true;
							releaseDrain();
						},
						{ once: true },
					);
				},
				write: async () => {},
				close: async () => {
					closeStarted();
					await draining;
					if (underlyingAborted) {
						throw new Error("underlying session aborted mid-close");
					}
					drainFinished = true;
				},
				abort: async () => {
					underlyingAborted = true;
				},
			}),
			close: async () => {
				if (underlyingAborted) {
					throw new Error("underlying session aborted mid-close");
				}
			},
			submit: async () => {
				throw new Error("not used");
			},
		};

		const session = new SerializingAppendSession<string>(
			underlying as any,
			(m) => textEncoder.encode(m),
		);
		const writer = session.getWriter();
		await writer.write("accepted");

		const closing = writer.close();
		await closeInFlight;
		const aborting = writer.abort(new Error("late cancel"));
		releaseDrain();

		await expect(closing).resolves.toBeUndefined();
		await expect(aborting).resolves.toBeUndefined();
		expect(underlyingAborted).toBe(false);
		expect(drainFinished).toBe(true);
	});

	it.skipIf(!hasWritableAbortSignal)(
		"aborts the underlying session immediately when abort() interrupts a blocked write()",
		async () => {
			let writeStarted!: () => void;
			const writeBlocked = new Promise<void>((resolve) => {
				writeStarted = resolve;
			});
			let releaseWrite!: (err: Error) => void;
			const abortedReasons: unknown[] = [];
			let fatalError: Error | undefined;
			const underlying = {
				writable: new WritableStream<AppendInput>({
					start(controller) {
						controller.signal?.addEventListener(
							"abort",
							() => {
								const reason = controller.signal.reason;
								abortedReasons.push(reason);
								fatalError = Object.assign(
									new Error("AppendSession aborted", { cause: reason }),
									{ name: "AbortedError", code: "ABORTED" },
								);
								releaseWrite(fatalError);
							},
							{ once: true },
						);
					},
					write: async () => {
						writeStarted();
						await new Promise<void>((_resolve, reject) => {
							releaseWrite = reject;
						});
					},
				}),
				close: async () => {
					if (fatalError) throw fatalError;
				},
				submit: async () => {
					throw new Error("not used");
				},
			};

			const session = new SerializingAppendSession<string>(
				underlying as any,
				(m) => textEncoder.encode(m),
			);
			const writer = session.getWriter();
			const pendingWrite = writer.write("blocked");
			await writeBlocked;

			const reason = new Error("cancel blocked write");
			await expect(writer.abort(reason)).resolves.toBeUndefined();
			await expect(pendingWrite).rejects.toThrow("AppendSession aborted");
			expect(abortedReasons).toEqual([reason]);
		},
	);

	it("surfaces an independent underlying session failure or earlier cancellation from abort()", async () => {
		// Case 1: non-abort ServerError already errored the underlying session.
		const independentFailure = new Error("upstream append failed");
		let underlyingController!: WritableStreamDefaultController;
		const underlying = {
			writable: new WritableStream<AppendInput>({
				start(controller) {
					underlyingController = controller;
				},
				write: async () => {},
			}),
			close: async () => {
				throw independentFailure;
			},
			submit: async () => {
				throw new Error("not used");
			},
		};

		const session = new SerializingAppendSession<string>(
			underlying as any,
			(m) => textEncoder.encode(m),
		);
		const writer = session.getWriter();
		await writer.write("accepted");
		underlyingController.error(independentFailure);
		await expect(writer.abort(new Error("user cancelled"))).rejects.toBe(
			independentFailure,
		);

		// Case 2: an independent AbortSignal already aborted the underlying session
		// with an AbortedError carrying a different cause.
		const independentCancel = Object.assign(
			new Error("AppendSession aborted", {
				cause: new Error("session signal aborted"),
			}),
			{ name: "AbortedError", code: "ABORTED" },
		);
		let signalController!: WritableStreamDefaultController;
		const signalUnderlying = {
			writable: new WritableStream<AppendInput>({
				start(controller) {
					signalController = controller;
				},
				write: async () => {},
			}),
			close: async () => {
				throw independentCancel;
			},
			submit: async () => {
				throw new Error("not used");
			},
		};

		const signalSession = new SerializingAppendSession<string>(
			signalUnderlying as any,
			(m) => textEncoder.encode(m),
		);
		const signalWriter = signalSession.getWriter();
		await signalWriter.write("accepted");
		signalController.error(independentCancel);
		await expect(
			signalWriter.abort(new Error("different caller reason")),
		).rejects.toBe(independentCancel);

		// Case 3: a cause-less independent AbortedError (such as an older peer or
		// client-close abort) that already errored the underlying writable in the
		// same synchronous turn right before abort() must still surface.
		const causelessCancel = Object.assign(new Error("Client closed"), {
			name: "AbortedError",
			code: "ABORTED",
		});
		let causelessController!: WritableStreamDefaultController;
		const causelessUnderlying = {
			writable: new WritableStream<AppendInput>({
				start(controller) {
					causelessController = controller;
				},
				write: async () => {},
			}),
			close: async () => {
				throw causelessCancel;
			},
			submit: async () => {
				throw new Error("not used");
			},
		};
		const causelessSession = new SerializingAppendSession<string>(
			causelessUnderlying as any,
			(m) => textEncoder.encode(m),
		);
		const causelessWriter = causelessSession.getWriter();
		await causelessWriter.write("accepted");
		// No microtask yield between erroring the underlying session and abort().
		causelessController.error(causelessCancel);
		await expect(
			causelessWriter.abort(new Error("caller cancel")),
		).rejects.toBe(causelessCancel);

		// Case 4: underlying session reports status "failed" synchronously (as
		// RetryAppendSession does on lifecycle.close() while a write is settling)
		// even before writable.closed has settled.
		let failed = false;
		const stateCancel = Object.assign(new Error("Client closed"), {
			name: "AbortedError",
			code: "ABORTED",
		});
		const stateUnderlying = {
			writable: new WritableStream<AppendInput>({
				write: async () => {},
			}),
			state: () => ({ status: failed ? "failed" : "active" }),
			close: async () => {
				if (failed) throw stateCancel;
			},
			submit: async () => {
				throw new Error("not used");
			},
		};
		const stateSession = new SerializingAppendSession<string>(
			stateUnderlying as any,
			(m) => textEncoder.encode(m),
		);
		const stateWriter = stateSession.getWriter();
		const pendingWrite = stateWriter.write("inflight");
		failed = true;
		await expect(stateWriter.abort(new Error("caller cancel"))).rejects.toBe(
			stateCancel,
		);
		await pendingWrite.catch(() => {});
	});

	it("fulfills no-argument abort() when controller.signal supplies a default AbortError", async () => {
		let fatalError: Error | undefined;
		const underlying = {
			writable: new WritableStream<AppendInput>({
				// Mirror RetryAppendSession: capture controller.signal.reason, which
				// is a default AbortError DOMException when writer.abort() has no arg,
				// with sink.abort fallback on runtimes without controller.signal.
				start(controller) {
					controller.signal?.addEventListener(
						"abort",
						() => {
							if (!fatalError) {
								fatalError = Object.assign(
									new Error("AppendSession aborted", {
										cause: controller.signal.reason,
									}),
									{ name: "AbortedError", code: "ABORTED" },
								);
							}
						},
						{ once: true },
					);
				},
				write: async () => {},
				abort: async (reason) => {
					if (!fatalError) {
						fatalError = Object.assign(
							new Error("AppendSession aborted", { cause: reason }),
							{ name: "AbortedError", code: "ABORTED" },
						);
					}
				},
			}),
			close: async () => {
				if (fatalError) throw fatalError;
			},
			submit: async () => {
				throw new Error("not used");
			},
		};

		const session = new SerializingAppendSession<string>(
			underlying as any,
			(m) => textEncoder.encode(m),
		);
		const writer = session.getWriter();
		await writer.write("inflight");

		await expect(writer.abort()).resolves.toBeUndefined();
		expect(fatalError).toBeDefined();
	});

	it.skipIf(!hasWritableAbortSignal)(
		"aborts the underlying session synchronously so an immediate submit() is rejected",
		async () => {
			let aborted = false;
			const underlying = {
				writable: new WritableStream<AppendInput>({
					start(controller) {
						controller.signal?.addEventListener(
							"abort",
							() => {
								aborted = true;
							},
							{ once: true },
						);
					},
					write: async () => {},
					abort: async () => {
						aborted = true;
					},
				}),
				close: async () => {},
				submit: async () => {
					if (aborted) throw new Error("SessionAborted");
					return {
						ack: async () => ({
							start: { seqNum: 0, timestamp: new Date() },
							end: { seqNum: 1, timestamp: new Date() },
							tail: { seqNum: 1, timestamp: new Date() },
						}),
					};
				},
			};

			const session = new SerializingAppendSession<string>(
				underlying as any,
				(m) => textEncoder.encode(m),
			);
			const writer = session.getWriter();
			const stopped = writer.abort(new Error("stop now"));
			const late = session.submit("must not enqueue");
			await expect(late).rejects.toThrow("stop now");
			await expect(stopped).resolves.toBeUndefined();

			// Also verify immediate submit() rejects even when the underlying writable
			// was already externally locked before abort() ran.
			let externalSubmitted = false;
			const lockedUnderlying = {
				writable: new WritableStream<AppendInput>({ write: async () => {} }),
				close: async () => {},
				submit: async () => {
					externalSubmitted = true;
					return {
						ack: async () => ({
							start: { seqNum: 0, timestamp: new Date() },
							end: { seqNum: 1, timestamp: new Date() },
							tail: { seqNum: 1, timestamp: new Date() },
						}),
					};
				},
			};
			const externalLock = lockedUnderlying.writable.getWriter();
			const lockedSession = new SerializingAppendSession<string>(
				lockedUnderlying as any,
				(m) => textEncoder.encode(m),
			);
			const lockedWriter = lockedSession.getWriter();
			const lockedStopped = lockedWriter.abort(new Error("locked stop"));
			await expect(lockedSession.submit("too late")).rejects.toThrow(
				"locked stop",
			);
			await expect(lockedStopped).resolves.toBeUndefined();
			expect(externalSubmitted).toBe(false);
			externalLock.releaseLock();
		},
	);

	// Detail bug_4060b163: write() suspends between batches of a multi-batch
	// message, so a concurrent submit() could land mid-frame and cause the
	// reader to drop the torn message. Also ensure submit() snapshots mutable
	// payloads synchronously even when queued behind an in-flight write().
	it("does not interleave frames when mixing multi-batch write() and submit()", async () => {
		let markFirstBatchStarted!: () => void;
		const firstBatchStarted = new Promise<void>((resolve) => {
			markFirstBatchStarted = resolve;
		});
		let releaseFirstBatch!: () => void;
		let batchCount = 0;
		const fakeSession = new FakeAppendSession();
		const origSubmit = fakeSession.submit.bind(fakeSession);
		fakeSession.submit = async (input: AppendInput) => {
			batchCount += 1;
			if (batchCount === 1) {
				markFirstBatchStarted();
				await new Promise<void>((resolve) => {
					releaseFirstBatch = resolve;
				});
			}
			return await origSubmit(input);
		};

		const session = new SerializingAppendSession<Uint8Array>(
			fakeSession as any,
			(m) => m,
			{ matchSeqNum: 0, dedupeSeq: 0, chunkSize: 400 * 1024 },
		);

		const bigPayload = new Uint8Array(MAX_RECORD_BYTES * 2 + 1).fill(0x2a);
		const reusableBuffer = new Uint8Array([1, 2, 3, 4]);

		const writer = session.getWriter();
		const writePromise = writer.write(bigPayload);
		await firstBatchStarted;
		const submitPromise = session.submit(reusableBuffer);
		// Mutate the buffer immediately after submit() while it is queued.
		reusableBuffer.fill(0xff);

		releaseFirstBatch();
		await Promise.all([writePromise, submitPromise]);
		await writer.close();

		const readStream = new ReadableStream<any>({
			start(controller) {
				for (const { record } of fakeSession.submitted) {
					controller.enqueue({
						headers: record.headers ?? [],
						body: record.body ?? undefined,
					});
				}
				controller.close();
			},
		});
		const deserializing = new DeserializingReadSession<Uint8Array>(
			readStream as any,
			(bytes) => bytes,
		);
		const decoded: Uint8Array[] = [];
		for await (const msg of deserializing) {
			decoded.push(msg);
		}

		expect(decoded.length).toBe(2);
		expect(Buffer.compare(decoded[0]!, bigPayload)).toBe(0);
		expect(Array.from(decoded[1]!)).toEqual([1, 2, 3, 4]);
	});

	it("submits back-to-back submit() calls synchronously before underlying close() and copies Node Buffers", async () => {
		let closed = false;
		const fakeSession = new FakeAppendSession();
		const origSubmit = fakeSession.submit.bind(fakeSession);
		fakeSession.submit = async (input: AppendInput) => {
			if (closed) throw new Error("SessionClosedError");
			return await origSubmit(input);
		};
		fakeSession.close = async () => {
			closed = true;
		};

		const session = new SerializingAppendSession<Uint8Array>(
			fakeSession as any,
			(m) => m,
			{ matchSeqNum: 0, dedupeSeq: 0 },
		);

		// Two back-to-back unawaited submit() calls followed immediately by
		// underlying close() must both be submitted synchronously in order,
		// with Node Buffers copied unconditionally before returning.
		const buf1 = Buffer.from([10, 11]);
		const buf2 = Buffer.from([20, 21]);
		const s1 = session.submit(buf1);
		buf1.fill(0xff);
		const s2 = session.submit(buf2);
		buf2.fill(0xff);
		await fakeSession.close();
		await Promise.all([s1, s2]);

		const readStream = new ReadableStream<any>({
			start(controller) {
				for (const { record } of fakeSession.submitted) {
					controller.enqueue({
						headers: record.headers ?? [],
						body: record.body ?? undefined,
					});
				}
				controller.close();
			},
		});
		const decoded: number[][] = [];
		for await (const msg of new DeserializingReadSession<Uint8Array>(
			readStream as any,
			(bytes) => bytes,
		)) {
			decoded.push(Array.from(msg));
		}
		expect(decoded).toEqual([
			[10, 11],
			[20, 21],
		]);
	});

	it("preserves earlier queued writes when a later write fails serialization", async () => {
		let releaseFirst!: () => void;
		const firstGate = new Promise<void>((resolve) => {
			releaseFirst = resolve;
		});
		let calls = 0;
		const slowSession = new FakeAppendSession();
		const origSubmit = slowSession.submit.bind(slowSession);
		slowSession.submit = async (input: AppendInput) => {
			calls += 1;
			if (calls === 1) {
				await firstGate;
			}
			return await origSubmit(input);
		};

		const session = new SerializingAppendSession<string>(
			slowSession as any,
			(m) => textEncoder.encode(m),
		);
		const writer = session.getWriter();
		const w1 = writer.write("a");
		const w2 = writer.write("b");
		const w3 = writer.write("c");
		// Empty serialized payload fails in frameMessage; must not discard w1..w3.
		const wBad = writer.write("");
		releaseFirst();

		await expect(w1).resolves.toBeUndefined();
		await expect(w2).resolves.toBeUndefined();
		await expect(w3).resolves.toBeUndefined();
		await expect(wBad).rejects.toThrow();

		const readStream = new ReadableStream<any>({
			start(controller) {
				for (const { record } of slowSession.submitted) {
					controller.enqueue({
						headers: record.headers ?? [],
						body: record.body ?? undefined,
					});
				}
				controller.close();
			},
		});
		const decoded: string[] = [];
		for await (const msg of new DeserializingReadSession<string>(
			readStream as any,
			(bytes) => textDecoder.decode(bytes),
		)) {
			decoded.push(msg);
		}
		expect(decoded).toEqual(["a", "b", "c"]);
	});
});
