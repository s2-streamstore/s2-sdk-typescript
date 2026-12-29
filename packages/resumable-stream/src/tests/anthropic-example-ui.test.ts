import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { EventSourceParserStream } from "eventsource-parser/stream";
import { describe, expect, it } from "vitest";

const htmlPath = fileURLToPath(
	new URL(
		"../../../../examples/anthropic-resumable-chat/public/index.html",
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
		location: { href: "http://localhost:3458/?chat=testchat" },
		history: { replaceState() {} },
		setTimeout,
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
		`${pageScript}\nreturn { send };`,
	);
	const runtime = factory(
		EventSourceParserStream,
		document,
		window,
		sessionStorage,
		fetchImpl,
		globalThis.crypto,
		{},
	) as { send: () => Promise<void> };

	await new Promise((resolve) => setTimeout(resolve, 20));

	return {
		send: runtime.send,
		input: elements.get("input")!,
		status: elements.get("status")!,
		bubbles: () =>
			elements.get("chat")!.children.map((wrap) => ({
				cls: wrap.className,
				text: wrap.children[1]?.textContent ?? wrap.textContent,
			})),
	};
}

describe("Anthropic resumable chat UI fallback refresh", () => {
	it("re-fetches history on startup when a turn completes between /history and /stream", async () => {
		let historyCalls = 0;
		const ui = await createHarness(async (input) => {
			const url = String(input);
			if (url.includes("/history")) {
				historyCalls += 1;
				if (historyCalls === 1) {
					return Response.json({ messages: [{ role: "user", content: "q1" }] });
				}
				return Response.json({
					messages: [
						{ role: "user", content: "q1" },
						{
							role: "assistant",
							content: [{ type: "text", text: "answer-1" }],
						},
					],
				});
			}
			if (url.includes("/stream")) return new Response(null, { status: 204 });
			throw new Error(`unexpected ${url}`);
		});

		expect(ui.bubbles().map((b) => b.text)).toEqual(["q1", "answer-1"]);
		expect(ui.input.disabled).toBe(false);
		expect(ui.status.textContent).toBe("idle");
	});

	it("preserves existing chat and re-enables input when fallback /history fails after 204 or mid-stream error", async () => {
		for (const failureMode of ["network", "500"] as const) {
			let historyCalls = 0;
			const ui = await createHarness(async (input, init) => {
				const url = String(input);
				if (url.includes("/history")) {
					historyCalls += 1;
					if (historyCalls === 1) {
						return Response.json({
							messages: [
								{ role: "user", content: "existing" },
								{
									role: "assistant",
									content: [{ type: "text", text: "reply" }],
								},
							],
						});
					}
					if (failureMode === "network") {
						throw new TypeError("offline");
					}
					return new Response("server error", { status: 500 });
				}
				if (init?.method === "POST") {
					return new Response(null, { status: 202 });
				}
				if (url.includes("/stream")) {
					return new Response(null, { status: 204 });
				}
				throw new Error(`unexpected ${url}`);
			});

			ui.input.value = "next";
			await ui.send();
			expect(ui.bubbles().map((b) => b.text)).toEqual([
				"existing",
				"reply",
				"next",
			]);
			expect(ui.input.disabled).toBe(false);
			expect(ui.status.textContent).toBe("idle");
		}
	});

	it("preserves partial streamed text when /stream drops mid-generation and /history still ends in user", async () => {
		const encoder = new TextEncoder();
		let streamCalls = 0;
		const ui = await createHarness(async (input, init) => {
			const url = String(input);
			if (url.includes("/history")) {
				return Response.json({
					messages: streamCalls > 1 ? [{ role: "user", content: "q" }] : [],
				});
			}
			if (init?.method === "POST") {
				return new Response(null, { status: 202 });
			}
			if (url.includes("/stream")) {
				streamCalls += 1;
				if (streamCalls === 1) return new Response(null, { status: 204 });
				let step = 0;
				return new Response(
					new ReadableStream<Uint8Array>({
						pull(controller) {
							step += 1;
							if (step === 1) {
								controller.enqueue(
									encoder.encode(
										`event: message_start\ndata: ${JSON.stringify({ type: "message_start" })}\n\n` +
											`event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", delta: { type: "text_delta", text: "partial" } })}\n\n`,
									),
								);
								return;
							}
							controller.error(new Error("connection dropped"));
						},
					}),
					{ status: 200, headers: { "Content-Type": "text/event-stream" } },
				);
			}
			throw new Error(`unexpected ${url}`);
		});

		ui.input.value = "q";
		await ui.send();
		expect(ui.bubbles().map((b) => b.text)).toEqual(["q", "partial"]);
		expect(ui.input.disabled).toBe(false);
		expect(ui.status.textContent).toBe("idle");
	});

	it("recovers conversation on startup when initial /history gets 503 and /stream returns 204", async () => {
		let historyCalls = 0;
		const ui = await createHarness(async (input) => {
			const url = String(input);
			if (url.includes("/history")) {
				historyCalls += 1;
				if (historyCalls === 1) {
					return new Response("unavailable", { status: 503 });
				}
				return Response.json({
					messages: [
						{ role: "user", content: "q1" },
						{
							role: "assistant",
							content: [{ type: "text", text: "pending-answer" }],
						},
					],
				});
			}
			if (url.includes("/stream")) return new Response(null, { status: 204 });
			throw new Error(`unexpected ${url}`);
		});

		expect(ui.bubbles().map((b) => b.text)).toEqual(["q1", "pending-answer"]);
		expect(ui.input.disabled).toBe(false);
		expect(ui.status.textContent).toBe("idle");
	});

	it("backfills transcript on startup when initial /history gets 503 and /stream completes with 200", async () => {
		const encoder = new TextEncoder();
		let historyCalls = 0;
		const ui = await createHarness(async (input) => {
			const url = String(input);
			if (url.includes("/history")) {
				historyCalls += 1;
				if (historyCalls === 1) {
					return new Response("unavailable", { status: 503 });
				}
				return Response.json({
					messages: [
						{ role: "user", content: "old" },
						{
							role: "assistant",
							content: [{ type: "text", text: "oldans" }],
						},
						{ role: "user", content: "q" },
						{ role: "assistant", content: [{ type: "text", text: "live" }] },
					],
				});
			}
			if (url.includes("/stream")) {
				return new Response(
					new ReadableStream<Uint8Array>({
						start(controller) {
							controller.enqueue(
								encoder.encode(
									`event: message_start\ndata: ${JSON.stringify({ type: "message_start" })}\n\n` +
										`event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", delta: { type: "text_delta", text: "live" } })}\n\n` +
										`event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
								),
							);
							controller.close();
						},
					}),
					{ status: 200, headers: { "Content-Type": "text/event-stream" } },
				);
			}
			throw new Error(`unexpected ${url}`);
		});

		expect(historyCalls).toBe(2);
		expect(ui.bubbles().map((b) => b.text)).toEqual([
			"old",
			"oldans",
			"q",
			"live",
		]);
		expect(ui.input.disabled).toBe(false);
		expect(ui.status.textContent).toBe("idle");
	});
});
