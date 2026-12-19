import type { S2 } from "@s2-dev/streamstore";
import type { StreamChunk } from "@tanstack/ai";
import { createResumableChat as createAiSdkChat } from "../../aisdk/index.js";
import {
	type Chunk as AnthropicChunk,
	createResumableChat as createAnthropicChat,
} from "../../anthropic/index.js";
import { pipeSseFrames } from "../../client-utils.js";
import { createResumableStreamContext } from "../../index.js";
import { cancelRun, s2Stream } from "../../tanstack-ai/index.js";

export type LayoutKind = "single" | "shared" | "session" | "run";

export interface DriverCapabilities {
	/** Writer appends s2-heartbeat while idle so lease does not expire (I8). */
	heartbeats: boolean;
	/** Readers reap an abandoned generation after leaseDurationMs (6.6). */
	readerReaping: boolean;
	/** Claiming an abandoned active generation with readable records takes it over (6.1). */
	claimTakeover: boolean;
	/** Stop aborts an idle writer's source (I12). */
	stopAbortsIdleWriter: boolean;
	/** Stop is conditional on an active generation (6.4). */
	stopConditionalOnActive: boolean;
	/** Supports requestId retry rejoin (7.3). */
	requestIdRejoin: boolean;
	/** Supports live cross-generation replay (7.3). */
	liveSessionReplay: boolean;
	/** Supports reading a completed generation after its terminal fence. */
	readsAfterEnd: boolean;
	/** Writer skips foreign trim records without failing its generation (I9, 6.2). */
	skipsForeignTrims: boolean;
	/** Chat session cursors encode stream incarnation (D2). */
	incarnationCursors: boolean;
}

export type ReaderItem =
	| {
			kind: "chunk";
			genId: number;
			idx: number;
			payload: string;
			cursor?: string;
	  }
	| { kind: "error-chunk"; message: string; cursor?: string }
	| { kind: "stop-chunk"; cursor?: string }
	| { kind: "done"; sawSseDone?: boolean }
	| { kind: "error"; error: unknown };

export interface ReaderHandle {
	readonly id: string;
	readonly kind: "lazy" | "resume" | "replay" | "live" | "join";
	/** Generation ID this reader is expected to read (undefined for cross-gen session reads). */
	readonly targetGenId: number | undefined;
	/** Pull one item; returns null if the timeout elapses with no item ready. */
	pullOne(timeoutMs?: number): Promise<ReaderItem | null>;
	/** Drain remaining items until done or error (throws on timeout). */
	drain(timeoutMs?: number): Promise<ReaderItem[]>;
	/** Cancel/close the reader promptly. */
	cancel(): Promise<void>;
	/** Items already observed by pullOne/drain. */
	readonly seen: ReaderItem[];
	readonly closed: boolean;
}

export interface WriterHandle {
	readonly genId: number;
	readonly requestId?: string;
	/** Emit chunk `idx` for this generation. Resolves once enqueued (or acked for TanStack). */
	emit(idx: number, payload: string): Promise<string | undefined>;
	/** Finish cleanly and wait for persistence/close to complete. */
	finish(): Promise<void>;
	/** Fail the source with an error and wait for persistence/close to complete. */
	fail(message: string): Promise<void>;
	/** Abandon the writer without closing (simulates a crashed server). */
	crash(opts?: { afterFinalChunk?: boolean }): Promise<void>;
	/** Whether the writer's source abort/cancel signal fired. */
	isAborted(): boolean;
	/** Wait for the background persistence task (if any) to settle. */
	waitSettled(timeoutMs?: number): Promise<void>;
	/** Release crashed resources during test teardown. */
	forceCleanup(): Promise<void>;
}

export type StartWriterResult =
	| {
			status: "claimed";
			writer: WriterHandle;
			/** Reader returned directly on the start call (lazy reader or 200 SSE response). */
			initialReader?: ReaderHandle;
	  }
	| {
			status: "rejoined";
			reader?: ReaderHandle;
	  }
	| {
			status: "in-use";
	  };

export type ProbeResult =
	| { kind: "generic"; value: null | true | "DONE" }
	| { kind: "snapshot"; items: ReaderItem[] }
	| { kind: "none" };

export interface IntegrationDriver {
	readonly name: string;
	readonly layout: LayoutKind;
	readonly capabilities: DriverCapabilities;
	readonly persistErrors: unknown[];
	/** S2 stream name used for a logical key (differs for TanStack's streamPrefix). */
	s2StreamName(streamId: string): string;
	startWriter(
		streamId: string,
		genId: number,
		opts?: {
			requestId?: string;
			delivery?: "response" | "replay";
			/** For generic: use resumableStream (claim-or-resume) instead of createNewResumableStream. */
			claimOrResume?: boolean;
		},
	): Promise<StartWriterResult>;
	stop(streamId: string): Promise<boolean | undefined>;
	openReader(
		streamId: string,
		kind: "resume" | "replay" | "live" | "join",
		opts?: {
			from?: string | number;
			skip?: number;
			/** For generic: read completed streams too (`resumeStream`). */
			includeEnded?: boolean;
			targetGenId?: number;
		},
	): Promise<ReaderHandle | null>;
	probe(streamId: string): Promise<ProbeResult>;
	close(): Promise<void>;
}

const CHUNK_RE = /^<<G(\d+):C(\d+):([\s\S]*)>>$/;

export function encodeTaggedChunk(
	genId: number,
	idx: number,
	payload: string,
): string {
	return `<<G${genId}:C${idx}:${payload}>>`;
}

export function parseTaggedChunk(
	text: string,
): { genId: number; idx: number; payload: string } | undefined {
	const m = CHUNK_RE.exec(text);
	if (!m) return undefined;
	return {
		genId: Number(m[1]),
		idx: Number(m[2]),
		payload: m[3]!,
	};
}

/** Manual queue-backed ReadableStream for deterministic chunk-by-chunk emission. */
class PushQueue<T> {
	private controller?: ReadableStreamDefaultController<T>;
	private queued: Array<
		| { kind: "value"; value: T }
		| { kind: "end" }
		| { kind: "error"; err: Error }
	> = [];
	private closed = false;
	public cancelled = false;
	readonly stream: ReadableStream<T>;

	constructor() {
		this.stream = new ReadableStream<T>({
			start: (controller) => {
				this.controller = controller;
				for (const entry of this.queued) this.apply(entry);
				this.queued = [];
			},
			cancel: () => {
				this.cancelled = true;
				this.closed = true;
			},
		});
	}

	private apply(
		entry:
			| { kind: "value"; value: T }
			| { kind: "end" }
			| { kind: "error"; err: Error },
	) {
		if (!this.controller || this.cancelled) return;
		if (entry.kind === "value") this.controller.enqueue(entry.value);
		else if (entry.kind === "end") this.controller.close();
		else this.controller.error(entry.err);
	}

	push(value: T) {
		if (this.closed || this.cancelled) return;
		if (this.controller) this.controller.enqueue(value);
		else this.queued.push({ kind: "value", value });
	}

	end() {
		if (this.closed || this.cancelled) return;
		this.closed = true;
		if (this.controller) this.controller.close();
		else this.queued.push({ kind: "end" });
	}

	fail(message: string) {
		if (this.closed || this.cancelled) return;
		this.closed = true;
		const err = new Error(message);
		if (this.controller) this.controller.error(err);
		else this.queued.push({ kind: "error", err });
	}
}

const TIMEOUT = Symbol("timeout");

async function withTimeout<T>(
	promise: Promise<T>,
	ms: number,
): Promise<T | typeof TIMEOUT> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			promise,
			new Promise<typeof TIMEOUT>((resolve) => {
				timer = setTimeout(() => resolve(TIMEOUT), ms);
			}),
		]);
	} finally {
		if (timer) clearTimeout(timer);
	}
}

let readerCounter = 0;

function makeReaderFromGenerator(
	kind: ReaderHandle["kind"],
	targetGenId: number | undefined,
	gen: AsyncGenerator<ReaderItem>,
	onCancel: () => Promise<void>,
): ReaderHandle {
	const id = `${kind}-${++readerCounter}`;
	const seen: ReaderItem[] = [];
	let closed = false;
	let pendingNext: Promise<IteratorResult<ReaderItem>> | undefined;

	const readNext = () => {
		pendingNext ??= gen.next().catch(
			(error): IteratorResult<ReaderItem> => ({
				done: false,
				value: { kind: "error", error },
			}),
		);
		return pendingNext;
	};

	const handle: ReaderHandle = {
		id,
		kind,
		targetGenId,
		seen,
		get closed() {
			return closed;
		},
		async pullOne(timeoutMs = 3_000) {
			if (closed) return { kind: "done" };
			const result = await withTimeout(readNext(), timeoutMs);
			if (result === TIMEOUT) return null;
			pendingNext = undefined;
			if (result.done) {
				closed = true;
				const item: ReaderItem = { kind: "done" };
				seen.push(item);
				return item;
			}
			const item = result.value;
			seen.push(item);
			if (item.kind === "done" || item.kind === "error") closed = true;
			return item;
		},
		async drain(timeoutMs = 5_000) {
			const deadline = Date.now() + timeoutMs;
			const out: ReaderItem[] = [];
			while (!closed) {
				const remaining = Math.max(10, deadline - Date.now());
				const item = await handle.pullOne(remaining);
				if (item === null) {
					throw new Error(
						`Reader ${id} timed out after ${timeoutMs}ms (seen ${seen.length} items)`,
					);
				}
				out.push(item);
				if (item.kind === "done" || item.kind === "error") break;
			}
			return out;
		},
		async cancel() {
			if (closed) return;
			closed = true;
			await onCancel().catch(() => {});
			await gen.return(undefined).catch(() => {});
		},
	};
	return handle;
}

function wrapStringStreamReader(
	stream: ReadableStream<string>,
	kind: ReaderHandle["kind"],
	targetGenId: number | undefined,
): ReaderHandle {
	const reader = stream.getReader();
	let cancelled = false;
	async function* iter(): AsyncGenerator<ReaderItem> {
		try {
			while (!cancelled) {
				const { done, value } = await reader.read();
				if (done) {
					yield { kind: "done" };
					return;
				}
				const parsed = parseTaggedChunk(value);
				if (parsed) {
					yield {
						kind: "chunk",
						genId: parsed.genId,
						idx: parsed.idx,
						payload: parsed.payload,
					};
				} else {
					// e.g. skipCharacters sliced the prefix
					yield {
						kind: "chunk",
						genId: targetGenId ?? -1,
						idx: -1,
						payload: value,
					};
				}
			}
		} catch (error) {
			if (!cancelled) yield { kind: "error", error };
		} finally {
			reader.releaseLock();
		}
	}
	return makeReaderFromGenerator(kind, targetGenId, iter(), async () => {
		cancelled = true;
		await reader.cancel().catch(() => {});
	});
}

function wrapChatSseReader(
	response: Response,
	kind: ReaderHandle["kind"],
	targetGenId: number | undefined,
	flavor: "aisdk" | "anthropic",
): ReaderHandle {
	const ac = new AbortController();
	async function* iter(): AsyncGenerator<ReaderItem> {
		if (!response.body) {
			yield { kind: "done" };
			return;
		}
		let sawDone = false;
		try {
			for await (const frame of pipeSseFrames(response.body, ac.signal)) {
				if (frame.data === "[DONE]") {
					sawDone = true;
					continue;
				}
				if (!frame.data) continue;
				const parsed = JSON.parse(frame.data) as Record<string, unknown>;
				const cursor = frame.id;
				if (flavor === "aisdk") {
					if (
						parsed.type === "text-delta" &&
						typeof parsed.delta === "string"
					) {
						const tagged = parseTaggedChunk(parsed.delta);
						if (!tagged) {
							throw new Error(`Unexpected AI SDK delta: ${parsed.delta}`);
						}
						yield { kind: "chunk", ...tagged, cursor };
					} else if (parsed.type === "error") {
						yield {
							kind: "error-chunk",
							message: String(parsed.errorText ?? ""),
							cursor,
						};
					} else if (parsed.type === "abort") {
						yield { kind: "stop-chunk", cursor };
					}
				} else {
					// Verify Anthropic SSE `event:` matches JSON `type`.
					if (typeof parsed.type === "string" && frame.event !== parsed.type) {
						throw new Error(
							`Anthropic SSE event mismatch: event=${frame.event} vs type=${parsed.type}`,
						);
					}
					if (parsed.type === "content_block_delta") {
						const delta = parsed.delta as { text?: string } | undefined;
						const tagged = parseTaggedChunk(String(delta?.text ?? ""));
						if (!tagged) {
							throw new Error(`Unexpected Anthropic delta: ${frame.data}`);
						}
						yield { kind: "chunk", ...tagged, cursor };
					} else if (parsed.type === "error") {
						const errObj = parsed.error as { message?: string } | undefined;
						yield {
							kind: "error-chunk",
							message: String(errObj?.message ?? ""),
							cursor,
						};
					} else if (parsed.type === "message_stop") {
						yield { kind: "stop-chunk", cursor };
					}
				}
			}
			yield { kind: "done", sawSseDone: sawDone };
		} catch (error) {
			if (!ac.signal.aborted) yield { kind: "error", error };
		}
	}
	return makeReaderFromGenerator(kind, targetGenId, iter(), async () => {
		ac.abort();
		await response.body?.cancel().catch(() => {});
	});
}

export interface DriverConfig {
	s2: S2;
	basin: string;
	leaseDurationMs: number;
}

export function createGenericDriver(config: DriverConfig): IntegrationDriver {
	const persistErrors: unknown[] = [];
	const bgPromises: Promise<unknown>[] = [];

	const ctx = createResumableStreamContext({
		s2: config.s2,
		basin: config.basin,
		batchSize: 2,
		lingerDuration: 10,
		leaseDurationMs: config.leaseDurationMs,
		onPersistError: (err) => persistErrors.push(err),
		waitUntil: (p) => {
			bgPromises.push(p);
		},
	});

	return {
		name: "generic",
		layout: "single",
		capabilities: {
			heartbeats: true,
			readerReaping: true,
			claimTakeover: false,
			stopAbortsIdleWriter: true,
			stopConditionalOnActive: true,
			requestIdRejoin: false,
			liveSessionReplay: false,
			readsAfterEnd: true,
			skipsForeignTrims: true,
			incarnationCursors: false,
		},
		persistErrors,
		s2StreamName: (id) => id,

		async startWriter(streamId, genId, opts) {
			let queue: PushQueue<string> | undefined;
			let factoryCalled = false;
			let persisted: Promise<unknown> = Promise.resolve();
			const killable = makeKillableS2(config.s2);
			const writerCtx = createResumableStreamContext({
				s2: killable.s2,
				basin: config.basin,
				batchSize: 2,
				lingerDuration: 10,
				leaseDurationMs: config.leaseDurationMs,
				onPersistError: (err) => {
					if (!killable.isKilled()) persistErrors.push(err);
				},
				waitUntil: (p) => {
					persisted = p;
					bgPromises.push(p);
				},
			});
			const makeStream = () => {
				factoryCalled = true;
				queue = new PushQueue<string>();
				return queue.stream;
			};
			const stream = opts?.claimOrResume
				? await writerCtx.resumableStream(streamId, makeStream)
				: await writerCtx.createNewResumableStream(streamId, makeStream);

			if (!factoryCalled) {
				if (stream) {
					return {
						status: "rejoined",
						reader: wrapStringStreamReader(stream, "resume", undefined),
					};
				}
				return { status: "in-use" };
			}
			const q = queue!;
			const writer: WriterHandle = {
				genId,
				async emit(idx, payload) {
					q.push(encodeTaggedChunk(genId, idx, payload));
					return undefined;
				},
				async finish() {
					q.end();
					await persisted;
				},
				async fail(message) {
					q.fail(message);
					await persisted;
				},
				async crash() {
					killable.kill();
					q.end();
					await withTimeout(persisted, 1_000);
				},
				isAborted: () => q.cancelled,
				async waitSettled(timeoutMs = 3_000) {
					await withTimeout(persisted, timeoutMs);
				},
				async forceCleanup() {
					q.end();
					await withTimeout(persisted, 1_000);
				},
			};
			// Re-open the lazy reader against the unkilled client if we crash later:
			// initialReader comes from writerCtx, so only kill persistence if unread or keep separate.
			return {
				status: "claimed",
				writer,
				initialReader: stream
					? wrapStringStreamReader(stream, "lazy", genId)
					: undefined,
			};
		},

		async stop(streamId) {
			await ctx.stopStream(streamId);
			return undefined;
		},

		async openReader(streamId, kind, opts) {
			const stream = opts?.includeEnded
				? await ctx.resumeStream(streamId, opts?.skip)
				: await ctx.resumeExistingStream(streamId, opts?.skip);
			if (!stream) return null;
			return wrapStringStreamReader(stream, kind, opts?.targetGenId);
		},

		async probe(streamId) {
			return { kind: "generic", value: await ctx.hasExistingStream(streamId) };
		},

		async close() {
			await Promise.allSettled(bgPromises.map((p) => withTimeout(p, 1_000)));
			await ctx.close();
		},
	};
}

export function createChatDriver(
	mode: "single-use" | "shared" | "session",
	config: DriverConfig,
): IntegrationDriver {
	const flavor = mode === "session" ? "anthropic" : "aisdk";
	const persistErrors: unknown[] = [];
	const bgPromises: Promise<unknown>[] = [];

	const common = {
		s2: config.s2,
		basin: config.basin,
		mode,
		batchSize: 2,
		lingerDuration: 10,
		leaseDurationMs: config.leaseDurationMs,
		onPersistError: (err: unknown) => persistErrors.push(err),
		waitUntil: (p: Promise<unknown>) => {
			bgPromises.push(p);
		},
	};

	const aiChat = flavor === "aisdk" ? createAiSdkChat(common) : undefined;
	const anthropicChat =
		flavor === "anthropic" ? createAnthropicChat(common) : undefined;

	return {
		name: `chat:${mode}`,
		layout: mode === "single-use" ? "single" : mode,
		capabilities: {
			heartbeats: true,
			readerReaping: true,
			claimTakeover: mode !== "single-use",
			stopAbortsIdleWriter: true,
			stopConditionalOnActive: true,
			requestIdRejoin: true,
			liveSessionReplay: mode === "session",
			readsAfterEnd: mode === "session",
			skipsForeignTrims: true,
			incarnationCursors: mode === "session",
		},
		persistErrors,
		s2StreamName: (id) => id,

		async startWriter(streamId, genId, opts) {
			const queue = new PushQueue<unknown>();
			let sourceSignal: AbortSignal | undefined;
			let persisted: Promise<unknown> | undefined;
			const delivery = opts?.delivery ?? "response";
			const killable = makeKillableS2(config.s2);
			const writerCommon = {
				...common,
				s2: killable.s2,
				onPersistError: (err: unknown) => {
					if (!killable.isKilled()) persistErrors.push(err);
				},
				waitUntil: (p: Promise<unknown>) => {
					persisted = p;
					bgPromises.push(p);
				},
			};
			const writerAi =
				flavor === "aisdk" ? createAiSdkChat(writerCommon) : undefined;
			const writerAnthropic =
				flavor === "anthropic" ? createAnthropicChat(writerCommon) : undefined;

			const response = writerAi
				? await writerAi.makeResumable(
						streamId,
						(signal) => {
							sourceSignal = signal;
							return queue.stream as ReadableStream<
								Parameters<
									typeof writerAi.makeResumable
								>[1] extends ReadableStream<infer C>
									? C
									: never
							>;
						},
						{ delivery, requestId: opts?.requestId },
					)
				: await writerAnthropic!.makeResumable(
						streamId,
						(signal) => {
							sourceSignal = signal;
							return queue.stream as ReadableStream<AnthropicChunk>;
						},
						{ delivery, requestId: opts?.requestId },
					);

			if (response.status === 409) {
				await response.body?.cancel().catch(() => {});
				return { status: "in-use" };
			}
			// waitUntil is invoked synchronously before makeResumable returns iff claimed.
			if (!persisted) {
				if (response.status === 202) {
					await response.body?.cancel().catch(() => {});
					return { status: "rejoined" };
				}
				return {
					status: "rejoined",
					reader: wrapChatSseReader(response, "replay", undefined, flavor),
				};
			}

			const q = queue;
			const bg = persisted;
			const writer: WriterHandle = {
				genId,
				requestId: opts?.requestId,
				async emit(idx, payload) {
					const tagged = encodeTaggedChunk(genId, idx, payload);
					if (flavor === "aisdk") {
						q.push({ type: "text-delta", id: "t", delta: tagged });
					} else {
						q.push({
							type: "content_block_delta",
							index: 0,
							delta: { type: "text_delta", text: tagged },
						});
					}
					return undefined;
				},
				async finish() {
					q.end();
					await bg;
				},
				async fail(message) {
					q.fail(message);
					await bg;
				},
				async crash() {
					// Simulate process death: cut off this writer's S2 access so no
					// fallback terminal fence or further writes can land.
					killable.kill();
					q.end();
					await withTimeout(bg, 1_000);
				},
				isAborted: () => Boolean(sourceSignal?.aborted || q.cancelled),
				async waitSettled(timeoutMs = 3_000) {
					await withTimeout(bg, timeoutMs);
				},
				async forceCleanup() {
					q.end();
					await withTimeout(bg, 1_000);
				},
			};

			if (response.status === 202) {
				await response.body?.cancel().catch(() => {});
				return { status: "claimed", writer };
			}
			return {
				status: "claimed",
				writer,
				initialReader: wrapChatSseReader(response, "replay", genId, flavor),
			};
		},

		async stop(streamId) {
			return aiChat
				? await aiChat.stop(streamId)
				: await anthropicChat!.stop(streamId);
		},

		async openReader(streamId, kind, opts) {
			const replayOpts =
				kind === "live"
					? {
							live: true,
							fromSeqNum: opts?.from,
						}
					: {
							fromSeqNum: opts?.from,
						};
			const response = aiChat
				? await aiChat.replay(streamId, replayOpts)
				: await anthropicChat!.replay(streamId, replayOpts);
			if (response.status === 204) {
				await response.body?.cancel().catch(() => {});
				return null;
			}
			return wrapChatSseReader(
				response,
				kind,
				mode === "session" ? undefined : opts?.targetGenId,
				flavor,
			);
		},

		async probe() {
			return { kind: "none" };
		},

		async close() {
			await Promise.allSettled(bgPromises.map((p) => withTimeout(p, 1_000)));
			if (aiChat) await aiChat.close();
			if (anthropicChat) await anthropicChat.close();
		},
	};
}

const TANSTACK_PREFIX = "model/runs/";

function toTanStackReaderItem(
	chunk: StreamChunk,
	cursor?: string,
): ReaderItem | undefined {
	if (chunk.type === "TEXT_MESSAGE_CONTENT") {
		const delta = (chunk as { delta?: string }).delta ?? "";
		const tagged = parseTaggedChunk(delta);
		if (!tagged) throw new Error(`Unexpected TanStack delta: ${delta}`);
		return { kind: "chunk", ...tagged, cursor };
	}
	if (chunk.type === "RUN_ERROR") {
		return {
			kind: "error-chunk",
			message: String((chunk as { message?: string }).message ?? ""),
			cursor,
		};
	}
	return undefined;
}

/** Wraps an S2 client so a crashed writer's background writes/heartbeats stop immediately. */
function makeKillableS2(s2: S2): {
	s2: S2;
	kill(): void;
	isKilled(): boolean;
} {
	let killed = false;
	const fail = () => {
		throw new Error("Simulated writer crash");
	};
	const wrapProducer = (
		p: Awaited<
			ReturnType<ReturnType<ReturnType<S2["basin"]>["stream"]>["producer"]>
		>,
	) =>
		new Proxy(p, {
			get(target, prop) {
				if (killed && prop === "submit") {
					return () => Promise.reject(new Error("Simulated writer crash"));
				}
				const val = Reflect.get(target, prop, target);
				return typeof val === "function" ? val.bind(target) : val;
			},
		});
	const wrapStream = (stream: ReturnType<ReturnType<S2["basin"]>["stream"]>) =>
		new Proxy(stream, {
			get(target, prop) {
				if (killed && prop !== "close") {
					return () => Promise.reject(new Error("Simulated writer crash"));
				}
				if (prop === "producer") {
					return async (...args: Parameters<typeof target.producer>) => {
						if (killed) fail();
						const p = await target.producer(...args);
						return wrapProducer(p);
					};
				}
				const val = Reflect.get(target, prop, target);
				return typeof val === "function" ? val.bind(target) : val;
			},
		});
	const wrapped = {
		basins: s2.basins,
		basin(name: string) {
			if (killed) fail();
			const b = s2.basin(name);
			return {
				streams: b.streams,
				stream: (streamName: string, opts?: Parameters<typeof b.stream>[1]) => {
					if (killed) fail();
					return wrapStream(b.stream(streamName, opts));
				},
			};
		},
		close: () => s2.close(),
	} as unknown as S2;
	return {
		s2: wrapped,
		kill() {
			killed = true;
		},
		isKilled: () => killed,
	};
}

export function createTanStackDriver(config: DriverConfig): IntegrationDriver {
	const persistErrors: unknown[] = [];
	const baseOpts = {
		s2: config.s2,
		basin: config.basin,
		streamPrefix: TANSTACK_PREFIX,
		leaseDurationMs: config.leaseDurationMs,
		firstChunkDeadlineMs: 500,
	};

	return {
		name: "tanstack-ai",
		layout: "run",
		capabilities: {
			heartbeats: true,
			readerReaping: true,
			claimTakeover: false,
			stopAbortsIdleWriter: true,
			stopConditionalOnActive: true,
			requestIdRejoin: false,
			liveSessionReplay: false,
			readsAfterEnd: true,
			skipsForeignTrims: true,
			incarnationCursors: false,
		},
		persistErrors,
		s2StreamName: (runId) => `${TANSTACK_PREFIX}${runId}`,

		async startWriter(runId, genId) {
			const abortController = new AbortController();
			const killable = makeKillableS2(config.s2);
			const adapter = s2Stream(
				{ runId },
				{ ...baseOpts, s2: killable.s2, abortController },
			);

			// Claim by appending RUN_STARTED (matches TanStack's producer startup).
			try {
				await adapter.append([
					{
						type: "RUN_STARTED",
						runId,
						timestamp: Date.now(),
					} as StreamChunk,
				]);
			} catch (err) {
				const msg = err instanceof Error ? err.message : String(err);
				if (/already has a producer|was cancelled or already ended/.test(msg)) {
					return { status: "in-use" };
				}
				throw err;
			}

			let crashed = false;
			let closed = false;
			let cancelSettled: Promise<void> = Promise.resolve();

			// Mimic TanStack core: when remote cancel aborts abortController,
			// write RUN_ERROR and close the run (unless already crashed/closed).
			abortController.signal.addEventListener(
				"abort",
				() => {
					if (crashed || closed) return;
					closed = true;
					cancelSettled = (async () => {
						try {
							await adapter.append([
								{
									type: "RUN_ERROR",
									timestamp: Date.now(),
									message: "Request aborted",
									code: "aborted",
									error: { message: "Request aborted", code: "aborted" },
								} as StreamChunk,
							]);
							await adapter.close();
						} catch {
							// Already fenced out or ended.
						}
					})();
				},
				{ once: true },
			);

			const writer: WriterHandle = {
				genId,
				async emit(idx, payload) {
					const [offset] = await adapter.append([
						{
							type: "TEXT_MESSAGE_CONTENT",
							messageId: `m-${genId}`,
							timestamp: Date.now(),
							delta: encodeTaggedChunk(genId, idx, payload),
						} as StreamChunk,
					]);
					return offset;
				},
				async finish() {
					if (closed) {
						await cancelSettled;
						return;
					}
					closed = true;
					await adapter.append([
						{
							type: "RUN_FINISHED",
							runId,
							finishReason: "stop",
							timestamp: Date.now(),
						} as StreamChunk,
					]);
					await adapter.close();
				},
				async fail(message) {
					if (closed) {
						await cancelSettled;
						return;
					}
					closed = true;
					await adapter.append([
						{
							type: "RUN_ERROR",
							timestamp: Date.now(),
							message,
							error: { message },
						} as StreamChunk,
					]);
					await adapter.close();
				},
				async crash(opts) {
					crashed = true;
					if (opts?.afterFinalChunk) {
						await adapter.append([
							{
								type: "RUN_FINISHED",
								runId,
								finishReason: "stop",
								timestamp: Date.now(),
							} as StreamChunk,
						]);
					}
					// Cut off the producer's S2 access so heartbeats stop, simulating a dead process.
					killable.kill();
					await adapter.close().catch(() => {});
				},
				isAborted: () => abortController.signal.aborted,
				async waitSettled(timeoutMs = 3_000) {
					await withTimeout(cancelSettled, timeoutMs);
				},
				async forceCleanup() {
					closed = true;
					await withTimeout(
						adapter.close().catch(() => {}),
						1_000,
					);
				},
			};

			return { status: "claimed", writer };
		},

		async stop(runId) {
			return await cancelRun(runId, baseOpts);
		},

		async openReader(runId, kind, opts) {
			const offset = opts?.from !== undefined ? String(opts.from) : "-1";
			const adapter = s2Stream({ runId, offset }, baseOpts);
			const ac = new AbortController();
			async function* iter(): AsyncGenerator<ReaderItem> {
				try {
					for await (const entry of adapter.read(offset, ac.signal)) {
						const item = toTanStackReaderItem(entry.chunk, entry.offset);
						if (item) yield item;
					}
					yield { kind: "done" };
				} catch (error) {
					if (!ac.signal.aborted) yield { kind: "error", error };
				}
			}
			return makeReaderFromGenerator(
				kind,
				opts?.targetGenId,
				iter(),
				async () => {
					ac.abort();
				},
			);
		},

		async probe(runId) {
			const adapter = s2Stream({ runId }, baseOpts);
			const snap = await adapter.snapshot();
			const items = snap
				.map((e) => toTanStackReaderItem(e.chunk, e.offset))
				.filter((x): x is ReaderItem => x !== undefined);
			return { kind: "snapshot", items };
		},

		async close() {},
	};
}
