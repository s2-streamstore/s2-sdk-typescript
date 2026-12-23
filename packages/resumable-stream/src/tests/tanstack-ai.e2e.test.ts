import http from "node:http";
import net, { type AddressInfo } from "node:net";
import {
	AppendInput,
	AppendRecord,
	S2,
	S2Environment,
	ServerError,
} from "@s2-dev/streamstore";
import {
	chat,
	chatParamsFromRequestBody,
	RUN_CANCEL_REASON,
	resumeHttpResponse,
	resumeJsonResponse,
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
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { dataRecords, terminalFenceToken } from "../protocol.js";
import {
	cancelRun,
	type S2StreamOptions,
	s2Stream,
} from "../tanstack-ai/index.js";
import { waitFor } from "./helpers.js";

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

/** Reads SSE events until the body ends, adding each to `received` as it arrives. */
async function readEvents(
	response: Response,
	received: Event[] = [],
): Promise<Event[]> {
	const reader = response.body!.getReader();
	const decoder = new TextDecoder();
	let text = "";
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			text += decoder.decode(value, { stream: true });
			received.push(...parseSse(text).slice(received.length));
		}
	} finally {
		await reader.cancel().catch(() => {});
	}
	return received;
}

const types = (events: Event[]): string[] =>
	events.map((event) => event.chunk.type);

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

/** A TCP proxy to S2 whose connections can be cut, with new ones refused for a while. */
async function cuttableProxy() {
	const upstream = new URL(process.env.S2_BASIN_ENDPOINT!);
	const sockets = new Set<net.Socket>();
	let downUntil = 0;
	const server = net.createServer((socket) => {
		if (Date.now() < downUntil) {
			socket.destroy();
			return;
		}
		const remote = net.connect(Number(upstream.port), upstream.hostname);
		for (const end of [socket, remote]) {
			sockets.add(end);
			end.on("close", () => sockets.delete(end));
			end.on("error", () => {});
		}
		socket.pipe(remote).pipe(socket);
		socket.on("close", () => remote.destroy());
		remote.on("close", () => socket.destroy());
	});
	await new Promise<void>((resolve) => server.listen(0, resolve));
	const url = `http://localhost:${(server.address() as AddressInfo).port}`;
	// One attempt per call: any outage outlasts the SDK's retries.
	const client = new S2({
		accessToken: process.env.S2_ACCESS_TOKEN!,
		endpoints: { account: url, basin: url },
		retry: { maxAttempts: 1 },
	});
	const s2 = {
		basin: (name: string) => ({
			stream: (stream: string) =>
				client.basin(name).stream(stream, { forceTransport: "fetch" }),
		}),
	} as unknown as S2;
	return {
		s2,
		cut(ms: number) {
			downUntil = Date.now() + ms;
			for (const socket of sockets) socket.destroy();
		},
		close: async () => {
			for (const socket of sockets) socket.destroy();
			server.close();
			await client.close();
		},
	};
}

/** A chunk body larger than S2's 1 MiB per read, so it spans records. */
const LARGE_TEXT = "x".repeat(3 * 1024 * 1024);

/** The header of the record that follows a run's final chunk. */
const FINAL_MARKER = "s2-final";

/** The header every heartbeat record carries. */
const HEARTBEAT_MARKER = "s2-heartbeat";

/**
 * What a producer leaves behind if it dies mid-run: its claim and some
 * chunks, with no close and no more heartbeats.
 */
async function writeAbandonedRun(
	s2: S2,
	basin: string,
	runId: string,
	chunks: StreamChunk[],
) {
	const stream = s2.basin(basin).stream(`tanstack-ai/runs/${runId}`);
	try {
		await stream.append(
			AppendInput.create([AppendRecord.fence("run-dead")], {
				fencingToken: "",
				matchSeqNum: 0,
			}),
		);
		for (const record of chunks.flatMap((chunk) =>
			dataRecords(JSON.stringify(chunk)),
		)) {
			await stream.append(
				AppendInput.create([record], { fencingToken: "run-dead" }),
			);
		}
	} finally {
		await stream.close();
	}
}

/**
 * A proxy to a plain-HTTP S2 that passes requests containing `marker` on, then
 * drops their replies, `times` times. After each drop it also fails the next
 * `failedReads` reads, so the writer cannot learn what landed either.
 */
async function proxyDroppingReplyTo(
	marker: string,
	times: number,
	retry?: { maxAttempts: number },
	failedReads = 0,
) {
	const upstream = new URL(process.env.S2_BASIN_ENDPOINT!);
	let dropped = 0;
	let readsToFail = 0;
	const server = http.createServer((req, res) => {
		if (req.method === "GET" && readsToFail > 0) {
			readsToFail -= 1;
			req.socket.destroy();
			return;
		}
		const parts: Buffer[] = [];
		req.on("data", (part) => parts.push(part));
		req.on("end", () => {
			const body = Buffer.concat(parts);
			const forward = http.request(
				{
					host: upstream.hostname,
					port: upstream.port,
					method: req.method,
					path: req.url,
					headers: req.headers,
				},
				(upstreamRes) => {
					const reply: Buffer[] = [];
					upstreamRes.on("data", (part) => reply.push(part));
					upstreamRes.on("end", () => {
						if (dropped < times && body.toString("latin1").includes(marker)) {
							dropped += 1;
							readsToFail += failedReads;
							req.socket.destroy();
							return;
						}
						res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
						res.end(Buffer.concat(reply));
					});
				},
			);
			forward.end(body);
		});
	});
	await new Promise<void>((resolve) => server.listen(0, resolve));
	const url = `http://localhost:${(server.address() as AddressInfo).port}`;
	const client = new S2({
		accessToken: process.env.S2_ACCESS_TOKEN!,
		endpoints: { account: url, basin: url },
		retry,
	});
	// Through the proxy on every runtime: no HTTP/2 sessions to cut instead.
	const s2 = {
		basin: (name: string) => ({
			stream: (stream: string) =>
				client.basin(name).stream(stream, { forceTransport: "fetch" }),
		}),
	} as unknown as S2;
	return {
		s2,
		dropped: () => dropped,
		close: async () => {
			server.close();
			await client.close();
		},
	};
}

/** A client for `s2` that counts the tail checks its streams have finished. */
function countingTailChecks(s2: S2) {
	let checks = 0;
	const client = {
		basin: (name: string) => ({
			stream: (stream: string) =>
				new Proxy(s2.basin(name).stream(stream), {
					get(target, property) {
						if (property === "checkTail") {
							return (...args: Parameters<typeof target.checkTail>) =>
								target.checkTail(...args).finally(() => {
									checks += 1;
								});
						}
						const value = Reflect.get(target, property, target);
						return typeof value === "function" ? value.bind(target) : value;
					},
				}),
		}),
	} as unknown as S2;
	return { s2: client, checks: () => checks };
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
 * and POST /api/chat/cancel.
 */
function app(options: S2StreamOptions, model: ReturnType<typeof fakeText>) {
	const handle = async (request: Request): Promise<Response> => {
		const { pathname } = new URL(request.url);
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
		const abortController = new AbortController();
		const adapter = s2Stream(request, { ...options, abortController });
		const body = await request.json();
		const { messages, threadId, runId } = await chatParamsFromRequestBody(body);
		return toServerSentEventsResponse(
			chat({ adapter: model, messages, threadId, runId, abortController }),
			{ abortController, durability: { adapter, batchWaitMs: 0 } },
		);
	};
	const fetchClient = ((input: RequestInfo | URL, init?: RequestInit) =>
		handle(
			new Request(new URL(String(input), "http://localhost"), init),
		)) as typeof fetch;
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
		const live: Event[] = [];
		const producing = readEvents(
			toServerSentEventsResponse(source.stream(), {
				durability: { adapter: s2Stream(post(runId), options), batchWaitMs: 0 },
			}),
			live,
		);
		const [started, ...rest] = turn(runId, "streamed");
		source.push(started!);
		// A live event is stored before it is sent.
		await waitFor(() => types(live).includes("RUN_STARTED"));
		const joined: Event[] = [];
		const joining = readEvents(
			resumeServerSentEventsResponse({
				adapter: s2Stream(get(runId, "-1"), options),
			}),
			joined,
		);
		await waitFor(() => types(joined).includes("RUN_STARTED"));
		for (const chunk of rest) source.push(chunk);
		source.push(null);

		await Promise.all([producing, joining]);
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

	it("cancels a run from another host, the way TanStack's own cancel does", async () => {
		const runId = newRunId();
		const source = controlledSource();
		const abortController = new AbortController();
		const live: Event[] = [];
		const producing = readEvents(
			toServerSentEventsResponse(source.stream(), {
				abortController,
				durability: {
					adapter: s2Stream(post(runId), { ...options, abortController }),
					batchWaitMs: 0,
				},
			}),
			live,
		);
		// A large chunk first: the cancel must still be seen behind it.
		for (const chunk of turn(runId, LARGE_TEXT).slice(0, 3)) source.push(chunk);
		await waitFor(() => types(live).includes("TEXT_MESSAGE_CONTENT"));

		const otherHost = new S2(S2Environment.parse() as { accessToken: string });
		try {
			expect(await cancelRun(runId, { s2: otherHost, basin })).toBe(true);
			await waitFor(() => abortController.signal.aborted, 5_000);
			expect(abortController.signal.reason).toBe(RUN_CANCEL_REASON);
			source.push(null);
			await producing;
			// TanStack ends the run in the log with its own RUN_ERROR, after
			// everything the live view got.
			const joined = await readEvents(
				resumeServerSentEventsResponse({
					adapter: s2Stream(get(runId, "-1"), options),
				}),
			);
			expect(joined.slice(0, -1)).toEqual(live);
			expect(joined.at(-1)!.chunk).toMatchObject({
				type: "RUN_ERROR",
				message: "Request aborted",
				code: "aborted",
			});
			expect(await cancelRun(runId, { s2: otherHost, basin })).toBe(false);
		} finally {
			await otherHost.close();
		}
	});

	it("cancels a run while it streams, without losing or repeating a chunk", async () => {
		const runId = newRunId();
		const abortController = new AbortController();
		let streamed = 0;
		async function* steady(): AsyncIterable<StreamChunk> {
			const [started, textStart] = turn(runId, "");
			yield started!;
			yield textStart!;
			for (let i = 0; !abortController.signal.aborted; i += 1) {
				streamed = i;
				yield {
					type: "TEXT_MESSAGE_CONTENT",
					messageId: "m1",
					delta: `${i} `,
					timestamp: Date.now(),
				} as StreamChunk;
				await sleep(5);
			}
		}
		const producing = readEvents(
			toServerSentEventsResponse(steady(), {
				abortController,
				durability: {
					adapter: s2Stream(post(runId), { ...options, abortController }),
					batchWaitMs: 0,
				},
			}),
		);
		// Cancel mid-stream, however fast S2 is.
		await waitFor(() => streamed >= 20, 10_000);
		expect(await cancelRun(runId, options)).toBe(true);
		const live = await producing;
		expect(abortController.signal.reason).toBe(RUN_CANCEL_REASON);
		const joined = await readEvents(
			resumeServerSentEventsResponse({
				adapter: s2Stream(get(runId, "-1"), options),
			}),
		);
		expect(joined.slice(0, -1)).toEqual(live);
		expect(joined.at(-1)!.chunk).toMatchObject({
			type: "RUN_ERROR",
			code: "aborted",
		});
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
					adapter: s2Stream(get(runId, "-1"), {
						...options,
						leaseDurationMs: 1_000,
					}),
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

	it("ends a dead producer's run even for readers that only poll briefly", async () => {
		const runId = newRunId();
		await writeAbandonedRun(
			s2,
			basin,
			runId,
			turn(runId, "partial").slice(0, 3),
		);
		await sleep(1_200);
		const lastStored = async () =>
			(await s2Stream({ runId }, options).snapshot()).at(-1)!.chunk;
		// TanStack's JSON transport reads for at most maxWaitMs per poll. The
		// lease runs on S2's clock, which may be ahead of ours: poll until one
		// poll ends the run.
		await waitFor(async () => {
			const poll = await resumeJsonResponse({
				adapter: s2Stream(get(runId, "-1"), {
					...options,
					leaseDurationMs: 1_000,
				}),
				maxWaitMs: 200,
			});
			await poll.text();
			return (await lastStored()).type === "RUN_ERROR";
		}, 5_000);
		expect(await lastStored()).toMatchObject({
			type: "RUN_ERROR",
			code: "producer_lost",
		});
	}, 15_000);

	it("closes a finished run whose close never landed, without adding an error", async () => {
		const reaped = newRunId();
		// A large answer and a large final chunk, then a trim that removes the
		// claim, as retention shorter than the run would: the run's state must
		// depend on none of them.
		const chunks = turn(reaped, LARGE_TEXT);
		chunks[4] = { ...chunks[4]!, result: LARGE_TEXT } as StreamChunk;
		// The real producer writes the run, then dies before its close.
		const producer = s2Stream(post(reaped), {
			...options,
			leaseDurationMs: 1_000,
		});
		await producer.append(chunks.slice(0, 4));
		await producer.append(chunks.slice(4));
		const stream = s2.basin(basin).stream(`tanstack-ai/runs/${reaped}`);
		try {
			await stream.append(AppendInput.create([AppendRecord.trim(1)]));
			// Too late to cancel: the run already finished. Nothing is written.
			const before = await stream.checkTail();
			expect(await cancelRun(reaped, options)).toBe(false);
			expect((await stream.checkTail()).tail.seqNum).toBe(before.tail.seqNum);
		} finally {
			await stream.close();
		}
		const joined = await readEvents(
			resumeServerSentEventsResponse({
				adapter: s2Stream(get(reaped, "-1"), {
					...options,
					leaseDurationMs: 1_000,
				}),
			}),
		);
		expect(types(joined).at(-1)).toBe("RUN_FINISHED");

		const stored = await s2Stream({ runId: reaped }, options).snapshot();
		expect(stored.map(({ chunk }) => chunk.type)).not.toContain("RUN_ERROR");
		const replay = await readEvents(
			resumeServerSentEventsResponse({
				adapter: s2Stream(get(reaped, "-1"), options),
			}),
		);
		expect(types(replay).at(-1)).toBe("RUN_FINISHED");
		expect(await cancelRun(reaped, options)).toBe(false);
	}, 15_000);

	const plainHttp = !process.env.S2_BASIN_ENDPOINT?.startsWith("http://");

	it.skipIf(plainHttp)(
		"recovers when every reply to an append is lost, without a gap or a duplicate",
		async () => {
			// The append lands on all three of the SDK's attempts, and every
			// reply is lost: the SDK gives up not knowing whether it landed.
			const proxy = await proxyDroppingReplyTo("lost-reply-marker", 3, {
				maxAttempts: 3,
			});
			try {
				const runId = newRunId();
				const live = await readEvents(
					toServerSentEventsResponse(
						fromChunks(turn(runId, "lost-reply-marker")),
						{
							durability: {
								adapter: s2Stream(post(runId), { s2: proxy.s2, basin }),
								batchWaitMs: 0,
							},
						},
					),
				);
				expect(proxy.dropped()).toBe(3);
				expect(types(live).at(-1)).toBe("RUN_FINISHED");
				const joined = await readEvents(
					resumeServerSentEventsResponse({
						adapter: s2Stream(get(runId, "-1"), options),
					}),
				);
				expect(joined).toEqual(live);
			} finally {
				await proxy.close();
			}
		},
		30_000,
	);

	it.skipIf(plainHttp)(
		"ends a run once when its final append's reply and read-back are both lost",
		async () => {
			// The final chunk lands, but neither its reply nor the read that
			// would confirm it gets through: TanStack then tries a RUN_ERROR.
			const proxy = await proxyDroppingReplyTo(
				FINAL_MARKER,
				1,
				{ maxAttempts: 1 },
				1,
			);
			try {
				const runId = newRunId();
				await readEvents(
					toServerSentEventsResponse(fromChunks(turn(runId, "done")), {
						durability: {
							adapter: s2Stream(post(runId), { s2: proxy.s2, basin }),
							batchWaitMs: 0,
						},
					}),
				);
				expect(proxy.dropped()).toBe(1);
				const joined = await readEvents(
					resumeServerSentEventsResponse({
						adapter: s2Stream(get(runId, "-1"), options),
					}),
				);
				expect(types(joined)).toEqual([
					"CUSTOM",
					"RUN_STARTED",
					"TEXT_MESSAGE_START",
					"TEXT_MESSAGE_CONTENT",
					"TEXT_MESSAGE_END",
					"RUN_FINISHED",
				]);
			} finally {
				await proxy.close();
			}
		},
	);

	it.skipIf(plainHttp)(
		"keeps a quiet run alive after every reply to a heartbeat is lost",
		async () => {
			// The first heartbeat lands on all three attempts and every reply is
			// lost: the SDK gives up not knowing whether it landed.
			const proxy = await proxyDroppingReplyTo(HEARTBEAT_MARKER, 3, {
				maxAttempts: 3,
			});
			try {
				const runId = newRunId();
				const source = controlledSource();
				const producing = readEvents(
					toServerSentEventsResponse(source.stream(), {
						durability: {
							adapter: s2Stream(post(runId), {
								s2: proxy.s2,
								basin,
								leaseDurationMs: 3_000,
							}),
							batchWaitMs: 0,
						},
					}),
				);
				const chunks = turn(runId, "after a long think");
				source.push(chunks[0]!);
				// Longer than two leases: only heartbeats keep the run alive.
				await sleep(6_500);
				expect(proxy.dropped()).toBe(3);
				const joining = readEvents(
					resumeServerSentEventsResponse({
						adapter: s2Stream(get(runId, "-1"), {
							...options,
							leaseDurationMs: 3_000,
						}),
					}),
				);
				for (const chunk of chunks.slice(1)) source.push(chunk);
				source.push(null);
				const live = await producing;
				expect(types(live).at(-1)).toBe("RUN_FINISHED");
				expect(await joining).toEqual(live);
			} finally {
				await proxy.close();
			}
		},
		20_000,
	);

	it.skipIf(plainHttp)(
		"keeps reading through an S2 outage longer than the SDK's retries",
		async () => {
			const proxy = await cuttableProxy();
			try {
				const runId = newRunId();
				const source = controlledSource();
				const producing = readEvents(
					toServerSentEventsResponse(source.stream(), {
						durability: {
							adapter: s2Stream(post(runId), options),
							batchWaitMs: 0,
						},
					}),
				);
				const chunks = turn(runId, "through the outage");
				source.push(chunks[0]!);
				const joined: Event[] = [];
				const joining = readEvents(
					resumeServerSentEventsResponse({
						adapter: s2Stream(get(runId, "-1"), { s2: proxy.s2, basin }),
					}),
					joined,
				);
				// Cut the join while it tails the run.
				await waitFor(() => types(joined).includes("RUN_STARTED"));
				proxy.cut(1_500);
				for (const chunk of chunks.slice(1)) source.push(chunk);
				source.push(null);
				const live = await producing;
				expect(await joining).toEqual(live);
			} finally {
				await proxy.close();
			}
		},
		15_000,
	);

	it("keeps a run going, and cancellable, after its head is trimmed", async () => {
		const runId = newRunId();
		const source = controlledSource();
		const abortController = new AbortController();
		const live: Event[] = [];
		const producing = readEvents(
			toServerSentEventsResponse(source.stream(), {
				abortController,
				durability: {
					adapter: s2Stream(post(runId), { ...options, abortController }),
					batchWaitMs: 0,
				},
			}),
			live,
		);
		const chunks = turn(runId, "kept");
		for (const chunk of chunks.slice(0, 3)) source.push(chunk);
		await waitFor(() => types(live).includes("TEXT_MESSAGE_CONTENT"));
		// As retention shorter than the run would: the claim is gone.
		const stream = s2.basin(basin).stream(`tanstack-ai/runs/${runId}`);
		try {
			await stream.append(AppendInput.create([AppendRecord.trim(3)]));
		} finally {
			await stream.close();
		}
		const sent = live.length;
		source.push(chunks[2]!);
		await waitFor(() => live.length > sent);
		expect(await cancelRun(runId, options)).toBe(true);
		await waitFor(() => abortController.signal.aborted, 5_000);
		expect(abortController.signal.reason).toBe(RUN_CANCEL_REASON);
		source.push(null);
		await producing;
		expect(types(live)).not.toContain("RUN_ERROR");
		const stored = await s2Stream({ runId }, options).snapshot();
		expect(stored.at(-1)!.chunk).toMatchObject({
			type: "RUN_ERROR",
			code: "aborted",
		});
	});

	// S2 Lite applies a trim at once; S2 applies it lazily.
	it.skipIf(!process.env.S2_LITE)(
		"fails a read of a run whose records expired, instead of waiting",
		async () => {
			const runId = newRunId();
			await readEvents(
				toServerSentEventsResponse(fromChunks(turn(runId, "gone")), {
					durability: { adapter: s2Stream(post(runId), options) },
				}),
			);
			const stream = s2.basin(basin).stream(`tanstack-ai/runs/${runId}`);
			try {
				const { tail } = await stream.checkTail();
				await stream.append(
					AppendInput.create([AppendRecord.trim(tail.seqNum)]),
				);
			} finally {
				await stream.close();
			}
			// Quiet for longer than the readers' lease.
			await sleep(1_100);
			for (const offset of ["-1", "2"]) {
				const events = await readEvents(
					resumeServerSentEventsResponse({
						adapter: s2Stream(get(runId, offset), {
							...options,
							leaseDurationMs: 1_000,
						}),
					}),
				);
				expect(events.at(-1)!.chunk).toMatchObject({
					type: "RUN_ERROR",
					message: expect.stringMatching(/Unknown or expired/),
				});
			}
		},
	);

	// Detail bug_4ea2d34c: a read into a trimmed prefix replayed only what was
	// left, as if it were the whole run.
	it.skipIf(!process.env.S2_LITE)(
		"fails a read that would skip expired records",
		async () => {
			const runId = newRunId();
			await readEvents(
				toServerSentEventsResponse(fromChunks(turn(runId, "partly gone")), {
					durability: { adapter: s2Stream(post(runId), options) },
				}),
			);
			const stream = s2.basin(basin).stream(`tanstack-ai/runs/${runId}`);
			try {
				await stream.append(AppendInput.create([AppendRecord.trim(3)]));
				// The trim is applied shortly after its append is acknowledged.
				await waitFor(async () => {
					const { records } = await stream.read({
						start: { from: { seqNum: 0 }, clamp: true },
						stop: { limits: { count: 1 } },
					});
					return records[0]!.seqNum >= 3;
				});
			} finally {
				await stream.close();
			}
			for (const offset of ["-1", "1"]) {
				const events = await readEvents(
					resumeServerSentEventsResponse({
						adapter: s2Stream(get(runId, offset), options),
					}),
				);
				expect(events).toHaveLength(1);
				expect(events[0]!.chunk).toMatchObject({
					type: "RUN_ERROR",
					message: expect.stringMatching(/Unknown or expired/),
				});
			}
		},
	);

	it("ends a reader that may not end a dead run with its error, not a wait", async () => {
		const runId = newRunId();
		await writeAbandonedRun(
			s2,
			basin,
			runId,
			turn(runId, "partial").slice(0, 3),
		);
		// A reader whose token may read the run but not append to it.
		const readOnly = {
			basin: (name: string) => ({
				stream: (stream: string) =>
					new Proxy(s2.basin(name).stream(stream), {
						get(target, property) {
							if (property === "append") {
								return async () => {
									throw new ServerError({
										status: 403,
										code: "permission_denied",
										message: "append is not allowed",
									});
								};
							}
							const value = Reflect.get(target, property, target);
							return typeof value === "function" ? value.bind(target) : value;
						},
					}),
			}),
		} as unknown as S2;
		const events = await readEvents(
			resumeServerSentEventsResponse({
				adapter: s2Stream(get(runId, "-1"), {
					s2: readOnly,
					basin,
					leaseDurationMs: 1_000,
				}),
			}),
		);
		expect(events.at(-1)!.chunk).toMatchObject({
			type: "RUN_ERROR",
			message: expect.stringMatching(/append is not allowed/),
		});
	});

	it.skipIf(plainHttp)(
		"snapshots a run as it stood when asked, even if its read is retried",
		async () => {
			const runId = newRunId();
			const text = (delta: string) =>
				({
					type: "TEXT_MESSAGE_CONTENT",
					messageId: "m1",
					delta,
					timestamp: Date.now(),
				}) as StreamChunk;
			const producer = s2Stream({ runId }, options);
			await producer.append([text("old")]);
			// Ends the snapshot's read just before its end marker, once a new
			// chunk has landed, so the SDK's retry would read that chunk too.
			const upstream = new URL(process.env.S2_BASIN_ENDPOINT!);
			let cut = false;
			const server = http.createServer((req, res) => {
				const forward = http.request(
					{
						host: upstream.hostname,
						port: upstream.port,
						method: req.method,
						path: req.url,
						headers: req.headers,
					},
					(reply) => {
						let body = "";
						reply.setEncoding("utf8");
						reply.on("data", (part) => {
							body += part;
						});
						reply.on("end", async () => {
							const end = body.indexOf("[DONE]");
							if (cut || end < 0) {
								// The body is re-sent whole: drop the framing headers.
								const {
									"content-length": _length,
									"transfer-encoding": _encoding,
									connection: _connection,
									...headers
								} = reply.headers;
								res.writeHead(reply.statusCode ?? 502, headers);
								res.end(body);
								return;
							}
							cut = true;
							res.writeHead(reply.statusCode ?? 502, {
								"content-type": "text/event-stream",
							});
							await producer.append([text("new")]);
							res.end(body.slice(0, body.lastIndexOf("\n\n", end) + 2));
						});
					},
				);
				req.pipe(forward);
			});
			await new Promise<void>((resolve) => server.listen(0, resolve));
			const url = `http://localhost:${(server.address() as AddressInfo).port}`;
			const client = new S2({
				accessToken: process.env.S2_ACCESS_TOKEN!,
				endpoints: { account: url, basin: url },
			});
			const viaProxy = {
				basin: (name: string) => ({
					stream: (stream: string) =>
						client.basin(name).stream(stream, { forceTransport: "fetch" }),
				}),
			} as unknown as S2;
			try {
				const snapshot = await s2Stream(
					{ runId },
					{ s2: viaProxy, basin },
				).snapshot();
				expect(cut).toBe(true);
				expect(
					snapshot.map(({ chunk }) => (chunk as { delta: string }).delta),
				).toEqual(["old"]);
			} finally {
				server.close();
				await client.close();
				await producer.close();
			}
		},
	);

	it("returns at once for a closed run read from its closing record", async () => {
		const runId = newRunId();
		await readEvents(
			toServerSentEventsResponse(fromChunks(turn(runId, "done")), {
				durability: { adapter: s2Stream(post(runId), options) },
			}),
		);
		const stream = s2.basin(basin).stream(`tanstack-ai/runs/${runId}`);
		try {
			const { tail } = await stream.checkTail();
			const after = await readEvents(
				resumeServerSentEventsResponse({
					adapter: s2Stream(get(runId, String(tail.seqNum - 1)), options),
				}),
			);
			expect(after).toEqual([]);
		} finally {
			await stream.close();
		}
	});

	it("keeps a quiet run alive with heartbeats, after however large a chunk", async () => {
		const runId = newRunId();
		const source = controlledSource();
		const leaseDurationMs = 1_500;
		const producing = readEvents(
			toServerSentEventsResponse(source.stream(), {
				durability: {
					adapter: s2Stream(post(runId), { ...options, leaseDurationMs }),
					batchWaitMs: 0,
				},
			}),
		);
		const chunks = turn(runId, LARGE_TEXT);
		for (const chunk of chunks.slice(0, 3)) source.push(chunk);
		const reader = (received?: Event[]) =>
			readEvents(
				resumeServerSentEventsResponse({
					adapter: s2Stream(get(runId, "-1"), { ...options, leaseDurationMs }),
				}),
				received,
			);
		const early = reader();
		await sleep(4 * leaseDurationMs);
		const lateEvents: Event[] = [];
		const late = reader(lateEvents);
		// The late join has caught up, so it tails the run rather than replays it.
		await waitFor(() => types(lateEvents).includes("TEXT_MESSAGE_CONTENT"));
		for (const chunk of chunks.slice(3)) source.push(chunk);
		source.push(null);

		const [live, ...joined] = await Promise.all([producing, early, late]);
		expect(types(live).at(-1)).toBe("RUN_FINISHED");
		for (const events of joined) expect(events).toEqual(live);
	}, 20_000);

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

	it("reads a run from its start when a join at 'now' arrives before it", async () => {
		const runId = newRunId();
		const joiner = countingTailChecks(s2);
		const joining = readEvents(
			resumeServerSentEventsResponse({
				adapter: s2Stream(get(runId, "now"), { ...options, s2: joiner.s2 }),
			}),
		);
		// The join has read "now" off the run's tail, before the run exists.
		await waitFor(() => joiner.checks() > 0);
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

	it("still sees a run's end behind a trim appended after it", async () => {
		const runId = newRunId();
		const live = await readEvents(
			toServerSentEventsResponse(fromChunks(turn(runId, "done")), {
				durability: { adapter: s2Stream(post(runId), options) },
			}),
		);
		const stream = s2.basin(basin).stream(`tanstack-ai/runs/${runId}`);
		try {
			await stream.append(AppendInput.create([AppendRecord.trim(0)]));
		} finally {
			await stream.close();
		}
		const joinedNow = await readEvents(
			resumeServerSentEventsResponse({
				adapter: s2Stream(get(runId, "now"), options),
			}),
		);
		expect(joinedNow).toEqual([]);
		expect(await cancelRun(runId, options)).toBe(false);
		const replay = await readEvents(
			resumeServerSentEventsResponse({
				adapter: s2Stream(get(runId, "-1"), options),
			}),
		);
		expect(replay).toEqual(live);
	});

	it("gives a join at 'now' the chunk being written, whole", async () => {
		const runId = newRunId();
		const stream = s2.basin(basin).stream(`tanstack-ai/runs/${runId}`);
		const as = { fencingToken: "run-x" };
		const parts = dataRecords(
			JSON.stringify({
				type: "TEXT_MESSAGE_CONTENT",
				messageId: "m1",
				delta: LARGE_TEXT,
				timestamp: 0,
			}),
		);
		try {
			await stream.append(
				AppendInput.create([AppendRecord.fence("run-x")], {
					fencingToken: "",
					matchSeqNum: 0,
				}),
			);
			await stream.append(
				AppendInput.create(dataRecords(JSON.stringify(turn(runId, "")[0])), as),
			);
			for (const part of parts.slice(0, 2)) {
				await stream.append(AppendInput.create([part], as));
				// Anyone can append trims, even between a chunk's parts.
				await stream.append(
					AppendInput.create([AppendRecord.trim(0), AppendRecord.trim(0)]),
				);
			}
			const joiner = countingTailChecks(s2);
			const joining = readEvents(
				resumeServerSentEventsResponse({
					adapter: s2Stream(get(runId, "now"), { ...options, s2: joiner.s2 }),
				}),
			);
			// The join has read "now" off the tail, in the middle of the chunk.
			await waitFor(() => joiner.checks() > 0);
			for (const part of parts.slice(2)) {
				await stream.append(AppendInput.create([part], as));
			}
			await stream.append(
				AppendInput.create(
					[
						...dataRecords(JSON.stringify(turn(runId, "")[4])),
						AppendRecord.fence(terminalFenceToken("end")),
					],
					as,
				),
			);
			const joined = await joining;
			expect(types(joined)).toEqual(["TEXT_MESSAGE_CONTENT", "RUN_FINISHED"]);
			expect((joined[0]!.chunk as { delta: string }).delta).toBe(LARGE_TEXT);
		} finally {
			await stream.close();
		}
	}, 15_000);

	it("needs a run id, and fails for an unknown run", async () => {
		expect(() =>
			s2Stream(
				new Request("http://localhost/api/chat", { method: "POST" }),
				options,
			),
		).toThrow(/runId is required/);
		expect(() =>
			s2Stream(post("run-x"), { ...options, leaseDurationMs: 0 }),
		).toThrow(RangeError);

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
