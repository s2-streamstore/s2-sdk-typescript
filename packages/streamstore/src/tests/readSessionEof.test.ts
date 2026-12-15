import { describe, expect, it } from "vitest";
import { S2Error } from "../error.js";
import * as Proto from "../generated/proto/s2.js";
import { S2 } from "../index.js";
import { isRetryable } from "../lib/retry.js";
import { frameMessage } from "../lib/stream/transport/s2s/framing.js";
import type { SessionTransports } from "../lib/stream/types.js";
import type { ReadInput } from "../types.js";
import {
	cleanupAfterEach,
	serveHttp1,
	serveHttp2,
	withinDeadline,
} from "./helpers.js";

const cleanup = cleanupAfterEach();

const s2sBatch = (seqNums: number[], tail: number) =>
	Buffer.from(
		frameMessage({
			terminal: false,
			body: Proto.ReadBatch.toBinary({
				records: seqNums.map((n) => ({
					seqNum: BigInt(n),
					timestamp: BigInt(1000 + n),
					headers: [],
					body: new TextEncoder().encode(`r-${n}`),
				})),
				tail: { seqNum: BigInt(tail), timestamp: BigInt(1000 + tail) },
			}),
		}),
	);

const sseBatch = (seqNums: number[], tail: number) =>
	`event: batch\ndata: ${JSON.stringify({
		records: seqNums.map((n) => ({
			seq_num: n,
			timestamp: 1000 + n,
			headers: [],
			body: `r-${n}`,
		})),
		tail: { seq_num: tail, timestamp: 1000 + tail },
	})}\n\n`;

async function startReadServer(
	transport: SessionTransports,
	plan: (
		query: URLSearchParams,
		attempt: number,
	) => {
		seqNums?: number[];
		tail: number;
		end: "eof" | "terminal-200" | "done";
	},
) {
	const queries: URLSearchParams[] = [];
	const server =
		transport === "s2s"
			? await serveHttp2((stream, headers) => {
					const query = new URL(String(headers[":path"] ?? "/"), "http://x")
						.searchParams;
					const { seqNums, tail, end } = plan(query, queries.length);
					queries.push(query);
					stream.respond({ ":status": 200 });
					if (seqNums) stream.write(s2sBatch(seqNums, tail));
					stream.end(
						end === "terminal-200"
							? Buffer.from(
									frameMessage({
										terminal: true,
										statusCode: 200,
										body: new Uint8Array(0),
									}),
								)
							: undefined,
					);
				})
			: await serveHttp1((req, res) => {
					const query = new URL(req.url ?? "/", "http://x").searchParams;
					const { seqNums, tail, end } = plan(query, queries.length);
					queries.push(query);
					res.writeHead(200, { "content-type": "text/event-stream" });
					if (seqNums) res.write(sseBatch(seqNums, tail));
					if (end === "done") res.write("data: [DONE]\n\n");
					res.end();
				});
	cleanup(server.close);
	return { origin: server.origin, queries };
}

function makeStream(
	origin: string,
	transport: SessionTransports,
	maxAttempts = 3,
) {
	const stream = new S2({
		accessToken: "test-token",
		endpoints: { account: origin, basin: origin },
		retry: { maxAttempts, minBaseDelayMillis: 1, maxBaseDelayMillis: 5 },
	})
		.basin("test-basin")
		.stream("test-stream", { forceTransport: transport });
	cleanup(() => withinDeadline(stream.close()));
	return stream;
}

async function collectSeqNums(
	stream: ReturnType<typeof makeStream>,
	mode: "records" | "batches",
	input: ReadInput,
	out: number[] = [],
): Promise<number[]> {
	if (mode === "records") {
		for await (const r of await stream.readSession(input)) out.push(r.seqNum);
	} else {
		for await (const b of await stream.readBatchSession(input)) {
			out.push(...b.records.map((r) => r.seqNum));
		}
	}
	return out;
}

describe("read session premature EOF and stop-option handling", () => {
	it.each(["records", "batches"] as const)(
		"fetch SSE retries EOF without [DONE] (%s) and fails once retries are exhausted",
		async (mode) => {
			const server = await startReadServer("fetch", (query, attempt) => {
				if (attempt === 0) return { seqNums: [0, 1], tail: 4, end: "eof" };
				const start = Number(query.get("seq_num") ?? "0");
				return { seqNums: [start, start + 1], tail: 4, end: "done" };
			});
			const input: ReadInput = {
				start: { from: { seqNum: 0 } },
				stop: { untilTimestamp: new Date(5000) },
			};
			expect(
				await collectSeqNums(
					makeStream(server.origin, "fetch", 3),
					mode,
					input,
				),
			).toEqual([0, 1, 2, 3]);
			expect(server.queries.map((q) => q.get("seq_num"))).toEqual(["0", "2"]);

			server.queries.length = 0;
			const delivered: number[] = [];
			const err = await withinDeadline(
				collectSeqNums(
					makeStream(server.origin, "fetch", 1),
					mode,
					input,
					delivered,
				),
				2_000,
			).catch((e) => e);
			expect(delivered).toEqual([0, 1]);
			expect(err).toBeInstanceOf(S2Error);
			expect(err.code).toBe("STREAM_CLOSED_PREMATURELY");
			expect(isRetryable(err)).toBe(true);
		},
	);

	it.each([
		["s2s", "eof"],
		["s2s", "terminal-200"],
		["fetch", "eof"],
		["fetch", "done"],
	] as const)(
		"live-tailing sessions without stop options retry %s (%s) across readSession and readBatchSession",
		async (transport, end) => {
			for (const mode of ["records", "batches"] as const) {
				const server = await startReadServer(transport, (query, attempt) => {
					if (attempt === 0) return { seqNums: [0, 1], tail: 3, end };
					if (attempt === 1) {
						return {
							seqNums: [Number(query.get("seq_num") ?? "0")],
							tail: 3,
							end,
						};
					}
					return { tail: 3, end };
				});
				const delivered: number[] = [];
				const err = await withinDeadline(
					collectSeqNums(
						makeStream(server.origin, transport, 2),
						mode,
						{ start: { from: { seqNum: 0 } } },
						delivered,
					),
					3_000,
				).catch((e) => e);
				expect(delivered).toEqual([0, 1, 2]);
				expect(err).toBeInstanceOf(S2Error);
				expect(err.code).toBe("STREAM_CLOSED_PREMATURELY");
				expect(isRetryable(err)).toBe(true);
				expect(server.queries.map((q) => q.get("seq_num"))).toEqual([
					"0",
					"2",
					"3",
				]);
			}
		},
	);

	it.each([
		["count", { limits: { count: 2 } }],
		["bytes", { limits: { bytes: 500 } }],
		["untilTimestamp", { untilTimestamp: new Date(5000) }],
		["waitSecs=0", { waitSecs: 0 }],
	] as Array<[string, ReadInput["stop"]]>)(
		"bounded sessions with stop option %s finish cleanly on S2S EOF and Fetch [DONE]",
		async (_label, stop) => {
			for (const transport of ["s2s", "fetch"] as const) {
				const server = await startReadServer(transport, () => ({
					seqNums: [0, 1],
					tail: 2,
					end: transport === "s2s" ? "eof" : "done",
				}));
				const stream = makeStream(server.origin, transport, 3);
				const input: ReadInput = { start: { from: { seqNum: 0 } }, stop };
				expect(await collectSeqNums(stream, "records", input)).toEqual([0, 1]);
				expect(await collectSeqNums(stream, "batches", input)).toEqual([0, 1]);
				expect(server.queries).toHaveLength(2);
			}
		},
	);
});
