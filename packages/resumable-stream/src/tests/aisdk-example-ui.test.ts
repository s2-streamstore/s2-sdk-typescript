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

describe("AI SDK resumable chat UI recovery (bug_8a2a1a9b)", () => {
	it("preserves draft and SSE error feedback on 409 busy replay", async () => {
		let streamCalls = 0;
		const ui = await createHarness(async (input, init) => {
			const url = String(input);
			if (url.includes("/history")) {
				return Response.json({ messages: [{ role: "user", content: "old" }] });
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
		const bubbles = ui.bubbles();
		expect(
			bubbles.some((b) => b.text.includes("The previous turn failed")),
		).toBe(true);
		expect(bubbles.some((b) => b.text.includes("[error] provider down"))).toBe(
			true,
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

	it("keeps an explicitly uncertain state instead of restoring draft on rejected fetch before history updates", async () => {
		const ui = await createHarness(async (input, init) => {
			const url = String(input);
			if (url.includes("/history")) {
				return Response.json({
					messages: [
						{ role: "user", content: "prev" },
						{ role: "assistant", content: "prev-reply" },
					],
				});
			}
			if (init?.method === "POST") {
				throw new TypeError("connection dropped before headers");
			}
			if (url.includes("/stream")) return new Response(null, { status: 204 });
			throw new Error(`unexpected ${url}`);
		});

		ui.input.value = "maybe accepted";
		await ui.send();
		expect(ui.input.value).toBe("");
		const bubbles = ui.bubbles();
		expect(bubbles.some((b) => b.text === "maybe accepted")).toBe(true);
		expect(
			bubbles.some((b) =>
				b.text.includes("Refresh to check whether it was accepted"),
			),
		).toBe(true);
	});

	it("recovers cleanly after an early SSE error before user append and on cleanly truncated SSE", async () => {
		let postCount = 0;
		let history: Array<{ role: string; content: string }> = [];
		let streamRecoveries = 0;
		const ui = await createHarness(async (input, init) => {
			const url = String(input);
			if (url.includes("/history")) {
				return Response.json({ messages: history });
			}
			if (init?.method === "POST") {
				postCount += 1;
				if (postCount === 1) {
					// Early error before server persisted the user message: history stays empty.
					return sseResponse([
						{ type: "error", errorText: "failed before history write" },
					]);
				}
				if (postCount === 2) {
					// Accepted turn whose fetch rejects after history already recorded it.
					history = [
						{ role: "user", content: "second" },
						{ role: "assistant", content: "second-reply" },
					];
					throw new TypeError("dropped headers");
				}
				// Post 3: cleanly truncated SSE body without finish or [DONE].
				history = [...history, { role: "user", content: "third" }];
				return sseResponse([{ type: "text-delta", delta: "half" }]);
			}
			if (url.includes("/stream")) {
				if (postCount === 3) {
					streamRecoveries += 1;
					history = [
						...history,
						{ role: "assistant", content: "half-and-rest" },
					];
					return sseResponse([
						{ type: "text-delta", delta: "half-and-rest" },
						{ type: "finish" },
						"[DONE]",
					]);
				}
				return new Response(null, { status: 204 });
			}
			throw new Error(`unexpected ${url}`);
		});

		// Turn 1: early SSE error; committedHistoryCount must sync to 0, not guess 1.
		ui.input.value = "first";
		await ui.send();

		// Turn 2: rejected fetch after server recorded it at index 0 -> must reconcile, not restore draft.
		ui.input.value = "second";
		await ui.send();
		expect(ui.input.value).toBe("");
		expect(ui.bubbles().map((b) => b.text)).toEqual(["second", "second-reply"]);

		// Turn 3: cleanly truncated SSE without finish/[DONE] -> must trigger recovery.
		ui.input.value = "third";
		await ui.send();
		expect(streamRecoveries).toBe(1);
		expect(ui.bubbles().map((b) => b.text)).toEqual([
			"second",
			"second-reply",
			"third",
			"half-and-rest",
		]);
	});

	it("keeps uncertain state instead of misidentifying an earlier identical message after failed history sync", async () => {
		let historyCalls = 0;
		let postCalls = 0;
		const ui = await createHarness(async (input, init) => {
			const url = String(input);
			if (url.includes("/history")) {
				historyCalls += 1;
				if (historyCalls === 1) return Response.json({ messages: [] });
				// Post-completion sync after turn 1 fails with 503.
				if (historyCalls === 2)
					return new Response("unavailable", { status: 503 });
				// History after turn 2's rejected POST still has only turn 1.
				return Response.json({
					messages: [
						{ role: "user", content: "continue" },
						{ role: "assistant", content: "old answer" },
					],
				});
			}
			if (init?.method === "POST") {
				postCalls += 1;
				if (postCalls === 1) {
					return sseResponse([
						{ type: "text-delta", delta: "old answer" },
						{ type: "finish" },
						"[DONE]",
					]);
				}
				throw new TypeError("network failure before dispatch");
			}
			if (url.includes("/stream")) return new Response(null, { status: 204 });
			throw new Error(`unexpected ${url}`);
		});

		ui.input.value = "continue";
		await ui.send();

		ui.input.value = "continue";
		await ui.send();
		const texts = ui.bubbles().map((b) => b.text);
		expect(texts.filter((t) => t === "continue")).toHaveLength(2);
		expect(
			texts.some((t) => t.includes("Refresh to check whether it was accepted")),
		).toBe(true);
	});

	it("invalidates baseline when /history fails during truncated-SSE or 409 recovery, or after an uncertain POST", async () => {
		// Case 1: truncated SSE + 503 recovery /history + 204 /stream, then resend identical text.
		{
			let step = 0;
			const ui = await createHarness(async (input, init) => {
				const url = String(input);
				if (url.includes("/history")) {
					if (step === 0) return Response.json({ messages: [] });
					if (step === 1) return new Response("unavailable", { status: 503 });
					return Response.json({
						messages: [
							{ role: "user", content: "continue" },
							{ role: "assistant", content: "old answer" },
						],
					});
				}
				if (init?.method === "POST") {
					step += 1;
					if (step === 1) {
						return sseResponse([{ type: "text-delta", delta: "half" }]);
					}
					throw new TypeError("offline");
				}
				if (url.includes("/stream")) return new Response(null, { status: 204 });
				throw new Error(`unexpected ${url}`);
			});
			ui.input.value = "continue";
			await ui.send();
			ui.input.value = "continue";
			await ui.send();
			expect(
				ui
					.bubbles()
					.some((b) =>
						b.text.includes("Refresh to check whether it was accepted"),
					),
			).toBe(true);
		}

		// Case 2: 409 + 204 /stream + 503 /history reload, then resend identical text.
		{
			let postCount = 0;
			let historyCount = 0;
			const ui = await createHarness(async (input, init) => {
				const url = String(input);
				if (url.includes("/history")) {
					historyCount += 1;
					if (historyCount === 1) return Response.json({ messages: [] });
					if (historyCount === 2)
						return new Response("unavailable", { status: 503 });
					return Response.json({
						messages: [
							{ role: "user", content: "continue" },
							{ role: "assistant", content: "peer answer" },
						],
					});
				}
				if (init?.method === "POST") {
					postCount += 1;
					if (postCount === 1) return new Response("busy", { status: 409 });
					throw new TypeError("offline");
				}
				if (url.includes("/stream")) return new Response(null, { status: 204 });
				throw new Error(`unexpected ${url}`);
			});
			ui.input.value = "continue";
			await ui.send();
			// Draft was preserved on 409; send again with rejected POST.
			await ui.send();
			expect(
				ui
					.bubbles()
					.some((b) =>
						b.text.includes("Refresh to check whether it was accepted"),
					),
			).toBe(true);
		}

		// Case 3: uncertain POST whose /history returned empty, then turn lands late before next send.
		{
			let postCount = 0;
			let historyCount = 0;
			const ui = await createHarness(async (input, init) => {
				const url = String(input);
				if (url.includes("/history")) {
					historyCount += 1;
					if (historyCount <= 2) return Response.json({ messages: [] });
					return Response.json({
						messages: [
							{ role: "user", content: "continue" },
							{ role: "assistant", content: "late answer" },
						],
					});
				}
				if (init?.method === "POST") {
					postCount += 1;
					throw new TypeError(`drop-${postCount}`);
				}
				if (url.includes("/stream")) return new Response(null, { status: 204 });
				throw new Error(`unexpected ${url}`);
			});
			ui.input.value = "continue";
			await ui.send();
			ui.input.value = "continue";
			await ui.send();
			const notices = ui
				.bubbles()
				.filter((b) =>
					b.text.includes("Refresh to check whether it was accepted"),
				);
			expect(notices).toHaveLength(2);
		}

		// Case 4: 409 + 204 /stream + 200 unchanged /history (competing turn not
		// yet persisted), then competing turn commits identical text before the
		// retried POST rejects -> must keep uncertain state.
		{
			let postCount = 0;
			let historyCount = 0;
			const baseHistory = [
				{ role: "user", content: "earlier" },
				{ role: "assistant", content: "earlier-reply" },
			];
			const ui = await createHarness(async (input, init) => {
				const url = String(input);
				if (url.includes("/history")) {
					historyCount += 1;
					if (historyCount <= 2)
						return Response.json({ messages: baseHistory });
					return Response.json({
						messages: [
							...baseHistory,
							{ role: "user", content: "continue" },
							{ role: "assistant", content: "peer-reply" },
						],
					});
				}
				if (init?.method === "POST") {
					postCount += 1;
					if (postCount === 1) return new Response("busy", { status: 409 });
					throw new TypeError("offline");
				}
				if (url.includes("/stream")) return new Response(null, { status: 204 });
				throw new Error(`unexpected ${url}`);
			});
			ui.input.value = "continue";
			await ui.send();
			// Draft was preserved on 409; retry fails before dispatch after peer turn commits.
			await ui.send();
			expect(
				ui
					.bubbles()
					.some((b) =>
						b.text.includes("Refresh to check whether it was accepted"),
					),
			).toBe(true);
		}
	});
});
