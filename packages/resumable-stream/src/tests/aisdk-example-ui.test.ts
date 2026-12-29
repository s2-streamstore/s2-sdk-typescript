import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { EventSourceParserStream } from "eventsource-parser/stream";
import { describe, expect, it } from "vitest";

const htmlPath = fileURLToPath(
	new URL(
		"../../../../examples/ai-sdk-resumable-chat/public/index.html",
		import.meta.url,
	),
);
const html = readFileSync(htmlPath, "utf8");
const scriptMatch = /<script type="module">([\s\S]*?)<\/script>/.exec(html);
if (!scriptMatch) {
	throw new Error("Could not find module script in index.html");
}
const pageScript = scriptMatch[1]!.replace(
	/import\s+\{[^}]+\}\s+from\s+[^;]+;/,
	"",
);

interface StubElement {
	tagName: string;
	className: string;
	textContent: string;
	value: string;
	disabled: boolean;
	href: string;
	title: string;
	children: StubElement[];
	parentElement: StubElement | null;
	scrollTop: number;
	scrollHeight: number;
	classList: { add(c: string): void; remove(c: string): void };
	appendChild(child: StubElement): void;
	remove(): void;
	querySelector(sel: string): StubElement | null;
	addEventListener(type: string, fn: (...args: unknown[]) => void): void;
	focus(): void;
	innerHTML: string;
}

function makeElement(tag: string): StubElement {
	const el: StubElement = {
		tagName: tag.toUpperCase(),
		className: "",
		textContent: "",
		value: "",
		disabled: false,
		href: "",
		title: "",
		children: [],
		parentElement: null,
		scrollTop: 0,
		scrollHeight: 0,
		classList: {
			add(c: string) {
				el.className = `${el.className} ${c}`.trim();
			},
			remove(c: string) {
				el.className = el.className
					.replace(new RegExp(`\\b${c}\\b`, "g"), "")
					.trim();
			},
		},
		appendChild(child: StubElement) {
			if (child.parentElement) {
				child.parentElement.children = child.parentElement.children.filter(
					(item) => item !== child,
				);
			}
			child.parentElement = el;
			el.children.push(child);
		},
		remove() {
			if (el.parentElement) {
				el.parentElement.children = el.parentElement.children.filter(
					(item) => item !== el,
				);
				el.parentElement = null;
			}
		},
		querySelector(sel: string) {
			if (sel === ".info") {
				return (
					el.children.find((child) => child.className.includes("info")) ?? null
				);
			}
			return null;
		},
		addEventListener() {},
		focus() {},
		get innerHTML() {
			return "";
		},
		set innerHTML(value: string) {
			el.children = [];
			if (value.includes('class="info"')) {
				const info = makeElement("div");
				info.className = "info";
				info.textContent = value;
				el.appendChild(info);
			}
		},
	};
	return el;
}

async function createHarness(fetchImpl: typeof fetch) {
	const elements = new Map<string, StubElement>();
	for (const id of [
		"chat",
		"input",
		"send",
		"status",
		"chat-link",
		"copy-link",
	]) {
		elements.set(id, makeElement("div"));
	}
	const storage = new Map<string, string>();
	const document = {
		getElementById: (id: string) => elements.get(id),
		createElement: (tag: string) => makeElement(tag),
	};
	const window = {
		location: { href: "http://localhost:3457/?chat=testchat" },
		history: { replaceState() {} },
		setTimeout,
		prompt() {},
	};
	const sessionStorage = {
		getItem: (key: string) => storage.get(key) ?? null,
		setItem: (key: string, value: string) => storage.set(key, value),
	};

	const factory = new Function(
		"EventSourceParserStream",
		"document",
		"window",
		"sessionStorage",
		"fetch",
		"crypto",
		"navigator",
		`${pageScript}\nreturn { send, initPromise };`,
	);
	const runtime = factory(
		EventSourceParserStream,
		document,
		window,
		sessionStorage,
		fetchImpl,
		globalThis.crypto,
		{},
	) as { send: () => Promise<void>; initPromise: Promise<void> };

	await runtime.initPromise;
	await new Promise((resolve) => setTimeout(resolve, 10));

	return {
		send: runtime.send,
		input: elements.get("input")!,
		bubbles: () =>
			elements.get("chat")!.children.map((wrap) => ({
				cls: wrap.className,
				text: wrap.children[1]?.textContent ?? wrap.textContent,
			})),
	};
}

function sseResponse(frames: Array<Record<string, unknown> | "[DONE]">) {
	const encoder = new TextEncoder();
	return new Response(
		new ReadableStream<Uint8Array>({
			start(controller) {
				for (const frame of frames) {
					const payload = frame === "[DONE]" ? "[DONE]" : JSON.stringify(frame);
					controller.enqueue(encoder.encode(`data: ${payload}\n\n`));
				}
				controller.close();
			},
		}),
		{ status: 200, headers: { "Content-Type": "text/event-stream" } },
	);
}

function parsePostedMessage(init?: RequestInit): {
	id?: string;
	role: string;
	content: string;
} {
	const body = JSON.parse(String(init?.body ?? "{}")) as {
		message: { id?: string; role: string; content: string };
	};
	return body.message;
}

describe("AI SDK resumable chat UI recovery (bug_8a2a1a9b)", () => {
	it("refreshes the competing prompt and preserves draft + SSE error feedback on 409 busy replay", async () => {
		let streamCalls = 0;
		let historyCalls = 0;
		const ui = await createHarness(async (input, init) => {
			const url = String(input);
			if (url.includes("/history")) {
				historyCalls += 1;
				return Response.json({
					messages:
						historyCalls === 1
							? [{ role: "user", content: "old" }]
							: [
									{ role: "user", content: "old" },
									{ id: "peer-turn", role: "user", content: "peer prompt" },
								],
				});
			}
			if (init?.method === "POST") {
				return new Response("Stream already in use", { status: 409 });
			}
			if (url.includes("/stream")) {
				streamCalls += 1;
				if (streamCalls === 1) return new Response(null, { status: 204 });
				return sseResponse([
					{ type: "text-delta", delta: "partial" },
					{ type: "error", errorText: "provider down" },
				]);
			}
			throw new Error(`unexpected ${url}`);
		});

		ui.input.value = "my draft";
		await ui.send();
		expect(ui.input.value).toBe("my draft");
		const texts = ui.bubbles().map((b) => b.text);
		// Competing tab's persisted prompt is loaded, followed by error bubble and busy notice.
		expect(texts).toContain("peer prompt");
		expect(texts.some((t) => t.includes("[error] provider down"))).toBe(true);
		expect(texts.some((t) => t.includes("The previous turn failed"))).toBe(
			true,
		);
		expect(texts.indexOf("peer prompt")).toBeLessThan(
			texts.findIndex((t) => t.includes("[error] provider down")),
		);
	});

	it("preserves rendered chat when /history fails during recovery", async () => {
		let historyCalls = 0;
		const ui = await createHarness(async (input, init) => {
			const url = String(input);
			if (url.includes("/history")) {
				historyCalls += 1;
				if (historyCalls === 1) {
					return Response.json({
						messages: [{ role: "user", content: "keep me" }],
					});
				}
				return new Response("boom", { status: 500 });
			}
			if (init?.method === "POST") return new Response("busy", { status: 409 });
			if (url.includes("/stream")) return new Response(null, { status: 204 });
			throw new Error(`unexpected ${url}`);
		});

		ui.input.value = "draft";
		await ui.send();
		expect(ui.input.value).toBe("draft");
		expect(ui.bubbles().some((b) => b.text === "keep me")).toBe(true);
	});

	it("does not let another tab's identical prompt confirm a rejected POST or skip replay", async () => {
		// Case 1: peer tab commits identical "continue" before this tab's POST fails.
		{
			let historyCalls = 0;
			const ui = await createHarness(async (input, init) => {
				const url = String(input);
				if (url.includes("/history")) {
					historyCalls += 1;
					if (historyCalls === 1) return Response.json({ messages: [] });
					return Response.json({
						messages: [
							{ id: "peer-1", role: "user", content: "continue" },
							{ role: "assistant", content: "peer answer" },
						],
					});
				}
				if (init?.method === "POST") {
					throw new TypeError("connection dropped before headers");
				}
				if (url.includes("/stream")) return new Response(null, { status: 204 });
				throw new Error(`unexpected ${url}`);
			});

			ui.input.value = "continue";
			await ui.send();
			expect(ui.input.value).toBe("");
			const texts = ui.bubbles().map((b) => b.text);
			expect(texts).toContain("continue");
			expect(
				texts.some((t) =>
					t.includes("Refresh to check whether it was accepted"),
				),
			).toBe(true);
		}

		// Case 2: peer tab already committed "continue"; this tab's accepted 200
		// POST for "continue" truncates mid-stream -> must NOT match peer's turn
		// and must still replay this tab's active stream.
		{
			let streamRecoveries = 0;
			let postedTurnId: string | undefined;
			let history: Array<{ id?: string; role: string; content: string }> = [];
			const ui = await createHarness(async (input, init) => {
				const url = String(input);
				if (url.includes("/history")) {
					return Response.json({ messages: history });
				}
				if (init?.method === "POST") {
					const msg = parsePostedMessage(init);
					postedTurnId = msg.id;
					history = [
						{ id: "peer-1", role: "user", content: "continue" },
						{ role: "assistant", content: "peer answer" },
						{ id: postedTurnId, role: "user", content: "continue" },
					];
					return sseResponse([{ type: "text-delta", delta: "half" }]);
				}
				if (url.includes("/stream")) {
					if (!postedTurnId) return new Response(null, { status: 204 });
					streamRecoveries += 1;
					history = [
						...history,
						{ role: "assistant", content: "my real answer" },
					];
					return sseResponse([
						{ type: "text-delta", delta: "my real answer" },
						{ type: "finish" },
						"[DONE]",
					]);
				}
				throw new Error(`unexpected ${url}`);
			});

			ui.input.value = "continue";
			await ui.send();
			expect(streamRecoveries).toBe(1);
			expect(ui.bubbles().map((b) => b.text)).toEqual([
				"continue",
				"peer answer",
				"continue",
				"my real answer",
			]);
		}
	});

	it("keeps the accepted user prompt visible when recovery /history lags behind the 200 claim", async () => {
		let posted = false;
		let postTurnId: string | undefined;
		let replayed = false;
		const ui = await createHarness(async (input, init) => {
			const url = String(input);
			if (url.includes("/history")) {
				// Before replay completes, history has NOT persisted the new user prompt yet.
				if (!replayed) {
					return Response.json({
						messages: [{ role: "user", content: "older" }],
					});
				}
				return Response.json({
					messages: [
						{ role: "user", content: "older" },
						{ id: postTurnId, role: "user", content: "accepted prompt" },
						{ role: "assistant", content: "recovered reply" },
					],
				});
			}
			if (init?.method === "POST") {
				posted = true;
				postTurnId = parsePostedMessage(init).id;
				// Truncated SSE before server persisted the user record to history.
				return sseResponse([{ type: "text-delta", delta: "part" }]);
			}
			if (url.includes("/stream")) {
				if (!posted) return new Response(null, { status: 204 });
				replayed = true;
				return sseResponse([
					{ type: "text-delta", delta: "recovered reply" },
					{ type: "finish" },
					"[DONE]",
				]);
			}
			throw new Error(`unexpected ${url}`);
		});

		ui.input.value = "accepted prompt";
		await ui.send();
		expect(ui.bubbles().map((b) => b.text)).toEqual([
			"older",
			"accepted prompt",
			"recovered reply",
		]);
	});

	it("reconciles an accepted turn by turnId after a rejected POST", async () => {
		let history: Array<{ id?: string; role: string; content: string }> = [];
		const ui = await createHarness(async (input, init) => {
			const url = String(input);
			if (url.includes("/history")) {
				return Response.json({ messages: history });
			}
			if (init?.method === "POST") {
				const msg = parsePostedMessage(init);
				history = [
					{ id: msg.id, role: "user", content: msg.content },
					{ role: "assistant", content: "committed reply" },
				];
				throw new TypeError("dropped headers");
			}
			if (url.includes("/stream")) return new Response(null, { status: 204 });
			throw new Error(`unexpected ${url}`);
		});

		ui.input.value = "hello";
		await ui.send();
		expect(ui.input.value).toBe("");
		expect(ui.bubbles().map((b) => b.text)).toEqual([
			"hello",
			"committed reply",
		]);
	});

	it("does not report a competing turn finished after a local turn or attach a peer answer under the local prompt", async () => {
		// Case 1: complete a local turn, then get 409 before the peer persists its prompt.
		{
			let history: Array<{ id?: string; role: string; content: string }> = [];
			let postCount = 0;
			const ui = await createHarness(async (input, init) => {
				const url = String(input);
				if (url.includes("/history")) {
					return Response.json({ messages: history });
				}
				if (init?.method === "POST") {
					postCount += 1;
					if (postCount === 1) {
						const msg = parsePostedMessage(init);
						history = [
							{ id: msg.id, role: "user", content: msg.content },
							{ role: "assistant", content: "local answer" },
						];
						return sseResponse([
							{ type: "text-delta", delta: "local answer" },
							{ type: "finish" },
							"[DONE]",
						]);
					}
					return new Response("Stream already in use", { status: 409 });
				}
				if (url.includes("/stream")) return new Response(null, { status: 204 });
				throw new Error(`unexpected ${url}`);
			});

			ui.input.value = "first";
			await ui.send();
			ui.input.value = "second";
			await ui.send();
			expect(ui.input.value).toBe("second");
			const texts = ui.bubbles().map((b) => b.text);
			expect(texts.some((t) => t.includes("The previous turn finished"))).toBe(
				false,
			);
			expect(
				texts.some((t) => t.includes("Another response was in progress")),
			).toBe(true);
		}

		// Case 2: rejected POST followed by a peer tab's replay must reconcile
		// the peer's prompt + answer before showing our unconfirmed prompt.
		{
			let streamCalls = 0;
			let historyCalls = 0;
			const ui = await createHarness(async (input, init) => {
				const url = String(input);
				if (url.includes("/history")) {
					historyCalls += 1;
					if (historyCalls === 1) return Response.json({ messages: [] });
					return Response.json({
						messages: [
							{ id: "peer-1", role: "user", content: "peer question" },
							{ role: "assistant", content: "peer answer" },
						],
					});
				}
				if (init?.method === "POST") {
					throw new TypeError("network drop");
				}
				if (url.includes("/stream")) {
					streamCalls += 1;
					if (streamCalls === 1) return new Response(null, { status: 204 });
					return sseResponse([
						{ type: "text-delta", delta: "peer answer" },
						{ type: "finish" },
						"[DONE]",
					]);
				}
				throw new Error(`unexpected ${url}`);
			});

			ui.input.value = "my different question";
			await ui.send();
			const texts = ui.bubbles().map((b) => b.text);
			expect(texts.slice(0, 3)).toEqual([
				"peer question",
				"peer answer",
				"my different question",
			]);
			expect(
				texts[3]?.includes("Refresh to check whether it was accepted"),
			).toBe(true);
		}

		// Case 3: rejected POST + peer replay + /history 503 must still drop the
		// unconfirmed replay bubble rather than leaving it under the local prompt.
		{
			let streamCalls = 0;
			let historyCalls = 0;
			const ui = await createHarness(async (input, init) => {
				const url = String(input);
				if (url.includes("/history")) {
					historyCalls += 1;
					if (historyCalls === 1) return Response.json({ messages: [] });
					return new Response("unavailable", { status: 503 });
				}
				if (init?.method === "POST") {
					throw new TypeError("network drop");
				}
				if (url.includes("/stream")) {
					streamCalls += 1;
					if (streamCalls === 1) return new Response(null, { status: 204 });
					return sseResponse([
						{ type: "text-delta", delta: "peer answer" },
						{ type: "finish" },
						"[DONE]",
					]);
				}
				throw new Error(`unexpected ${url}`);
			});

			ui.input.value = "my prompt";
			await ui.send();
			const texts = ui.bubbles().map((b) => b.text);
			expect(texts).not.toContain("peer answer");
			expect(texts[0]).toBe("my prompt");
			expect(
				texts[1]?.includes("Refresh to check whether it was accepted"),
			).toBe(true);
		}

		// Case 4: truncated 200 -> successful replay -> 503 history sync -> 409
		// with 204 /stream and unchanged history must NOT claim the peer finished.
		{
			let postCount = 0;
			let historyCount = 0;
			let localHistory: Array<{ id?: string; role: string; content: string }> =
				[];
			const ui = await createHarness(async (input, init) => {
				const url = String(input);
				if (url.includes("/history")) {
					historyCount += 1;
					if (historyCount === 1) return Response.json({ messages: [] });
					if (historyCount === 2) {
						return Response.json({ messages: localHistory.slice(0, 1) });
					}
					if (historyCount === 3) {
						return new Response("unavailable", { status: 503 });
					}
					return Response.json({ messages: localHistory });
				}
				if (init?.method === "POST") {
					postCount += 1;
					if (postCount === 1) {
						const msg = parsePostedMessage(init);
						localHistory = [
							{ id: msg.id, role: "user", content: msg.content },
							{ role: "assistant", content: "recovered answer" },
						];
						return sseResponse([{ type: "text-delta", delta: "half" }]);
					}
					return new Response("Stream already in use", { status: 409 });
				}
				if (url.includes("/stream")) {
					if (postCount === 1) {
						return sseResponse([
							{ type: "text-delta", delta: "recovered answer" },
							{ type: "finish" },
							"[DONE]",
						]);
					}
					return new Response(null, { status: 204 });
				}
				throw new Error(`unexpected ${url}`);
			});

			ui.input.value = "first";
			await ui.send();
			ui.input.value = "second";
			await ui.send();
			const texts = ui.bubbles().map((b) => b.text);
			expect(texts.some((t) => t.includes("The previous turn finished"))).toBe(
				false,
			);
			expect(
				texts.some((t) => t.includes("Another response was in progress")),
			).toBe(true);
		}

		// Case 5: 409 -> successful replay -> 503 /history reload -> subsequent 409
		// with 204 /stream and peer turn in history must NOT claim the second peer finished.
		{
			let historyCount = 0;
			let streamCount = 0;
			const ui = await createHarness(async (input, init) => {
				const url = String(input);
				if (url.includes("/history")) {
					historyCount += 1;
					if (historyCount === 1) return Response.json({ messages: [] });
					if (historyCount === 2) {
						return new Response("unavailable", { status: 503 });
					}
					return Response.json({
						messages: [
							{ id: "peer-1", role: "user", content: "peer 1" },
							{ role: "assistant", content: "peer 1 reply" },
						],
					});
				}
				if (init?.method === "POST") {
					return new Response("Stream already in use", { status: 409 });
				}
				if (url.includes("/stream")) {
					streamCount += 1;
					if (streamCount === 2) {
						return sseResponse([
							{ type: "text-delta", delta: "peer 1 reply" },
							{ type: "finish" },
							"[DONE]",
						]);
					}
					return new Response(null, { status: 204 });
				}
				throw new Error(`unexpected ${url}`);
			});

			ui.input.value = "draft";
			await ui.send();
			// Retry draft: hits a second 409 while peer 2 hasn't written its prompt yet.
			await ui.send();
			const lastNotice = ui
				.bubbles()
				.filter((b) => b.text.startsWith("[busy]"))
				.at(-1)?.text;
			expect(lastNotice).toContain("Another response was in progress");
		}
	});
});
