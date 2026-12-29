import { spawn } from "node:child_process";
import { once } from "node:events";
import {
	createServer,
	request as httpRequest,
	type ServerResponse,
} from "node:http";
import http2 from "node:http2";
import { connect, createServer as createNetServer } from "node:net";
import { fileURLToPath } from "node:url";
import {
	AppendInput,
	AppendRecord,
	S2,
	S2Environment,
} from "@s2-dev/streamstore";
import { describe, expect, it } from "vitest";

const describeIf = process.env.S2_ACCESS_TOKEN ? describe : describe.skip;

async function within<T>(promise: Promise<T>, timeoutMs = 5000): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			promise,
			new Promise<never>((_, reject) => {
				timer = setTimeout(() => reject(new Error("timed out")), timeoutMs);
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
}

function emit(response: ServerResponse, event: Record<string, unknown>): void {
	response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
}

describeIf("Anthropic example routes", () => {
	it("PR #398: concurrent and resumed turns do not duplicate history", async () => {
		const s2 = new S2(S2Environment.parse());
		const basin = `anthropic-example-${Math.random().toString(36).slice(2, 10)}`;
		const providerResponses: ServerResponse[] = [];
		const provider = createServer((_request, response) => {
			providerResponses.push(response);
			response.writeHead(200, { "Content-Type": "text/event-stream" });
			emit(response, {
				type: "message_start",
				message: {
					id: `message-${providerResponses.length}`,
					type: "message",
					role: "assistant",
					model: "test",
					content: [],
					stop_reason: null,
					stop_sequence: null,
					usage: { input_tokens: 1, output_tokens: 0 },
				},
			});
			emit(response, {
				type: "content_block_start",
				index: 0,
				content_block: { type: "text", text: "" },
			});
			emit(response, {
				type: "content_block_delta",
				index: 0,
				delta: { type: "text_delta", text: "Hello" },
			});
		});
		provider.listen(0, "127.0.0.1");
		await once(provider, "listening");
		const providerPort = (provider.address() as { port: number }).port;
		await s2.basins.create({
			basin,
			config: { createStreamOnAppend: true, createStreamOnRead: true },
		});
		await expect
			.poll(() => s2.basins.getConfig({ basin }), { timeout: 60_000 })
			.toBeDefined();
		const serverPath = fileURLToPath(
			new URL(
				"../../../../examples/anthropic-resumable-chat/server.ts",
				import.meta.url,
			),
		);
		// The test job has no dist/ output; resolve workspace imports from source.
		const tsconfig = fileURLToPath(
			new URL("../../../../examples/tsconfig.json", import.meta.url),
		);
		const serverArgs = ["run", "--tsconfig-override", tsconfig, serverPath];
		const server = spawn("bun", serverArgs, {
			env: {
				...process.env,
				PORT: "0",
				S2_BASIN: basin,
				ANTHROPIC_API_KEY: "test",
				ANTHROPIC_BASE_URL: `http://127.0.0.1:${providerPort}`,
			},
			stdio: ["ignore", "pipe", "pipe"],
		});
		let diagnostics = "";
		server.stderr.on("data", (chunk) => {
			diagnostics += String(chunk);
		});
		try {
			const url = await within(
				new Promise<string>((resolve, reject) => {
					let output = "";
					server.stdout.on("data", (chunk) => {
						output += String(chunk);
						const match = /http:\/\/localhost:\d+/.exec(output);
						if (match) resolve(match[0]);
					});
					server.once("error", reject);
					server.once("exit", () => reject(new Error(diagnostics)));
				}),
			);
			const post = (message: string) =>
				fetch(`${url}/api/chat`, {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ id: "chat", message }),
				});
			const history = () =>
				fetch(`${url}/api/chat/history?id=chat`).then((response) =>
					response.json(),
				);
			const responses = await within(
				Promise.all([post("first"), post("second")]),
			);
			expect(responses.map((response) => response.status).sort()).toEqual([
				202, 409,
			]);
			await Promise.all(responses.map((response) => response.text()));
			const accepted = responses[0]!.status === 202 ? "first" : "second";
			expect((await within(history())).messages).toEqual([
				{ role: "user", content: accepted },
			]);
			const busy = await within(post("still busy"));
			expect(busy.status).toBe(409);
			await busy.text();
			expect((await within(history())).messages).toHaveLength(1);
			await expect
				.poll(() => providerResponses.length, { timeout: 5000 })
				.toBe(1);

			const replay = await within(fetch(`${url}/api/chat/stream?id=chat`));
			expect(replay.status).toBe(200);
			const replayBody = replay.text();
			emit(providerResponses[0]!, {
				type: "error",
				error: { type: "overloaded_error", message: "test failure" },
			});
			providerResponses[0]!.end();
			const text = await within(replayBody);
			expect(text).toContain('"type":"message_start"');
			expect(text).toContain('"type":"error"');

			const next = await within(post("after failure"));
			expect(next.status).toBe(202);
			await next.text();
			expect((await within(history())).messages).toEqual([
				{ role: "user", content: accepted },
				{ role: "user", content: "after failure" },
			]);
			await expect
				.poll(() => providerResponses.length, { timeout: 5000 })
				.toBe(2);
			emit(providerResponses[1]!, { type: "content_block_stop", index: 0 });
			emit(providerResponses[1]!, {
				type: "message_delta",
				delta: { stop_reason: "end_turn", stop_sequence: null },
				usage: { output_tokens: 1 },
			});
			emit(providerResponses[1]!, { type: "message_stop" });
			// Keep the provider open: the assistant is durable before the terminal fence.
			await expect
				.poll(async () => (await history()).messages.at(-1)?.role, {
					timeout: 5000,
				})
				.toBe("assistant");
			const completedReplay = await within(
				fetch(`${url}/api/chat/stream?id=chat`),
			);
			expect(completedReplay.status).toBe(204);
			await completedReplay.text();
			providerResponses[1]!.end();
		} catch (error) {
			throw new Error(diagnostics || "example route regression", {
				cause: error,
			});
		} finally {
			for (const response of providerResponses) response.end();
			server.kill("SIGTERM");
			await within(once(server, "close")).catch(() => {});
			provider.closeAllConnections();
			provider.close();
			await s2.basins.delete({ basin });
		}
	}, 75_000);

	// Detail bug_51ffb1ae: a transient S2 outage when persisting the completed
	// assistant turn on message_stop must not fence the generation as errored
	// or allow a subsequent user turn to displace the completed response.
	it.skipIf(!process.env.S2_BASIN_ENDPOINT?.startsWith("http://"))(
		"preserves completed assistant turns across transient S2 history append failures",
		async () => {
			const env = S2Environment.parse();
			const s2 = new S2(env);
			const upstream = new URL(process.env.S2_BASIN_ENDPOINT!);
			const basin = `anthropic-retry-${Math.random().toString(36).slice(2, 10)}`;

			let failAssistantHistory = false;
			let failedHistoryAttempts = 0;
			const historyAppendsByChat = new Map<string, number>();
			const shouldFailHistoryAppend = (method: string, urlPath: string) => {
				if (method !== "POST" || !urlPath.includes("/records")) return false;
				const match = /anthropic-chat-history-([^/]+)/.exec(urlPath);
				if (!match) return false;
				const chatKey = match[1]!;
				const seen = (historyAppendsByChat.get(chatKey) ?? 0) + 1;
				historyAppendsByChat.set(chatKey, seen);
				if (failAssistantHistory && seen > 1) {
					failedHistoryAttempts += 1;
					return true;
				}
				return false;
			};

			const upstreamClient = http2.connect(upstream.origin);
			const h2Server = http2.createServer();
			h2Server.on("stream", (stream, headers) => {
				const method = String(headers[":method"] ?? "GET");
				const path = String(headers[":path"] ?? "/");
				if (shouldFailHistoryAppend(method, path)) {
					stream.resume();
					stream.respond({
						":status": 503,
						"content-type": "application/json",
					});
					stream.end(
						JSON.stringify({
							code: "unavailable",
							message: "injected history outage",
						}),
					);
					return;
				}
				const outHeaders: http2.OutgoingHttpHeaders = {};
				for (const [key, value] of Object.entries(headers)) {
					if (key === ":authority" || key === "host") continue;
					outHeaders[key] = value;
				}
				const up = upstreamClient.request(outHeaders);
				up.on("response", (resHeaders) => {
					const clean: http2.OutgoingHttpHeaders = {};
					for (const [k, v] of Object.entries(resHeaders)) {
						if (k === "connection" || k === "keep-alive") continue;
						clean[k] = v;
					}
					if (!stream.closed && !stream.destroyed) {
						stream.respond(clean);
					}
				});
				stream.pipe(up);
				up.pipe(stream);
				up.on("error", () => {
					if (!stream.closed && !stream.destroyed) {
						stream.close(http2.constants.NGHTTP2_INTERNAL_ERROR);
					}
				});
				stream.on("close", () => {
					if (!up.closed && !up.destroyed) up.close();
				});
			});
			const h1Server = createServer((req, res) => {
				const chunks: Buffer[] = [];
				req.on("data", (chunk) => chunks.push(chunk));
				req.on("end", () => {
					const body = Buffer.concat(chunks);
					if (shouldFailHistoryAppend(req.method ?? "GET", req.url ?? "/")) {
						res.writeHead(503, { "Content-Type": "application/json" });
						res.end(
							JSON.stringify({
								code: "unavailable",
								message: "injected history outage",
							}),
						);
						return;
					}
					const headers = { ...req.headers };
					headers.host = upstream.host;
					const proxied = httpRequest(
						{
							hostname: upstream.hostname,
							port: upstream.port,
							path: req.url,
							method: req.method,
							headers,
						},
						(upRes) => {
							res.writeHead(upRes.statusCode ?? 502, upRes.headers);
							upRes.pipe(res);
						},
					);
					proxied.on("error", (err) => {
						if (!res.headersSent) res.writeHead(502);
						res.end(String(err));
					});
					proxied.end(body);
				});
			});
			h1Server.listen(0, "127.0.0.1");
			h2Server.listen(0, "127.0.0.1");
			await Promise.all([
				once(h1Server, "listening"),
				once(h2Server, "listening"),
			]);
			const h1Port = (h1Server.address() as { port: number }).port;
			const h2Port = (h2Server.address() as { port: number }).port;

			// Multiplex cleartext HTTP/2 (s2s) and HTTP/1.1 (fetch) on one port via
			// plain TCP forwarding so Bun 1.3.10+ and Node both work reliably.
			const proxy = createNetServer((socket) => {
				socket.once("data", (chunk: Buffer) => {
					const targetPort =
						chunk.subarray(0, 4).toString("ascii") === "PRI " ? h2Port : h1Port;
					const target = connect(targetPort, "127.0.0.1", () => {
						target.write(chunk);
						socket.pipe(target);
						target.pipe(socket);
					});
					target.on("error", () => socket.destroy());
					socket.on("error", () => target.destroy());
				});
			});
			proxy.listen(0, "127.0.0.1");
			await once(proxy, "listening");
			const proxyPort = (proxy.address() as { port: number }).port;

			let turnNum = 0;
			let holdFirstProviderOpen = false;
			let heldProviderResponse: ServerResponse | undefined;
			const provider = createServer((_request, response) => {
				turnNum += 1;
				response.writeHead(200, { "Content-Type": "text/event-stream" });
				emit(response, {
					type: "message_start",
					message: {
						id: `msg-${turnNum}`,
						type: "message",
						role: "assistant",
						model: "test",
						content: [],
						stop_reason: null,
						stop_sequence: null,
						usage: { input_tokens: 1, output_tokens: 0 },
					},
				});
				emit(response, {
					type: "content_block_start",
					index: 0,
					content_block: { type: "text", text: "" },
				});
				emit(response, {
					type: "content_block_delta",
					index: 0,
					delta: { type: "text_delta", text: `answer-${turnNum}` },
				});
				emit(response, { type: "content_block_stop", index: 0 });
				emit(response, {
					type: "message_delta",
					delta: { stop_reason: "end_turn", stop_sequence: null },
					usage: { output_tokens: 1 },
				});
				emit(response, { type: "message_stop" });
				if (turnNum === 1 && holdFirstProviderOpen) {
					heldProviderResponse = response;
					return;
				}
				response.end();
			});
			provider.listen(0, "127.0.0.1");
			await once(provider, "listening");
			const providerPort = (provider.address() as { port: number }).port;

			await s2.basins.create({
				basin,
				config: { createStreamOnAppend: true, createStreamOnRead: true },
			});
			const serverPath = fileURLToPath(
				new URL(
					"../../../../examples/anthropic-resumable-chat/server.ts",
					import.meta.url,
				),
			);
			const tsconfig = fileURLToPath(
				new URL("../../../../examples/tsconfig.json", import.meta.url),
			);
			const server = spawn(
				"bun",
				["run", "--tsconfig-override", tsconfig, serverPath],
				{
					env: {
						...process.env,
						PORT: "0",
						S2_BASIN: basin,
						S2_BASIN_ENDPOINT: `http://127.0.0.1:${proxyPort}`,
						ANTHROPIC_API_KEY: "test",
						ANTHROPIC_BASE_URL: `http://127.0.0.1:${providerPort}`,
					},
					stdio: ["ignore", "pipe", "pipe"],
				},
			);
			let diagnostics = "";
			server.stderr.on("data", (chunk) => {
				diagnostics += String(chunk);
			});
			try {
				const url = await within(
					new Promise<string>((resolve, reject) => {
						let output = "";
						server.stdout.on("data", (chunk) => {
							output += String(chunk);
							const match = /http:\/\/localhost:\d+/.exec(output);
							if (match) resolve(match[0]);
						});
						server.once("error", reject);
						server.once("exit", () => reject(new Error(diagnostics)));
					}),
				);
				// Fail all inline assistant history appends on turn 1 and hold the
				// provider open after message_stop so the live stream stays active
				// while the pending turn is recorded.
				failAssistantHistory = true;
				holdFirstProviderOpen = true;
				const post1 = await within(
					fetch(`${url}/api/chat`, {
						method: "POST",
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify({ id: "chat", message: "q1" }),
					}),
				);
				expect(post1.status).toBe(202);
				await post1.text();

				const replay1 = await within(fetch(`${url}/api/chat/stream?id=chat`));
				expect(replay1.status).toBe(200);
				const reader = replay1.body!.getReader();
				const decoder = new TextDecoder();
				let sse1 = "";
				// Wait until message_stop arrives on /stream: persistCompletedTurn
				// registers the pending turn right before yielding message_stop,
				// while the open provider response keeps the live stream active.
				while (!sse1.includes('"type":"message_stop"')) {
					const chunk = await within(reader.read(), 15_000);
					if (chunk.done) break;
					sse1 += decoder.decode(chunk.value, { stream: true });
				}
				expect(sse1).toContain('"type":"message_stop"');
				expect(sse1).not.toContain('"type":"error"');
				expect(failedHistoryAttempts).toBeGreaterThanOrEqual(5);

				// Once pending is registered (even while the provider is still held
				// open before the terminal fence lands), /history serves the pending
				// assistant reply and /stream returns 204 so a refresh neither
				// duplicates nor omits it (including across the fence transition).
				const pendingHistoryWhileOpen = (await within(
					fetch(`${url}/api/chat/history?id=chat`).then((r) => r.json()),
				)) as { messages: Array<{ role: string }> };
				expect(pendingHistoryWhileOpen.messages.map((m) => m.role)).toEqual([
					"user",
					"assistant",
				]);
				const refreshWhileOpen = await within(
					fetch(`${url}/api/chat/stream?id=chat`),
				);
				expect(refreshWhileOpen.status).toBe(204);
				await refreshWhileOpen.text();

				// Release the provider so the terminal fence lands while the outage is
				// still active: /stream continues returning 204 and /history still
				// serves the pending assistant reply.
				heldProviderResponse?.end();
				while (true) {
					const chunk = await within(reader.read());
					if (chunk.done) break;
					sse1 += decoder.decode(chunk.value, { stream: true });
				}
				reader.releaseLock();
				expect(sse1).not.toContain('"type":"error"');

				const refreshAfterFence = await within(
					fetch(`${url}/api/chat/stream?id=chat`),
				);
				expect(refreshAfterFence.status).toBe(204);
				await refreshAfterFence.text();
				const pendingHistoryAfterFence = (await within(
					fetch(`${url}/api/chat/history?id=chat`).then((r) => r.json()),
				)) as { messages: Array<{ role: string }> };
				expect(pendingHistoryAfterFence.messages.map((m) => m.role)).toEqual([
					"user",
					"assistant",
				]);

				// Lift the outage and immediately start turn 2: the server must flush
				// answer-1 to history before appending q2.
				failAssistantHistory = false;
				const post2 = await within(
					fetch(`${url}/api/chat`, {
						method: "POST",
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify({ id: "chat", message: "q2" }),
					}),
				);
				expect(post2.status).toBe(202);
				await post2.text();

				await expect
					.poll(
						async () => {
							const res = await fetch(`${url}/api/chat/history?id=chat`);
							const { messages } = (await res.json()) as {
								messages: Array<{ role: string }>;
							};
							return messages.map((m) => m.role);
						},
						{ timeout: 10_000 },
					)
					.toEqual(["user", "assistant", "user", "assistant"]);

				// Also verify that if another server instance advances history while a
				// pending turn is held on this process, subsequent POSTs are not
				// permanently blocked with 500.
				failAssistantHistory = true;
				const displaced1 = await within(
					fetch(`${url}/api/chat`, {
						method: "POST",
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify({ id: "chat-displaced", message: "d1" }),
					}),
				);
				expect(displaced1.status).toBe(202);
				await displaced1.text();
				const displacedReplay = await within(
					fetch(`${url}/api/chat/stream?id=chat-displaced`),
				);
				expect(await displacedReplay.text()).toContain('"type":"message_stop"');

				// Simulate another server instance appending to history during outage.
				const historyHandle = s2
					.basin(basin)
					.stream("anthropic-chat-history-chat-displaced");
				try {
					await historyHandle.append(
						AppendInput.create([
							AppendRecord.string({
								body: JSON.stringify({ role: "user", content: "peer-turn" }),
							}),
						]),
					);
				} finally {
					await historyHandle.close();
				}

				failAssistantHistory = false;
				const displaced2 = await within(
					fetch(`${url}/api/chat`, {
						method: "POST",
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify({ id: "chat-displaced", message: "d2" }),
					}),
				);
				expect(displaced2.status).toBe(202);
				await displaced2.text();
			} catch (error) {
				throw new Error(diagnostics || "history retry regression", {
					cause: error,
				});
			} finally {
				heldProviderResponse?.end();
				server.kill("SIGTERM");
				await within(once(server, "close")).catch(() => {});
				upstreamClient.destroy();
				h1Server.closeAllConnections();
				h1Server.close();
				h2Server.close();
				proxy.close();
				provider.closeAllConnections();
				provider.close();
				await s2.basins.delete({ basin });
				await s2.close();
			}
		},
		45_000,
	);
});
