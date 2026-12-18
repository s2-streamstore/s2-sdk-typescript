import {
	AppendInput,
	AppendRecord,
	S2,
	S2Environment,
} from "@s2-dev/streamstore";
import {
	chat,
	chatParamsFromRequestBody,
	RUN_CANCEL_REASON,
	resumeHttpResponse,
	resumeServerSentEventsResponse,
	type StreamChunk,
	toHttpResponse,
	toolDefinition,
	toServerSentEventsResponse,
	type UIMessage,
} from "@tanstack/ai";
import { fakeText } from "@tanstack/ai/testing";
import {
	ChatClient,
	type ChatClientPersistence,
	fetchServerSentEvents,
} from "@tanstack/ai-client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { dataRecords } from "../protocol.js";
import { threadConnection } from "../tanstack-ai/client.js";
import {
	cancelRun,
	type S2StreamOptions,
	s2Stream,
	s2Thread,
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

async function waitFor(condition: () => boolean, timeoutMs = 10_000) {
	const deadline = Date.now() + timeoutMs;
	while (!condition()) {
		if (Date.now() > deadline) throw new Error("timed out waiting");
		await sleep(25);
	}
}

const textOf = (message: UIMessage | undefined) =>
	(message?.parts ?? [])
		.map((part) => (part.type === "text" ? part.content : ""))
		.join("");
const lastAssistantText = (client: ChatClient) =>
	textOf(
		client.getMessages().findLast((message) => message.role === "assistant"),
	);
const userTexts = (client: ChatClient) =>
	client
		.getMessages()
		.filter((message) => message.role === "user")
		.map(textOf);

function parseNdjson(text: string): Event[] {
	return text
		.split("\n")
		.filter((line) => line.trim().length > 0)
		.map((line) => JSON.parse(line) as Event);
}

/**
 * An in-process app with the routes from the README: POST and GET /api/chat,
 * GET /api/chat/thread and POST /api/chat/cancel.
 */
function app(
	options: S2StreamOptions,
	model: ReturnType<typeof fakeText>,
	{ threadDelayMs = 0 } = {},
) {
	const handle = async (request: Request): Promise<Response> => {
		const { pathname } = new URL(request.url);
		if (pathname === "/api/chat/thread") {
			return resumeServerSentEventsResponse({
				adapter: s2Thread(request, options),
			});
		}
		if (pathname === "/api/chat/cancel") {
			const { runId } = (await request.json()) as { runId: string };
			await cancelRun(runId, options);
			return new Response(null, { status: 204 });
		}
		if (request.method === "GET") {
			return resumeServerSentEventsResponse({
				adapter: s2Stream(request, options),
			});
		}
		const body = (await request.json()) as { messages: unknown[] };
		const { messages, threadId, runId } = await chatParamsFromRequestBody(body);
		const adapter = s2Stream(request, {
			...options,
			thread: { threadId, messages: body.messages },
		});
		return toServerSentEventsResponse(
			chat({ adapter: model, messages, threadId, runId }),
			{ durability: { adapter, batchWaitMs: 0 } },
		);
	};
	const fetchClient = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const request = new Request(
			new URL(String(input), "http://localhost"),
			init,
		);
		// A slow network on the subscription only.
		if (new URL(request.url).pathname === "/api/chat/thread") {
			await sleep(threadDelayMs);
		}
		return handle(request);
	}) as typeof fetch;
	return { handle, fetchClient };
}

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

	it("replays a real tool-calling run exactly as it streamed live", async () => {
		const runId = newRunId();
		const lookup = toolDefinition({
			name: "lookup",
			description: "Looks up a fact",
			inputSchema: { type: "object", properties: { q: { type: "string" } } },
		}).server(async () => ({ answer: 42 }));
		const model = fakeText();
		model.setResponses([
			{ toolCalls: [{ name: "lookup", input: { q: "life" } }] },
			{ text: "The answer is 42." },
		]);
		const live = await readEvents(
			toServerSentEventsResponse(
				chat({
					adapter: model,
					messages: [{ role: "user", content: "What is the answer?" }],
					tools: [lookup],
					threadId: "t1",
					runId,
				}),
				{ durability: { adapter: s2Stream(post(runId), options) } },
			),
		);
		expect(types(live)).toContain("TOOL_CALL_START");
		expect(types(live)).toContain("TOOL_CALL_RESULT");

		const joined = await readEvents(
			resumeServerSentEventsResponse({
				adapter: s2Stream(get(runId, "-1"), options),
			}),
		);
		expect(joined).toEqual(live);
	});

	it("works over NDJSON as well as SSE", async () => {
		const runId = newRunId();
		const live = parseNdjson(
			await toHttpResponse(fromChunks(turn(runId, "ndjson")), {
				durability: { adapter: s2Stream(post(runId), options) },
			}).text(),
		);
		expect(live.map(({ chunk }) => chunk.type)).toContain("RUN_FINISHED");
		const joined = parseNdjson(
			await resumeHttpResponse({
				adapter: s2Stream(get(runId, "-1"), options),
			}).text(),
		);
		expect(joined).toEqual(live);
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

	it("rejoins a run after a reload, with TanStack's client persistence", async () => {
		const threadId = newRunId();
		const answer = "an answer long enough to still be streaming at the reload";
		const model = fakeText({ tokensPerSecond: 10 });
		model.setResponses([{ text: answer }]);
		const { fetchClient } = app(options, model);
		const store = new Map<string, unknown>();
		const persistence = {
			getItem: (id: string) => structuredClone(store.get(id)),
			setItem: (id: string, state: unknown) => {
				store.set(id, structuredClone(state));
			},
			removeItem: (id: string) => {
				store.delete(id);
			},
		} as ChatClientPersistence;
		// What `useChat` does on mount: create the client and attach it.
		const tab = () => {
			const client = new ChatClient({
				threadId,
				persistence,
				connection: fetchServerSentEvents("http://localhost/api/chat", {
					fetchClient,
				}),
			});
			client.attach();
			return client;
		};

		const before = tab();
		void before.sendMessage("Tell me something").catch(() => {});
		await waitFor(() => lastAssistantText(before).length > 5);
		before.dispose();

		const after = tab();
		await waitFor(() => lastAssistantText(after) === answer, 20_000);
		expect(userTexts(after)).toEqual(["Tell me something"]);
		after.dispose();
	}, 30_000);

	it("lets every client on a thread follow it live, prompts included", async () => {
		const threadId = newRunId();
		const model = fakeText({ tokensPerSecond: 200 });
		model.setResponses([{ text: "Hello from S2." }, { text: "Second reply." }]);
		const { fetchClient } = app(options, model);
		const tab = (fromStart = false) =>
			new ChatClient({
				threadId,
				connection: threadConnection("http://localhost/api/chat", {
					threadId,
					threadUrl: "http://localhost/api/chat/thread",
					fetchClient,
					fromStart,
				}),
			});
		const a = tab();
		const b = tab();
		a.subscribe();
		b.subscribe();
		await sleep(300);

		await a.sendMessage("Hi from tab A");
		await waitFor(() => lastAssistantText(b) === "Hello from S2.");
		expect(userTexts(b)).toEqual(["Hi from tab A"]);

		await b.sendMessage("Hi from tab B");
		await waitFor(() => lastAssistantText(a) === "Second reply.");
		expect(userTexts(a)).toEqual(["Hi from tab A", "Hi from tab B"]);
		expect(a.getMessages().map(textOf)).toEqual(b.getMessages().map(textOf));

		// A tab opened later rebuilds the whole conversation from S2.
		const c = tab(true);
		c.subscribe();
		await waitFor(() => lastAssistantText(c) === "Second reply.");
		expect(c.getMessages().map(textOf)).toEqual(a.getMessages().map(textOf));
		a.dispose();
		b.dispose();
		c.dispose();
	}, 30_000);

	it("resumes a thread from its last event after a drop", async () => {
		const threadId = newRunId();
		for (const text of ["first", "second"]) {
			const runId = newRunId();
			await readEvents(
				toServerSentEventsResponse(fromChunks(turn(runId, text)), {
					durability: {
						adapter: s2Stream(post(runId), {
							...options,
							thread: {
								threadId,
								messages: [{ id: runId, role: "user", content: text }],
							},
						}),
					},
				}),
			);
		}
		const threadGet = (offset: string, lastEventId?: string) =>
			new Request(
				`http://localhost/api/chat/thread?threadId=${threadId}&offset=${offset}`,
				{ headers: lastEventId ? { "Last-Event-ID": lastEventId } : {} },
			);
		// From before the first run: a ready event, then per run its prompt
		// snapshot, the run.accepted event and 5 chunks.
		const all = await readEvents(
			resumeServerSentEventsResponse({
				adapter: s2Thread(threadGet("0"), options),
			}),
			15,
		);
		expect(
			types(all).filter((type) => type === "MESSAGES_SNAPSHOT"),
		).toHaveLength(2);

		const resumed = await readEvents(
			resumeServerSentEventsResponse({
				adapter: s2Thread(threadGet("0", all[5]!.id), options),
			}),
			all.length - 5,
		);
		// The resume starts where it left off, then continues exactly.
		expect(resumed[0]!.id).toBe(all[5]!.id);
		expect(resumed.slice(1)).toEqual(all.slice(6));
	});

	it("never misses a fast run behind a slow subscription", async () => {
		const threadId = newRunId();
		const model = fakeText();
		model.setResponses([{ text: "Quick." }]);
		const { fetchClient } = app(options, model, { threadDelayMs: 300 });
		const client = new ChatClient({
			threadId,
			connection: threadConnection("http://localhost/api/chat", {
				threadId,
				threadUrl: "http://localhost/api/chat/thread",
				fetchClient,
			}),
		});
		await client.sendMessage("Hi");
		expect(lastAssistantText(client)).toBe("Quick.");
		expect(client.getIsLoading()).toBe(false);
		client.dispose();
	}, 15_000);

	it("does not end a send on a run from the transcript", async () => {
		const threadId = newRunId();
		const model = fakeText({ tokensPerSecond: 50 });
		model.setResponses([{ text: "First reply." }, { text: "A new reply." }]);
		const fast = app(options, model);
		const writer = new ChatClient({
			threadId,
			connection: threadConnection("http://localhost/api/chat", {
				threadId,
				threadUrl: "http://localhost/api/chat/thread",
				fetchClient: fast.fetchClient,
			}),
		});
		await writer.sendMessage("First");
		writer.dispose();

		// A new tab that sends while its transcript is still loading.
		const slow = app(options, model, { threadDelayMs: 300 });
		const tab = new ChatClient({
			threadId,
			connection: threadConnection("http://localhost/api/chat", {
				threadId,
				threadUrl: "http://localhost/api/chat/thread",
				fetchClient: slow.fetchClient,
				fromStart: true,
			}),
		});
		await tab.sendMessage("Second");
		expect(lastAssistantText(tab)).toBe("A new reply.");
		expect(tab.getIsLoading()).toBe(false);
		tab.dispose();
	}, 20_000);

	it("lists each run on its thread once, one run at a time", async () => {
		const threadId = newRunId();
		const thread = s2.basin(basin).stream(`tanstack-ai/threads/${threadId}`);
		const runA = newRunId();
		// A listing whose reply was lost: it is stored, the producer does not know.
		await thread.append(
			AppendInput.create(dataRecords(JSON.stringify({ runId: runA })), {
				matchSeqNum: 0,
			}),
		);
		const source = controlledSource();
		const producingA = readEvents(
			toServerSentEventsResponse(source.stream(), {
				durability: {
					adapter: s2Stream(post(runA), { ...options, thread: { threadId } }),
					batchWaitMs: 0,
				},
			}),
		);
		await sleep(300);

		// While A runs, another run on the thread is refused.
		const runB = newRunId();
		const refused = await readEvents(
			toServerSentEventsResponse(fromChunks(turn(runB, "B")), {
				durability: {
					adapter: s2Stream(post(runB), { ...options, thread: { threadId } }),
				},
			}),
		);
		expect(types(refused)).toEqual(["RUN_ERROR"]);
		expect(refused[0]!.chunk).toMatchObject({
			message: expect.stringMatching(/already has a run in progress/),
		});

		for (const chunk of turn(runA, "A")) source.push(chunk);
		source.push(null);
		await producingA;
		const runC = newRunId();
		await readEvents(
			toServerSentEventsResponse(fromChunks(turn(runC, "C")), {
				durability: {
					adapter: s2Stream(post(runC), { ...options, thread: { threadId } }),
				},
			}),
		);

		const listed = (
			await thread.read({ start: { from: { seqNum: 0 } } }, { as: "string" })
		).records.map(
			(record) => (JSON.parse(record.body) as { runId: string }).runId,
		);
		expect(listed).toEqual([runA, runC]);
		await thread.close();
	}, 15_000);

	it("reads a run from its start when a join at 'now' arrives before it", async () => {
		const runId = newRunId();
		const joining = readEvents(
			resumeServerSentEventsResponse({
				adapter: s2Stream(get(runId, "now"), options),
			}),
		);
		await sleep(100);
		await readEvents(
			toServerSentEventsResponse(fromChunks(turn(runId, "late")), {
				durability: { adapter: s2Stream(post(runId), options) },
			}),
		);
		expect(types(await joining)).toEqual([
			"CUSTOM",
			"RUN_STARTED",
			"TEXT_MESSAGE_START",
			"TEXT_MESSAGE_CONTENT",
			"TEXT_MESSAGE_END",
			"RUN_FINISHED",
		]);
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
