import http from "node:http";
import type { AddressInfo } from "node:net";
import {
	AppendInput,
	AppendRecord,
	S2,
	S2Environment,
} from "@s2-dev/streamstore";
import type { UIMessageChunk } from "ai";
import { afterAll, describe, expect, it } from "vitest";
import type { ResumableChatMode } from "../adapter.js";
import { createResumableChat } from "../aisdk/index.js";
import { createResumableStreamContext } from "../index.js";

// The proxy speaks plain HTTP/1.1, so these tests need a local S2 server
// over plain HTTP, such as S2 Lite.
const endpoint = process.env.S2_BASIN_ENDPOINT;
const lite =
	!!process.env.S2_ACCESS_TOKEN &&
	endpoint?.startsWith("http://") &&
	process.env.S2_ACCOUNT_ENDPOINT === endpoint;
const describeIf = lite ? describe : describe.skip;

const modes: ResumableChatMode[] = ["single-use", "shared", "session"];

function textStream(parts: string[]): ReadableStream<string> {
	return new ReadableStream({
		start(controller) {
			for (const part of parts) controller.enqueue(part);
			controller.close();
		},
	});
}

async function* answer(text: string): AsyncIterable<UIMessageChunk> {
	yield { type: "start" };
	yield { type: "text-start", id: "t" };
	yield { type: "text-delta", id: "t", delta: text };
	yield { type: "text-end", id: "t" };
	yield { type: "finish" };
}

async function readAll(stream: ReadableStream<string> | null) {
	if (!stream) return null;
	let text = "";
	for await (const part of stream as unknown as AsyncIterable<string>) {
		text += part;
	}
	return text;
}

describeIf("claiming a stream", () => {
	const direct = lite
		? new S2(S2Environment.parse() as { accessToken: string })
		: (undefined as unknown as S2);
	const closers: Array<() => unknown> = [];
	const basins: string[] = [];

	afterAll(async () => {
		for (const close of closers) await close();
		for (const basin of basins) {
			await direct.basins.delete({ basin }).catch(() => {});
		}
		await direct.close();
	});

	async function newBasin() {
		const basin = `claims-${Math.random().toString(36).slice(2, 10)}`;
		basins.push(basin);
		await direct.basins.create({
			basin,
			config: { createStreamOnAppend: true },
		});
		return basin;
	}

	/** An S2 client whose first append carrying a fence, the claim, lands but loses its reply. */
	async function clientLosingClaimReply() {
		const upstream = new URL(endpoint!);
		let dropped = false;
		const server = http.createServer((req, res) => {
			const parts: Buffer[] = [];
			req.on("data", (part) => parts.push(part));
			req.on("end", () => {
				const body = Buffer.concat(parts);
				const forward = http.request(
					{
						host: upstream.hostname,
						port: upstream.port,
						method: req.method,
						path: req.url,
						headers: req.headers,
					},
					(reply) => {
						if (!dropped && body.toString("latin1").includes('"fence"')) {
							// Let the claim land, then lose its reply.
							dropped = true;
							reply.resume();
							reply.on("end", () => req.socket.destroy());
							return;
						}
						res.writeHead(reply.statusCode ?? 502, reply.headers);
						reply.pipe(res);
					},
				);
				forward.end(body);
			});
		});
		await new Promise<void>((resolve) => server.listen(0, resolve));
		const url = `http://localhost:${(server.address() as AddressInfo).port}`;
		const client = new S2({
			accessToken: process.env.S2_ACCESS_TOKEN!,
			endpoints: { account: url, basin: url },
		});
		closers.push(
			() => server.close(),
			() => client.close(),
		);
		const s2 = {
			basin: (name: string) => ({
				stream: (stream: string) =>
					client.basin(name).stream(stream, { forceTransport: "fetch" }),
			}),
		} as unknown as S2;
		return { s2, dropped: () => dropped };
	}

	/** Removes every record, as retention does; the stream keeps its fencing token. */
	async function expireRecords(basin: string, name: string) {
		const stream = direct.basin(basin).stream(name);
		try {
			const { tail } = await stream.checkTail();
			await stream.append(
				AppendInput.create([AppendRecord.trim(tail.seqNum + 1)]),
			);
			// S2 applies a trim shortly after it lands.
			for (let i = 0; i < 50; i += 1) {
				const { records } = await stream.read(
					{
						start: { from: { seqNum: 0 }, clamp: true },
						stop: { waitSecs: 0 },
					},
					{ as: "string" },
				);
				if (records.length === 0) return;
				await new Promise((resolve) => setTimeout(resolve, 100));
			}
			throw new Error("the trim never applied");
		} finally {
			await stream.close();
		}
	}

	describe("when the claim's reply is lost", () => {
		it("still creates a generic stream", async () => {
			const basin = await newBasin();
			const { s2, dropped } = await clientLosingClaimReply();
			const context = createResumableStreamContext({
				waitUntil: null,
				s2,
				basin,
			});
			const created = await context.createNewResumableStream("a", () =>
				textStream(["he", "llo"]),
			);
			expect(dropped()).toBe(true);
			expect(await readAll(created)).toBe("hello");
		});

		it("still runs a generic resumable stream's source", async () => {
			const basin = await newBasin();
			const { s2, dropped } = await clientLosingClaimReply();
			const context = createResumableStreamContext({
				waitUntil: null,
				s2,
				basin,
			});
			const stream = await context.resumableStream("a", () =>
				textStream(["he", "llo"]),
			);
			expect(dropped()).toBe(true);
			expect(await readAll(stream)).toBe("hello");
		});

		it.each(modes)("still starts a %s chat generation", async (mode) => {
			const basin = await newBasin();
			const { s2, dropped } = await clientLosingClaimReply();
			const chat = createResumableChat({ waitUntil: null, s2, basin, mode });
			const response = await chat.makeResumable("chat-1", answer("hello"), {
				requestId: "m1",
			});
			expect(dropped()).toBe(true);
			expect(response.status).toBe(200);
			expect(await response.text()).toContain('"delta":"hello"');
		});
	});

	describe("once a stream's records have expired", () => {
		it("creates a generic stream with the same id again", async () => {
			const basin = await newBasin();
			const context = createResumableStreamContext({
				waitUntil: null,
				s2: direct,
				basin,
			});
			await readAll(
				await context.createNewResumableStream("a", () => textStream(["one"])),
			);
			await expireRecords(basin, "a");
			const again = await context.createNewResumableStream("a", () =>
				textStream(["two"]),
			);
			expect(await readAll(again)).toBe("two");
		});

		it.each(modes)("starts a new %s chat generation", async (mode) => {
			const basin = await newBasin();
			const chat = createResumableChat({
				waitUntil: null,
				s2: direct,
				basin,
				mode,
			});
			await (await chat.makeResumable("chat-1", answer("one"))).text();
			await expireRecords(basin, "chat-1");
			const response = await chat.makeResumable("chat-1", answer("two"));
			expect(response.status).toBe(200);
			expect(await response.text()).toContain('"delta":"two"');
		});
	});
});
