#!/usr/bin/env bun

import { dirname, join } from "node:path";
import { openai } from "@ai-sdk/openai";
import { createResumableChat } from "@s2-dev/resumable-stream/aisdk";
import { S2, S2Environment, ServerError } from "@s2-dev/streamstore";
import { serialization } from "@s2-dev/streamstore-patterns";
import { streamText } from "ai";

const PORT = Number.parseInt(process.env.PORT || "3457", 10);
const PUBLIC_DIR = join(dirname(import.meta.path), "public");
const HISTORY_STREAM_PREFIX =
	process.env.S2_CHAT_HISTORY_PREFIX || "resumable-chat-history";
const LIVE_STREAM_PREFIX =
	process.env.S2_CHAT_LIVE_PREFIX || "resumable-chat-live";
const CHAT_ID_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;

type ChatMessage = {
	id?: string;
	role: "user" | "assistant";
	content: string;
};

const { accessToken, endpoints } = S2Environment.parse();
if (!accessToken) throw new Error("Set S2_ACCESS_TOKEN");

const basin = process.env.S2_BASIN;
if (!basin) throw new Error("Set S2_BASIN");

const s2 = new S2({ accessToken, endpoints });

const basinClient = s2.basin(basin);

const chat = createResumableChat({
	// Bun is long-running, so persistence continues after the response returns.
	waitUntil: null,
	s2,
	basin,
	mode: "shared",
	// Allow time to load history, run the model and store large messages.
	leaseDurationMs: 60_000,
});

function historyStreamName(chatId: string): string {
	return `${HISTORY_STREAM_PREFIX}-${chatId}`;
}

function liveStreamName(chatId: string): string {
	return `${LIVE_STREAM_PREFIX}-${chatId}`;
}

function isValidChatId(value: unknown): value is string {
	return typeof value === "string" && CHAT_ID_PATTERN.test(value);
}

function isChatMessage(value: unknown): value is ChatMessage {
	if (typeof value !== "object" || value === null) return false;
	const v = value as { id?: unknown; role?: unknown; content?: unknown };
	return (
		(v.id === undefined ||
			(typeof v.id === "string" && v.id.length > 0 && v.id.length <= 128)) &&
		(v.role === "user" || v.role === "assistant") &&
		typeof v.content === "string"
	);
}

async function readHistory(chatId: string) {
	const stream = basinClient.stream(historyStreamName(chatId));
	const messages: ChatMessage[] = [];
	try {
		const session = await stream.readSession(
			{
				start: { from: { seqNum: 0 }, clamp: true },
				stop: { waitSecs: 0 },
			},
			{ as: "bytes" },
		);
		try {
			const frames = new serialization.FrameAssembler();
			const decoder = new TextDecoder();
			for await (const record of session) {
				// Older transcripts stored one unframed JSON message per record.
				const payload = record.headers?.length
					? frames.push({
							headers: record.headers.map(([key, value]) => [key, value]),
							body: record.body,
						})[0]?.payload
					: record.body;
				if (!payload) continue;
				try {
					const message = JSON.parse(decoder.decode(payload));
					if (isChatMessage(message)) {
						messages.push(message);
					}
				} catch {
					// Ignore malformed history records.
				}
			}
			return { messages, nextSeqNum: session.nextSeqNum() ?? 0 };
		} finally {
			await session[Symbol.asyncDispose]();
		}
	} catch (error: unknown) {
		if (
			messages.length === 0 &&
			error instanceof ServerError &&
			error.status === 404
		) {
			return { messages, nextSeqNum: 0 };
		}
		throw error;
	} finally {
		await stream.close();
	}
}

async function appendHistoryMessage(
	chatId: string,
	message: ChatMessage,
	matchSeqNum: number,
): Promise<number> {
	const stream = basinClient.stream(historyStreamName(chatId));
	try {
		// Guard each part against concurrent appends. Dedupe headers identify
		// continuation records even if retention removes the start of a frame.
		const writer = new serialization.SerializingAppendSession<ChatMessage>(
			await stream.appendSession(),
			(value) => new TextEncoder().encode(JSON.stringify(value)),
			{ matchSeqNum, dedupeSeq: 0 },
		);
		try {
			return (await writer.submit(message)).end;
		} finally {
			await writer.close();
		}
	} finally {
		await stream.close();
	}
}

async function handleChat(req: Request): Promise<Response> {
	const { id, message } = (await req.json()) as {
		id?: string;
		message?: ChatMessage;
	};

	if (!isValidChatId(id) || !isChatMessage(message) || message.role !== "user") {
		return new Response("Expected { id, message } with a user message.", {
			status: 400,
		});
	}

	return chat.makeResumable(
		liveStreamName(id),
		async function* (abortSignal) {
			// Only the request that claimed the chat can write history or start the model.
			const { messages, nextSeqNum } = await readHistory(id);
			const afterUser = await appendHistoryMessage(id, message, nextSeqNum);
			const result = streamText({
				model: openai("gpt-4o-mini"),
				messages: [...messages, message].map(({ role, content }) => ({
					role,
					content,
				})),
				abortSignal,
			});
			let content = "";
			for await (const chunk of result.toUIMessageStream()) {
				if (chunk.type === "text-delta") content += chunk.delta;
				if (chunk.type === "finish") {
					await appendHistoryMessage(
						id,
						{ role: "assistant", content },
						afterUser,
					);
				}
				yield chunk;
			}
		},
		message.id ? { requestId: message.id } : undefined,
	);
}

async function handleStream(chatId: string): Promise<Response> {
	const { messages } = await readHistory(chatId);
	// History can finish before the live stream's terminal fence is persisted.
	if (messages.at(-1)?.role === "assistant") {
		return new Response(null, {
			status: 204,
			headers: { "Cache-Control": "no-store" },
		});
	}
	return chat.replay(liveStreamName(chatId));
}

async function handleHistory(chatId: string): Promise<Response> {
	return Response.json(
		{ messages: (await readHistory(chatId)).messages },
		{ headers: { "Cache-Control": "no-store" } },
	);
}

const server = Bun.serve({
	port: PORT,
	async fetch(req) {
		const url = new URL(req.url);

		if (req.method === "OPTIONS") {
			return new Response(null, {
				headers: {
					"Access-Control-Allow-Origin": "*",
					"Access-Control-Allow-Methods": "GET, POST, OPTIONS",
					"Access-Control-Allow-Headers": "Content-Type",
				},
			});
		}

		if (url.pathname === "/api/chat" && req.method === "POST") {
			const res = await handleChat(req);
			res.headers.set("Access-Control-Allow-Origin", "*");
			return res;
		}

		if (url.pathname === "/api/chat/stream" && req.method === "GET") {
			const chatId = url.searchParams.get("id");
			if (!isValidChatId(chatId)) {
				return new Response("Missing id query parameter", { status: 400 });
			}

			const res = await handleStream(chatId);
			res.headers.set("Access-Control-Allow-Origin", "*");
			return res;
		}

		if (url.pathname === "/api/chat/history" && req.method === "GET") {
			const chatId = url.searchParams.get("id");
			if (!isValidChatId(chatId)) {
				return new Response("Missing id query parameter", { status: 400 });
			}

			const res = await handleHistory(chatId);
			res.headers.set("Access-Control-Allow-Origin", "*");
			return res;
		}

		if (url.pathname === "/" || url.pathname === "/index.html") {
			return new Response(Bun.file(join(PUBLIC_DIR, "index.html")));
		}

		const filePath = join(PUBLIC_DIR, url.pathname);
		const file = Bun.file(filePath);
		if (await file.exists()) return new Response(file);

		return new Response("Not found", { status: 404 });
	},
});

console.log(`Resumable chat running at http://localhost:${server.port}`);
console.log(`Basin: ${basin}`);
console.log();
console.log("Try refreshing mid-generation to see resumability in action.");
