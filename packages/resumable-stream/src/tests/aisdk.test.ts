import type { LanguageModelV3StreamPart } from "@ai-sdk/provider";
import type {
	AppendAck,
	AppendInput,
	AppendRecord as AppendRecordType,
	ReadRecord,
	S2,
} from "@s2-dev/streamstore";
import {
	FencingTokenMismatchError,
	MAX_APPEND_BYTES,
	ReadUnwrittenError,
	SeqNumMismatchError,
	ServerError,
} from "@s2-dev/streamstore";
import {
	convertToModelMessages,
	DefaultChatTransport,
	jsonSchema,
	readUIMessageStream,
	stepCountIs,
	streamText,
	tool,
	type UIMessage,
	type UIMessageChunk,
} from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { describe, expect, it, vi } from "vitest";
import { openTestProducer, testSessionState } from "../../test-helpers.js";
import { createResumableChat, readStoredChunks } from "../aisdk/index.js";

const ZERO_USAGE = {
	inputTokens: {
		total: 10,
		noCache: 10,
		cacheRead: 0,
		cacheWrite: 0,
	},
	outputTokens: {
		total: 10,
		text: 10,
		reasoning: 0,
	},
};

function deferred() {
	let resolve!: () => void;
	const promise = new Promise<void>((res) => {
		resolve = res;
	});
	return { promise, resolve };
}

function toText(value: string | Uint8Array): string {
	return typeof value === "string" ? value : new TextDecoder().decode(value);
}

class InMemoryS2Stream {
	readonly records: ReadRecord<"string">[] = [];
	readonly rawAppendRecords: AppendRecordType[] = [];
	openHandles = 0;
	private readonly listeners = new Set<() => void>();

	private notify(): void {
		for (const wake of [...this.listeners]) {
			this.listeners.delete(wake);
			wake();
		}
	}

	private waitForRecords(signal?: AbortSignal): Promise<void> {
		if (signal?.aborted) return Promise.resolve();
		return new Promise<void>((resolve) => {
			const done = () => {
				this.listeners.delete(done);
				signal?.removeEventListener("abort", done);
				resolve();
			};
			this.listeners.add(done);
			signal?.addEventListener("abort", done, { once: true });
		});
	}

	private currentFenceToken(): string {
		for (let i = this.records.length - 1; i >= 0; i -= 1) {
			const rec = this.records[i]!;
			if (
				rec.headers.length === 1 &&
				rec.headers[0]![0] === "" &&
				rec.headers[0]![1] === "fence"
			) {
				return rec.body;
			}
		}
		return "";
	}

	async checkTail() {
		return {
			tail: {
				seqNum: this.records.length,
				timestamp: this.records.at(-1)?.timestamp ?? 0,
			},
		};
	}

	async append(input: AppendInput): Promise<AppendAck> {
		if (input.fencingToken !== undefined) {
			const current = this.currentFenceToken();
			if (input.fencingToken !== current) {
				throw new FencingTokenMismatchError({
					message: "fencing token mismatch",
					currentFencingToken: current,
				});
			}
		}
		if (
			input.matchSeqNum !== undefined &&
			input.matchSeqNum !== this.records.length
		) {
			throw new SeqNumMismatchError({
				message: "seq_num mismatch",
				assignableSeqNum: this.records.length,
			});
		}

		const start = this.records.length;
		const now = Date.now();
		for (const record of input.records) {
			this.rawAppendRecords.push(record);
			this.records.push({
				seqNum: this.records.length,
				body: toText(record.body),
				headers: (record.headers ?? []).map(([k, v]) => [
					toText(k),
					toText(v),
				]) as ReadonlyArray<readonly [string, string]>,
				timestamp: record.timestamp ?? now,
			});
		}
		const end = this.records.length;
		this.notify();
		return {
			start: { seqNum: start, timestamp: now },
			end: { seqNum: end, timestamp: now },
			tail: { seqNum: end, timestamp: now },
		};
	}

	producer = openTestProducer;

	async appendSession() {
		const self = this;
		return {
			readable: new ReadableStream<AppendAck>(),
			writable: new WritableStream<AppendInput>(),
			acks: () => new ReadableStream<AppendAck>(),
			state: testSessionState,
			async submit(input: AppendInput) {
				const ack = await self.append(input);
				return {
					ack: async () => ack,
					bytes: 0,
					numRecords: input.records.length,
				};
			},
			async close() {},
			async [Symbol.asyncDispose]() {},
		};
	}

	async read(input?: {
		start?: { from?: { seqNum?: number; tailOffset?: number } };
		stop?: { limits?: { count?: number } };
	}) {
		if (this.records.length === 0) {
			throw new ReadUnwrittenError({ tail: { seqNum: 0, timestamp: 0 } });
		}
		const from = input?.start?.from;
		const startSeq =
			from?.tailOffset !== undefined
				? Math.max(0, this.records.length - from.tailOffset)
				: (from?.seqNum ?? 0);
		if (startSeq >= this.records.length) {
			return { records: [] };
		}
		const count = input?.stop?.limits?.count ?? this.records.length;
		return {
			records: this.records.slice(startSeq, startSeq + count),
		};
	}

	async readSession(
		input?: {
			start?: { from?: { seqNum?: number; tailOffset?: number } };
			stop?: { limits?: { count?: number }; waitSecs?: number };
		},
		options?: { signal?: AbortSignal },
	) {
		const self = this;
		const from = input?.start?.from;
		let nextSeq =
			from?.tailOffset !== undefined
				? Math.max(0, this.records.length - from.tailOffset)
				: (from?.seqNum ?? 0);
		const snapshot = input?.stop?.waitSecs === 0;
		const limit = input?.stop?.limits?.count ?? Number.POSITIVE_INFINITY;
		const signal = options?.signal;
		let delivered = 0;
		let cancelled = false;
		const cancelAbort = new AbortController();
		const onAbort = () => {
			cancelled = true;
			cancelAbort.abort();
		};
		signal?.addEventListener("abort", onAbort, { once: true });

		return new ReadableStream<ReadRecord<"string">>({
			async pull(controller) {
				if (cancelled || delivered >= limit) {
					controller.close();
					return;
				}
				if (snapshot && self.records.length === 0) {
					controller.error(
						new ServerError({
							message: "stream not found",
							status: 404,
							code: "stream_not_found",
						}),
					);
					return;
				}
				while (!cancelled) {
					if (nextSeq < self.records.length) {
						controller.enqueue(self.records[nextSeq]!);
						nextSeq += 1;
						delivered += 1;
						return;
					}
					if (snapshot) {
						controller.close();
						return;
					}
					await self.waitForRecords(cancelAbort.signal);
				}
				controller.close();
			},
			cancel() {
				cancelled = true;
				cancelAbort.abort();
				signal?.removeEventListener("abort", onAbort);
			},
		});
	}

	async close(): Promise<void> {
		this.openHandles -= 1;
	}
}

function makeFakeS2() {
	const streams = new Map<string, InMemoryS2Stream>();
	const getStream = (name: string) => {
		let stream = streams.get(name);
		if (!stream) {
			stream = new InMemoryS2Stream();
			streams.set(name, stream);
		}
		return stream;
	};
	const s2 = {
		basin() {
			return {
				stream(name: string) {
					const stream = getStream(name);
					stream.openHandles += 1;
					return stream;
				},
			};
		},
		close: async () => {},
	} as unknown as S2;
	return { s2, getStream };
}

describe("AI SDK v6 end-to-end integration (in-memory S2)", () => {
	it("streams a >1 MiB tool result and UTF-8 text via streamText, preserves onFinish across disconnect, and rebuilds via DefaultChatTransport", async () => {
		const { s2, getStream } = makeFakeS2();
		let bgPromise: Promise<unknown> | undefined;
		const chat = createResumableChat({
			waitUntil: (p) => {
				bgPromise = p;
			},
			s2,
			basin: "test-basin",
			mode: "shared",
			batchSize: 1,
			lingerDuration: 0,
			leaseDurationMs: 60_000,
		});

		const largeBlob = "A".repeat(2_200_000);
		const emojiText = `Done ${"🚀".repeat(20_000)}`;
		const releaseStep2 = deferred();
		let step = 0;

		const model = new MockLanguageModelV3({
			doStream: async () => {
				step += 1;
				if (step === 1) {
					const parts: LanguageModelV3StreamPart[] = [
						{ type: "stream-start", warnings: [] },
						{
							type: "tool-call",
							toolCallId: "call-1",
							toolName: "readArtifact",
							input: JSON.stringify({ path: "report.bin" }),
						},
						{
							type: "finish",
							finishReason: { unified: "tool-calls", raw: "tool_calls" },
							usage: ZERO_USAGE,
						},
					];
					return {
						stream: new ReadableStream<LanguageModelV3StreamPart>({
							start(controller) {
								for (const part of parts) controller.enqueue(part);
								controller.close();
							},
						}),
					};
				}

				return {
					stream: new ReadableStream<LanguageModelV3StreamPart>({
						async start(controller) {
							await releaseStep2.promise;
							controller.enqueue({ type: "stream-start", warnings: [] });
							controller.enqueue({ type: "text-start", id: "t-1" });
							controller.enqueue({
								type: "text-delta",
								id: "t-1",
								delta: emojiText,
							});
							controller.enqueue({ type: "text-end", id: "t-1" });
							controller.enqueue({
								type: "finish",
								finishReason: { unified: "stop", raw: "stop" },
								usage: ZERO_USAGE,
							});
							controller.close();
						},
					}),
				};
			},
		});

		const userMessage: UIMessage = {
			id: "user-1",
			role: "user",
			parts: [{ type: "text", text: "Load the large artifact" }],
		};

		let finishedMessage: UIMessage | undefined;
		const chatId = "chat-large";
		const streamName = `chat-${chatId}`;

		const transport = new DefaultChatTransport({
			api: "/api/chat",
			fetch: async (input, init) => {
				if (init?.method === "POST") {
					const { messages } = JSON.parse(init.body as string) as {
						messages: UIMessage[];
					};
					return chat.makeResumable(
						streamName,
						async (abortSignal) =>
							streamText({
								model,
								messages: await convertToModelMessages(messages),
								tools: {
									readArtifact: tool({
										description: "Reads a large artifact",
										inputSchema: jsonSchema<{ path: string }>({
											type: "object",
											properties: { path: { type: "string" } },
											required: ["path"],
										}),
										execute: async ({ path }) => ({
											path,
											blob: largeBlob,
										}),
									}),
								},
								stopWhen: stepCountIs(3),
								abortSignal,
							}).toUIMessageStream({
								originalMessages: messages,
								generateMessageId: () => "assistant-1",
								onFinish: ({ responseMessage }) => {
									finishedMessage = responseMessage;
								},
							}),
						{ requestId: messages.at(-1)?.id },
					);
				}
				expect(String(input)).toBe(`/api/chat/${chatId}/stream`);
				return chat.replay(streamName);
			},
		});

		// Start live stream and read until the >1 MiB tool output arrives, then disconnect.
		const live = await transport.sendMessages({
			chatId,
			messages: [userMessage],
			trigger: "submit-message",
			messageId: undefined,
			abortSignal: undefined,
		});
		const reader = live.getReader();
		let sawToolOutput = false;
		while (!sawToolOutput) {
			const { done, value } = await reader.read();
			expect(done).toBe(false);
			if (value?.type === "tool-output-available") {
				expect(value.output).toEqual({ path: "report.bin", blob: largeBlob });
				sawToolOutput = true;
			}
		}
		await reader.cancel();

		// Reconnect mid-generation, then release step 2.
		const reconnected = await transport.reconnectToStream({ chatId });
		expect(reconnected).not.toBeNull();
		releaseStep2.resolve();

		let rebuiltMessage: UIMessage | undefined;
		for await (const msg of readUIMessageStream({
			stream: reconnected!,
			terminateOnError: true,
		})) {
			rebuiltMessage = msg;
		}
		await bgPromise;

		// Both server-side onFinish and reconnected client see the exact same complete message.
		expect(finishedMessage?.id).toBe("assistant-1");
		expect(rebuiltMessage).toEqual(finishedMessage);
		expect(rebuiltMessage?.parts).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					type: "tool-readArtifact",
					toolCallId: "call-1",
					state: "output-available",
					output: { path: "report.bin", blob: largeBlob },
				}),
				expect.objectContaining({
					type: "text",
					text: emojiText,
				}),
			]),
		);

		// Verify S2 actually split the >1 MiB tool output into bounded multipart records.
		const rawStream = getStream(streamName);
		for (const rec of rawStream.rawAppendRecords) {
			expect(rec.meteredBytes).toBeLessThanOrEqual(MAX_APPEND_BYTES);
		}
		const partHeaders = rawStream.records
			.filter((r) => r.headers[0]?.[0] === "part")
			.map((r) => r.headers[0]![1]);
		expect(partHeaders[0]).toBe("first");
		expect(partHeaders.at(-1)).toBe("last");
		expect(partHeaders.length).toBeGreaterThanOrEqual(3);

		// Verify readStoredChunks reassembles every chunk and idle reconnect returns null (204).
		const stored: UIMessageChunk[] = [];
		for await (const { chunk } of readStoredChunks(
			rawStream as unknown as Parameters<typeof readStoredChunks>[0],
		)) {
			stored.push(chunk);
		}
		expect(stored.some((c) => c.type === "tool-output-available")).toBe(true);
		expect(stored.at(-1)).toMatchObject({ type: "finish" });
		expect(await transport.reconnectToStream({ chatId })).toBeNull();
	}, 15_000);

	it("server-side chat.stop() aborts streamText and terminates DefaultChatTransport with an abort chunk", async () => {
		const { s2 } = makeFakeS2();
		let bgPromise: Promise<unknown> | undefined;
		const chat = createResumableChat({
			waitUntil: (p) => {
				bgPromise = p;
			},
			s2,
			basin: "test-basin",
			mode: "shared",
			batchSize: 1,
			lingerDuration: 0,
		});

		let modelAbortSignal: AbortSignal | undefined;
		const model = new MockLanguageModelV3({
			doStream: async ({ abortSignal }) => {
				modelAbortSignal = abortSignal;
				return {
					stream: new ReadableStream<LanguageModelV3StreamPart>({
						start(controller) {
							controller.enqueue({ type: "stream-start", warnings: [] });
							controller.enqueue({ type: "text-start", id: "t-1" });
							controller.enqueue({
								type: "text-delta",
								id: "t-1",
								delta: "Working...",
							});
							abortSignal?.addEventListener(
								"abort",
								() => {
									controller.close();
								},
								{ once: true },
							);
						},
					}),
				};
			},
		});

		const chatId = "chat-stop";
		const streamName = `chat-${chatId}`;

		const transport = new DefaultChatTransport({
			api: "/api/chat",
			fetch: async (_input, init) => {
				if (init?.method === "POST") {
					return chat.makeResumable(streamName, (abortSignal) =>
						streamText({
							model,
							prompt: "Run forever",
							abortSignal,
						}).toUIMessageStream(),
					);
				}
				return chat.replay(streamName);
			},
		});

		const stream = await transport.sendMessages({
			chatId,
			messages: [],
			trigger: "submit-message",
			messageId: undefined,
			abortSignal: undefined,
		});
		const reader = stream.getReader();
		const chunks: UIMessageChunk[] = [];
		while (!chunks.some((c) => c.type === "text-delta")) {
			const { done, value } = await reader.read();
			expect(done).toBe(false);
			chunks.push(value!);
		}

		expect(await chat.stop(streamName)).toBe(true);

		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			chunks.push(value!);
		}
		expect(chunks.at(-1)).toEqual({ type: "abort" });

		await bgPromise;
		expect(modelAbortSignal?.aborted).toBe(true);
		expect(await transport.reconnectToStream({ chatId })).toBeNull();
	}, 5_000);

	it("chat.stop() cancels a stalled plain AsyncIterable source and settles waitUntil (bug_60882f2b)", async () => {
		const { s2, getStream } = makeFakeS2();
		const onPersistError = vi.fn();
		let bgPromise: Promise<unknown> | undefined;
		const chat = createResumableChat({
			waitUntil: (p) => {
				bgPromise = p;
			},
			s2,
			basin: "test-basin",
			mode: "shared",
			batchSize: 1,
			lingerDuration: 0,
			leaseDurationMs: 150,
			onPersistError,
		});

		const stall = deferred();
		let returnCalled = false;
		let finallyRan = false;
		let afterAbandonedYield = false;
		const rawGen = (async function* (): AsyncGenerator<UIMessageChunk> {
			try {
				yield { type: "start" };
				yield { type: "text-start", id: "t-1" };
				yield { type: "text-delta", id: "t-1", delta: "Working..." };
				await stall.promise;
				yield { type: "text-delta", id: "t-1", delta: "should-not-appear" };
				afterAbandonedYield = true;
			} finally {
				finallyRan = true;
			}
		})();
		const source: AsyncIterable<UIMessageChunk> = {
			[Symbol.asyncIterator]() {
				return {
					next: () => rawGen.next(),
					return: (value) => {
						returnCalled = true;
						return rawGen.return(value);
					},
				};
			},
		};

		const chatId = "chat-stop-plain-async-iterable";
		const streamName = `chat-${chatId}`;
		const transport = new DefaultChatTransport({
			api: "/api/chat",
			fetch: async (_input, init) => {
				if (init?.method === "POST") {
					return chat.makeResumable(streamName, source);
				}
				return chat.replay(streamName);
			},
		});

		try {
			const stream = await transport.sendMessages({
				chatId,
				messages: [],
				trigger: "submit-message",
				messageId: undefined,
				abortSignal: undefined,
			});
			const reader = stream.getReader();
			const chunks: UIMessageChunk[] = [];
			while (!chunks.some((c) => c.type === "text-delta")) {
				const { done, value } = await reader.read();
				expect(done).toBe(false);
				chunks.push(value!);
			}

			expect(await chat.stop(streamName)).toBe(true);

			while (true) {
				const { done, value } = await reader.read();
				if (done) break;
				chunks.push(value!);
			}
			expect(chunks.at(-1)).toEqual({ type: "abort" });

			// Fail fast if persistToS2 hangs waiting on the stalled AsyncIterable.
			const outcome = await Promise.race([
				bgPromise!.then(() => "settled" as const),
				new Promise<"timed_out">((resolve) =>
					setTimeout(() => resolve("timed_out"), 1_000),
				),
			]);
			expect(outcome).toBe("settled");
			expect(returnCalled).toBe(true);
			expect(onPersistError).not.toHaveBeenCalled();
			expect(getStream(streamName).openHandles).toBe(0);

			// Once the stalled await resolves, the queued return() runs finally
			// without advancing past the yield or persisting another chunk.
			stall.resolve();
			await vi.waitFor(() => expect(finallyRan).toBe(true), { timeout: 500 });
			expect(afterAbandonedYield).toBe(false);
			expect(
				getStream(streamName).records.some((r) =>
					r.body.includes("should-not-appear"),
				),
			).toBe(false);
		} finally {
			stall.resolve();
		}
	}, 5_000);

	it("surfaces upstream errors via DefaultChatTransport and closes the generation cleanly", async () => {
		const { s2 } = makeFakeS2();
		const onPersistError = vi.fn();
		let bgPromise: Promise<unknown> | undefined;
		const chat = createResumableChat({
			waitUntil: (p) => {
				bgPromise = p;
			},
			s2,
			basin: "test-basin",
			mode: "shared",
			batchSize: 1,
			lingerDuration: 0,
			onError: (err) => `mapped: ${(err as Error).message}`,
			onPersistError,
		});

		const chatId = "chat-err";
		const streamName = `chat-${chatId}`;

		const transport = new DefaultChatTransport({
			api: "/api/chat",
			fetch: async (_input, init) => {
				if (init?.method === "POST") {
					return chat.makeResumable(streamName, async function* () {
						yield { type: "start" };
						throw new Error("upstream boom");
					});
				}
				return chat.replay(streamName);
			},
		});

		const stream = await transport.sendMessages({
			chatId,
			messages: [],
			trigger: "submit-message",
			messageId: undefined,
			abortSignal: undefined,
		});
		const chunks: UIMessageChunk[] = [];
		const reader = stream.getReader();
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			chunks.push(value!);
		}
		await bgPromise;

		expect(chunks).toEqual([
			{ type: "start" },
			{ type: "error", errorText: "mapped: upstream boom" },
		]);
		expect(onPersistError).toHaveBeenCalledOnce();
		expect(await transport.reconnectToStream({ chatId })).toBeNull();
	}, 5_000);
});
