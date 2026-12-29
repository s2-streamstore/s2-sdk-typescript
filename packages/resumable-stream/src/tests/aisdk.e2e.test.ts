import {
	AppendInput,
	AppendRecord,
	S2,
	S2Environment,
	S2Stream,
} from "@s2-dev/streamstore";
import {
	DefaultChatTransport,
	readUIMessageStream,
	type UIMessage,
	type UIMessageChunk,
} from "ai";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createResumableChat, readStoredChunks } from "../aisdk/index.js";
import { waitFor } from "./helpers.js";

const TEST_TIMEOUT_MS = 120_000;

const hasEnv = !!process.env.S2_ACCESS_TOKEN;
const describeIf = hasEnv ? describe : describe.skip;

const makeBasinName = (): string => {
	const suffix = Math.random().toString(36).slice(2, 10);
	return `resumable-aisdk-${suffix}`.slice(0, 48);
};

const makeStreamName = (prefix: string): string =>
	`${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const within = <T>(promise: Promise<T>, ms = 15_000): Promise<T> =>
	Promise.race([
		promise,
		sleep(ms).then(() => {
			throw new Error(`timed out after ${ms}ms`);
		}),
	]);

function deferred(): {
	promise: Promise<void>;
	resolve: () => void;
} {
	let resolve!: () => void;
	const promise = new Promise<void>((res) => {
		resolve = res;
	});
	return { promise, resolve };
}

const waitForBasinReady = async (s2: S2, basin: string): Promise<void> => {
	const deadline = Date.now() + 60_000;
	while (Date.now() < deadline) {
		try {
			await s2.basins.getConfig({ basin });
			return;
		} catch (err) {
			const status =
				err && typeof err === "object" && "status" in err
					? (err as { status?: number }).status
					: undefined;
			if (status === 503) {
				await sleep(500);
				continue;
			}
			throw err;
		}
	}
	throw new Error(`Timed out waiting for basin ${basin}`);
};

async function* arrayToAsyncIterable<T>(items: T[]): AsyncIterable<T> {
	for (const item of items) {
		yield item;
	}
}

async function* heldOpenAsyncIterable<T>(
	items: T[],
	release: Promise<void>,
	delayMs = 25,
): AsyncIterable<T> {
	if (items.length === 0) return;
	yield items[0]!;
	await release;
	for (let index = 1; index < items.length; index += 1) {
		if (delayMs > 0) await sleep(delayMs);
		yield items[index]!;
	}
}

async function readSseResponse(res: Response): Promise<unknown[]> {
	const text = await res.text();
	expect(text.endsWith("data: [DONE]\n\n")).toBe(true);
	const results: unknown[] = [];
	for (const block of text.split("\n\n")) {
		const dataLine = block
			.split("\n")
			.find((line) => line.startsWith("data: "));
		if (!dataLine) continue;
		const payload = dataLine.slice("data: ".length);
		if (payload === "[DONE]") continue;
		results.push(JSON.parse(payload));
	}
	return results;
}

function sampleChunks(text = "Hello world"): UIMessageChunk[] {
	const [head = "", ...rest] = text.split(" ");
	return [
		{ type: "start" },
		{ type: "text-start", id: "text-1" },
		{ type: "text-delta", id: "text-1", delta: head },
		...(rest.length > 0
			? [{ type: "text-delta", id: "text-1", delta: ` ${rest.join(" ")}` }]
			: []),
		{ type: "text-end", id: "text-1" },
		{ type: "finish", finishReason: "stop" },
	];
}

let s2: S2;
let basinName: string;

describeIf("resumable-stream/aisdk", () => {
	beforeAll(async () => {
		const env = S2Environment.parse();
		s2 = new S2(env as { accessToken: string });
		basinName = makeBasinName();
		try {
			await s2.basins.create({
				basin: basinName,
				config: { createStreamOnAppend: true, createStreamOnRead: true },
			});
		} catch (err: unknown) {
			if (
				err &&
				typeof err === "object" &&
				"status" in err &&
				(err as { status: number }).status === 422 &&
				String(err).includes("free tier")
			)
				return;
			throw err;
		}
		await waitForBasinReady(s2, basinName);
	}, TEST_TIMEOUT_MS);

	afterAll(async () => {
		if (!s2 || !basinName) return;
		try {
			await s2.basins.delete({ basin: basinName });
		} catch {
			// best-effort
		}
	}, TEST_TIMEOUT_MS);

	describe("makeResumable", () => {
		it(
			"streams the source back to the client as SSE",
			async () => {
				const chat = createResumableChat({
					waitUntil: null,
					accessToken: process.env.S2_ACCESS_TOKEN!,
					basin: basinName,
					...s2EndpointsFromEnv(),
				});
				const streamName = makeStreamName("resumable-basic");
				const chunks = sampleChunks();

				const res = await chat.makeResumable(
					streamName,
					arrayToAsyncIterable(chunks),
				);

				expect(res.status).toBe(200);
				expect(res.headers.get("Content-Type")).toBe("text/event-stream");
				expect(await readSseResponse(res)).toEqual(chunks);
			},
			TEST_TIMEOUT_MS,
		);

		it(
			"runs persistence under waitUntil while the client consumes the body",
			async () => {
				let bgPromise: Promise<unknown> | undefined;
				const chat = createResumableChat({
					waitUntil: (promise) => {
						bgPromise = promise;
					},
					accessToken: process.env.S2_ACCESS_TOKEN!,
					basin: basinName,
					...s2EndpointsFromEnv(),
				});
				const streamName = makeStreamName("resumable-bg");
				const chunks = sampleChunks();

				const res = await chat.makeResumable(
					streamName,
					arrayToAsyncIterable(chunks),
				);

				expect(res.status).toBe(200);
				expect(await readSseResponse(res)).toEqual(chunks);
				expect(bgPromise).toBeDefined();
				await bgPromise;

				// After waitUntil resolves, a replay of a completed single-use
				// stream must return 204.
				const replay = await chat.replay(streamName);
				expect(replay.status).toBe(204);
			},
			TEST_TIMEOUT_MS,
		);

		it(
			"keeps a completed single-use generation readable",
			async () => {
				let bgPromise: Promise<unknown> | undefined;
				const chat = createResumableChat({
					waitUntil: (promise) => {
						bgPromise = promise;
					},
					accessToken: process.env.S2_ACCESS_TOKEN!,
					basin: basinName,
					...s2EndpointsFromEnv(),
				});
				const streamName = makeStreamName("single-use-trim");
				const chunks = sampleChunks();

				const res = await chat.makeResumable(
					streamName,
					arrayToAsyncIterable(chunks),
				);
				expect(res.status).toBe(200);
				await res.text();
				await bgPromise;

				const raw = await s2
					.basin(basinName)
					.stream(streamName)
					.read({ start: { from: { seqNum: 0 } } }, { as: "string" });
				expect(raw.records).toHaveLength(1 + chunks.length + 1);
			},
			TEST_TIMEOUT_MS,
		);

		it(
			"returns 409 when a single-use stream is already claimed",
			async () => {
				const chat = createResumableChat({
					waitUntil: null,
					accessToken: process.env.S2_ACCESS_TOKEN!,
					basin: basinName,
					...s2EndpointsFromEnv(),
				});
				const streamName = makeStreamName("resumable-conflict");

				const res1 = await chat.makeResumable(
					streamName,
					arrayToAsyncIterable(sampleChunks()),
				);
				expect(res1.status).toBe(200);
				await res1.text();

				const res2 = await chat.makeResumable(
					streamName,
					arrayToAsyncIterable(sampleChunks()),
				);
				expect(res2.status).toBe(409);
			},
			TEST_TIMEOUT_MS,
		);
	});

	describe("replay", () => {
		it(
			"PR #398: disconnecting an idle reader releases it while oversized chunks remain replayable",
			async () => {
				let bgPromise: Promise<unknown> | undefined;
				const chat = createResumableChat({
					waitUntil: (promise) => {
						bgPromise = promise;
					},
					accessToken: process.env.S2_ACCESS_TOKEN!,
					basin: basinName,
					batchSize: 1,
					...s2EndpointsFromEnv(),
				});
				const streamName = makeStreamName("replay-bg");
				const chunks = sampleChunks();
				chunks.splice(-1, 0, {
					type: "file",
					url: `data:image/png;base64,${"A".repeat(1_500_000)}`,
					mediaType: "image/png",
				});
				const releaseSource = deferred();
				const idleRead = deferred();
				let sourceSignal: AbortSignal | undefined;
				let readerHandle: S2Stream | undefined;
				let disposed = false;
				const readSession = S2Stream.prototype.readSession;
				const readSpy = vi
					.spyOn(S2Stream.prototype, "readSession")
					.mockImplementation(async function (input, options) {
						const session = await readSession.call(this, input, options);
						if (input?.stop?.waitSecs === 0) return session;
						readerHandle = this;
						const getReader = session.getReader.bind(session);
						vi.spyOn(session, "getReader").mockImplementation(() => {
							const reader = getReader();
							const read = reader.read.bind(reader);
							let sawStart = false;
							vi.spyOn(reader, "read").mockImplementation(async () => {
								if (sawStart) idleRead.resolve();
								const next = await read();
								if (!next.done && next.value.seqNum === 1) sawStart = true;
								return next;
							});
							return reader;
						});
						const dispose = session[Symbol.asyncDispose].bind(session);
						vi.spyOn(session, Symbol.asyncDispose).mockImplementation(
							async () => {
								await dispose();
								disposed = true;
							},
						);
						return session;
					});
				const closeSpy = vi.spyOn(S2Stream.prototype, "close");
				let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
				try {
					const postRes = await chat.makeResumable(streamName, (signal) => {
						sourceSignal = signal;
						return heldOpenAsyncIterable(chunks, releaseSource.promise);
					});
					reader = postRes.body!.getReader();
					expect((await within(reader.read())).done).toBe(false);
					const pendingRead = reader.read();
					await within(idleRead.promise);
					await within(reader.cancel(), 1000);
					expect(await pendingRead).toEqual({ done: true, value: undefined });
					expect(disposed).toBe(true);
					expect(closeSpy.mock.contexts).toContain(readerHandle);
					expect(sourceSignal?.aborted).toBe(false);

					const replayRes = await chat.replay(streamName);
					releaseSource.resolve();
					expect(replayRes.status).toBe(200);
					expect(await within(readSseResponse(replayRes))).toEqual(chunks);
					await within(bgPromise!);
				} finally {
					releaseSource.resolve();
					await within(bgPromise ?? Promise.resolve()).catch(() => {});
					await within(reader?.cancel() ?? Promise.resolve(), 1000).catch(
						() => {},
					);
					readSpy.mockRestore();
					closeSpy.mockRestore();
				}
			},
			TEST_TIMEOUT_MS,
		);
	});

	describe("stop", () => {
		it(
			"PR #473: a remote stop cancels an idle ReadableStream and releases waitUntil",
			async () => {
				const config = { s2, basin: basinName, waitUntil: null };
				const name = makeStreamName("idle-stop");
				const cancel = vi.fn();
				let controller!: ReadableStreamDefaultController<UIMessageChunk>;
				const source = new ReadableStream<UIMessageChunk>({
					start(stream) {
						controller = stream;
						stream.enqueue({ type: "start" });
					},
					cancel,
				});
				let background!: Promise<unknown>;
				const response = await createResumableChat({
					...config,
					waitUntil: (promise) => {
						background = promise;
					},
				}).makeResumable(name, source);
				const reader = response.body!.getReader();
				try {
					expect((await within(reader.read())).done).toBe(false);
					expect(await createResumableChat(config).stop(name)).toBe(true);
					await within(background, 5000);
					expect(cancel).toHaveBeenCalledOnce();
					expect(source.locked).toBe(false);
				} finally {
					if (!cancel.mock.calls.length) controller.close();
					await reader.cancel();
					await within(background);
				}
			},
			TEST_TIMEOUT_MS,
		);

		it(
			"ends the active generation for readers and the writer",
			async () => {
				let bg: Promise<unknown> | undefined;
				const chat = createResumableChat({
					waitUntil: (promise) => {
						bg = promise;
					},
					accessToken: process.env.S2_ACCESS_TOKEN!,
					basin: basinName,
					...s2EndpointsFromEnv(),
				});
				const streamName = makeStreamName("stop");
				let pulled = 0;
				let exited = false;
				async function* endless(): AsyncIterable<UIMessageChunk> {
					try {
						yield { type: "start" };
						yield { type: "text-start", id: "t" };
						while (true) {
							pulled += 1;
							yield { type: "text-delta", id: "t", delta: "x" };
							await sleep(20);
						}
					} finally {
						exited = true;
					}
				}

				const res = await chat.makeResumable(streamName, endless());
				await waitFor(() => pulled >= 3);
				expect(await chat.stop(streamName)).toBe(true);

				const chunks = await readSseResponse(res);
				expect(chunks.at(-1)).toEqual({ type: "abort" });
				await bg;
				const pulledAtBg = pulled;
				// Persistence settles without waiting on the in-flight sleep(20) inside
				// next(); once that single call resolves, the queued return() exits the
				// generator without pulling again.
				await waitFor(() => exited);
				const pulledAfterStop = pulled;
				expect(pulledAfterStop).toBeLessThanOrEqual(pulledAtBg + 1);
				await sleep(200);
				expect(pulled).toBe(pulledAfterStop);

				expect(await chat.stop(streamName)).toBe(false);
				expect((await chat.replay(streamName)).status).toBe(204);
			},
			TEST_TIMEOUT_MS,
		);
	});

	describe("requestId", () => {
		it(
			"keeps retries within their generation and delivery mode (PR #398)",
			async () => {
				const config = {
					waitUntil: null,
					accessToken: process.env.S2_ACCESS_TOKEN!,
					basin: basinName,
					mode: "shared" as const,
					leaseDurationMs: 60_000,
					...s2EndpointsFromEnv(),
				};
				let bg: Promise<unknown> | undefined;
				// Retries rejoin without persisting, so only the first request reaches waitUntil.
				const chat = createResumableChat({
					...config,
					waitUntil: (promise) => {
						bg = promise;
					},
				});
				const streamName = makeStreamName("request-id");
				const chunks = sampleChunks();
				const continueSource = deferred();
				const release = deferred();
				let calls = 0;
				const source = async function* () {
					calls += 1;
					yield chunks[0]!;
					await continueSource.promise;
					yield* chunks.slice(1, -1);
					await release.promise;
					yield chunks.at(-1)!;
				};

				const responses: Response[] = [];
				const handle = s2.basin(basinName).stream(streamName);
				try {
					const first = await chat.makeResumable(streamName, source, {
						requestId: "msg-1",
					});
					responses.push(first);
					await expect
						.poll(async () => (await handle.checkTail()).tail.seqNum, {
							timeout: 15_000,
						})
						.toBe(2);
					const retry = await within(
						chat.makeResumable(streamName, source, {
							requestId: "msg-1",
						}),
					);
					responses.push(retry);
					expect(retry.status).toBe(200);
					const replayRetry = await within(
						chat.makeResumable(streamName, source, {
							requestId: "msg-1",
							delivery: "replay",
						}),
					);
					responses.push(replayRetry);
					expect(replayRetry.status).toBe(202);
					expect(replayRetry.body).toBeNull();
					expect(
						(
							await chat.makeResumable(streamName, source, {
								requestId: "msg-2",
							})
						).status,
					).toBe(409);
					expect(calls).toBe(1);
					const reconnected = await within(chat.replay(streamName));
					responses.push(reconnected);
					continueSource.resolve();
					await expect
						.poll(async () => (await handle.checkTail()).tail.seqNum, {
							timeout: 15_000,
						})
						.toBe(chunks.length);

					const nextChunks = sampleChunks("Next generation");
					const takeover = await createResumableChat({
						...config,
						leaseDurationMs: 0,
					}).makeResumable(streamName, arrayToAsyncIterable(nextChunks));
					expect(await within(readSseResponse(takeover))).toEqual(nextChunks);
					for (const response of [first, retry, reconnected]) {
						expect(await within(readSseResponse(response))).toEqual(
							chunks.slice(0, -1),
						);
					}
				} finally {
					continueSource.resolve();
					release.resolve();
					await within(bg ?? Promise.resolve());
					for (const response of responses) {
						if (!response.bodyUsed) await response.body?.cancel();
					}
					await handle.close();
				}
			},
			TEST_TIMEOUT_MS,
		);
	});

	describe("session streams", () => {
		it(
			"replay and stop find an idle generation far behind the tail and abort its source",
			async () => {
				let bg: Promise<unknown> | undefined;
				const chat = createResumableChat({
					waitUntil: (promise) => {
						bg = promise;
					},
					accessToken: process.env.S2_ACCESS_TOKEN!,
					basin: basinName,
					mode: "session",
					...s2EndpointsFromEnv(),
				});
				const streamName = makeStreamName("session-long");
				const active: UIMessageChunk[] = [
					{ type: "start" },
					...Array.from({ length: 300 }, (_, i) => ({
						type: "text-delta" as const,
						id: "t",
						delta: `${i}`,
					})),
				];
				let signal: AbortSignal | undefined;
				async function* long(
					abortSignal: AbortSignal,
				): AsyncIterable<UIMessageChunk> {
					signal = abortSignal;
					yield* active;
					await new Promise((resolve) =>
						abortSignal.addEventListener("abort", resolve, { once: true }),
					);
				}
				const res = await chat.makeResumable(streamName, long);
				const handle = s2.basin(basinName).stream(streamName);
				await expect
					.poll(async () => (await handle.checkTail()).tail.seqNum, {
						timeout: 15_000,
					})
					.toBe(active.length + 1);
				await handle.close();

				const replay = await chat.replay(streamName);
				expect(await chat.stop(streamName)).toBe(true);
				for (const response of [res, replay]) {
					expect(await within(readSseResponse(response))).toEqual([
						...active,
						{ type: "abort" },
					]);
				}
				await within(bg!, 5000);
				expect(signal?.aborted).toBe(true);
			},
			TEST_TIMEOUT_MS,
		);
	});

	describe("shared streams", () => {
		it(
			"reuses a completed stream and replays the active generation",
			async () => {
				const background: Promise<unknown>[] = [];
				const chat = createResumableChat({
					waitUntil: (promise) => {
						background.push(promise);
					},
					accessToken: process.env.S2_ACCESS_TOKEN!,
					basin: basinName,
					mode: "shared",
					...s2EndpointsFromEnv(),
				});
				const streamName = makeStreamName("shared-reuse");
				const firstChunks = sampleChunks("Hello world");
				const secondChunks = sampleChunks("Second pass");
				const releaseSecondSource = deferred();

				const res1 = await chat.makeResumable(
					streamName,
					arrayToAsyncIterable(firstChunks),
				);
				expect(res1.status).toBe(200);
				await res1.text();
				expect(background).toHaveLength(1);
				await background[0];

				const res2 = await chat.makeResumable(
					streamName,
					heldOpenAsyncIterable(secondChunks, releaseSecondSource.promise),
				);
				expect(res2.status).toBe(200);
				await res2.body?.cancel();

				const latest = await chat.replay(streamName);
				releaseSecondSource.resolve();
				expect(latest.status).toBe(200);
				expect(await readSseResponse(latest)).toEqual(secondChunks);

				expect(background).toHaveLength(2);
				await background[1];

				const raw = await s2
					.basin(basinName)
					.stream(streamName)
					.read(
						{
							start: { from: { seqNum: 0 }, clamp: true },
							stop: { limits: { count: 50 } },
						},
						{ as: "string" },
					);
				expect(raw.records.map((record) => record.body)).toContain(
					JSON.stringify(firstChunks[2]),
				);
			},
			TEST_TIMEOUT_MS,
		);

		it(
			"returns 409 when a non-terminal fence is still within its lease",
			async () => {
				const chat = createResumableChat({
					waitUntil: null,
					accessToken: process.env.S2_ACCESS_TOKEN!,
					basin: basinName,
					mode: "shared",
					leaseDurationMs: 60_000,
					...s2EndpointsFromEnv(),
				});
				const streamName = makeStreamName("shared-held");

				// Simulate an in-flight generation: fence now, no terminal.
				await s2
					.basin(basinName)
					.stream(streamName)
					.append(
						AppendInput.create([AppendRecord.fence("holder-abcd", Date.now())]),
					);

				const blocked = await chat.makeResumable(
					streamName,
					arrayToAsyncIterable(sampleChunks()),
				);
				expect(blocked.status).toBe(409);
			},
			TEST_TIMEOUT_MS,
		);

		it(
			"takes over a shared stream whose lease has expired",
			async () => {
				const leaseDurationMs = 60_000;
				const chat = createResumableChat({
					waitUntil: null,
					accessToken: process.env.S2_ACCESS_TOKEN!,
					basin: basinName,
					mode: "shared",
					leaseDurationMs,
					...s2EndpointsFromEnv(),
				});
				const streamName = makeStreamName("shared-expired");

				// Simulate a crashed generation: fence with a timestamp well in
				// the past, no terminal fence, no data. s2 preserves past
				// client timestamps under the default ClientPrefer mode.
				const staleTimestamp = Date.now() - leaseDurationMs - 10_000;
				await s2
					.basin(basinName)
					.stream(streamName)
					.append(
						AppendInput.create([
							AppendRecord.fence("stale-holder", staleTimestamp),
						]),
					);

				const chunks = sampleChunks("Took over");
				const res = await chat.makeResumable(
					streamName,
					arrayToAsyncIterable(chunks),
				);
				expect(res.status).toBe(200);
				expect(await readSseResponse(res)).toEqual(chunks);
			},
			TEST_TIMEOUT_MS,
		);

		it(
			"returns 204 once a shared stream is idle",
			async () => {
				let bgPromise: Promise<unknown> | undefined;
				const chat = createResumableChat({
					waitUntil: (promise) => {
						bgPromise = promise;
					},
					accessToken: process.env.S2_ACCESS_TOKEN!,
					basin: basinName,
					mode: "shared",
					...s2EndpointsFromEnv(),
				});
				const streamName = makeStreamName("shared-idle");

				const res = await chat.makeResumable(
					streamName,
					arrayToAsyncIterable(sampleChunks("Idle latest")),
				);
				expect(res.status).toBe(200);
				await res.text();
				await bgPromise;

				const replay = await chat.replay(streamName);
				expect(replay.status).toBe(204);
			},
			TEST_TIMEOUT_MS,
		);

		it(
			"rebuilds a 10 MiB tool result after disconnect and tails UTF-8 text through DefaultChatTransport",
			async () => {
				let bg: Promise<unknown> | undefined;
				const chat = createResumableChat({
					waitUntil: (promise) => {
						bg = promise;
					},
					s2,
					basin: basinName,
					mode: "shared",
				});
				const streamName = makeStreamName("shared-10mib");
				const output = { blob: "A".repeat(10 * 1024 * 1024) };
				const delta = "🚀".repeat(300_000);
				const toolCallId = "call-10mib";
				const beforeDisconnect: UIMessageChunk[] = [
					{ type: "start", messageId: "assistant-1" },
					{
						type: "tool-input-available",
						toolCallId,
						toolName: "readFile",
						input: {},
					},
					{ type: "tool-output-available", toolCallId, output },
				];
				const afterReconnect: UIMessageChunk[] = [
					{ type: "text-start", id: "text-1" },
					{ type: "text-delta", id: "text-1", delta },
					{ type: "text-end", id: "text-1" },
					{ type: "finish", finishReason: "stop" },
				];
				const release = deferred();
				async function* source() {
					yield* beforeDisconnect;
					await release.promise;
					yield* afterReconnect;
				}

				const chatId = "chat-10mib";
				const transport = new DefaultChatTransport({
					api: "/api/chat",
					fetch: async (input, init) => {
						if (init?.method === "POST") {
							return chat.makeResumable(streamName, source);
						}
						expect(String(input)).toBe(`/api/chat/${chatId}/stream`);
						return chat.replay(streamName);
					},
				});

				const live = await transport.sendMessages({
					chatId,
					messages: [],
					trigger: "submit-message",
					messageId: undefined,
					abortSignal: undefined,
				});
				const reader = live.getReader();
				const handle = s2.basin(basinName).stream(streamName);
				try {
					// Disconnect only once the entire tool output has reached the client.
					for (const chunk of beforeDisconnect) {
						expect((await within(reader.read(), 30_000)).value).toEqual(chunk);
					}
					await within(reader.cancel());
					const replay = await within(
						transport.reconnectToStream({ chatId }),
						30_000,
					);
					expect(replay).not.toBeNull();
					release.resolve();

					// The UI processor, unlike the transport parser, checks tool call ordering.
					const readMessage = async () => {
						let message: UIMessage | undefined;
						for await (const update of readUIMessageStream({
							stream: replay!,
							terminateOnError: true,
						})) {
							message = update;
						}
						return message;
					};
					const message = await within(readMessage(), 60_000);
					expect(message?.parts).toMatchObject([
						{
							type: "tool-readFile",
							toolCallId,
							state: "output-available",
							output,
						},
						{ type: "text", text: delta },
					]);
					await within(bg!);
					expect(await transport.reconnectToStream({ chatId })).toBeNull();

					const stored: UIMessageChunk[] = [];
					for await (const { chunk } of readStoredChunks(handle)) {
						stored.push(chunk);
					}
					expect(stored).toEqual([...beforeDisconnect, ...afterReconnect]);
				} finally {
					release.resolve();
					await reader.cancel().catch(() => {});
					await handle.close();
				}

				// A second turn on the same shared stream claims cleanly from the tail.
				const nextChunks = sampleChunks("Turn two");
				const res2 = await chat.makeResumable(
					streamName,
					arrayToAsyncIterable(nextChunks),
				);
				expect(res2.status).toBe(200);
				expect(await readSseResponse(res2)).toEqual(nextChunks);
			},
			TEST_TIMEOUT_MS,
		);
	});
});

function s2EndpointsFromEnv() {
	const { endpoints } = S2Environment.parse();
	return endpoints ? { endpoints } : {};
}
