import { inspect } from "node:util";
import createDebug from "debug";
import { expect, it, vi } from "vitest";
import * as Proto from "../generated/proto/s2.js";
import { AppendInput, AppendRecord, S2 } from "../index.js";
import { VERSION } from "../lib/stream/runtime.js";
import { frameMessage } from "../lib/stream/transport/s2s/framing.js";
import {
	cleanupAfterEach,
	s2sAckFrame,
	serveHttp1,
	serveHttp2,
	withinDeadline,
} from "./helpers.js";

const cleanup = cleanupAfterEach();

const TOKEN = "secret-access-token";
const KEY = Buffer.alloc(32, 7).toString("base64");
// Not valid UTF-8, so it only survives a lossless encoding.
const BODY = new Uint8Array([0, 255, 128, 10, 13, 34]);
const HEADER: [Uint8Array, Uint8Array] = [
	new Uint8Array([255]),
	new Uint8Array([0, 254]),
];

/** Both servers fail the first of every three appends, so each run of the test below retries one. */
async function serveFetch(userAgents: (string | undefined)[]) {
	let appends = 0;
	const server = await serveHttp1((req, res) => {
		userAgents.push(req.headers["user-agent"]);
		req.resume();
		if (req.method === "POST" && ++appends % 3 === 1) {
			res.writeHead(503, { "content-type": "application/json" });
			res.end(JSON.stringify({ code: "unavailable", message: "try again" }));
		} else if (req.method === "POST") {
			const position = { seqNum: 1n, timestamp: 1n };
			res.writeHead(200, { "content-type": "application/protobuf" });
			res.end(
				Proto.AppendAck.toBinary({
					start: { seqNum: 0n, timestamp: 1n },
					end: position,
					tail: position,
				}),
			);
		} else {
			// Without `s2-format: base64` the server would send the body as text.
			expect(req.headers["s2-format"]).toBe("base64");
			const base64 = (bytes: Uint8Array) =>
				Buffer.from(bytes).toString("base64");
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.write(
				`event: batch\ndata: ${JSON.stringify({
					records: [
						{
							seq_num: 0,
							timestamp: 1,
							body: base64(BODY),
							headers: [HEADER.map(base64)],
						},
					],
					tail: { seq_num: 1, timestamp: 1 },
				})}\n\n`,
			);
		}
	});
	cleanup(server.close);
	return server.origin;
}

async function serveS2s(userAgents: (string | undefined)[]) {
	let appends = 0;
	const server = await serveHttp2((stream, headers) => {
		userAgents.push(headers["user-agent"]);
		if (headers[":method"] === "POST" && ++appends % 3 === 1) {
			stream.respond({ ":status": 503, "content-type": "application/json" });
			stream.end(JSON.stringify({ code: "unavailable", message: "try again" }));
		} else if (headers[":method"] === "POST") {
			stream.respond({ ":status": 200 });
			stream.once("data", () => stream.write(s2sAckFrame(0, 1)));
			stream.on("end", () => stream.end());
		} else {
			stream.respond({ ":status": 200 });
			stream.write(
				frameMessage({
					terminal: false,
					body: Proto.ReadBatch.toBinary({
						records: [
							{
								seqNum: 0n,
								timestamp: 1n,
								body: BODY,
								headers: [{ name: HEADER[0], value: HEADER[1] }],
							},
						],
					}),
				}),
			);
		}
	});
	cleanup(server.close);
	return server.origin;
}

// spec: r1 C5, C7, C11, D1, L1, L2, L3
it.each([
	["fetch", serveFetch],
	["s2s", serveS2s],
] as const)(
	"appends and reads the same bytes over %s, logging only when asked and never a secret",
	async (transport, serve) => {
		const userAgents: (string | undefined)[] = [];
		const origin = await serve(userAgents);
		const output: string[] = [];
		const capture = (...args: unknown[]) => {
			output.push(args.map((arg) => inspect(arg)).join(" "));
			return true;
		};
		const spies = [
			vi.spyOn(process.stderr, "write").mockImplementation(capture),
			vi.spyOn(process.stdout, "write").mockImplementation(capture),
			...(["log", "debug", "info", "warn", "error"] as const).map((level) =>
				vi.spyOn(console, level).mockImplementation(capture),
			),
		];
		cleanup(async () => {
			for (const spy of spies) spy.mockRestore();
			createDebug.disable();
		});

		const run = async () => {
			const s2 = new S2({
				accessToken: TOKEN,
				endpoints: { account: origin, basin: origin },
				retry: { maxAttempts: 2, minBaseDelayMillis: 1, maxBaseDelayMillis: 2 },
			});
			const basin = s2.basin("my-basin");
			const stream = basin.stream("s", {
				forceTransport: transport,
				encryptionKey: KEY,
			});
			const record = AppendRecord.bytes({ body: BODY, headers: [HEADER] });
			const session = await stream.appendSession();
			// Two callers share the session; each gets its own ack.
			const tickets = await Promise.all([
				session.submit(AppendInput.create([record])),
				stream.producer().then(async (producer) => {
					const ticket = await producer.submit(record);
					return { ack: () => ticket.ack().finally(() => producer.close()) };
				}),
			]);
			await withinDeadline(tickets[0].ack());
			await session.close();
			await tickets[1].ack().catch(() => {});

			const reads = await stream.readSession(
				{ start: { from: { seqNum: 0 } }, stop: { limits: { count: 1 } } },
				{ as: "bytes" },
			);
			const read = await withinDeadline(reads.getReader().read());
			expect(read.value?.body).toEqual(BODY);
			expect(read.value?.headers).toEqual([HEADER]);
			const printed = [s2, basin, stream, session].map(
				(value) => inspect(value, { depth: 6 }) + JSON.stringify(value),
			);
			await s2.close();
			return printed.join("\n");
		};

		const printed = await run();
		expect(output).toEqual([]);

		createDebug.enable("s2:*");
		await run();
		expect(output.join("\n")).toContain("s2-attempt=2");
		for (const secret of [TOKEN, KEY, inspect(BODY), "AP+ACg0i"]) {
			expect(`${printed}\n${output.join("\n")}`).not.toContain(secret);
		}
		for (const userAgent of userAgents) {
			expect(userAgent).toMatch(
				new RegExp(`^s2-sdk-typescript/${VERSION}( \\([\\x20-\\x7e]+\\))?$`),
			);
		}
		expect(userAgents.length).toBeGreaterThanOrEqual(6);
	},
);
