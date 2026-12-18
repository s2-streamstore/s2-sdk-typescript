import type {
	AppendAck,
	AppendInput,
	AppendRecord as AppendRecordType,
	ReadRecord,
	S2Stream,
} from "@s2-dev/streamstore";
import {
	AppendRecord,
	FencingTokenMismatchError,
	IndefiniteAppendError,
	MAX_APPEND_BYTES,
	ReadUnwrittenError,
	S2,
	SeqNumMismatchError,
	ServerError,
	SessionClosedError,
	ValidationError,
} from "@s2-dev/streamstore";
import { describe, expect, it, vi } from "vitest";
import { openTestProducer, testSessionState } from "../../test-helpers.js";
import { createResumableStreamContext } from "../index.js";
import {
	appendExactly,
	createPartAssembler,
	dataRecords,
	persistToS2,
} from "../protocol.js";

interface SubmitTicket {
	ack(): Promise<AppendAck>;
	bytes: number;
	numRecords: number;
}

function makeAck(startSeqNum: number, endSeqNum: number): AppendAck {
	return {
		start: { seqNum: startSeqNum, timestamp: 0 },
		end: { seqNum: endSeqNum, timestamp: 0 },
		tail: { seqNum: endSeqNum, timestamp: 0 },
	};
}

class RecordingAppendSession {
	readonly readable = new ReadableStream<AppendAck>();
	readonly writable = new WritableStream<AppendInput>();
	private readonly ackStream = new ReadableStream<AppendAck>();
	private seqNum = 0;
	private submitCount = 0;
	readonly records: AppendRecordType[] = [];
	closeCount = 0;

	constructor(private readonly failOnSubmit?: number) {}

	async submit(input: AppendInput): Promise<SubmitTicket> {
		this.submitCount += 1;
		if (this.submitCount === this.failOnSubmit) {
			throw new Error(`submit #${this.submitCount} failed`);
		}

		this.records.push(...input.records);
		const ack = makeAck(this.seqNum, this.seqNum + input.records.length);
		this.seqNum = ack.end.seqNum;

		return {
			ack: async () => ack,
			bytes: 0,
			numRecords: input.records.length,
		};
	}

	async close(): Promise<void> {
		this.closeCount += 1;
	}

	acks() {
		return this.ackStream as typeof this.ackStream & AsyncIterable<AppendAck>;
	}

	state = testSessionState;

	async [Symbol.asyncDispose](): Promise<void> {
		await this.close();
	}
}

class RecordingStreamHandle {
	readonly session: RecordingAppendSession;
	readonly directAppends: AppendInput[] = [];
	closeCount = 0;

	constructor(failOnSubmit?: number) {
		this.session = new RecordingAppendSession(failOnSubmit);
	}

	producer = openTestProducer;

	async appendSession() {
		return this.session as unknown as {
			submit(input: AppendInput): Promise<SubmitTicket>;
			close(): Promise<void>;
		};
	}

	async append(input: AppendInput): Promise<AppendAck> {
		this.directAppends.push(input);
		return makeAck(0, input.records.length);
	}

	async close(): Promise<void> {
		this.closeCount += 1;
	}
}

function makeFakeS2(handle: RecordingStreamHandle): S2 {
	return {
		basin() {
			return {
				stream() {
					return handle;
				},
			};
		},
	} as unknown as S2;
}

async function* fromValues(values: string[]): AsyncIterable<string> {
	for (const value of values) {
		yield value;
	}
}

async function* fromValuesThenThrow(
	values: string[],
	error: Error,
): AsyncIterable<string> {
	yield* fromValues(values);
	throw error;
}

function toText(value: string | Uint8Array): string {
	return typeof value === "string" ? value : new TextDecoder().decode(value);
}

function toBytes(value: string | Uint8Array): Uint8Array {
	return typeof value === "string" ? new TextEncoder().encode(value) : value;
}

/** A `read()` over records stored from `firstSeqNum` on. */
function readStored(stored: AppendRecordType[], firstSeqNum = 1) {
	return async (input: {
		start: { from: { seqNum: number } };
		stop: { limits: { count: number } };
	}) => {
		const from = input.start.from.seqNum;
		const start = from - firstSeqNum;
		return {
			records: stored
				.slice(start, start + input.stop.limits.count)
				.map((record, i) => ({
					seqNum: from + i,
					body: toBytes(record.body),
					headers: (record.headers ?? []).map(([name, value]) => [
						toBytes(name),
						toBytes(value),
					]),
					timestamp: 0,
				})),
		};
	};
}

function summarizeRecords(
	records: ReadonlyArray<AppendRecordType>,
): Array<{ body: string; headers: string[][] }> {
	return records.map((record) => ({
		body: toText(record.body),
		headers: (record.headers ?? []).map(([key, value]) => [
			toText(key),
			toText(value),
		]),
	}));
}

describe("persistToS2", () => {
	it("submits successful final fences through the producer", async () => {
		const handle = new RecordingStreamHandle();

		await persistToS2({
			s2: makeFakeS2(handle),
			basin: "test-basin",
			stream: "test-stream",
			source: fromValues(["alpha", "beta"]),
			fencingToken: "session-1",
			batchSize: 1,
			lingerDuration: 0,
			toRecord: (value) => AppendRecord.string({ body: value }),
			finalRecords: () => [AppendRecord.fence("end-token")],
		});

		expect(summarizeRecords(handle.session.records)).toEqual([
			{ body: "alpha", headers: [] },
			{ body: "beta", headers: [] },
			{ body: "end-token", headers: [["", "fence"]] },
		]);
		expect(handle.directAppends).toHaveLength(0);
		expect(handle.session.closeCount).toBe(1);
		expect(handle.closeCount).toBe(1);
	});

	it("submits failure records through the producer before rejecting", async () => {
		const handle = new RecordingStreamHandle();
		const sourceError = new Error("source failed");

		await expect(
			persistToS2({
				s2: makeFakeS2(handle),
				basin: "test-basin",
				stream: "test-stream",
				source: fromValuesThenThrow(["alpha"], sourceError),
				fencingToken: "session-1",
				batchSize: 1,
				lingerDuration: 0,
				toRecord: (value) => AppendRecord.string({ body: value }),
				finalRecords: (failed) =>
					failed
						? [
								AppendRecord.string({ body: "stream-error" }),
								AppendRecord.fence("error-token"),
							]
						: [AppendRecord.fence("end-token")],
			}),
		).rejects.toThrow("source failed");

		expect(summarizeRecords(handle.session.records)).toEqual([
			{ body: "alpha", headers: [] },
			{ body: "stream-error", headers: [] },
			{ body: "error-token", headers: [["", "fence"]] },
		]);
		expect(handle.directAppends).toHaveLength(0);
	});

	it("appends final records directly and throws when final producer submission fails", async () => {
		const handle = new RecordingStreamHandle(2);

		await expect(
			persistToS2({
				s2: makeFakeS2(handle),
				basin: "test-basin",
				stream: "test-stream",
				source: fromValues(["alpha"]),
				fencingToken: "session-1",
				batchSize: 1,
				lingerDuration: 0,
				toRecord: (value) => AppendRecord.string({ body: value }),
				finalRecords: () => [AppendRecord.fence("end-token")],
			}),
		).rejects.toThrow("submit #2 failed");

		expect(summarizeRecords(handle.session.records)).toEqual([
			{ body: "alpha", headers: [] },
		]);
		expect(handle.directAppends).toHaveLength(1);
		expect(handle.directAppends[0]?.fencingToken).toBe("session-1");
		expect(summarizeRecords(handle.directAppends[0]!.records)).toEqual([
			{ body: "end-token", headers: [["", "fence"]] },
		]);
	});

	it("passes producer submit failures to finalRecords", async () => {
		const handle = new RecordingStreamHandle();
		let finalRecordsError: unknown;

		await expect(
			persistToS2({
				s2: makeFakeS2(handle),
				basin: "test-basin",
				stream: "test-stream",
				source: fromValues(["x".repeat(1024 * 1024 + 1)]),
				fencingToken: "session-1",
				batchSize: 1,
				lingerDuration: 0,
				toRecord: (value) => AppendRecord.string({ body: value }),
				finalRecords: (sourceError) => {
					finalRecordsError = sourceError;
					return [AppendRecord.fence("end-token")];
				},
			}),
		).rejects.toThrow();

		expect(finalRecordsError).toBeInstanceOf(Error);
	});

	it.each([
		["the SDK's retry", (error: Error) => new IndefiniteAppendError(error)],
		// Bun's fetch can re-send a request without the SDK seeing it.
		["a re-send the SDK never saw", (error: Error) => error],
	])(
		"recovers from appends that landed before %s failed, mid-stream and on the terminal fence, without dropping, duplicating or stalling records",
		async (_, wrap) => {
			const committed: AppendRecordType[] = [];
			const appendedSeqs: number[] = [];
			const abortSource = vi.fn();
			let nextSeq = 1;
			let droppedMidBatch = false;
			let droppedFinalBatch = false;
			let releaseGammaAck!: () => void;
			const gammaCommitted = new Promise<void>((resolve) => {
				releaseGammaAck = resolve;
			});
			let rejectBetaAck: ((err: unknown) => void) | undefined;

			const handle = {
				producer: openTestProducer,
				async appendSession() {
					return {
						readable: new ReadableStream<AppendAck>(),
						writable: new WritableStream<AppendInput>(),
						acks: () => new ReadableStream<AppendAck>(),
						state: testSessionState,
						async submit(input: AppendInput) {
							if (
								input.matchSeqNum !== undefined &&
								input.matchSeqNum !== nextSeq
							) {
								throw new SeqNumMismatchError({
									message: "already committed",
									assignableSeqNum: nextSeq,
								});
							}
							const firstBody = toText(input.records[0]!.body);

							// Simulate a pipelined session where "beta" commits on S2 before
							// a connection drop rejects its ack with SeqNumMismatchError while
							// "gamma" is already queued behind it and the source is idle.
							if (!droppedMidBatch && firstBody === "beta") {
								droppedMidBatch = true;
								committed.push(...input.records);
								nextSeq += input.records.length;
								const ackPromise = new Promise<AppendAck>((_, reject) => {
									rejectBetaAck = reject;
								});
								return {
									ack: () => ackPromise,
									bytes: 0,
									numRecords: input.records.length,
								};
							}
							if (droppedMidBatch && rejectBetaAck && firstBody === "gamma") {
								const fail = rejectBetaAck;
								rejectBetaAck = undefined;
								// The retry of "beta" sees its own commit, which fails the session.
								const err = wrap(
									new SeqNumMismatchError({
										message: "retry saw already-committed batch",
										assignableSeqNum: nextSeq,
									}),
								);
								queueMicrotask(() => fail(err));
								return {
									ack: () => Promise.reject(new SessionClosedError(err)),
									bytes: 0,
									numRecords: input.records.length,
								};
							}

							const start = nextSeq;
							committed.push(...input.records);
							nextSeq += input.records.length;
							if (firstBody === "gamma") releaseGammaAck();

							if (!droppedFinalBatch && firstBody === "end-token") {
								droppedFinalBatch = true;
								// The fence landed and set its token, so the retry fails the
								// token check before the seq num check.
								const err = wrap(
									new FencingTokenMismatchError({
										message: "retry saw already-committed terminal fence",
										currentFencingToken: "end-token",
									}),
								);
								return {
									ack: () => Promise.reject(err),
									bytes: 0,
									numRecords: input.records.length,
								};
							}

							const ack = makeAck(start, nextSeq);
							return {
								ack: async () => ack,
								bytes: 0,
								numRecords: input.records.length,
							};
						},
						async close() {},
						async [Symbol.asyncDispose]() {},
					};
				},
				read: readStored(committed),
				async append() {
					throw new Error("direct fallback append should not be needed");
				},
				async close() {},
			};

			async function* sourceWithIdleWait() {
				yield "alpha";
				yield "beta";
				yield "gamma";
				// Pause like a model waiting on a client tool result: "gamma" must
				// flush via background recovery before the source yields again.
				await gammaCommitted;
				yield "delta";
			}

			await persistToS2({
				s2: makeFakeS2(handle as unknown as RecordingStreamHandle),
				basin: "test-basin",
				stream: "test-stream",
				source: sourceWithIdleWait(),
				fencingToken: "session-1",
				batchSize: 1,
				lingerDuration: 0,
				matchSeqNumStart: 1,
				toRecord: (value) => AppendRecord.string({ body: value }),
				finalRecords: () => [AppendRecord.fence("end-token")],
				abortSource,
				onAppended: (seqNum) => appendedSeqs.push(seqNum),
			});

			expect(abortSource).not.toHaveBeenCalled();
			expect(summarizeRecords(committed)).toEqual([
				{ body: "alpha", headers: [] },
				{ body: "beta", headers: [] },
				{ body: "gamma", headers: [] },
				{ body: "delta", headers: [] },
				{ body: "end-token", headers: [["", "fence"]] },
			]);
			expect(appendedSeqs).toEqual([1, 2, 3, 4]);
		},
		3_000,
	);

	it("does not count a definite SeqNumMismatchError as its own landed records", async () => {
		// Another writer's trim took seq 1 without changing the fencing token.
		const handle = new RecordingStreamHandle();
		let nextSeq = 2;
		handle.session.submit = async (input: AppendInput) => {
			if (input.matchSeqNum !== nextSeq) {
				throw new SeqNumMismatchError({
					message: "foreign trim",
					assignableSeqNum: nextSeq,
				});
			}
			handle.session.records.push(...input.records);
			const ack = makeAck(nextSeq, nextSeq + input.records.length);
			nextSeq = ack.end.seqNum;
			return { ack: async () => ack, bytes: 0, numRecords: 1 };
		};
		const appendedSeqs: number[] = [];

		await expect(
			persistToS2({
				s2: makeFakeS2(handle),
				basin: "test-basin",
				stream: "test-stream",
				source: fromValues(["alpha", "beta", "gamma"]),
				fencingToken: "session-1",
				batchSize: 1,
				lingerDuration: 0,
				matchSeqNumStart: 1,
				toRecord: (value) => AppendRecord.string({ body: value }),
				finalRecords: () => [AppendRecord.fence("end-token")],
				onAppended: (seqNum) => appendedSeqs.push(seqNum),
			}),
		).rejects.toThrow();

		expect(appendedSeqs).toEqual([]);
		expect(handle.session.records).toEqual([]);
	});

	it("fails instead of crediting records when another writer appended while an append's outcome was unknown", async () => {
		// "alpha" lands but its reply is lost, then another writer's trim lands.
		const stored: AppendRecordType[] = [];
		let failAlpha: ((err: unknown) => void) | undefined;
		const handle = {
			producer: openTestProducer,
			async appendSession() {
				return {
					readable: new ReadableStream<AppendAck>(),
					writable: new WritableStream<AppendInput>(),
					acks: () => new ReadableStream<AppendAck>(),
					state: testSessionState,
					async submit(input: AppendInput) {
						const body = toText(input.records[0]!.body);
						if (body === "alpha") {
							stored.push(
								...input.records,
								AppendRecord.string({ body: "rogue-writer" }),
							);
							return {
								ack: () =>
									new Promise<AppendAck>((_, reject) => {
										failAlpha = reject;
									}),
								bytes: 0,
								numRecords: 1,
							};
						}
						// The retry of "alpha" fails once "beta" is queued behind it.
						const err = new IndefiniteAppendError(
							new SeqNumMismatchError({
								message: "retry",
								assignableSeqNum: 1 + stored.length,
							}),
						);
						failAlpha?.(err);
						return {
							ack: () => Promise.reject(new SessionClosedError(err)),
							bytes: 0,
							numRecords: 1,
						};
					},
					async close() {},
					async [Symbol.asyncDispose]() {},
				};
			},
			read: readStored(stored),
			async append() {
				return makeAck(0, 1);
			},
			async close() {},
		};
		const appendedSeqs: number[] = [];

		await expect(
			persistToS2({
				s2: makeFakeS2(handle as unknown as RecordingStreamHandle),
				basin: "test-basin",
				stream: "test-stream",
				source: fromValues(["alpha", "beta", "gamma"]),
				fencingToken: "session-1",
				batchSize: 1,
				lingerDuration: 0,
				matchSeqNumStart: 1,
				toRecord: (value) => AppendRecord.string({ body: value }),
				finalRecords: () => [AppendRecord.fence("end-token")],
				onAppended: (seqNum) => appendedSeqs.push(seqNum),
			}),
		).rejects.toThrow(/Another writer appended/);
		expect(appendedSeqs).not.toContain(2);
	});

	it("does not credit records before its own terminal fence that another writer displaced", async () => {
		// "beta" never lands; another writer's trim takes its place, so the
		// terminal fence lands at the expected position anyway.
		const stored: AppendRecordType[] = [];
		let failBeta: ((err: unknown) => void) | undefined;
		const handle = {
			producer: openTestProducer,
			async appendSession() {
				return {
					readable: new ReadableStream<AppendAck>(),
					writable: new WritableStream<AppendInput>(),
					acks: () => new ReadableStream<AppendAck>(),
					state: testSessionState,
					async submit(input: AppendInput) {
						const body = toText(input.records[0]!.body);
						const start = 1 + stored.length;
						if (body === "beta") {
							stored.push(AppendRecord.trim(0));
							return {
								ack: () =>
									new Promise<AppendAck>((_, reject) => {
										failBeta = reject;
									}),
								bytes: 0,
								numRecords: 1,
							};
						}
						stored.push(...input.records);
						if (body === "end-token") {
							const err = new IndefiniteAppendError(
								new FencingTokenMismatchError({
									message: "retry",
									currentFencingToken: "end-token",
								}),
							);
							failBeta?.(err);
							return {
								ack: () => Promise.reject(new SessionClosedError(err)),
								bytes: 0,
								numRecords: 1,
							};
						}
						const ack = makeAck(start, start + input.records.length);
						return { ack: async () => ack, bytes: 0, numRecords: 1 };
					},
					async close() {},
					async [Symbol.asyncDispose]() {},
				};
			},
			read: readStored(stored),
			async append() {
				return makeAck(0, 1);
			},
			async close() {},
		};

		await expect(
			persistToS2({
				s2: makeFakeS2(handle as unknown as RecordingStreamHandle),
				basin: "test-basin",
				stream: "test-stream",
				source: fromValues(["alpha", "beta"]),
				fencingToken: "session-1",
				batchSize: 1,
				lingerDuration: 0,
				matchSeqNumStart: 1,
				toRecord: (value) => AppendRecord.string({ body: value }),
				finalRecords: () => [AppendRecord.fence("end-token")],
			}),
		).rejects.toThrow(/Another writer appended/);
	});

	it("does not count another writer's fence as its own terminal fence", async () => {
		const handle = new RecordingStreamHandle();
		handle.session.submit = async () => {
			throw new IndefiniteAppendError(
				new FencingTokenMismatchError({
					message: "stopped",
					currentFencingToken: "stop-1-abcd",
				}),
			);
		};

		await expect(
			persistToS2({
				s2: makeFakeS2(handle),
				basin: "test-basin",
				stream: "test-stream",
				source: fromValues(["alpha"]),
				fencingToken: "session-1",
				batchSize: 1,
				lingerDuration: 0,
				matchSeqNumStart: 1,
				toRecord: (value) => AppendRecord.string({ body: value }),
				finalRecords: () => [AppendRecord.fence("end-token")],
			}),
		).rejects.toThrow();
	});
});

describe("appendExactly", () => {
	const records = [
		AppendRecord.string({ body: "alpha" }),
		AppendRecord.string({ body: "beta" }),
	];
	const lostReply = (stored: AppendRecordType[], error: unknown) =>
		({
			async append() {
				throw error;
			},
			read: readStored(stored, 5),
		}) as unknown as S2Stream;
	const options = { fencingToken: "run-1", matchSeqNum: 5 };

	it("returns the next sequence number", async () => {
		const stream = {
			async append() {
				return makeAck(5, 7);
			},
		} as unknown as S2Stream;
		expect(await appendExactly(stream, records, options)).toBe(7);
	});

	it("succeeds when a lost reply's records are stored exactly", async () => {
		const error = new IndefiniteAppendError(
			new SeqNumMismatchError({ message: "retry", assignableSeqNum: 7 }),
		);
		expect(
			await appendExactly(lostReply([...records], error), records, options),
		).toBe(7);
	});

	it("succeeds when a lost reply's own fence set the current token", async () => {
		const withFence = [...records, AppendRecord.fence("end-x")];
		const error = new IndefiniteAppendError(
			new FencingTokenMismatchError({
				message: "retry",
				currentFencingToken: "end-x",
			}),
		);
		expect(
			await appendExactly(lostReply([...withFence], error), withFence, options),
		).toBe(8);
	});

	it("fails when other records sit where the lost reply's would be", async () => {
		const error = new IndefiniteAppendError(
			new SeqNumMismatchError({ message: "retry", assignableSeqNum: 7 }),
		);
		const stored = [records[0]!, AppendRecord.trim(0)];
		await expect(
			appendExactly(lostReply(stored, error), records, options),
		).rejects.toBe(error);
	});

	it("succeeds when a re-send it never saw stored the records", async () => {
		// Bun's fetch re-sends a POST whose keep-alive connection reset, so the
		// SDK sees only the re-send's conflict, with no indefinite wrapper.
		const error = new SeqNumMismatchError({
			message: "retry",
			assignableSeqNum: 7,
		});
		expect(
			await appendExactly(lostReply([...records], error), records, options),
		).toBe(7);
	});

	it("fails without reading on a mismatch its records cannot explain", async () => {
		const error = new SeqNumMismatchError({
			message: "moved",
			assignableSeqNum: 6,
		});
		const stream = {
			async append() {
				throw error;
			},
			async read() {
				throw new Error("should not read");
			},
		} as unknown as S2Stream;
		await expect(appendExactly(stream, records, options)).rejects.toBe(error);
	});
});

describe("multipart chunking and reassembly", () => {
	it("leaves room for a small record beside the last record, when asked", () => {
		const extra = AppendRecord.string({
			body: "",
			headers: [["s2-final", ""]],
		});
		// Payloads whose last record would otherwise fill a whole append: the
		// largest plain record, and three full parts.
		for (const size of [
			AppendRecord.maxBodyBytes(),
			3 * AppendRecord.maxBodyBytes([["part", "first"]]),
		]) {
			const records = dataRecords("a".repeat(size), extra.meteredBytes);
			const last = records.at(-1)!;
			expect(last.meteredBytes + extra.meteredBytes).toBeLessThanOrEqual(
				MAX_APPEND_BYTES,
			);
		}
	});

	it("splits 10 MiB ASCII and multi-byte UTF-8 payloads within S2 limits and drops interrupted fragments", () => {
		const tenMiB = "A".repeat(10 * 1024 * 1024);
		const asciiParts = dataRecords(tenMiB);
		expect(asciiParts.length).toBe(11);
		for (const record of asciiParts) {
			expect(record.body).toBeInstanceOf(Uint8Array);
			expect(record.meteredBytes).toBeLessThanOrEqual(MAX_APPEND_BYTES);
		}

		// Payloads >32 KiB with heavy JSON escaping must emit bytes so a full
		// FetchTransport batch uses protobuf instead of exceeding the 2 MiB JSON limit.
		for (const size of [40 * 1024, 512 * 1024]) {
			const escaped = "\u001b".repeat(size);
			const escapedRecords = dataRecords(escaped);
			expect(escapedRecords).toHaveLength(1);
			expect(escapedRecords[0]!.body).toBeInstanceOf(Uint8Array);
			expect(toText(escapedRecords[0]!.body)).toBe(escaped);
		}

		// 4-byte emoji straddling the 1 MiB record boundary must never split a surrogate pair.
		const emojiPayload = `x${"🚀".repeat(300_000)}`;
		const emojiParts = dataRecords(emojiPayload);
		expect(emojiParts.length).toBeGreaterThan(1);
		for (const record of emojiParts) {
			expect(record.meteredBytes).toBeLessThanOrEqual(MAX_APPEND_BYTES);
			const text = toText(record.body);
			// No unpaired surrogate at chunk edges.
			const first = text.charCodeAt(0);
			const last = text.charCodeAt(text.length - 1);
			expect(first >= 0xdc00 && first <= 0xdfff).toBe(false);
			expect(last >= 0xd800 && last <= 0xdbff).toBe(false);
		}

		const assembler = createPartAssembler();
		const pushRecord = (record: AppendRecordType) =>
			assembler.push({
				body: toText(record.body),
				headers: (record.headers ?? []).map(([k, v]) => [toText(k), toText(v)]),
			});

		// Round-trip 10 MiB ASCII payload.
		const asciiOut = asciiParts.map(pushRecord).filter((v) => v !== undefined);
		expect(asciiOut).toEqual([tenMiB]);

		// Interrupted multipart chunk followed by an unchunked record (e.g. stop/abort)
		// must discard the stale fragment and not corrupt a later orphaned "last".
		expect(pushRecord(emojiParts[0]!)).toBeUndefined();
		expect(pushRecord(AppendRecord.string({ body: "abort" }))).toBe("abort");
		expect(pushRecord(emojiParts.at(-1)!)).toBeUndefined();

		// Fence reset also clears incomplete fragments before the next payload.
		expect(pushRecord(emojiParts[0]!)).toBeUndefined();
		assembler.reset();
		const emojiOut = emojiParts.map(pushRecord).filter((v) => v !== undefined);
		expect(emojiOut).toEqual([emojiPayload]);
	});
});

describe("Vercel resumable-stream drop-in context", () => {
	it("persists >1 MiB chunks lazily via createNewResumableStream without opening a reader when discarded, and supports hasExistingStream/resumeExistingStream/skipCharacters", async () => {
		const stored: ReadRecord<"string">[] = [];
		const readSessionSpy = vi.fn();

		const toReadRecord = (
			seqNum: number,
			record: AppendRecordType,
		): ReadRecord<"string"> => ({
			seqNum,
			body: toText(record.body),
			headers: (record.headers ?? []).map(([k, v]) => [toText(k), toText(v)]),
			timestamp: Date.now(),
		});

		let releaseSource!: () => void;
		const gate = new Promise<void>((resolve) => {
			releaseSource = resolve;
		});

		const fakeHandle = {
			async read(input?: {
				start?: { from?: { tailOffset?: number } };
				stop?: { limits?: { count?: number } };
			}) {
				if (stored.length === 0) {
					throw new ReadUnwrittenError({ tail: { seqNum: 0, timestamp: 0 } });
				}
				const tailOffset = input?.start?.from?.tailOffset ?? stored.length;
				const start = Math.max(0, stored.length - tailOffset);
				const count = input?.stop?.limits?.count ?? stored.length;
				return { records: stored.slice(start, start + count) };
			},
			async append(input: AppendInput): Promise<AppendAck> {
				const start = stored.length;
				for (const record of input.records) {
					stored.push(toReadRecord(stored.length, record));
				}
				return makeAck(start, stored.length);
			},
			producer: openTestProducer,
			async appendSession() {
				return {
					readable: new ReadableStream<AppendAck>(),
					writable: new WritableStream<AppendInput>(),
					acks: () => new ReadableStream<AppendAck>(),
					state: testSessionState,
					async submit(input: AppendInput) {
						const start = stored.length;
						for (const record of input.records) {
							stored.push(toReadRecord(stored.length, record));
						}
						const ack = makeAck(start, stored.length);
						return {
							ack: async () => ack,
							bytes: 0,
							numRecords: input.records.length,
						};
					},
					async close() {},
					async [Symbol.asyncDispose]() {},
				};
			},
			async readSession(input?: { start?: { from?: { seqNum?: number } } }) {
				readSessionSpy();
				const from = input?.start?.from?.seqNum ?? 0;
				const snapshot = stored.filter((r) => r.seqNum >= from);
				return new ReadableStream<ReadRecord<"string">>({
					start(controller) {
						for (const record of snapshot) controller.enqueue(record);
						controller.close();
					},
				});
			},
			async close() {},
		};

		const fakeS2 = {
			basin: () => ({ stream: () => fakeHandle }),
			close: vi.fn(async () => {}),
		} as unknown as S2;

		let bg!: Promise<unknown>;
		const ctx = createResumableStreamContext({
			s2: fakeS2,
			basin: "test-basin",
			batchSize: 1,
			lingerDuration: 0,
			waitUntil: (p) => {
				bg = p;
			},
		});

		expect(await ctx.hasExistingStream("s1")).toBeNull();
		expect(await ctx.resumeExistingStream("s1")).toBeNull();

		const largeChunk = `PREFIX:${"Z".repeat(1_200_000)}:END`;
		// Simulate AI SDK consumeSseStream: discard returned ReadableStream.
		const created = await ctx.createNewResumableStream("s1", () => {
			return new ReadableStream<string>({
				async start(controller) {
					controller.enqueue(largeChunk);
					await gate;
					controller.enqueue("!TAIL");
					controller.close();
				},
			});
		});
		expect(created).not.toBeNull();
		// Wait for the first >1 MiB chunk to be persisted (split into 2 part records + opening fence).
		await vi.waitFor(() => expect(stored.length).toBeGreaterThanOrEqual(3));
		// Discarded return value must never open an S2 readSession.
		expect(readSessionSpy).not.toHaveBeenCalled();
		expect(await ctx.hasExistingStream("s1")).toBe(true);

		// Resume mid-stream with skipCharacters=7 (skips "PREFIX:").
		const resumed = await ctx.resumeExistingStream("s1", 7);
		expect(resumed).not.toBeNull();
		const reader = resumed!.getReader();
		const parts: string[] = [];
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			parts.push(value);
		}
		expect(parts.join("")).toBe(`${"Z".repeat(1_200_000)}:END`);

		// Finish persistence -> hasExistingStream is "DONE", resumeExistingStream is null.
		releaseSource();
		await bg;
		expect(await ctx.hasExistingStream("s1")).toBe("DONE");
		expect(await ctx.resumeExistingStream("s1")).toBeNull();

		// External S2 client is not closed by ctx.close().
		await ctx.close();
		expect(fakeS2.close).not.toHaveBeenCalled();
	});

	it("writes a terminal error fence when makeStream throws so later resumes do not hang", async () => {
		for (const method of [
			"resumableStream",
			"createNewResumableStream",
		] as const) {
			const stored: ReadRecord<"string">[] = [];
			const toReadRecord = (
				seqNum: number,
				record: AppendRecordType,
			): ReadRecord<"string"> => ({
				seqNum,
				body: toText(record.body),
				headers: (record.headers ?? []).map(([k, v]) => [toText(k), toText(v)]),
				timestamp: Date.now(),
			});
			const fakeHandle = {
				async read(input?: {
					start?: { from?: { tailOffset?: number } };
					stop?: { limits?: { count?: number } };
				}) {
					if (stored.length === 0) {
						throw new ReadUnwrittenError({ tail: { seqNum: 0, timestamp: 0 } });
					}
					const tailOffset = input?.start?.from?.tailOffset ?? stored.length;
					const start = Math.max(0, stored.length - tailOffset);
					const count = input?.stop?.limits?.count ?? stored.length;
					return { records: stored.slice(start, start + count) };
				},
				async append(input: AppendInput): Promise<AppendAck> {
					const start = stored.length;
					for (const record of input.records) {
						stored.push(toReadRecord(stored.length, record));
					}
					return makeAck(start, stored.length);
				},
				async readSession() {
					return new ReadableStream<ReadRecord<"string">>({
						start(controller) {
							for (const record of stored) controller.enqueue(record);
						},
					});
				},
				async close() {},
			};
			const fakeS2 = {
				basin: () => ({ stream: () => fakeHandle }),
				close: vi.fn(async () => {}),
			} as unknown as S2;

			const ctx = createResumableStreamContext({
				waitUntil: null,
				s2: fakeS2,
				basin: "test-basin",
			});

			await expect(
				ctx[method]("broken", () => {
					throw new Error("factory exploded");
				}),
			).rejects.toThrow("factory exploded");

			expect(await ctx.hasExistingStream("broken")).toBe("DONE");
			expect(await ctx.resumeExistingStream("broken")).toBeNull();

			// resumeStream must fail with an error on an error- fence instead of hanging (SPEC R5).
			const resumed = await ctx.resumeStream("broken");
			expect(resumed).not.toBeNull();
			const reader = resumed!.getReader();
			await expect(reader.read()).rejects.toThrow("Stream ended with an error");
		}
	}, 3_000);

	it("logs background persistence failures via console.error by default and writes fallback terminal fence", async () => {
		const stored: ReadRecord<"string">[] = [];
		const toReadRecord = (
			seqNum: number,
			record: AppendRecordType,
		): ReadRecord<"string"> => ({
			seqNum,
			body: toText(record.body),
			headers: (record.headers ?? []).map(([k, v]) => [toText(k), toText(v)]),
			timestamp: Date.now(),
		});
		const fakeHandle = {
			async read(input?: {
				start?: { from?: { tailOffset?: number } };
				stop?: { limits?: { count?: number } };
			}) {
				if (stored.length === 0) {
					throw new ReadUnwrittenError({ tail: { seqNum: 0, timestamp: 0 } });
				}
				const tailOffset = input?.start?.from?.tailOffset ?? stored.length;
				const start = Math.max(0, stored.length - tailOffset);
				const count = input?.stop?.limits?.count ?? stored.length;
				return { records: stored.slice(start, start + count) };
			},
			async append(input: AppendInput): Promise<AppendAck> {
				const start = stored.length;
				for (const record of input.records) {
					stored.push(toReadRecord(stored.length, record));
				}
				return makeAck(start, stored.length);
			},
			async producer() {
				throw new Error("append session unavailable");
			},
			async close() {},
		};
		const fakeS2 = {
			basin: () => ({ stream: () => fakeHandle }),
			close: async () => {},
		} as unknown as S2;

		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		let bg!: Promise<unknown>;
		try {
			const ctx = createResumableStreamContext({
				s2: fakeS2,
				basin: "test-basin",
				waitUntil: (p) => {
					bg = p;
				},
			});
			await ctx.createNewResumableStream(
				"fail-persist",
				() =>
					new ReadableStream<string>({
						start(controller) {
							controller.enqueue("hello");
							controller.close();
						},
					}),
			);
			await bg;

			expect(errorSpy).toHaveBeenCalledOnce();
			expect(await ctx.hasExistingStream("fail-persist")).toBe("DONE");
		} finally {
			errorSpy.mockRestore();
		}
	}, 3_000);

	it("propagates source errors to the returned stream instead of closing as complete", async () => {
		for (const method of [
			"resumableStream",
			"createNewResumableStream",
		] as const) {
			const stored: ReadRecord<"string">[] = [];
			const push = (records: ReadonlyArray<AppendRecordType>) => {
				const start = stored.length;
				for (const record of records) {
					stored.push({
						seqNum: stored.length,
						body: toText(record.body),
						headers: (record.headers ?? []).map(([k, v]) => [
							toText(k),
							toText(v),
						]),
						timestamp: Date.now(),
					});
				}
				return makeAck(start, stored.length);
			};
			const fakeHandle = {
				async read() {
					if (stored.length === 0) {
						throw new ReadUnwrittenError({ tail: { seqNum: 0, timestamp: 0 } });
					}
					return { records: stored.slice(-1) };
				},
				async append(input: AppendInput) {
					return push(input.records);
				},
				producer: openTestProducer,
				async appendSession() {
					return {
						readable: new ReadableStream<AppendAck>(),
						writable: new WritableStream<AppendInput>(),
						acks: () => new ReadableStream<AppendAck>(),
						state: testSessionState,
						async submit(input: AppendInput) {
							const ack = push(input.records);
							return {
								ack: async () => ack,
								bytes: 0,
								numRecords: input.records.length,
							};
						},
						async close() {},
						async [Symbol.asyncDispose]() {},
					};
				},
				async readSession(input?: { start?: { from?: { seqNum?: number } } }) {
					const from = input?.start?.from?.seqNum ?? 0;
					return new ReadableStream<ReadRecord<"string">>({
						start(controller) {
							for (const record of stored.filter((r) => r.seqNum >= from)) {
								controller.enqueue(record);
							}
							controller.close();
						},
					});
				},
				async close() {},
			};
			const fakeS2 = {
				basin: () => ({ stream: () => fakeHandle }),
				close: () => {},
			} as unknown as S2;
			const boom = new Error("source exploded");
			let bg!: Promise<unknown>;
			const ctx = createResumableStreamContext({
				s2: fakeS2,
				basin: "test-basin",
				batchSize: 1,
				lingerDuration: 0,
				onPersistError: () => {},
				waitUntil: (p) => {
					bg = p;
				},
			});

			let sent = false;
			const stream = await ctx[method](
				"err-stream",
				() =>
					new ReadableStream<string>({
						pull(controller) {
							if (!sent) {
								sent = true;
								controller.enqueue("partial");
								return;
							}
							controller.error(boom);
						},
					}),
			);
			await bg;
			const reader = stream!.getReader();
			expect(await reader.read()).toEqual({ done: false, value: "partial" });
			await expect(reader.read()).rejects.toBe(boom);
		}
	}, 3_000);

	it("propagates non-conflict/non-missing S2 errors instead of returning null, except from createNewResumableStream", async () => {
		const authErr = new ServerError({
			message: "unauthorized",
			status: 401,
			code: "permission_denied",
		});
		const fakeHandle = {
			async read() {
				throw authErr;
			},
			async append() {
				throw authErr;
			},
			async readSession() {
				throw authErr;
			},
			async close() {},
		};
		const onPersistError = vi.fn();
		const ctx = createResumableStreamContext({
			waitUntil: null,
			s2: { basin: () => ({ stream: () => fakeHandle }) } as unknown as S2,
			basin: "test-basin",
			onPersistError,
		});

		// The AI SDK does not await consumeSseStream, so this must not reject.
		const makeStream = vi.fn(() => new ReadableStream<string>());
		await expect(
			ctx.createNewResumableStream("s1", makeStream),
		).resolves.toBeNull();
		expect(onPersistError).toHaveBeenCalledTimes(1);
		expect(onPersistError).toHaveBeenCalledWith(authErr);
		expect(makeStream).not.toHaveBeenCalled();

		await expect(
			ctx.resumableStream("s1", () => new ReadableStream()),
		).rejects.toBe(authErr);
		await expect(ctx.resumeStream("s1")).rejects.toBe(authErr);
		await expect(ctx.hasExistingStream("s1")).rejects.toBe(authErr);

		// Also cover the claim append error branch of resumableStream when the
		// initial tail check indicates an unwritten stream.
		const claimFailHandle = {
			async read() {
				throw new ReadUnwrittenError({ tail: { seqNum: 0, timestamp: 0 } });
			},
			async append() {
				throw authErr;
			},
			async close() {},
		};
		const claimCtx = createResumableStreamContext({
			waitUntil: null,
			s2: {
				basin: () => ({ stream: () => claimFailHandle }),
			} as unknown as S2,
			basin: "test-basin",
		});
		await expect(
			claimCtx.resumableStream("s1", () => new ReadableStream()),
		).rejects.toBe(authErr);
	}, 3_000);

	it("reports SDK validation errors from createNewResumableStream instead of rejecting", async () => {
		// A real client: basin() and stream() validate names before any request.
		const s2 = new S2({ accessToken: "test-token" });
		try {
			for (const [basin, streamId] of [
				["Invalid_Basin!", "s1"],
				["valid-basin", ""],
			] as const) {
				const onPersistError = vi.fn();
				const ctx = createResumableStreamContext({
					waitUntil: null,
					s2,
					basin,
					onPersistError,
				});
				const makeStream = vi.fn(() => new ReadableStream<string>());
				await expect(
					ctx.createNewResumableStream(streamId, makeStream),
				).resolves.toBeNull();
				expect(onPersistError).toHaveBeenCalledTimes(1);
				expect(onPersistError.mock.calls[0]![0]).toBeInstanceOf(
					ValidationError,
				);
				expect(makeStream).not.toHaveBeenCalled();
			}
		} finally {
			await s2.close();
		}
	}, 3_000);

	it("fails lazy readers with expired when caughtUp resolves with no claim, and survives same-turn caughtUp on a 1-record stream", async () => {
		// Case 1: records expired before the lazy reader was pulled; caughtUp resolves
		// with no records while reader.read() would otherwise hang forever.
		const expiredStored: ReadRecord<"string">[] = [];
		const expiredHandle = {
			async append(input: AppendInput): Promise<AppendAck> {
				const start = expiredStored.length;
				for (const record of input.records) {
					expiredStored.push({
						seqNum: expiredStored.length,
						body: toText(record.body),
						headers: (record.headers ?? []).map(([k, v]) => [
							toText(k),
							toText(v),
						]),
						timestamp: Date.now(),
					});
				}
				return makeAck(start, expiredStored.length);
			},
			producer: openTestProducer,
			async appendSession() {
				return {
					readable: new ReadableStream<AppendAck>(),
					writable: new WritableStream<AppendInput>(),
					acks: () => new ReadableStream<AppendAck>(),
					state: testSessionState,
					async submit(input: AppendInput) {
						const ack = makeAck(
							expiredStored.length,
							expiredStored.length + input.records.length,
						);
						return {
							ack: async () => ack,
							bytes: 0,
							numRecords: input.records.length,
						};
					},
					async close() {},
					async [Symbol.asyncDispose]() {},
				};
			},
			async readSession() {
				const stream = new ReadableStream<ReadRecord<"string">>({
					// Never enqueues or closes: simulates an empty stream parked at tail.
					start() {},
				});
				return Object.assign(stream, {
					caughtUp: () => Promise.resolve({ seqNum: 5, timestamp: 1 }),
				});
			},
			async close() {},
		};
		let bg!: Promise<unknown>;
		const expiredCtx = createResumableStreamContext({
			s2: {
				basin: () => ({ stream: () => expiredHandle }),
			} as unknown as S2,
			basin: "test-basin",
			waitUntil: (p) => {
				bg = p;
			},
		});
		const lazy = await expiredCtx.createNewResumableStream(
			"expired-lazy",
			() =>
				new ReadableStream<string>({
					start(c) {
						c.enqueue("data");
						c.close();
					},
				}),
		);
		await bg;
		await expect(lazy!.getReader().read()).rejects.toThrow(/expired/i);

		// Case 2: active 1-record [claim] stream where caughtUp settles synchronously
		// BEFORE the record is enqueued in the same turn (matching BaseRetryReadSession).
		const claimRecord: ReadRecord<"string"> = {
			seqNum: 0,
			body: "session-live",
			headers: [["", "fence"]],
			timestamp: Date.now(),
		};
		const dataRecord: ReadRecord<"string"> = {
			seqNum: 1,
			body: "hello",
			headers: [],
			timestamp: Date.now(),
		};
		const endRecord: ReadRecord<"string"> = {
			seqNum: 2,
			body: "end-0-a",
			headers: [["", "fence"]],
			timestamp: Date.now(),
		};
		const singleRecordHandle = {
			async read(input?: { start?: { from?: { tailOffset?: number } } }) {
				return {
					records: [claimRecord],
				};
			},
			async readSession() {
				let resolveCaughtUp!: (pos: {
					seqNum: number;
					timestamp: number;
				}) => void;
				const caughtUpPromise = new Promise<{
					seqNum: number;
					timestamp: number;
				}>((resolve) => {
					resolveCaughtUp = resolve;
				});
				let step = 0;
				const stream = new ReadableStream<ReadRecord<"string">>({
					pull(controller) {
						if (step === 0) {
							step += 1;
							// Settle caughtUp BEFORE enqueueing the claim record.
							resolveCaughtUp({ seqNum: 1, timestamp: claimRecord.timestamp });
							controller.enqueue(claimRecord);
						} else if (step === 1) {
							step += 1;
							controller.enqueue(dataRecord);
						} else {
							controller.enqueue(endRecord);
							controller.close();
						}
					},
				});
				return Object.assign(stream, { caughtUp: () => caughtUpPromise });
			},
			async close() {},
		};
		const resumeCtx = createResumableStreamContext({
			s2: {
				basin: () => ({ stream: () => singleRecordHandle }),
			} as unknown as S2,
			basin: "test-basin",
			waitUntil: null,
		});
		const resumed = await resumeCtx.resumeExistingStream("live-ttft");
		expect(resumed).not.toBeNull();
		const reader = resumed!.getReader();
		expect(await reader.read()).toEqual({ done: false, value: "hello" });
		expect(await reader.read()).toEqual({ done: true, value: undefined });
	}, 3_000);

	it("fails closed in hasExistingStream and resumeExistingStream when only trims remain or the claim expired", async () => {
		const trimOnly: ReadRecord<"string">[] = [
			{
				seqNum: 4,
				body: "",
				headers: [["", "trim"]],
				timestamp: Date.now(),
			},
		];
		const headless: ReadRecord<"string">[] = [
			{
				seqNum: 2,
				body: "orphaned-data",
				headers: [],
				timestamp: Date.now(),
			},
		];
		const makeCtx = (records: ReadRecord<"string">[]) => {
			const handle = {
				async read(input?: {
					start?: { from?: { tailOffset?: number } };
					stop?: { limits?: { count?: number } };
				}) {
					const tailOffset = input?.start?.from?.tailOffset ?? records.length;
					const start = Math.max(0, records.length - tailOffset);
					const count = input?.stop?.limits?.count ?? records.length;
					return { records: records.slice(start, start + count) };
				},
				async readSession() {
					return new ReadableStream<ReadRecord<"string">>({
						start(controller) {
							for (const record of records) controller.enqueue(record);
							controller.close();
						},
					});
				},
				async close() {},
			};
			return createResumableStreamContext({
				s2: { basin: () => ({ stream: () => handle }) } as unknown as S2,
				basin: "test-basin",
				waitUntil: null,
			});
		};

		const trimCtx = makeCtx(trimOnly);
		expect(await trimCtx.hasExistingStream("s1")).toBeNull();
		expect(await trimCtx.resumeExistingStream("s1")).toBeNull();

		const headlessCtx = makeCtx(headless);
		expect(await headlessCtx.resumeExistingStream("s2")).toBeNull();
	}, 3_000);

	it("applies backpressure in resumeStream and aborts readSession on cancel (SPEC R10 / I11)", async () => {
		const records: ReadRecord<"string">[] = [
			{ seqNum: 0, body: "session-1", headers: [["", "fence"]], timestamp: 0 },
			...Array.from({ length: 20 }, (_, i) => ({
				seqNum: i + 1,
				body: `chunk-${i}`,
				headers: [] as ReadonlyArray<readonly [string, string]>,
				timestamp: 0,
			})),
			{
				seqNum: 21,
				body: "end-0-abcd",
				headers: [["", "fence"]],
				timestamp: 0,
			},
		];
		let pulled = 0;
		let readSignal: AbortSignal | undefined;
		const fakeHandle = {
			async readSession(_input?: unknown, options?: { signal?: AbortSignal }) {
				readSignal = options?.signal;
				let index = 0;
				return new ReadableStream<ReadRecord<"string">>(
					{
						pull(controller) {
							if (index < records.length) {
								pulled += 1;
								controller.enqueue(records[index++]!);
							} else {
								controller.close();
							}
						},
					},
					{ highWaterMark: 0 },
				);
			},
			async close() {},
		};
		const ctx = createResumableStreamContext({
			waitUntil: null,
			s2: { basin: () => ({ stream: () => fakeHandle }) } as unknown as S2,
			basin: "test-basin",
		});

		const stream = await ctx.resumeStream("bp-stream");
		expect(stream).not.toBeNull();
		const reader = stream!.getReader();

		expect(await reader.read()).toEqual({ done: false, value: "chunk-0" });
		await new Promise((resolve) => setTimeout(resolve, 20));
		// Only the opening fence and first data record should have been pulled.
		expect(pulled).toBe(2);

		await reader.cancel("client disconnected");
		expect(readSignal?.aborted).toBe(true);
		reader.releaseLock();
	}, 3_000);

	it("cancels an idle generic producer on stopStream and passes AbortSignal to idle polls (SPEC 6.2 / I12)", async () => {
		const stored: ReadRecord<"string">[] = [];
		const currentToken = () =>
			stored.findLast((r) => r.headers[0]?.[1] === "fence")?.body ?? "";
		const push = (input: AppendInput) => {
			if (
				input.fencingToken !== undefined &&
				input.fencingToken !== currentToken()
			) {
				throw new FencingTokenMismatchError({
					message: "fenced",
					currentFencingToken: currentToken(),
				});
			}
			const start = stored.length;
			for (const record of input.records) {
				stored.push({
					seqNum: stored.length,
					body: toText(record.body),
					headers: (record.headers ?? []).map(([k, v]) => [
						toText(k),
						toText(v),
					]),
					timestamp: Date.now(),
				});
			}
			return makeAck(start, stored.length);
		};

		let checkTailSignal: AbortSignal | undefined;
		let readSignal: AbortSignal | undefined;
		const fakeHandle = {
			async checkTail(options?: { signal?: AbortSignal }) {
				checkTailSignal = options?.signal;
				return { tail: { seqNum: stored.length, timestamp: Date.now() } };
			},
			async read(
				input?: {
					start?: { from?: { seqNum?: number; tailOffset?: number } };
					stop?: { limits?: { count?: number } };
				},
				options?: { signal?: AbortSignal },
			) {
				if (options?.signal) readSignal = options.signal;
				if (stored.length === 0) {
					throw new ReadUnwrittenError({ tail: { seqNum: 0, timestamp: 0 } });
				}
				const from = input?.start?.from;
				const start =
					from?.tailOffset !== undefined
						? Math.max(0, stored.length - from.tailOffset)
						: (from?.seqNum ?? 0);
				const count = input?.stop?.limits?.count ?? stored.length;
				return { records: stored.slice(start, start + count) };
			},
			async readSession(input?: {
				start?: { from?: { seqNum?: number; tailOffset?: number } };
			}) {
				const from = input?.start?.from;
				const start =
					from?.tailOffset !== undefined
						? Math.max(0, stored.length - from.tailOffset)
						: (from?.seqNum ?? 0);
				const slice = stored.slice(start);
				return new ReadableStream<ReadRecord<"string">>({
					start(controller) {
						for (const record of slice) controller.enqueue(record);
						controller.close();
					},
				});
			},
			async append(input: AppendInput) {
				return push(input);
			},
			producer: openTestProducer,
			async appendSession() {
				return {
					readable: new ReadableStream<AppendAck>(),
					writable: new WritableStream<AppendInput>(),
					acks: () => new ReadableStream<AppendAck>(),
					state: testSessionState,
					async submit(input: AppendInput) {
						const ack = push(input);
						return {
							ack: async () => ack,
							bytes: 0,
							numRecords: input.records.length,
						};
					},
					async close() {},
					async [Symbol.asyncDispose]() {},
				};
			},
			async close() {},
		};
		const onPersistError = vi.fn();
		let bg!: Promise<unknown>;
		const ctx = createResumableStreamContext({
			s2: {
				basin: () => ({ stream: () => fakeHandle }),
				close: async () => {},
			} as unknown as S2,
			basin: "test-basin",
			batchSize: 1,
			lingerDuration: 0,
			leaseDurationMs: 600,
			onPersistError,
			waitUntil: (p) => {
				bg = p;
			},
		});

		const cancel = vi.fn();
		let controller!: ReadableStreamDefaultController<string>;
		const idleSource = new ReadableStream<string>({
			start(c) {
				controller = c;
				c.enqueue("started");
			},
			cancel,
		});

		await ctx.createNewResumableStream("idle-stop", () => idleSource);
		await vi.waitFor(() => expect(stored.length).toBeGreaterThanOrEqual(2));

		await ctx.stopStream("idle-stop");
		try {
			await bg;
		} finally {
			if (!cancel.mock.calls.length) controller.close();
		}

		expect(cancel).toHaveBeenCalledOnce();
		expect(idleSource.locked).toBe(false);
		expect(onPersistError).not.toHaveBeenCalled();
		expect(checkTailSignal).toBeInstanceOf(AbortSignal);
		expect(readSignal).toBeInstanceOf(AbortSignal);
		expect(checkTailSignal?.aborted).toBe(true);
	}, 4_000);

	it("aborts in-flight idle watcher checkTail/read polls immediately when persistence finishes", async () => {
		for (const pendingMethod of ["checkTail", "read"] as const) {
			let pollStarted!: () => void;
			const started = new Promise<void>((resolve) => {
				pollStarted = resolve;
			});
			let releaseSource!: () => void;
			const sourceDone = new Promise<void>((resolve) => {
				releaseSource = resolve;
			});
			const waitForAbort = (signal?: AbortSignal) =>
				new Promise<never>((_, reject) => {
					pollStarted();
					const onAbort = () => reject(new Error("aborted"));
					if (signal?.aborted) onAbort();
					else signal?.addEventListener("abort", onAbort, { once: true });
				});

			const handleClose = vi.fn(async () => {});
			const fakeHandle = {
				async checkTail(options?: { signal?: AbortSignal }) {
					if (pendingMethod === "checkTail") {
						return waitForAbort(options?.signal);
					}
					return { tail: { seqNum: 5, timestamp: Date.now() } };
				},
				async read(_input?: unknown, options?: { signal?: AbortSignal }) {
					if (pendingMethod === "read") {
						return waitForAbort(options?.signal);
					}
					return { records: [] };
				},
				producer: openTestProducer,
				async appendSession() {
					let seq = 1;
					return {
						readable: new ReadableStream<AppendAck>(),
						writable: new WritableStream<AppendInput>(),
						acks: () => new ReadableStream<AppendAck>(),
						state: testSessionState,
						async submit(input: AppendInput) {
							const start = seq;
							seq += input.records.length;
							const ack = makeAck(start, seq);
							return {
								ack: async () => ack,
								bytes: 0,
								numRecords: input.records.length,
							};
						},
						async close() {},
						async [Symbol.asyncDispose]() {},
					};
				},
				close: handleClose,
			};

			const persist = persistToS2({
				s2: { basin: () => ({ stream: () => fakeHandle }) } as unknown as S2,
				basin: "test-basin",
				stream: "s1",
				source: (async function* () {
					await sourceDone;
				})(),
				fencingToken: "session-1",
				batchSize: 1,
				lingerDuration: 0,
				matchSeqNumStart: 1,
				leaseDurationMs: 60,
				toRecord: (value: string) => AppendRecord.string({ body: value }),
				finalRecords: () => [AppendRecord.fence("end-0-abcd")],
			});

			await started;
			expect(handleClose).not.toHaveBeenCalled();

			releaseSource();
			await persist;
			expect(handleClose).toHaveBeenCalledOnce();
		}
	}, 2_000);
});
