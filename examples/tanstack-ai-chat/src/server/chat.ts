import {
	cancelRun,
	type S2StreamOptions,
	s2Stream,
	s2Thread,
} from "@s2-dev/resumable-stream/tanstack-ai";
import { S2, S2Environment } from "@s2-dev/streamstore";
import {
	chat,
	chatParamsFromRequestBody,
	type ModelMessage,
	resumeServerSentEventsResponse,
	type StreamChunk,
	toServerSentEventsResponse,
	type UIMessage,
} from "@tanstack/ai";

function requireEnv(name: string): string {
	const value = process.env[name];
	if (!value) throw new Error(`Set ${name} before running this example.`);
	return value;
}

const s2 = new S2({
	accessToken: requireEnv("S2_ACCESS_TOKEN"),
	endpoints: S2Environment.parse().endpoints,
});
const durability: S2StreamOptions = {
	s2,
	basin: requireEnv("S2_BASIN"),
	streamPrefix: "tanstack-ai-chat/",
};

function sleep(ms: number, signal: AbortSignal): Promise<void> {
	return new Promise((resolve) => {
		const timer = setTimeout(resolve, ms);
		signal.addEventListener(
			"abort",
			() => {
				clearTimeout(timer);
				resolve();
			},
			{ once: true },
		);
	});
}

function lastUserText(messages: Array<UIMessage | ModelMessage>): string {
	const message = [...messages]
		.reverse()
		.find((candidate) => candidate.role === "user");
	if (!message) return "";
	if ("parts" in message) {
		return message.parts
			.map((part) => (part.type === "text" ? part.content : ""))
			.join("");
	}
	return typeof message.content === "string" ? message.content : "";
}

// Without OPENAI_API_KEY, a slow echo stands in for the model so reconnects,
// reloads and Stop can be tried without a provider. TanStack types chunk
// `type`s with an enum it does not re-export, hence the casts.
async function* echo(
	prompt: string,
	threadId: string,
	runId: string,
	signal: AbortSignal,
): AsyncIterable<StreamChunk> {
	const chunk = (value: object) =>
		({ timestamp: Date.now(), ...value }) as StreamChunk;
	yield chunk({ type: "RUN_STARTED", threadId, runId });
	yield chunk({
		type: "TEXT_MESSAGE_START",
		messageId: runId,
		role: "assistant",
	});
	for (const word of `You said: ${prompt}`.repeat(3).split(" ")) {
		await sleep(150, signal);
		if (signal.aborted) return;
		yield chunk({
			type: "TEXT_MESSAGE_CONTENT",
			messageId: runId,
			delta: `${word} `,
		});
	}
	yield chunk({ type: "TEXT_MESSAGE_END", messageId: runId });
	yield chunk({ type: "RUN_FINISHED", threadId, runId, finishReason: "stop" });
}

export async function postChat(request: Request): Promise<Response> {
	const abortController = new AbortController();
	const body = (await request.json()) as { messages: unknown[] };
	const { messages, threadId, runId } = await chatParamsFromRequestBody(body);
	// Records the run and lists it on its thread, with the request's messages,
	// so every tab on the thread sees the prompt and the reply. On a reconnect,
	// `toServerSentEventsResponse` replays the run instead of calling the model.
	const adapter = s2Stream(request, {
		...durability,
		abortController,
		thread: { threadId, messages: body.messages },
	});
	let stream: AsyncIterable<StreamChunk>;
	if (process.env.OPENAI_API_KEY) {
		const { openaiText } = await import("@tanstack/ai-openai");
		stream = chat({
			adapter: openaiText(
				(process.env.OPENAI_MODEL ?? "gpt-4o-mini") as "gpt-4o-mini",
			),
			messages,
			threadId,
			runId,
			abortController,
		});
	} else {
		stream = echo(
			lastUserText(messages),
			threadId,
			runId,
			abortController.signal,
		);
	}
	return toServerSentEventsResponse(stream, {
		abortController,
		durability: { adapter },
	});
}

/** Replays a run for `joinRun`, for example after a reload. */
export function joinChat(request: Request): Response {
	return resumeServerSentEventsResponse({
		adapter: s2Stream(request, durability),
	});
}

/** Follows the whole thread live, for `threadConnection`. */
export function followThread(request: Request): Response {
	return resumeServerSentEventsResponse({
		adapter: s2Thread(request, durability),
	});
}

/** Behind `cancelUrl`: ends the run, whichever server is producing it. */
export async function cancelChat(request: Request): Promise<Response> {
	const body: unknown = await request.json().catch(() => null);
	const runId =
		typeof body === "object" && body !== null && "runId" in body
			? body.runId
			: undefined;
	if (typeof runId !== "string") {
		return new Response("runId is required", { status: 400 });
	}
	await cancelRun(runId, durability);
	return new Response(null, { status: 204 });
}
