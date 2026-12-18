// Records a TanStack AI run on S2 with `s2Stream`, then replays it from the
// start, as a second tab or a reload would.
import { s2Stream } from "@s2-dev/resumable-stream/tanstack-ai";
import {
	chat,
	resumeServerSentEventsResponse,
	type StreamChunk,
	toServerSentEventsResponse,
} from "@tanstack/ai";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// A stand-in for a model, so the example runs without an API key. TanStack
// types chunk `type`s with an enum it does not re-export, hence the casts.
async function* echo(
	prompt: string,
	runId: string,
): AsyncIterable<StreamChunk> {
	const chunk = (value: object) => value as StreamChunk;
	yield chunk({ type: "RUN_STARTED", runId, threadId: "demo" });
	yield chunk({
		type: "TEXT_MESSAGE_START",
		messageId: "m1",
		role: "assistant",
	});
	for (const word of `Echo: ${prompt}`.split(" ")) {
		await sleep(25);
		yield chunk({
			type: "TEXT_MESSAGE_CONTENT",
			messageId: "m1",
			delta: `${word} `,
		});
	}
	yield chunk({ type: "TEXT_MESSAGE_END", messageId: "m1" });
	yield chunk({
		type: "RUN_FINISHED",
		runId,
		threadId: "demo",
		finishReason: "stop",
	});
}

async function source(prompt: string, runId: string) {
	if (!process.env.OPENAI_API_KEY) return echo(prompt, runId);
	const { openaiText } = await import("@tanstack/ai-openai");
	return chat({
		adapter: openaiText(
			(process.env.OPENAI_MODEL ?? "gpt-4o-mini") as "gpt-4o-mini",
		),
		messages: [{ role: "user", content: prompt }],
		threadId: "demo",
		runId,
	});
}

async function printSse(label: string, response: Response) {
	const text = await response.text();
	for (const event of text.split("\n\n").filter(Boolean)) {
		const id = /^id: (.*)$/m.exec(event)?.[1];
		const data = /^data: (.*)$/m.exec(event)?.[1];
		if (data) console.log(label, id ?? "-", JSON.parse(data).type);
	}
}

// Reads S2_ACCESS_TOKEN and S2_BASIN (plus S2_*_ENDPOINT for S2 Lite).
const prompt =
	process.argv.slice(2).join(" ") || "Why are S2 streams useful for AI?";
const runId = `run-${Date.now()}`;

// The POST handler: TanStack's client sends the run id as X-Run-Id.
const post = new Request("http://localhost/api/chat", {
	method: "POST",
	headers: { "X-Run-Id": runId },
});
await printSse(
	"live  ",
	toServerSentEventsResponse(await source(prompt, runId), {
		durability: { adapter: s2Stream(post) },
	}),
);

// The GET handler: a join from the start, with no model call.
const join = new Request(`http://localhost/api/chat?runId=${runId}&offset=-1`);
await printSse(
	"replay",
	resumeServerSentEventsResponse({ adapter: s2Stream(join) }),
);
