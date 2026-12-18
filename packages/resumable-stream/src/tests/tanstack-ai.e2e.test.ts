import {
	AppendInput,
	AppendRecord,
	S2,
	S2Environment,
} from "@s2-dev/streamstore";
import {
	RUN_CANCEL_REASON,
	resumeServerSentEventsResponse,
	type StreamChunk,
	toServerSentEventsResponse,
} from "@tanstack/ai";
import { fetchServerSentEvents } from "@tanstack/ai-client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { dataRecords } from "../protocol.js";
import {
	cancelRun,
	type S2StreamOptions,
	s2Stream,
} from "../tanstack-ai/index.js";

const describeIf = process.env.S2_ACCESS_TOKEN ? describe : describe.skip;

interface Event {
	id: string | undefined;
	chunk: StreamChunk;
}

function parseSse(text: string): Event[] {
	return text
		.split("\n\n")
		.filter((block) => block.trim().length > 0)
		.map((block) => {
			let id: string | undefined;
			let data = "";
			for (const line of block.split("\n")) {
				if (line.startsWith("id: ")) id = line.slice(4);
				else if (line.startsWith("data: ")) data += line.slice(6);
			}
			return { id, chunk: JSON.parse(data) as StreamChunk };
		});
}

/** Reads SSE events until the body ends or `count` events arrive. */
async function readEvents(
	response: Response,
	count = Infinity,
): Promise<Event[]> {
	const reader = response.body!.getReader();
	const decoder = new TextDecoder();
	let text = "";
	try {
		while (parseSse(text).length < count) {
			const { done, value } = await reader.read();
			if (done) break;
			text += decoder.decode(value, { stream: true });
		}
	} finally {
		await reader.cancel().catch(() => {});
	}
	const events = parseSse(text);
	return Number.isFinite(count) ? events.slice(0, count) : events;
}

const types = (events: Event[]) => events.map((event) => event.chunk.type);

function turn(runId: string, text: string): StreamChunk[] {
	const timestamp = Date.now();
	return [
		{ type: "RUN_STARTED", runId, threadId: "t1", timestamp },
		{
			type: "TEXT_MESSAGE_START",
			messageId: "m1",
			role: "assistant",
			timestamp,
		},
		{ type: "TEXT_MESSAGE_CONTENT", messageId: "m1", delta: text, timestamp },
		{ type: "TEXT_MESSAGE_END", messageId: "m1", timestamp },
		{
			type: "RUN_FINISHED",
			runId,
			threadId: "t1",
			finishReason: "stop",
			timestamp,
		},
	] as StreamChunk[];
}

/** A source whose chunks are pushed by the test. */
function controlledSource() {
	const queue: Array<StreamChunk | null> = [];
	let wake: (() => void) | undefined;
	return {
		push(chunk: StreamChunk | null) {
			queue.push(chunk);
			wake?.();
		},
		async *stream(): AsyncIterable<StreamChunk> {
			for (;;) {
				while (queue.length === 0) {
					await new Promise<void>((resolve) => {
						wake = resolve;
					});
				}
				const chunk = queue.shift()!;
				if (chunk === null) return;
				yield chunk;
			}
		},
	};
}

async function* fromChunks(chunks: StreamChunk[]): AsyncIterable<StreamChunk> {
	yield* chunks;
}

const post = (runId: string, lastEventId?: string) =>
	new Request("http://localhost/api/chat", {
		method: "POST",
		headers: {
			"X-Run-Id": runId,
			...(lastEventId ? { "Last-Event-ID": lastEventId } : {}),
		},
	});
const get = (runId: string, offset: string) =>
	new Request(
		`http://localhost/api/chat?runId=${encodeURIComponent(runId)}&offset=${offset}`,
	);

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describeIf("s2Stream (TanStack AI durability on S2)", () => {
	let s2: S2;
	let options: S2StreamOptions;
	const basin = `tanstack-${Math.random().toString(36).slice(2, 10)}`;
	const newRunId = () => `run-${Math.random().toString(36).slice(2, 10)}`;

	beforeAll(async () => {
		s2 = new S2(S2Environment.parse() as { accessToken: string });
		await s2.basins.create({ basin, config: { createStreamOnAppend: true } });
		options = { s2, basin };
	});

	afterAll(async () => {
		await s2.basins.delete({ basin }).catch(() => {});
		await s2.close();
	});

	it("records a run, then replays it from the start, after an offset, and as a snapshot", async () => {
		const runId = newRunId();
		const live = await readEvents(
			toServerSentEventsResponse(fromChunks(turn(runId, "hello")), {
				durability: { adapter: s2Stream(post(runId), options) },
			}),
		);
		expect(types(live)).toEqual([
			"CUSTOM",
			"RUN_STARTED",
			"TEXT_MESSAGE_START",
			"TEXT_MESSAGE_CONTENT",
			"TEXT_MESSAGE_END",
			"RUN_FINISHED",
		]);
		expect(live.every((event) => event.id !== undefined)).toBe(true);

		const joined = await readEvents(
			resumeServerSentEventsResponse({
				adapter: s2Stream(get(runId, "-1"), options),
			}),
		);
		expect(joined).toEqual(live);

		// A reconnect sends the last id it saw and gets only what came after.
		const resumed = await readEvents(
			resumeServerSentEventsResponse({
				adapter: s2Stream(post(runId, live[2]!.id), options),
			}),
		);
		expect(resumed).toEqual(live.slice(3));

		// A snapshot holds the stored chunks; core adds wire-only metadata on send.
		const snapshot = await s2Stream({ runId }, options).snapshot();
		expect(snapshot.map(({ offset }) => offset)).toEqual(
			live.map((event) => event.id),
		);
		expect(snapshot.map(({ chunk }) => chunk.type)).toEqual(types(live));
	});

	it("keeps reading past an intermediate RUN_FINISHED until the producer closes", async () => {
		const runId = newRunId();
		const timestamp = Date.now();
		const chunks = [
			{ type: "RUN_STARTED", runId, threadId: "t1", timestamp },
			{
				type: "RUN_FINISHED",
				runId,
				threadId: "t1",
				finishReason: "tool_calls",
				timestamp,
			},
			{ type: "RUN_STARTED", runId, threadId: "t1", timestamp },
			{
				type: "RUN_FINISHED",
				runId,
				threadId: "t1",
				finishReason: "stop",
				timestamp,
			},
		] as StreamChunk[];
		await readEvents(
			toServerSentEventsResponse(fromChunks(chunks), {
				durability: { adapter: s2Stream(post(runId), options) },
			}),
		);

		const joined = await readEvents(
			resumeServerSentEventsResponse({
				adapter: s2Stream(get(runId, "-1"), options),
			}),
		);
		expect(types(joined)).toEqual([
			"CUSTOM",
			"RUN_STARTED",
			"RUN_FINISHED",
			"RUN_STARTED",
			"RUN_FINISHED",
		]);
	});

	it("lets a join tail a run that is still producing", async () => {
		const runId = newRunId();
		const source = controlledSource();
		const producing = readEvents(
			toServerSentEventsResponse(source.stream(), {
				durability: { adapter: s2Stream(post(runId), options), batchWaitMs: 0 },
			}),
		);
		const [started, ...rest] = turn(runId, "streamed");
		source.push(started!);
		await sleep(200);
		const joining = readEvents(
			resumeServerSentEventsResponse({
				adapter: s2Stream(get(runId, "-1"), options),
			}),
		);
		await sleep(200);
		for (const chunk of rest) source.push(chunk);
		source.push(null);

		const [live, joined] = await Promise.all([producing, joining]);
		expect(joined).toEqual(live);
		expect(types(joined).at(-1)).toBe("RUN_FINISHED");
	});

	it("round-trips a chunk larger than one S2 record", async () => {
		const runId = newRunId();
		const big = "x".repeat(3 * 1024 * 1024);
		const chunks = turn(runId, big);
		const live = await readEvents(
			toServerSentEventsResponse(fromChunks(chunks), {
				durability: { adapter: s2Stream(post(runId), options) },
			}),
		);
		const joined = await readEvents(
			resumeServerSentEventsResponse({
				adapter: s2Stream(get(runId, "-1"), options),
			}),
		);
		expect(joined).toEqual(live);
		const content = joined.find(
			(event) => event.chunk.type === "TEXT_MESSAGE_CONTENT",
		);
		expect((content?.chunk as { delta: string }).delta).toHaveLength(
			big.length,
		);
	});

	it("cancels a run from another client and aborts its producer", async () => {
		const runId = newRunId();
		const source = controlledSource();
		const abortController = new AbortController();
		const producing = readEvents(
			toServerSentEventsResponse(source.stream(), {
				abortController,
				durability: {
					adapter: s2Stream(post(runId), { ...options, abortController }),
					batchWaitMs: 0,
				},
			}),
		);
		source.push(turn(runId, "")[0]!);
		await sleep(300);

		const otherHost = new S2(S2Environment.parse() as { accessToken: string });
		try {
			expect(await cancelRun(runId, { s2: otherHost, basin })).toBe(true);
			expect(await cancelRun(runId, { s2: otherHost, basin })).toBe(false);
		} finally {
			await otherHost.close();
		}

		const deadline = Date.now() + 5_000;
		while (!abortController.signal.aborted && Date.now() < deadline)
			await sleep(50);
		expect(abortController.signal.reason).toBe(RUN_CANCEL_REASON);
		source.push(null);
		await producing;

		const joined = await readEvents(
			resumeServerSentEventsResponse({
				adapter: s2Stream(get(runId, "-1"), options),
			}),
		);
		expect(types(joined)).toEqual(["CUSTOM", "RUN_STARTED", "RUN_ERROR"]);
		expect(joined.at(-1)!.chunk).toMatchObject({ code: "aborted" });
	});

	it("cancels a run before it starts, so the model never runs", async () => {
		const runId = newRunId();
		expect(await cancelRun(runId, options)).toBe(true);
		let pulled = false;
		async function* model(): AsyncIterable<StreamChunk> {
			pulled = true;
			yield* turn(runId, "too late");
		}
		const live = await readEvents(
			toServerSentEventsResponse(model(), {
				durability: { adapter: s2Stream(post(runId), options) },
			}),
		);
		expect(pulled).toBe(false);
		expect(types(live)).toEqual(["RUN_ERROR"]);
		expect(live[0]!.chunk).toMatchObject({
			message: expect.stringMatching(/was cancelled or already ended/),
		});
	});

	it("ends a run whose producer died, once, for every reader", async () => {
		const runId = newRunId();
		// What a producer leaves behind if it dies mid-run: a claim and some
		// chunks, with no end and no more heartbeats.
		const stream = s2.basin(basin).stream(`tanstack-ai/runs/${runId}`);
		await stream.append(
			AppendInput.create([AppendRecord.fence("run-dead")], {
				fencingToken: "",
				matchSeqNum: 0,
			}),
		);
		await stream.append(
			AppendInput.create(
				turn(runId, "partial")
					.slice(0, 3)
					.flatMap((chunk) => dataRecords(JSON.stringify(chunk))),
				{ fencingToken: "run-dead" },
			),
		);

		const readers = [1, 2].map(() =>
			readEvents(
				resumeServerSentEventsResponse({
					adapter: s2Stream(get(runId, "-1"), { ...options, leaseMs: 1_000 }),
				}),
			),
		);
		const results = await Promise.all(readers);
		for (const events of results) {
			expect(types(events)).toEqual([
				"RUN_STARTED",
				"TEXT_MESSAGE_START",
				"TEXT_MESSAGE_CONTENT",
				"RUN_ERROR",
			]);
			expect(events.at(-1)!.chunk).toMatchObject({ code: "producer_lost" });
		}
		const stored = await s2Stream({ runId }, options).snapshot();
		expect(
			stored.filter(({ chunk }) => chunk.type === "RUN_ERROR"),
		).toHaveLength(1);
		await stream.close();
	}, 15_000);

	it("keeps a quiet run alive with heartbeats", async () => {
		const runId = newRunId();
		const source = controlledSource();
		const leaseMs = 1_500;
		const producing = readEvents(
			toServerSentEventsResponse(source.stream(), {
				durability: {
					adapter: s2Stream(post(runId), { ...options, leaseMs }),
					batchWaitMs: 0,
				},
			}),
		);
		const [started, ...rest] = turn(runId, "after a long tool call");
		source.push(started!);
		const joining = readEvents(
			resumeServerSentEventsResponse({
				adapter: s2Stream(get(runId, "-1"), { ...options, leaseMs }),
			}),
		);
		await sleep(4 * leaseMs);
		for (const chunk of rest) source.push(chunk);
		source.push(null);

		const [live, joined] = await Promise.all([producing, joining]);
		expect(types(joined)).not.toContain("RUN_ERROR");
		expect(joined).toEqual(live);
	}, 15_000);

	it("refuses a second producer for the same run", async () => {
		const runId = newRunId();
		await readEvents(
			toServerSentEventsResponse(fromChunks(turn(runId, "first")), {
				durability: { adapter: s2Stream(post(runId), options) },
			}),
		);
		const second = await readEvents(
			toServerSentEventsResponse(fromChunks(turn(runId, "second")), {
				durability: { adapter: s2Stream(post(runId), options) },
			}),
		);
		expect(types(second)).toEqual(["RUN_ERROR"]);

		const joined = await readEvents(
			resumeServerSentEventsResponse({
				adapter: s2Stream(get(runId, "-1"), options),
			}),
		);
		const content = joined.find(
			(event) => event.chunk.type === "TEXT_MESSAGE_CONTENT",
		);
		expect((content?.chunk as { delta: string }).delta).toBe("first");
	});

	it("works with TanStack's stock client across a dropped connection", async () => {
		const runId = newRunId();
		const words = ["one ", "two ", "three ", "four ", "five"];
		async function* slowTurn(): AsyncIterable<StreamChunk> {
			const [started, messageStart, , messageEnd, finished] = turn(runId, "");
			yield started!;
			yield messageStart!;
			for (const delta of words) {
				await sleep(50);
				yield {
					type: "TEXT_MESSAGE_CONTENT",
					messageId: "m1",
					delta,
					timestamp: Date.now(),
				} as StreamChunk;
			}
			yield messageEnd!;
			yield finished!;
		}
		/** Passes `keep` SSE events through, then drops the connection. */
		const dropAfter = (response: Response, keep: number): Response => {
			const reader = response.body!.getReader();
			const decoder = new TextDecoder();
			let text = "";
			return new Response(
				new ReadableStream<Uint8Array>({
					async pull(controller) {
						const { done, value } = await reader.read();
						if (done) return controller.close();
						text += decoder.decode(value, { stream: true });
						controller.enqueue(value);
						if (parseSse(text).length >= keep) {
							await reader.cancel();
							controller.error(new TypeError("network connection lost"));
						}
					},
				}),
				{ headers: response.headers },
			);
		};

		const posts: Request[] = [];
		const handle = async (request: Request): Promise<Response> => {
			const durability = s2Stream(request, options);
			if (durability.resumeFrom() !== null) {
				posts.push(request);
				return resumeServerSentEventsResponse({ adapter: durability });
			}
			posts.push(request);
			return dropAfter(
				toServerSentEventsResponse(slowTurn(), {
					durability: { adapter: durability, batchWaitMs: 0 },
				}),
				4,
			);
		};
		const connection = fetchServerSentEvents("http://localhost/api/chat", {
			fetchClient: (input, init) => handle(new Request(input, init)),
			reconnect: { initialDelayMs: 0 },
		});

		const received: StreamChunk[] = [];
		for await (const chunk of connection.connect([], undefined, undefined, {
			runId,
			threadId: "t1",
		} as Parameters<typeof connection.connect>[3])) {
			received.push(chunk);
		}

		expect(posts).toHaveLength(2);
		expect(posts[1]!.headers.get("Last-Event-ID")).toMatch(/^\d+$/);
		const text = received
			.filter((chunk) => chunk.type === "TEXT_MESSAGE_CONTENT")
			.map((chunk) => (chunk as { delta: string }).delta)
			.join("");
		expect(text).toBe(words.join(""));
		expect(received.at(-1)!.type).toBe("RUN_FINISHED");
	});

	it("needs a run id, and fails for an unknown run", async () => {
		expect(() =>
			s2Stream(
				new Request("http://localhost/api/chat", { method: "POST" }),
				options,
			),
		).toThrow(/runId is required/);

		const runId = newRunId();
		const unknown = s2Stream({ runId, offset: "5" }, options);
		await expect(
			(async () => {
				for await (const _ of unknown.read("5")) {
					// no chunks expected
				}
			})(),
		).rejects.toThrow(/Unknown or expired/);

		const joiner = s2Stream(
			{ runId },
			{ ...options, firstChunkDeadlineMs: 300 },
		);
		await expect(
			(async () => {
				for await (const _ of joiner.read("-1")) {
					// no chunks expected
				}
			})(),
		).rejects.toThrow(/produced no data/);
		expect(await s2Stream({ runId }, options).snapshot()).toEqual([]);
	});
});
