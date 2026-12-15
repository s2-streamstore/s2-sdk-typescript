import type { S2Stream } from "@s2-dev/streamstore";
import { UI_MESSAGE_STREAM_HEADERS, type UIMessageChunk } from "ai";
import {
	type Chat,
	type ChatAdapter,
	createChat,
	DEFAULT_ERROR_TEXT,
	type ResumableChatConfig,
} from "../adapter.js";
import { readAvailableDataRecords } from "../shared.js";

export type {
	MakeResumableOptions,
	ReplayOptions,
	ResumableChatConfig,
	ResumableChatMode,
	ResumableSource,
} from "../adapter.js";

export type Chunk = UIMessageChunk;
export type ResumableChat = Chat<Chunk>;

/**
 * Reads the chunks currently stored in a stream without waiting for new data.
 * Reassembles multipart chunks; each cursor follows a complete chunk, so a
 * later replay can resume safely. The caller owns and closes `stream`.
 */
export async function* readStoredChunks(
	stream: S2Stream,
	fromSeqNum = 0,
): AsyncIterable<{ chunk: Chunk; nextSeqNum: number }> {
	for await (const { body, nextSeqNum } of readAvailableDataRecords(
		stream,
		fromSeqNum,
	)) {
		yield { chunk: JSON.parse(body) as Chunk, nextSeqNum };
	}
}

const adapter: ChatAdapter<Chunk> = {
	makeErrorChunk(err, onError) {
		return {
			type: "error",
			errorText: onError ? onError(err) : DEFAULT_ERROR_TEXT,
		} satisfies UIMessageChunk;
	},
	stopChunks: [{ type: "abort" }],
	responseHeaders: UI_MESSAGE_STREAM_HEADERS,
	sseTerminator: "data: [DONE]\n\n",
};

/** Persists AI SDK UI message chunks to S2 and replays them. */
export function createResumableChat(
	config: ResumableChatConfig,
): ResumableChat {
	return createChat(config, adapter);
}
