import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import {
	AppendInput,
	AppendRecord,
	S2,
	S2Environment,
} from "@s2-dev/streamstore";
import { expect, it } from "vitest";

it.skipIf(!process.env.S2_ACCESS_TOKEN)(
	"PR #473: the AI SDK example restores multipart history for the next turn",
	async () => {
		const s2 = new S2(S2Environment.parse());
		const basin = `aisdk-example-${Math.random().toString(36).slice(2, 10)}`;
		const previous = { role: "user", content: "legacy" };
		const message = { role: "user", content: "🦦".repeat(300_000) };
		const answer = "🪵".repeat(300_000);
		const prompts: string[] = [];
		const provider = createServer(async (request, response) => {
			let prompt = "";
			request.setEncoding("utf8");
			for await (const chunk of request) prompt += chunk;
			prompts.push(prompt);
			const delta = prompts.length === 1 ? answer : "continued";
			const item = { output_index: 0, item: { type: "message", id: "a" } };
			const events = [
				{ type: "response.output_item.added", ...item },
				{ type: "response.output_text.delta", item_id: "a", delta },
				{ type: "response.output_item.done", ...item },
				{
					type: "response.completed",
					response: { usage: { input_tokens: 1, output_tokens: 1 } },
				},
			];
			response.writeHead(200, { "Content-Type": "text/event-stream" });
			response.end(
				events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""),
			);
		});
		await s2.basins.create({
			basin,
			config: { createStreamOnAppend: true, createStreamOnRead: true },
		});
		try {
			await expect
				.poll(() => s2.basins.getConfig({ basin }), { timeout: 60_000 })
				.toBeDefined();
			const history = s2.basin(basin).stream("resumable-chat-history-demo");
			try {
				await history.append(
					AppendInput.create([
						AppendRecord.string({ body: JSON.stringify(previous) }),
					]),
				);
			} finally {
				await history.close();
			}

			provider.listen(0, "127.0.0.1");
			await once(provider, "listening");
			const port = (provider.address() as { port: number }).port;
			const examples = fileURLToPath(
				new URL("../../../../examples/", import.meta.url),
			);
			// Run from workspace sources, even in CI jobs without dist/.
			const server = spawn(
				"bun",
				[
					"run",
					"--tsconfig-override",
					"tsconfig.json",
					"ai-sdk-resumable-chat/server.ts",
				],
				{
					cwd: examples,
					env: {
						...process.env,
						PORT: "0",
						S2_BASIN: basin,
						S2_CHAT_HISTORY_PREFIX: "resumable-chat-history",
						OPENAI_API_KEY: "test",
						OPENAI_BASE_URL: `http://127.0.0.1:${port}`,
					},
					stdio: ["ignore", "pipe", "inherit"],
				},
			);
			try {
				let output = "";
				server.stdout.on("data", (chunk) => {
					output += chunk;
				});
				await expect
					.poll(() => output, { timeout: 5000 })
					.toMatch(/http:\/\/localhost:\d+/);
				const api = `${output.match(/http:\/\/localhost:\d+/)![0]}/api/chat`;
				const post = (message: { role: string; content: string }) =>
					fetch(api, {
						method: "POST",
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify({ id: "demo", message }),
						signal: AbortSignal.timeout(30_000),
					});
				const response = await post(message);
				expect(response.status).toBe(200);
				expect((await response.text()).includes(answer)).toBe(true);
				const loaded = await fetch(`${api}/history?id=demo`, {
					signal: AbortSignal.timeout(10_000),
				});
				expect((await loaded.json()).messages).toEqual([
					previous,
					message,
					{ role: "assistant", content: answer },
				]);
				const next = await post({ role: "user", content: "continue" });
				expect(await next.text()).toContain("continued");
				expect(prompts[1]?.includes(answer)).toBe(true);
			} finally {
				server.kill("SIGTERM");
			}
		} finally {
			provider.closeAllConnections();
			provider.close();
			await s2.basins.delete({ basin });
			await s2.close();
		}
	},
	120_000,
);
