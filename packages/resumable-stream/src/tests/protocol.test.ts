import type {
	AppendAck,
	AppendInput,
	AppendRecord as AppendRecordType,
	ReadRecord,
	S2,
} from "@s2-dev/streamstore";
import {
	AppendRecord,
	MAX_APPEND_BYTES,
	ReadUnwrittenError,
	S2 as S2Client,
} from "@s2-dev/streamstore";
import { describe, expect, it, vi } from "vitest";
import { openTestProducer, testSessionState } from "../../test-helpers.js";
import {
	createResumableStream,
	createResumableStreamContext,
} from "../index.js";
import { createPartAssembler, dataRecords, persistToS2 } from "../protocol.js";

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
});

describe("multipart chunking and reassembly", () => {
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

			// resumeStream must close cleanly at the error fence instead of hanging.
			const resumed = await ctx.resumeStream("broken");
			expect(resumed).not.toBeNull();
			const reader = resumed!.getReader();
			expect(await reader.read()).toEqual({ done: true, value: undefined });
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

	it("manages owned S2 client lifecycles in createResumableStream across discard, read-after-persist, and mid-read cancel", async () => {
		const makeStore = () => {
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
			return {
				stored,
				handle: {
					async read() {
						if (stored.length === 0) {
							throw new ReadUnwrittenError({
								tail: { seqNum: 0, timestamp: 0 },
							});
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
					async readSession(input?: {
						start?: { from?: { seqNum?: number } };
					}) {
						const from = input?.start?.from?.seqNum ?? 0;
						let idx = from;
						return new ReadableStream<ReadRecord<"string">>(
							{
								async pull(controller) {
									while (idx >= stored.length) {
										await new Promise((r) => setTimeout(r, 5));
									}
									controller.enqueue(stored[idx++]!);
								},
							},
							{ highWaterMark: 0 },
						);
					},
					async close() {},
				},
			};
		};

		const stores = new Map<string, ReturnType<typeof makeStore>>();
		const basinSpy = vi.spyOn(S2Client.prototype, "basin").mockReturnValue({
			stream: (name: string) => {
				let store = stores.get(name);
				if (!store) {
					store = makeStore();
					stores.set(name, store);
				}
				return store.handle;
			},
		} as any);
		const closeSpy = vi
			.spyOn(S2Client.prototype, "close")
			.mockResolvedValue(undefined);
		const config = {
			accessToken: "test-token",
			basin: "test-basin",
			batchSize: 1,
			lingerDuration: 0,
		};
		try {
			// 1. Discarding the lazy reader closes the persist client once done.
			let bg1!: Promise<unknown>;
			const discarded = await createResumableStream(
				{
					waitUntil: (p) => {
						bg1 = p;
					},
					config,
				},
				() =>
					new ReadableStream<string>({
						start(c) {
							c.enqueue("hello");
							c.close();
						},
					}),
				"discarded-stream",
			);
			expect(discarded).not.toBeNull();
			await bg1;
			expect(closeSpy).toHaveBeenCalledTimes(1);

			// 2. Consuming the lazy reader after persistence finishes creates and closes its own client.
			closeSpy.mockClear();
			let bg2!: Promise<unknown>;
			const afterPersist = await createResumableStream(
				{
					waitUntil: (p) => {
						bg2 = p;
					},
					config,
				},
				() =>
					new ReadableStream<string>({
						start(c) {
							c.enqueue("after");
							c.close();
						},
					}),
				"read-after-persist",
			);
			await bg2;
			expect(closeSpy).toHaveBeenCalledTimes(1);
			const r2 = afterPersist!.getReader();
			expect(await r2.read()).toEqual({ done: false, value: "after" });
			expect(await r2.read()).toEqual({ done: true, value: undefined });
			expect(closeSpy).toHaveBeenCalledTimes(2);

			// 3. Reading before persistence finishes and cancelling closes both clients.
			closeSpy.mockClear();
			let bg3!: Promise<unknown>;
			let release!: () => void;
			const gate = new Promise<void>((r) => {
				release = r;
			});
			const midCancel = await createResumableStream(
				{
					waitUntil: (p) => {
						bg3 = p;
					},
					config,
				},
				() =>
					new ReadableStream<string>({
						async start(c) {
							c.enqueue("part-1");
							await gate;
							c.enqueue("part-2");
							c.close();
						},
					}),
				"read-mid-cancel",
			);
			const r3 = midCancel!.getReader();
			expect(await r3.read()).toEqual({ done: false, value: "part-1" });
			await r3.cancel("disconnect");
			expect(closeSpy).toHaveBeenCalledTimes(1);
			release();
			await bg3;
			expect(closeSpy).toHaveBeenCalledTimes(2);
		} finally {
			basinSpy.mockRestore();
			closeSpy.mockRestore();
		}
	}, 3_000);
});
