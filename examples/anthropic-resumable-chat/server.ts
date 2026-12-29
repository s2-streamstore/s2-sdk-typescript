#!/usr/bin/env bun
/**
 * Resumable Anthropic chat backed by two S2 streams per chat:
 *
 *   - History stream `${HISTORY_PREFIX}-${chatId}`
 *     Appended via the raw S2 SDK. One record per chat message:
 *       { role: "user",      content: string }
 *       { role: "assistant", content: ContentBlock[] }
 *
 *   - Live stream `${LIVE_PREFIX}-${chatId}`
 *     One shared S2 stream per chat, written via `createResumableChat`.
 *     Stores the raw Anthropic event sequence so the browser can replay
 *     an in-flight turn after F5 / disconnect.
 *
 * Endpoints:
 *   POST /api/chat              { id, message }   → 202
 *   GET  /api/chat/stream?id=                     → SSE (replay active turn) or 204
 *   GET  /api/chat/history?id=                    → { messages: ChatMessage[] }
 */

import { dirname, join } from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import type {
	ContentBlock,
	MessageParam,
	RawMessageStreamEvent,
} from "@anthropic-ai/sdk/resources/messages";
import {
	AppendInput,
	AppendRecord,
	S2,
	S2Environment,
	S2Error,
	SeqNumMismatchError,
	ServerError,
} from "@s2-dev/streamstore";
import { createResumableChat } from "@s2-dev/resumable-stream/anthropic";

const PORT = Number.parseInt(process.env.PORT || "3458", 10);
const PUBLIC_DIR = join(dirname(import.meta.path), "public");
const HISTORY_PREFIX =
	process.env.S2_CHAT_HISTORY_PREFIX || "anthropic-chat-history";
const LIVE_PREFIX = process.env.S2_CHAT_LIVE_PREFIX || "anthropic-chat-live";
const CHAT_ID_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;
const MODEL = process.env.ANTHROPIC_MODEL || "claude-haiku-4-5-20251001";
const MAX_TOKENS = Number.parseInt(process.env.ANTHROPIC_MAX_TOKENS || "1024", 10);

const { accessToken, endpoints } = S2Environment.parse();
if (!accessToken) throw new Error("Set S2_ACCESS_TOKEN");
const basin = process.env.S2_BASIN;
if (!basin) throw new Error("Set S2_BASIN");
const anthropicKey = process.env.ANTHROPIC_API_KEY;
if (!anthropicKey) throw new Error("Set ANTHROPIC_API_KEY");

const s2 = new S2({ accessToken, endpoints });
const basinClient = s2.basin(basin);

const chat = createResumableChat({
	// Bun is long-running, so persistence continues after the response returns.
	waitUntil: null,
	accessToken,
	basin,
	endpoints,
	// A shared claim serializes turns across server instances; history is separate.
	mode: "shared",
});
const anthropic = new Anthropic({ apiKey: anthropicKey });

interface UserMessage {
	role: "user";
	content: string;
}
interface AssistantMessage {
	role: "assistant";
	content: ContentBlock[];
}
type ChatMessage = UserMessage | AssistantMessage;

const historyStreamName = (chatId: string) => `${HISTORY_PREFIX}-${chatId}`;
const liveStreamName = (chatId: string) => `${LIVE_PREFIX}-${chatId}`;

const isValidChatId = (value: unknown): value is string =>
	typeof value === "string" && CHAT_ID_PATTERN.test(value);

const isUserText = (value: unknown): value is string =>
	typeof value === "string" && value.length > 0 && value.length <= 2000;

function isChatMessage(value: unknown): value is ChatMessage {
	if (typeof value !== "object" || value === null) return false;
	const v = value as { role?: unknown; content?: unknown };
	if (v.role === "user") return typeof v.content === "string";
	if (v.role === "assistant") return Array.isArray(v.content);
	return false;
}

async function readHistory(
	chatId: string,
): Promise<{ messages: ChatMessage[]; nextSeqNum: number }> {
	const stream = basinClient.stream(historyStreamName(chatId));
	const messages: ChatMessage[] = [];
	try {
		const session = await stream.readSession(
			{
				start: { from: { seqNum: 0 }, clamp: true },
				stop: { waitSecs: 0 },
			},
			{ as: "string" },
		);
		try {
			for await (const record of session) {
				if (typeof record.body !== "string") continue;
				try {
					const parsed = JSON.parse(record.body);
					if (isChatMessage(parsed)) messages.push(parsed);
				} catch {}
			}
			return { messages, nextSeqNum: session.nextSeqNum() ?? 0 };
		} finally {
			await session[Symbol.asyncDispose]?.();
		}
	} catch (err: unknown) {
		if (
			messages.length === 0 &&
			err instanceof ServerError &&
			err.status === 404
		) {
			return { messages: [], nextSeqNum: 0 };
		}
		throw err;
	} finally {
		await stream.close();
	}
}

const INLINE_HISTORY_RETRY_DELAYS_MS = [250, 500, 1_000, 2_000];
const BACKGROUND_HISTORY_RETRY_DELAYS_MS = [
	2_000, 4_000, 8_000, 16_000, 30_000,
];

interface PendingAssistantTurn {
	message: AssistantMessage;
	matchSeqNum: number;
}

const pendingAssistantTurns = new Map<string, PendingAssistantTurn>();

const sleep = (ms: number, unref = false) =>
	new Promise<void>((resolve) => {
		const timer = setTimeout(resolve, ms);
		if (unref) timer.unref?.();
	});

function isSeqNumMismatch(error: unknown): boolean {
	const root = error instanceof S2Error ? error.rootCause() : error;
	return root instanceof SeqNumMismatchError;
}

function isRetryableHistoryError(error: unknown): boolean {
	if (error instanceof S2Error) return error.isRetryable();
	return true;
}

async function appendHistoryMessage(
	chatId: string,
	message: ChatMessage,
	matchSeqNum?: number,
): Promise<number> {
	const stream = basinClient.stream(historyStreamName(chatId));
	try {
		const ack = await stream.append(
			AppendInput.create(
				[AppendRecord.string({ body: JSON.stringify(message) })],
				matchSeqNum !== undefined ? { matchSeqNum } : {},
			),
		);
		return ack.end.seqNum;
	} finally {
		await stream.close();
	}
}

async function hasRecordAtSeqNum(
	chatId: string,
	seqNum: number,
	expectedBody: string,
): Promise<boolean> {
	const stream = basinClient.stream(historyStreamName(chatId));
	try {
		const batch = await stream.read(
			{
				start: { from: { seqNum } },
				stop: { limits: { count: 1 }, waitSecs: 0 },
			},
			{ as: "string" },
		);
		const record = batch.records[0];
		return record?.seqNum === seqNum && record.body === expectedBody;
	} catch {
		return false;
	} finally {
		await stream.close();
	}
}

async function tryAppendAssistantHistory(
	chatId: string,
	message: AssistantMessage,
	matchSeqNum: number,
	retryDelaysMs: readonly number[],
	unrefTimers = false,
): Promise<{ persisted: boolean; retryable: boolean; lastError?: unknown }> {
	const encoded = JSON.stringify(message);
	let lastError: unknown;
	for (let attempt = 0; attempt <= retryDelaysMs.length; attempt += 1) {
		try {
			await appendHistoryMessage(chatId, message, matchSeqNum);
			return { persisted: true, retryable: false };
		} catch (error: unknown) {
			if (isSeqNumMismatch(error)) {
				// A previous attempt may have committed before its reply was lost.
				if (await hasRecordAtSeqNum(chatId, matchSeqNum, encoded)) {
					return { persisted: true, retryable: false };
				}
				return { persisted: false, retryable: false, lastError: error };
			}
			if (!isRetryableHistoryError(error)) {
				return { persisted: false, retryable: false, lastError: error };
			}
			lastError = error;
			const delay = retryDelaysMs[attempt];
			if (delay !== undefined) {
				await sleep(delay, unrefTimers);
			}
		}
	}
	return { persisted: false, retryable: true, lastError };
}

function clearPendingTurn(chatId: string, pending: PendingAssistantTurn): void {
	if (pendingAssistantTurns.get(chatId) === pending) {
		pendingAssistantTurns.delete(chatId);
	}
}

async function flushPendingAssistantTurn(chatId: string): Promise<void> {
	const pending = pendingAssistantTurns.get(chatId);
	if (!pending) return;
	const { persisted, retryable, lastError } = await tryAppendAssistantHistory(
		chatId,
		pending.message,
		pending.matchSeqNum,
		INLINE_HISTORY_RETRY_DELAYS_MS,
	);
	if (persisted) {
		clearPendingTurn(chatId, pending);
		return;
	}
	if (!retryable) {
		// Another server instance already moved history forward (or error is
		// permanent); drop the stale pending entry so future turns are not blocked.
		console.warn(
			`[anthropic-chat] Dropping unrecoverable pending assistant turn for ${chatId}:`,
			lastError,
		);
		clearPendingTurn(chatId, pending);
		return;
	}
	throw (
		lastError ??
		new Error(`Failed to persist pending assistant turn for ${chatId}`)
	);
}

// Yields each event through to S2 unchanged while folding content blocks on
// the side. On `message_stop` we append the finished assistant message to the
// history stream so it survives independently of the live stream.
function persistCompletedTurn(
	chatId: string,
	afterUserSeqNum: number,
	source: AsyncIterable<RawMessageStreamEvent>,
): AsyncIterable<RawMessageStreamEvent> {
	return (async function* () {
		const content: ContentBlock[] = [];
		const jsonBuf = new Map<number, string>();

		for await (const event of source) {
			handleEvent(content, jsonBuf, event);
			if (event.type === "message_stop") {
				const message: AssistantMessage = { role: "assistant", content };
				const { persisted, retryable, lastError } =
					await tryAppendAssistantHistory(
						chatId,
						message,
						afterUserSeqNum,
						INLINE_HISTORY_RETRY_DELAYS_MS,
					);
				if (!persisted) {
					console.error(
						`[anthropic-chat] Failed to persist completed assistant turn for ${chatId}:`,
						lastError,
					);
					if (retryable) {
						// Keep the pending turn so the next user turn flushes it first
						// instead of displacing it at afterUserSeqNum, and keep retrying
						// in the background without fencing this completed turn as errored.
						const pending: PendingAssistantTurn = {
							message,
							matchSeqNum: afterUserSeqNum,
						};
						pendingAssistantTurns.set(chatId, pending);
						void tryAppendAssistantHistory(
							chatId,
							message,
							afterUserSeqNum,
							BACKGROUND_HISTORY_RETRY_DELAYS_MS,
							true,
						).then((result) => {
							if (result.persisted) {
								clearPendingTurn(chatId, pending);
							} else {
								console.error(
									`[anthropic-chat] Exhausted background history retries for ${chatId}:`,
									result.lastError,
								);
							}
						});
					}
				}
			}
			yield event;
		}
	})();
}

function handleEvent(
	content: ContentBlock[],
	jsonBuf: Map<number, string>,
	event: RawMessageStreamEvent,
): void {
	if (event.type === "content_block_start") {
		content[event.index] = { ...event.content_block } as ContentBlock;
		if (
			event.content_block.type === "tool_use" ||
			event.content_block.type === "server_tool_use"
		) {
			jsonBuf.set(event.index, "");
		}
		return;
	}
	if (event.type === "content_block_delta") {
		const block = content[event.index];
		if (!block) return;
		const d = event.delta;
		if (d.type === "text_delta" && block.type === "text") {
			block.text = (block.text || "") + d.text;
		} else if (d.type === "input_json_delta") {
			jsonBuf.set(
				event.index,
				(jsonBuf.get(event.index) ?? "") + d.partial_json,
			);
		} else if (d.type === "thinking_delta" && block.type === "thinking") {
			block.thinking = (block.thinking || "") + d.thinking;
		} else if (d.type === "signature_delta" && block.type === "thinking") {
			block.signature = d.signature;
		} else if (d.type === "citations_delta" && block.type === "text") {
			const citations = block.citations ? [...block.citations] : [];
			citations.push(d.citation);
			block.citations = citations;
		}
		return;
	}
	if (event.type === "content_block_stop") {
		const buf = jsonBuf.get(event.index);
		const block = content[event.index];
		if (
			buf !== undefined &&
			block &&
			(block.type === "tool_use" || block.type === "server_tool_use")
		) {
			try {
				block.input = buf.length ? JSON.parse(buf) : {};
			} catch {}
		}
		jsonBuf.delete(event.index);
	}
}

function toMessageParams(history: ChatMessage[]): MessageParam[] {
	return history.map((m) =>
		m.role === "user"
			? ({ role: "user", content: m.content } as MessageParam)
			: ({ role: "assistant", content: m.content } as MessageParam),
	);
}

interface ChatPostBody {
	id?: string;
	message?: string;
}

async function handleChat(req: Request): Promise<Response> {
	const body = (await req.json()) as ChatPostBody;
	if (!isValidChatId(body.id) || !isUserText(body.message)) {
		return new Response(
			"Expected { id, message } with a non-empty user message.",
			{ status: 400 },
		);
	}
	const chatId = body.id;
	const userText = body.message;

	let historyReady = false;
	let finishStarting!: () => void;
	const started = new Promise<void>((resolve) => {
		finishStarting = resolve;
	});
	const response = await chat.makeResumable(
		liveStreamName(chatId),
		async function* (signal) {
			let messages: MessageParam[];
			let afterUserSeqNum = 0;
			try {
				// Flush any pending assistant turn before appending the next user
				// message so it cannot be displaced at its pinned matchSeqNum.
				await flushPendingAssistantTurn(chatId);
				// Only the winning claim may mutate history or start the provider.
				const { messages: history } = await readHistory(chatId);
				messages = [
					...toMessageParams(history),
					{ role: "user", content: userText },
				];
				afterUserSeqNum = await appendHistoryMessage(chatId, {
					role: "user",
					content: userText,
				});
				historyReady = true;
			} finally {
				// Release the POST even if history could not be written.
				finishStarting();
			}
			yield* persistCompletedTurn(
				chatId,
				afterUserSeqNum,
				anthropic.messages.stream(
					{ model: MODEL, max_tokens: MAX_TOKENS, messages },
					{ signal },
				),
			);
		},
		{ delivery: "replay" },
	);
	if (response.status === 202) {
		// A refresh after an accepted POST must already find its user message.
		await started;
		if (!historyReady) {
			return new Response("Could not start generation", { status: 500 });
		}
	}
	return response;
}

async function handleStream(chatId: string): Promise<Response> {
	const { messages: history, nextSeqNum } = await readHistory(chatId);
	const pending = pendingAssistantTurns.get(chatId);
	// History can finish (or be held pending retry) before the live stream's
	// terminal fence is persisted; return 204 so a refresh does not replay the
	// same assistant turn after /history already served it.
	if (
		history.at(-1)?.role === "assistant" ||
		(pending && nextSeqNum === pending.matchSeqNum)
	) {
		return new Response(null, {
			status: 204,
			headers: { "Cache-Control": "no-store" },
		});
	}
	return chat.replay(liveStreamName(chatId));
}

async function handleHistory(chatId: string): Promise<Response> {
	const { messages, nextSeqNum } = await readHistory(chatId);
	const pending = pendingAssistantTurns.get(chatId);
	if (pending && nextSeqNum === pending.matchSeqNum) {
		messages.push(pending.message);
	}
	return Response.json(
		{ messages },
		{ headers: { "Cache-Control": "no-store" } },
	);
}

const corsHeaders = {
	"Access-Control-Allow-Origin": "*",
	"Access-Control-Allow-Methods": "GET, POST, OPTIONS",
	"Access-Control-Allow-Headers": "Content-Type",
} as const;

function withCors(res: Response): Response {
	for (const [k, v] of Object.entries(corsHeaders)) res.headers.set(k, v);
	return res;
}

const server = Bun.serve({
	port: PORT,
	async fetch(req) {
		const url = new URL(req.url);

		if (req.method === "OPTIONS") {
			return new Response(null, { headers: corsHeaders });
		}

		if (url.pathname === "/api/chat" && req.method === "POST") {
			return withCors(await handleChat(req));
		}

		if (url.pathname === "/api/chat/stream" && req.method === "GET") {
			const chatId = url.searchParams.get("id");
			if (!isValidChatId(chatId)) {
				return withCors(
					new Response("Missing id query parameter", { status: 400 }),
				);
			}
			return withCors(await handleStream(chatId));
		}

		if (url.pathname === "/api/chat/history" && req.method === "GET") {
			const chatId = url.searchParams.get("id");
			if (!isValidChatId(chatId)) {
				return withCors(
					new Response("Missing id query parameter", { status: 400 }),
				);
			}
			return withCors(await handleHistory(chatId));
		}

		if (url.pathname === "/" || url.pathname === "/index.html") {
			return new Response(Bun.file(join(PUBLIC_DIR, "index.html")));
		}

		const file = Bun.file(join(PUBLIC_DIR, url.pathname));
		if (await file.exists()) return new Response(file);

		return new Response("Not found", { status: 404 });
	},
});

console.log(`Anthropic resumable chat at http://localhost:${server.port}`);
console.log(`Basin: ${basin}, model: ${MODEL}`);
console.log("\nTry refreshing mid-generation to see resumability in action.");
