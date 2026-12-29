import {
	type AppendAck,
	AppendInput,
	AppendRecord,
	FencingTokenMismatchError,
	type ReadRecord,
	type S2,
	SeqNumMismatchError,
	ServerError,
} from "@s2-dev/streamstore";
import { describe, expect, it, vi } from "vitest";
import { createChat } from "../adapter.js";
import { subscribe } from "../anthropic/client.js";
import { createResumableStreamContext } from "../index.js";
import {
	claimStream,
	isMissingStreamError,
	replayActiveGenerationStringRecords,
	replaySessionStringRecords,
	tailStringRecords,
	toAbortableAsyncIterable,
} from "../shared.js";

it("PR #398: cancellation releases a reader while its transport is still opening", async () => {
	let finishOpening!: () => void;
	const opening = new Promise<void>((resolve) => {
		finishOpening = resolve;
	});
	let startedReading!: () => void;
	const reading = new Promise<void>((resolve) => {
		startedReading = resolve;
	});
	const cancel = vi.fn();
	const session = new ReadableStream<ReadRecord<"string">>({
		async start() {
			await opening;
		},
		cancel,
	});
	const handle = {
		async readSession() {
			startedReading();
			return session;
		},
		close: vi.fn(),
	};
	const chat = createChat(
		{ waitUntil: null, accessToken: "t", basin: "b", mode: "session" },
		{ makeErrorChunk: () => ({}), responseHeaders: {} },
		{ basin: () => ({ stream: () => handle }) } as unknown as S2,
	);
	try {
		const response = await chat.replay("s", { live: true });
		const reader = response.body!.getReader();
		const pendingRead = reader.read();
		await reading;
		const cancelled = reader.cancel();
		await vi.waitFor(() => expect(cancel).toHaveBeenCalledOnce(), {
			timeout: 1000,
		});
		await cancelled;
		expect(await pendingRead).toEqual({ done: true, value: undefined });
		expect(handle.close).toHaveBeenCalled();
		expect(session.locked).toBe(false);
	} finally {
		finishOpening();
	}
}, 3000);

it("replay returns 200 headers immediately for an active generation before the first chunk arrives", async () => {
	const openingFence = readRecord({
		seqNum: 0,
		body: "session-active",
		headers: [["", "fence"]],
		timestamp: Date.now(),
	});
	const cancel = vi.fn();
	const handle = {
		async read() {
			return { records: [openingFence] };
		},
		async readSession() {
			return new ReadableStream<ReadRecord<"string">>({
				start() {},
				cancel,
			});
		},
		close: vi.fn(),
	};
	const chat = createChat(
		{ waitUntil: null, accessToken: "t", basin: "b", mode: "shared" },
		{ makeErrorChunk: () => ({}), responseHeaders: {} },
		{ basin: () => ({ stream: () => handle }) } as unknown as S2,
	);

	// Must resolve 200 immediately without waiting for any data record.
	const response = await chat.replay("s");
	expect(response.status).toBe(200);
	expect(handle.close).not.toHaveBeenCalled();

	// Cancelling the response closes the handle cleanly.
	await response.body!.cancel();
	expect(handle.close).toHaveBeenCalled();
}, 1000);

function readRecord(partial: {
	seqNum: number;
	body: string;
	headers?: ReadonlyArray<readonly [string, string]>;
	timestamp: number;
}): ReadRecord<"string"> {
	return {
		seqNum: partial.seqNum,
		body: partial.body,
		headers: partial.headers ?? [],
		timestamp: partial.timestamp,
	};
}

async function drainAsyncIterable<T>(source: AsyncIterable<T>): Promise<T[]> {
	const out: T[] = [];
	for await (const v of source) out.push(v);
	return out;
}

interface MockSession extends AsyncIterable<ReadRecord<"string">> {
	close?(): Promise<void>;
}

class MockStreamHandle {
	readonly appends: AppendInput[] = [];
	readSessionCalls = 0;
	readSessionRecordsDelivered = 0;

	constructor(private readonly records: ReadRecord<"string">[]) {}

	async readSession(input?: {
		start?: { from?: { seqNum?: number; tailOffset?: number } };
	}): Promise<MockSession> {
		this.readSessionCalls += 1;
		const from = input?.start?.from;
		const fromSeq =
			from?.tailOffset !== undefined
				? Math.max(0, this.records.length - from.tailOffset)
				: (from?.seqNum ?? 0);
		const records = this.records.filter((r) => r.seqNum >= fromSeq);
		const self = this;
		return new ReadableStream<ReadRecord<"string">>({
			start(controller) {
				for (const record of records) {
					self.readSessionRecordsDelivered += 1;
					controller.enqueue(record);
				}
				controller.close();
			},
		});
	}

	async checkTail() {
		return { tail: { seqNum: (this.records.at(-1)?.seqNum ?? -1) + 1 } };
	}

	async read(input?: {
		start?: { from?: { seqNum?: number; tailOffset?: number } };
		stop?: { limits?: { count?: number } };
	}) {
		const from = input?.start?.from;
		const fromSeq =
			from?.tailOffset !== undefined
				? Math.max(0, this.records.length - from.tailOffset)
				: (from?.seqNum ?? 0);
		const count = input?.stop?.limits?.count ?? this.records.length;
		return {
			records: this.records
				.filter((record) => record.seqNum >= fromSeq)
				.slice(0, count),
		};
	}

	async append(input: AppendInput): Promise<AppendAck> {
		this.appends.push(input);
		const start = this.records.length;
		const end = start + input.records.length;
		return {
			start: { seqNum: start, timestamp: 0 },
			end: { seqNum: end, timestamp: 0 },
			tail: { seqNum: end, timestamp: 0 },
		};
	}

	async close(): Promise<void> {}
}

class MissingStreamHandle extends MockStreamHandle {
	constructor() {
		super([]);
	}

	async readSession(): Promise<MockSession> {
		throw new ServerError({
			message: "stream not found",
			status: 404,
			code: "stream_not_found",
		});
	}
}

describe("claimStream: shared", () => {
	it("returns null when the active generation wrote a record within the lease", async () => {
		const now = 10_000_000;
		const handle = new MockStreamHandle([
			readRecord({
				seqNum: 0,
				body: "holder-1",
				headers: [["", "fence"]],
				timestamp: now - 120_000, // fence 2 min old
			}),
			readRecord({
				seqNum: 1,
				body: "data-0",
				timestamp: now - 1_000, // but last record only 1s old
			}),
		]);

		const result = await claimStream(handle as any, {
			layout: "shared",
			token: "session-new",
			leaseDurationMs: 60_000, // lease = 60s, last record 1s ago → alive
			now: () => now,
		});

		expect(result).toBeNull();
		expect(handle.appends).toHaveLength(0);
	});

	it("takes over a stale generation and trims only what precedes it", async () => {
		const now = 10_000_000;
		const old = now - 300_000;
		const handle = new MockStreamHandle([
			readRecord({
				seqNum: 0,
				body: "holder-1",
				headers: [["", "fence"]],
				timestamp: old,
			}),
			readRecord({ seqNum: 1, body: "data-0", timestamp: old }),
			readRecord({
				seqNum: 2,
				body: "end-a",
				headers: [["", "fence"]],
				timestamp: old,
			}),
			readRecord({
				seqNum: 3,
				body: "holder-2",
				headers: [["", "fence"]],
				timestamp: old,
			}),
			readRecord({
				seqNum: 4,
				body: "data-1",
				timestamp: now - 120_000,
			}),
		]);

		const result = await claimStream(handle as any, {
			layout: "shared",
			token: "session-new",
			leaseDurationMs: 60_000,
			now: () => now,
		});

		expect(result).toEqual({ fromSeqNum: 5, matchSeqNumStart: 7 });
		expect(handle.appends).toHaveLength(1);
		expect(handle.appends[0]?.fencingToken).toBe("holder-2");
		expect(handle.appends[0]?.records).toHaveLength(2);
		expect(handle.appends[0]?.records[1]).toEqual(AppendRecord.trim(3));
	});

	it("claims a fully trimmed stream over its last generation's final token", async () => {
		// Nothing is readable, but S2 kept the next sequence number (5) and the
		// final fencing token of the last generation.
		const handle = new (class extends MockStreamHandle {
			override async checkTail() {
				return { tail: { seqNum: 5 } };
			}
			override async append(input: AppendInput): Promise<AppendAck> {
				if (input.fencingToken !== "end-0-x") {
					throw new FencingTokenMismatchError({
						message: "token is end-0-x",
						currentFencingToken: "end-0-x",
					});
				}
				if (input.matchSeqNum !== undefined && input.matchSeqNum !== 5) {
					throw new SeqNumMismatchError({
						message: "tail is 5",
						assignableSeqNum: 5,
					});
				}
				this.appends.push(input);
				const end = 5 + input.records.length;
				return {
					start: { seqNum: 5, timestamp: 0 },
					end: { seqNum: end, timestamp: 0 },
					tail: { seqNum: end, timestamp: 0 },
				};
			}
		})([]);

		const result = await claimStream(handle as any, {
			layout: "shared",
			token: "holder-2",
			leaseDurationMs: 60_000,
		});

		expect(result).toEqual({ fromSeqNum: 5, matchSeqNumStart: 6 });
		expect(handle.appends).toHaveLength(1);
	});

	it("takes over a fence-only stream (no data records) once its fence is stale", async () => {
		const now = 10_000_000;
		const handle = new MockStreamHandle([
			readRecord({
				seqNum: 0,
				body: "holder-1",
				headers: [["", "fence"]],
				timestamp: now - 120_000, // fence 2 min ago, no data
			}),
		]);

		const result = await claimStream(handle as any, {
			layout: "shared",
			token: "session-new",
			leaseDurationMs: 60_000,
			now: () => now,
		});

		expect(result).not.toBeNull();
		expect(handle.appends[0]?.fencingToken).toBe("holder-1");
	});

	it("uses the terminal fence body as current token, regardless of lease", async () => {
		const now = 10_000_000;
		const handle = new MockStreamHandle([
			readRecord({
				seqNum: 0,
				body: "end-AAAA",
				headers: [["", "fence"]],
				timestamp: now - 1_000,
			}),
		]);

		const result = await claimStream(handle as any, {
			layout: "shared",
			token: "session-new",
			leaseDurationMs: 60_000,
			now: () => now,
		});

		expect(result).not.toBeNull();
		expect(handle.appends[0]?.fencingToken).toBe("end-AAAA");
	});

	it("claims idle streams and trims older generations from a single tail read without scanning prior payloads", async () => {
		const now = 10_000_000;
		const handle = new MockStreamHandle([
			readRecord({
				seqNum: 0,
				body: "holder-1",
				headers: [["", "fence"]],
				timestamp: now - 5_000,
			}),
			readRecord({ seqNum: 1, body: "gen-1-payload", timestamp: now - 4_000 }),
			readRecord({
				seqNum: 2,
				body: "end-0-AAAA",
				headers: [["", "fence"]],
				timestamp: now - 3_000,
			}),
			readRecord({
				seqNum: 3,
				body: "holder-2",
				headers: [["", "fence"]],
				timestamp: now - 2_000,
			}),
			readRecord({ seqNum: 4, body: "gen-2-payload", timestamp: now - 1_500 }),
			readRecord({
				seqNum: 5,
				body: "end-3-BBBB",
				headers: [["", "fence"]],
				timestamp: now - 1_000,
			}),
		]);

		const result = await claimStream(handle as any, {
			layout: "shared",
			token: "session-3",
			leaseDurationMs: 60_000,
			now: () => now,
		});

		expect(result).toEqual({ fromSeqNum: 6, matchSeqNumStart: 8 });
		expect(handle.readSessionCalls).toBe(0);
		expect(handle.appends).toHaveLength(1);
		expect(handle.appends[0]?.fencingToken).toBe("end-3-BBBB");
		expect(handle.appends[0]?.records[1]).toEqual(AppendRecord.trim(3));
	});

	it("readLastFence expands its window past 64 records without rescanning checked records", async () => {
		const { readLastFence } = await import("../shared.js");
		const ts = 10_000_000;
		const records: ReadRecord<"string">[] = [
			readRecord({
				seqNum: 0,
				body: "holder-far",
				headers: [["", "fence"]],
				timestamp: ts,
			}),
			...Array.from({ length: 120 }, (_, i) =>
				readRecord({ seqNum: i + 1, body: `chunk-${i}`, timestamp: ts }),
			),
		];
		const handle = new MockStreamHandle(records);
		const result = await readLastFence(handle as any);
		expect(result).toEqual({
			fence: { seqNum: 0, body: "holder-far", active: true },
			nextSeqNum: 121,
		});
		expect(handle.readSessionCalls).toBe(2);
	});

	it("readLastFence terminates promptly when concurrent trims advance past prevFirstSeqNum", async () => {
		const { readLastFence } = await import("../shared.js");
		const ts = 10_000_000;
		const records: ReadRecord<"string">[] = [
			readRecord({ seqNum: 5, body: "chunk-5", timestamp: ts }),
		];
		const handle = new (class extends MockStreamHandle {
			override async readSession(input?: {
				start?: { from?: { seqNum?: number; tailOffset?: number } };
			}) {
				// Simulate a concurrent trim advancing the earliest readable record past seqNum 5.
				this.records = [
					readRecord({ seqNum: 8, body: "chunk-8", timestamp: ts }),
				];
				return super.readSession(input);
			}
		})(records);

		const result = await readLastFence(handle as any);
		expect(result).toEqual({ fence: null, nextSeqNum: 6 });
		expect(handle.readSessionCalls).toBe(1);
	});

	it("readLastFence still finds the opening fence despite concurrent appends at the tail", async () => {
		const { readLastFence } = await import("../shared.js");
		const ts = 10_000_000;
		const records: ReadRecord<"string">[] = [
			readRecord({
				seqNum: 0,
				body: "holder-active",
				headers: [["", "fence"]],
				timestamp: ts,
			}),
			...Array.from({ length: 80 }, (_, i) =>
				readRecord({ seqNum: i + 1, body: `chunk-${i}`, timestamp: ts }),
			),
		];
		const handle = new (class extends MockStreamHandle {
			override async readSession(input?: {
				start?: { from?: { seqNum?: number; tailOffset?: number } };
			}) {
				// Rapidly append 200 more records at the tail before the backward scan runs.
				if (this.readSessionCalls === 0) {
					const base = this.records.length;
					for (let i = 0; i < 200; i++) {
						this.records.push(
							readRecord({
								seqNum: base + i,
								body: `later-${i}`,
								timestamp: ts,
							}),
						);
					}
				}
				return super.readSession(input);
			}
		})(records);

		const result = await readLastFence(handle as any);
		expect(result).toEqual({
			fence: { seqNum: 0, body: "holder-active", active: true },
			nextSeqNum: 81,
		});
		expect(handle.readSessionCalls).toBe(2);
	});
});

const takeoverError = () => AppendRecord.string({ body: "error" });

describe.each(["session", "shared"] as const)("%s lease takeover", (layout) => {
	const ts = 10_000_000;

	it.each(["takeover", "append"] as const)(
		"PR #473: a stale claim cannot fence an intervening %s",
		async (intervening) => {
			const records = [
				readRecord({
					seqNum: 0,
					body: "holder",
					headers: [["", "fence"]],
					timestamp: ts,
				}),
				readRecord({ seqNum: 1, body: "old chunk", timestamp: ts }),
			];
			const handle = new (class extends MockStreamHandle {
				private interleave = true;

				override async read(input?: Parameters<MockStreamHandle["read"]>[0]) {
					const stale = await super.read(input);
					if (this.interleave) {
						this.interleave = false;
						// Advance after the claimant's tail snapshot, before its fence lookup.
						if (intervening === "takeover") {
							await claimStream(this as any, {
								layout,
								token: "winner",
								takeoverError,
								leaseDurationMs: 5000,
							});
						} else {
							await this.append(
								AppendInput.create(
									[AppendRecord.string({ body: "fresh chunk" })],
									{ fencingToken: "holder" },
								),
							);
						}
					}
					return stale;
				}

				override async append(input: AppendInput): Promise<AppendAck> {
					const token = records
						.filter((record) => record.headers[0]?.[1] === "fence")
						.at(-1)!.body;
					if (input.fencingToken !== token) {
						throw new FencingTokenMismatchError({
							message: "fenced",
							currentFencingToken: token,
						});
					}
					if (
						input.matchSeqNum !== undefined &&
						input.matchSeqNum !== records.length
					) {
						throw new SeqNumMismatchError({
							message: "tail advanced",
							assignableSeqNum: records.length,
						});
					}
					const ack = await super.append(input);
					records.push(
						...input.records.map((record, index) =>
							readRecord({
								seqNum: ack.start.seqNum + index,
								body:
									typeof record.body === "string"
										? record.body
										: new TextDecoder().decode(record.body),
								headers: record.headers as ReadRecord<"string">["headers"],
								timestamp: Date.now(),
							}),
						),
					);
					return ack;
				}
			})(records);

			// The loser's claim fails on the tail it saw, then it looks again.
			await expect(
				claimStream(handle as any, {
					layout,
					token: "loser",
					takeoverError,
					leaseDurationMs: 5000,
				}),
			).resolves.toBeNull();
			expect(handle.appends).toHaveLength(1);
		},
		1000,
	);
});

describe("claimStream: session", () => {
	const ts = 10_000_000;

	it("claims an empty session with matchSeqNum 0", async () => {
		const handle = new MockStreamHandle([]);

		const result = await claimStream(handle as any, {
			layout: "session",
			token: "session-new",
			takeoverError,
		});

		expect(result).toMatchObject({ fromSeqNum: 0, matchSeqNumStart: 1 });
		expect(handle.appends[0]?.matchSeqNum).toBe(0);
		expect(handle.appends[0]?.fencingToken).toBe("");
	});

	it("claims from the terminal fence at the tail", async () => {
		const handle = new MockStreamHandle([
			readRecord({
				seqNum: 0,
				body: "holder",
				headers: [["", "fence"]],
				timestamp: ts,
			}),
			readRecord({ seqNum: 1, body: "chunk-a", timestamp: ts }),
			readRecord({
				seqNum: 2,
				body: "end-AAAA",
				headers: [["", "fence"]],
				timestamp: ts,
			}),
		]);

		const result = await claimStream(handle as any, {
			layout: "session",
			token: "session-new",
			takeoverError,
		});

		expect(result).toMatchObject({ fromSeqNum: 3, matchSeqNumStart: 4 });
		expect(handle.appends[0]?.fencingToken).toBe("end-AAAA");
	});

	it("returns null when the session tail is still active", async () => {
		const handle = new MockStreamHandle([
			readRecord({
				seqNum: 0,
				body: "holder",
				headers: [["", "fence"]],
				timestamp: ts,
			}),
			readRecord({ seqNum: 1, body: "chunk-a", timestamp: ts }),
		]);

		const result = await claimStream(handle as any, {
			layout: "session",
			token: "session-new",
			takeoverError,
		});

		expect(result).toBeNull();
		expect(handle.appends).toHaveLength(0);
	});
});

describe("replayActiveGenerationStringRecords", () => {
	const now = 10_000_000;
	const ts = now;

	it("tails data for an active (unterminated) generation", async () => {
		const handle = new MockStreamHandle([
			readRecord({
				seqNum: 0,
				body: "holder",
				headers: [["", "fence"]],
				timestamp: ts,
			}),
			readRecord({ seqNum: 1, body: "chunk-a", timestamp: ts }),
			readRecord({ seqNum: 2, body: "chunk-b", timestamp: ts }),
		]);

		const records = await drainAsyncIterable(
			replayActiveGenerationStringRecords(handle as any),
		);
		const bodies = records.map((record) => record.body);
		expect(bodies).toEqual(["chunk-a", "chunk-b"]);
	});

	it("yields nothing once a terminal fence has been written (completed)", async () => {
		const handle = new MockStreamHandle([
			readRecord({
				seqNum: 0,
				body: "holder",
				headers: [["", "fence"]],
				timestamp: ts,
			}),
			readRecord({ seqNum: 1, body: "chunk-a", timestamp: ts }),
			readRecord({
				seqNum: 2,
				body: "",
				headers: [["", "trim"]],
				timestamp: ts,
			}),
			readRecord({
				seqNum: 3,
				body: "end-XYZ",
				headers: [["", "fence"]],
				timestamp: ts,
			}),
		]);

		const records = await drainAsyncIterable(
			replayActiveGenerationStringRecords(handle as any),
		);
		const bodies = records.map((record) => record.body);
		expect(bodies).toEqual([]);
	});

	it("shared: replay skips opening fence + claim-trim and yields only the new gen's data", async () => {
		const handle = new MockStreamHandle([
			// Prior generation (completed)
			readRecord({
				seqNum: 0,
				body: "holder-old",
				headers: [["", "fence"]],
				timestamp: ts,
			}),
			readRecord({ seqNum: 1, body: "old-chunk", timestamp: ts }),
			readRecord({
				seqNum: 2,
				body: "end-XYZ",
				headers: [["", "fence"]],
				timestamp: ts,
			}),
			// New claim
			readRecord({
				seqNum: 3,
				body: "holder-new",
				headers: [["", "fence"]],
				timestamp: ts,
			}),
			readRecord({
				seqNum: 4,
				body: "",
				headers: [["", "trim"]],
				timestamp: ts,
			}),
			readRecord({ seqNum: 5, body: "new-chunk-a", timestamp: ts }),
			readRecord({ seqNum: 6, body: "new-chunk-b", timestamp: ts }),
		]);

		const records = await drainAsyncIterable(
			replayActiveGenerationStringRecords(handle as any),
		);
		const bodies = records.map((record) => record.body);
		expect(bodies).toEqual(["new-chunk-a", "new-chunk-b"]);
	});
});

describe("tailStringRecords", () => {
	const ts = 10_000_000;

	it("yields data records from every generation, skipping fences and trims", async () => {
		const handle = new MockStreamHandle([
			readRecord({
				seqNum: 0,
				body: "holder-1",
				headers: [["", "fence"]],
				timestamp: ts,
			}),
			readRecord({ seqNum: 1, body: "gen-1-a", timestamp: ts }),
			readRecord({ seqNum: 2, body: "gen-1-b", timestamp: ts }),
			readRecord({
				seqNum: 3,
				body: "end-AAAA",
				headers: [["", "fence"]],
				timestamp: ts,
			}),
			readRecord({
				seqNum: 4,
				body: "holder-2",
				headers: [["", "fence"]],
				timestamp: ts,
			}),
			readRecord({ seqNum: 5, body: "gen-2-a", timestamp: ts }),
			readRecord({
				seqNum: 6,
				body: "end-BBBB",
				headers: [["", "fence"]],
				timestamp: ts,
			}),
		]);

		const records = await drainAsyncIterable(tailStringRecords(handle as any));
		const bodies = records.map((record) => record.body);
		expect(bodies).toEqual(["gen-1-a", "gen-1-b", "gen-2-a"]);
	});

	it("yields nothing on an empty stream", async () => {
		const handle = new MockStreamHandle([]);
		const records = await drainAsyncIterable(tailStringRecords(handle as any));
		const bodies = records.map((record) => record.body);
		expect(bodies).toEqual([]);
	});

	it("treats a missing stream as empty", async () => {
		const records = await drainAsyncIterable(
			tailStringRecords(new MissingStreamHandle() as any),
		);
		expect(records).toEqual([]);
	});

	it("respects fromSeqNum when provided", async () => {
		const handle = new MockStreamHandle([
			readRecord({
				seqNum: 0,
				body: "holder",
				headers: [["", "fence"]],
				timestamp: ts,
			}),
			readRecord({ seqNum: 1, body: "early", timestamp: ts }),
			readRecord({ seqNum: 2, body: "late", timestamp: ts }),
		]);

		const records = await drainAsyncIterable(
			tailStringRecords(handle as any, 2),
		);
		const bodies = records.map((record) => record.body);
		expect(bodies).toEqual(["late"]);
	});

	it("can include the next sequence cursor for reconnects", async () => {
		const handle = new MockStreamHandle([
			readRecord({
				seqNum: 0,
				body: "holder",
				headers: [["", "fence"]],
				timestamp: ts,
			}),
			readRecord({ seqNum: 1, body: "first", timestamp: ts }),
			readRecord({ seqNum: 2, body: "second", timestamp: ts }),
		]);

		const records = await drainAsyncIterable(tailStringRecords(handle as any));
		expect(records).toEqual([
			{
				body: "first",
				nextSeqNum: 2,
				cursor: expect.stringMatching(/^[0-9a-f]{16}:2$/),
			},
			{
				body: "second",
				nextSeqNum: 3,
				cursor: expect.stringMatching(/^[0-9a-f]{16}:3$/),
			},
		]);
		expect(records[0]!.cursor!.split(":")[0]).toBe(
			records[1]!.cursor!.split(":")[0],
		);
	});
});

describe("isMissingStreamError", () => {
	const serverError = (status: number, code?: string) =>
		new ServerError({ message: "error", status, code });

	it("matches stream_not_found, unstructured 404s and stream_deletion_pending only", () => {
		expect(isMissingStreamError(serverError(404, "stream_not_found"))).toBe(
			true,
		);
		expect(isMissingStreamError(serverError(404))).toBe(true);
		expect(
			isMissingStreamError(serverError(409, "stream_deletion_pending")),
		).toBe(true);

		expect(isMissingStreamError(serverError(404, "basin_not_found"))).toBe(
			false,
		);
		expect(
			isMissingStreamError(serverError(409, "basin_deletion_pending")),
		).toBe(false);
		expect(isMissingStreamError(serverError(409, "transaction_conflict"))).toBe(
			false,
		);
		expect(isMissingStreamError(serverError(409))).toBe(false);
		expect(
			isMissingStreamError(serverError(500, "stream_deletion_pending")),
		).toBe(false);
		expect(isMissingStreamError(new Error("stream_not_found"))).toBe(false);
	});

	it("treats a stream pending deletion as missing in read probes and replay", async () => {
		const reject = async () => {
			throw serverError(409, "stream_deletion_pending");
		};
		const handle = {
			read: reject,
			readSession: reject,
			checkTail: reject,
			close: async () => {},
		};
		const s2 = {
			basin: () => ({ stream: () => handle }),
			close: async () => {},
		} as unknown as S2;
		const ctx = createResumableStreamContext({
			waitUntil: null,
			s2,
			basin: "b",
		});
		const chat = createChat(
			{ waitUntil: null, s2, basin: "b", mode: "shared" },
			{ makeErrorChunk: () => ({}), responseHeaders: {} },
		);

		expect(await ctx.hasExistingStream("deleted")).toBeNull();
		expect(await ctx.resumeExistingStream("deleted")).toBeNull();
		expect((await chat.replay("deleted")).status).toBe(204);
		expect(
			await drainAsyncIterable(tailStringRecords(handle as any, 5)),
		).toEqual([]);
	});

	it("still throws when the basin is pending deletion", async () => {
		const error = serverError(409, "basin_deletion_pending");
		const s2 = {
			basin: () => ({
				stream: () => ({
					read: async () => {
						throw error;
					},
					close: async () => {},
				}),
			}),
			close: async () => {},
		} as unknown as S2;
		const ctx = createResumableStreamContext({
			waitUntil: null,
			s2,
			basin: "b",
		});

		await expect(ctx.hasExistingStream("deleted")).rejects.toBe(error);
	});
});

describe("replaySessionStringRecords", () => {
	const ts = 10_000_000;

	it("returns nothing when the session is idle and the cursor is at the tail", async () => {
		const handle = new MockStreamHandle([
			readRecord({
				seqNum: 0,
				body: "holder",
				headers: [["", "fence"]],
				timestamp: ts,
			}),
			readRecord({ seqNum: 1, body: "done", timestamp: ts }),
			readRecord({
				seqNum: 2,
				body: "end-AAAA",
				headers: [["", "fence"]],
				timestamp: ts,
			}),
		]);

		const records = await drainAsyncIterable(
			replaySessionStringRecords(handle as any, 3),
		);
		expect(records).toEqual([]);
	});

	it("replays available session records and closes when the session is idle", async () => {
		const handle = new MockStreamHandle([
			readRecord({
				seqNum: 0,
				body: "holder-1",
				headers: [["", "fence"]],
				timestamp: ts,
			}),
			readRecord({ seqNum: 1, body: "first", timestamp: ts }),
			readRecord({
				seqNum: 2,
				body: "end-AAAA",
				headers: [["", "fence"]],
				timestamp: ts,
			}),
			readRecord({
				seqNum: 3,
				body: "holder-2",
				headers: [["", "fence"]],
				timestamp: ts,
			}),
			readRecord({ seqNum: 4, body: "second", timestamp: ts }),
			readRecord({
				seqNum: 5,
				body: "end-BBBB",
				headers: [["", "fence"]],
				timestamp: ts,
			}),
		]);

		const records = await drainAsyncIterable(
			replaySessionStringRecords(handle as any, 1),
		);
		expect(records).toEqual([
			{
				body: "first",
				nextSeqNum: 2,
				cursor: expect.stringMatching(/^[0-9a-f]{16}:2$/),
			},
			{
				body: "second",
				nextSeqNum: 5,
				cursor: expect.stringMatching(/^[0-9a-f]{16}:5$/),
			},
		]);
	});

	it("keeps tailing when the session has an active generation", async () => {
		const handle = new MockStreamHandle([
			readRecord({
				seqNum: 0,
				body: "holder",
				headers: [["", "fence"]],
				timestamp: ts,
			}),
			readRecord({ seqNum: 1, body: "live", timestamp: ts }),
		]);

		const records = await drainAsyncIterable(
			replaySessionStringRecords(handle as any, 1),
		);
		expect(records).toEqual([
			{
				body: "live",
				nextSeqNum: 2,
				cursor: expect.stringMatching(/^[0-9a-f]{16}:2$/),
			},
		]);
	});

	it("stops an active tail at the terminal fence", async () => {
		const handle = new MockStreamHandle([
			readRecord({ seqNum: 0, body: "old", timestamp: ts }),
			readRecord({
				seqNum: 1,
				body: "holder",
				headers: [["", "fence"]],
				timestamp: ts,
			}),
			readRecord({ seqNum: 2, body: "live", timestamp: ts }),
			readRecord({
				seqNum: 3,
				body: "end-AAAA",
				headers: [["", "fence"]],
				timestamp: ts,
			}),
			readRecord({ seqNum: 4, body: "later", timestamp: ts }),
		]);

		const records = await drainAsyncIterable(
			replaySessionStringRecords(handle as any, 0, {
				hasActiveGeneration: true,
				activeGenerationStartSeqNum: 1,
				nextSeqNum: 3,
				activeFence: { seqNum: 1, body: "holder", active: true },
			}),
		);
		expect(records).toEqual([
			{ body: "old", nextSeqNum: 1, cursor: "0:1" },
			{ body: "live", nextSeqNum: 3, cursor: "0:3" },
		]);
	});
});

describe("tailStringRecords: delete-and-recreate without record 0 (bug_3d484a0d)", () => {
	const ts = 10_000_000;

	it("closes cleanly on reconnect after delete-and-recreate even when record 0 was unreadable", async () => {
		let currentRecords: ReadRecord<"string">[] = [
			readRecord({ seqNum: 5, body: "old-chunk", timestamp: ts }),
		];
		let reconnectCount = 0;

		const handle = {
			async read(input?: {
				start?: { from?: { seqNum?: number; tailOffset?: number } };
				stop?: { limits?: { count?: number } };
			}) {
				const fromSeq = input?.start?.from?.seqNum ?? 0;
				const count = input?.stop?.limits?.count ?? currentRecords.length;
				return {
					records: currentRecords
						.filter((r) => r.seqNum >= fromSeq)
						.slice(0, count),
				};
			},
			async readSession() {
				let step = 0;
				const stream = new ReadableStream<ReadRecord<"string">>(
					{
						pull(controller) {
							step += 1;
							if (step === 1) {
								controller.enqueue(currentRecords[0]!);
								return;
							}
							if (step === 2) {
								currentRecords = [
									readRecord({
										seqNum: 0,
										body: "recreated-incarnation-claim",
										headers: [["", "fence"]],
										timestamp: ts + 1000,
									}),
									readRecord({
										seqNum: 6,
										body: "leaked-from-new-incarnation",
										timestamp: ts + 1000,
									}),
								];
								reconnectCount = 1;
								controller.enqueue(currentRecords[1]!);
								return;
							}
							controller.close();
						},
					},
					{ highWaterMark: 0 },
				);
				return Object.assign(stream, {
					reconnects: () => reconnectCount,
				});
			},
			async close() {},
		};

		const records = await drainAsyncIterable(tailStringRecords(handle as any));
		expect(records).toEqual([
			{ body: "old-chunk", nextSeqNum: 6, cursor: "0:6" },
		]);
	});

	it("fails closed on reconnect when record 0 is unreadable both before and after reconnect", async () => {
		let currentRecords: ReadRecord<"string">[] = [
			readRecord({ seqNum: 5, body: "old-chunk", timestamp: ts }),
		];
		let reconnectCount = 0;

		const handle = {
			async read(input?: {
				start?: { from?: { seqNum?: number; tailOffset?: number } };
				stop?: { limits?: { count?: number } };
			}) {
				const fromSeq = input?.start?.from?.seqNum ?? 0;
				const count = input?.stop?.limits?.count ?? currentRecords.length;
				return {
					records: currentRecords
						.filter((r) => r.seqNum >= fromSeq)
						.slice(0, count),
				};
			},
			async readSession() {
				let step = 0;
				const stream = new ReadableStream<ReadRecord<"string">>(
					{
						pull(controller) {
							step += 1;
							if (step === 1) {
								controller.enqueue(currentRecords[0]!);
								return;
							}
							if (step === 2) {
								currentRecords = [
									readRecord({
										seqNum: 6,
										body: "unverifiable-after-reconnect",
										timestamp: ts + 1000,
									}),
								];
								reconnectCount = 1;
								controller.enqueue(currentRecords[0]!);
								return;
							}
							controller.close();
						},
					},
					{ highWaterMark: 0 },
				);
				return Object.assign(stream, {
					reconnects: () => reconnectCount,
				});
			},
			async close() {},
		};

		const records = await drainAsyncIterable(tailStringRecords(handle as any));
		expect(records).toEqual([
			{ body: "old-chunk", nextSeqNum: 6, cursor: "0:6" },
		]);
	});

	it("does not drop a fresh stream that reconnects before its initial record 0 arrives", async () => {
		let currentRecords: ReadRecord<"string">[] = [];
		let reconnectCount = 0;

		const handle = {
			async read(input?: {
				start?: { from?: { seqNum?: number; tailOffset?: number } };
				stop?: { limits?: { count?: number } };
			}) {
				const fromSeq = input?.start?.from?.seqNum ?? 0;
				const count = input?.stop?.limits?.count ?? currentRecords.length;
				return {
					records: currentRecords
						.filter((r) => r.seqNum >= fromSeq)
						.slice(0, count),
				};
			},
			async readSession() {
				let step = 0;
				const stream = new ReadableStream<ReadRecord<"string">>(
					{
						pull(controller) {
							step += 1;
							if (step === 1) {
								currentRecords = [
									readRecord({
										seqNum: 0,
										body: "first-claim",
										headers: [["", "fence"]],
										timestamp: ts,
									}),
									readRecord({ seqNum: 1, body: "hello", timestamp: ts }),
								];
								reconnectCount = 1;
								controller.enqueue(currentRecords[0]!);
								return;
							}
							if (step === 2) {
								controller.enqueue(currentRecords[1]!);
								return;
							}
							controller.close();
						},
					},
					{ highWaterMark: 0 },
				);
				return Object.assign(stream, {
					reconnects: () => reconnectCount,
				});
			},
			async close() {},
		};

		const records = await drainAsyncIterable(tailStringRecords(handle as any));
		expect(records).toEqual([
			{
				body: "hello",
				nextSeqNum: 2,
				cursor: expect.stringMatching(/^[0-9a-f]{16}:2$/),
			},
		]);
	});

	it("terminates subscribe() via replay({ live: true }) instead of reconnecting into a recreated stream", async () => {
		const ts = new Date(1_700_000_000_000);
		let recreated = false;
		const makeHandle = () => {
			let reconnectCount = 0;
			let step = 0;
			return {
				async checkTail() {
					return { tail: { seqNum: recreated ? 8 : 6, timestamp: ts } };
				},
				async read(input?: { start?: { from?: { seqNum?: number } } }) {
					const from = input?.start?.from?.seqNum ?? 0;
					if (!recreated) {
						// Record 0 is trimmed; only seq 5 exists on the original stream.
						return {
							records: [
								readRecord({
									seqNum: 5,
									body: JSON.stringify({ type: "old", seq: 5 }),
									timestamp: ts,
								}),
							],
						};
					}
					if (from === 0) {
						return {
							records: [
								readRecord({
									seqNum: 0,
									body: "recreated-claim",
									headers: [["", "fence"]],
									timestamp: ts,
								}),
							],
						};
					}
					return { records: [] };
				},
				async readSession(input?: { start?: { from?: { seqNum?: number } } }) {
					const startSeq = input?.start?.from?.seqNum ?? 0;
					if (recreated) {
						const records = [
							readRecord({
								seqNum: Math.max(startSeq, 6),
								body: JSON.stringify({ type: "new", seq: 6 }),
								timestamp: ts,
							}),
						];
						const stream = new ReadableStream<ReadRecord<"string">>({
							start(controller) {
								for (const record of records) controller.enqueue(record);
								controller.close();
							},
						});
						return Object.assign(stream, { reconnects: () => 0 });
					}
					const stream = new ReadableStream<ReadRecord<"string">>(
						{
							pull(controller) {
								step += 1;
								if (step === 1) {
									controller.enqueue(
										readRecord({
											seqNum: 5,
											body: JSON.stringify({ type: "old", seq: 5 }),
											timestamp: ts,
										}),
									);
									return;
								}
								if (step === 2) {
									recreated = true;
									reconnectCount = 1;
									controller.enqueue(
										readRecord({
											seqNum: 6,
											body: JSON.stringify({ type: "new", seq: 6 }),
											timestamp: ts,
										}),
									);
									return;
								}
								controller.close();
							},
						},
						{ highWaterMark: 0 },
					);
					return Object.assign(stream, {
						reconnects: () => reconnectCount,
					});
				},
				async close() {},
			};
		};

		const fakeS2 = {
			basin: () => ({ stream: () => makeHandle() }),
		} as unknown as S2;

		const chat = createChat<{ type: string; seq: number }>(
			{ waitUntil: null, basin: "test", s2: fakeS2, mode: "session" },
			{
				makeErrorChunk: (err) => ({ type: "error", seq: -1 }),
				responseHeaders: { "Content-Type": "text/event-stream" },
			},
		);

		const urls: string[] = [];
		const fetchMock: typeof fetch = async (input) => {
			const url = String(input);
			urls.push(url);
			const from = new URL(url, "http://example.test").searchParams.get("from");
			return chat.replay("s", {
				live: true,
				fromSeqNum: from ?? undefined,
			});
		};

		const received: unknown[] = [];
		for await (const chunk of subscribe({
			url: "/stream",
			fetch: fetchMock,
			reconnectBackoffMs: [0, 10],
		})) {
			received.push(chunk);
		}

		expect(received).toEqual([{ type: "old", seq: 5 }]);
		expect(urls).toEqual(["/stream"]);

		// Even if the HTTP connection drops before the terminal s2-expired event
		// arrives, the unverified `0:6` cursor causes both subscribe() and
		// direct/legacy replay() requests to fail closed rather than splicing
		// or replaying from 0.
		recreated = false;
		const dropUrls: string[] = [];
		const droppingFetch: typeof fetch = async (input) => {
			const url = String(input);
			dropUrls.push(url);
			const from = new URL(url, "http://example.test").searchParams.get("from");
			const res = await chat.replay("s", {
				live: true,
				fromSeqNum: from ?? undefined,
			});
			if (!res.body) return res;
			const reader = res.body.getReader();
			const decoder = new TextDecoder();
			const encoder = new TextEncoder();
			const truncated = new ReadableStream<Uint8Array>({
				async pull(controller) {
					const { done, value } = await reader.read();
					if (done) {
						controller.close();
						return;
					}
					const text = decoder.decode(value, { stream: true });
					if (text.includes("event: s2-expired")) {
						// Simulate connection loss right before the expiry control frame.
						await reader.cancel().catch(() => {});
						controller.close();
						return;
					}
					controller.enqueue(encoder.encode(text));
				},
			});
			return new Response(truncated, {
				status: res.status,
				headers: res.headers,
			});
		};

		const droppedReceived: unknown[] = [];
		for await (const chunk of subscribe({
			url: "/stream",
			fetch: droppingFetch,
			reconnectBackoffMs: [0, 10],
		})) {
			droppedReceived.push(chunk);
		}
		expect(droppedReceived).toEqual([{ type: "old", seq: 5 }]);
		expect(dropUrls).toEqual(["/stream"]);

		// A previously released subscriber matches `0:6` with `/^(?:[0-9a-f]+:)?\d+$/`,
		// sends `?from=0:6` on reconnect, and receives 204 instead of replaying from 0.
		expect(/^(?:[0-9a-f]+:)?\d+$/.test("0:6")).toBe(true);
		const directRes = await chat.replay("s", {
			live: true,
			fromSeqNum: "0:6",
		});
		expect(directRes.status).toBe(204);
	});

	it("preserves verified-incarnation D2 restart in subscribe() and keeps [DONE] for AI SDK", async () => {
		const ts = new Date(1_700_000_000_000);
		let phase: "inc1" | "inc2" = "inc1";
		const makeHandle = () => {
			let reconnectCount = 0;
			let step = 0;
			return {
				async checkTail() {
					return { tail: { seqNum: phase === "inc1" ? 2 : 3, timestamp: ts } };
				},
				async read(input?: { start?: { from?: { seqNum?: number } } }) {
					const from = input?.start?.from?.seqNum ?? 0;
					if (from === 0) {
						return {
							records: [
								readRecord({
									seqNum: 0,
									body: phase === "inc1" ? "claim-inc1" : "claim-inc2",
									headers: [["", "fence"]],
									timestamp: ts,
								}),
							],
						};
					}
					return { records: [] };
				},
				async readSession(input?: { start?: { from?: { seqNum?: number } } }) {
					const startSeq = input?.start?.from?.seqNum ?? 0;
					if (phase === "inc2") {
						const all = [
							readRecord({
								seqNum: 0,
								body: "claim-inc2",
								headers: [["", "fence"]],
								timestamp: ts,
							}),
							readRecord({
								seqNum: 1,
								body: JSON.stringify({ type: "inc2", seq: 1 }),
								timestamp: ts,
							}),
							readRecord({
								seqNum: 2,
								body: JSON.stringify({ type: "inc2", seq: 2 }),
								timestamp: ts,
							}),
						].filter((r) => r.seqNum >= startSeq);
						const stream = new ReadableStream<ReadRecord<"string">>({
							start(controller) {
								for (const record of all) controller.enqueue(record);
								controller.close();
							},
						});
						return Object.assign(stream, { reconnects: () => 0 });
					}
					const stream = new ReadableStream<ReadRecord<"string">>(
						{
							pull(controller) {
								step += 1;
								if (step === 1) {
									controller.enqueue(
										readRecord({
											seqNum: 1,
											body: JSON.stringify({ type: "inc1", seq: 1 }),
											timestamp: ts,
										}),
									);
									return;
								}
								if (step === 2) {
									phase = "inc2";
									reconnectCount = 1;
									controller.enqueue(
										readRecord({
											seqNum: 2,
											body: JSON.stringify({ type: "inc2", seq: 2 }),
											timestamp: ts,
										}),
									);
									return;
								}
								controller.close();
							},
						},
						{ highWaterMark: 0 },
					);
					return Object.assign(stream, {
						reconnects: () => reconnectCount,
					});
				},
				async close() {},
			};
		};

		const fakeS2 = {
			basin: () => ({ stream: () => makeHandle() }),
		} as unknown as S2;

		const anthropicChat = createChat<{ type: string; seq: number }>(
			{ waitUntil: null, basin: "test", s2: fakeS2, mode: "session" },
			{
				makeErrorChunk: () => ({ type: "error", seq: -1 }),
				responseHeaders: { "Content-Type": "text/event-stream" },
			},
		);

		const urls: string[] = [];
		const fetchMock: typeof fetch = async (input) => {
			const url = String(input);
			urls.push(url);
			if (urls.length > 2) return new Response(null, { status: 204 });
			const from = new URL(url, "http://example.test").searchParams.get("from");
			return anthropicChat.replay("s", {
				live: true,
				fromSeqNum: from ?? undefined,
			});
		};

		const received: unknown[] = [];
		for await (const chunk of subscribe({
			url: "/stream",
			fetch: fetchMock,
			reconnectBackoffMs: [0],
		})) {
			received.push(chunk);
		}
		expect(received).toEqual([
			{ type: "inc1", seq: 1 },
			{ type: "inc2", seq: 1 },
			{ type: "inc2", seq: 2 },
		]);
		expect(urls).toHaveLength(3);
		expect(urls[1]).toMatch(/^\/stream\?from=[0-9a-f]{16}%3A2$/);

		// AI SDK adapter (sseTerminator: "data: [DONE]\n\n") must NOT emit an
		// empty-data `event: s2-expired` frame on unverified incarnation mismatch.
		let aiRecreated = false;
		const aiS2 = {
			basin: () => ({
				stream: () => ({
					async read() {
						return aiRecreated
							? {
									records: [
										readRecord({
											seqNum: 0,
											body: "new-claim",
											headers: [["", "fence"]],
											timestamp: ts,
										}),
									],
								}
							: {
									records: [
										readRecord({
											seqNum: 5,
											body: JSON.stringify({ type: "text-delta", delta: "hi" }),
											timestamp: ts,
										}),
									],
								};
					},
					async readSession() {
						let step = 0;
						let reconnects = 0;
						const stream = new ReadableStream<ReadRecord<"string">>(
							{
								pull(controller) {
									step += 1;
									if (step === 1) {
										controller.enqueue(
											readRecord({
												seqNum: 5,
												body: JSON.stringify({
													type: "text-delta",
													delta: "hi",
												}),
												timestamp: ts,
											}),
										);
										return;
									}
									if (step === 2) {
										aiRecreated = true;
										reconnects = 1;
										controller.enqueue(
											readRecord({
												seqNum: 6,
												body: JSON.stringify({
													type: "text-delta",
													delta: "leaked",
												}),
												timestamp: ts,
											}),
										);
										return;
									}
									controller.close();
								},
							},
							{ highWaterMark: 0 },
						);
						return Object.assign(stream, { reconnects: () => reconnects });
					},
					async close() {},
				}),
			}),
		} as unknown as S2;

		const aiChat = createChat<{ type: string; delta: string }>(
			{ waitUntil: null, basin: "test", s2: aiS2, mode: "session" },
			{
				makeErrorChunk: () => ({ type: "error", delta: "" }),
				responseHeaders: { "Content-Type": "text/event-stream" },
				sseTerminator: "data: [DONE]\n\n",
			},
		);
		const aiBody = await (await aiChat.replay("s", { live: true })).text();
		expect(aiBody).toContain("id: 0:6");
		expect(aiBody).toContain("data: [DONE]");
		expect(aiBody).not.toContain("event: s2-expired");
		expect(aiBody).not.toContain("leaked");
	});
});

describe("toAbortableAsyncIterable", () => {
	it("does not hang on abort when paused at yield or while iterator.return() is already in flight (bug_60882f2b)", async () => {
		const runCase = async (abortDuringReturn: boolean) => {
			const abort = new AbortController();
			let releaseReturn!: () => void;
			const returnStall = new Promise<void>((resolve) => {
				releaseReturn = resolve;
			});
			let returnStarted!: () => void;
			const returnInFlight = new Promise<void>((resolve) => {
				returnStarted = resolve;
			});
			const onReturn = vi.fn(async () => {
				returnStarted();
				await returnStall;
				return { done: true as const, value: undefined };
			});

			let calls = 0;
			const source: AsyncIterable<string> = {
				[Symbol.asyncIterator]() {
					return {
						next() {
							calls += 1;
							if (calls === 1) {
								return Promise.resolve({ done: false, value: "first" });
							}
							return Promise.resolve({ done: true, value: undefined });
						},
						return: onReturn,
					};
				},
			};

			const received: string[] = [];
			let timer: ReturnType<typeof setTimeout> | undefined;
			try {
				const drain = (async () => {
					for await (const chunk of toAbortableAsyncIterable(
						source,
						abort.signal,
					)) {
						received.push(chunk);
						if (abortDuringReturn) {
							break;
						}
						abort.abort();
					}
				})();

				if (abortDuringReturn) {
					await returnInFlight;
					abort.abort();
				}

				const outcome = await Promise.race([
					drain.then(() => "settled" as const),
					new Promise<"timed_out">((resolve) => {
						timer = setTimeout(() => resolve("timed_out"), 500);
					}),
				]);
				expect(outcome).toBe("settled");
				expect(received).toEqual(["first"]);
				expect(onReturn).toHaveBeenCalledOnce();
			} finally {
				clearTimeout(timer);
				releaseReturn();
			}
		};

		await runCase(false);
		await runCase(true);
	}, 2_000);
});
