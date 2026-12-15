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

const TEST_TIMEOUT_MS = 15_000;
const cleanup = cleanupAfterEach();

function s2sBatchFrame(seqNums: number[], tailSeqNum: number): Buffer {
	return Buffer.from(
		frameMessage({
			terminal: false,
			body: Proto.ReadBatch.toBinary({
				records: seqNums.map((seqNum) => ({
					seqNum: BigInt(seqNum),
					timestamp: BigInt(1000 + seqNum),
					headers: [],
					body: new TextEncoder().encode(`r-${seqNum}`),
				})),
				tail: {
					seqNum: BigInt(tailSeqNum),
					timestamp: BigInt(1000 + tailSeqNum),
				},
			}),
		}),
	);
}

function s2sTerminal200Frame(): Buffer {
	return Buffer.from(
		frameMessage({
			terminal: true,
			statusCode: 200,
			body: new Uint8Array(0),
		}),
	);
}

function sseBatchEvent(seqNums: number[], tailSeqNum: number): string {
	return `event: batch\ndata: ${JSON.stringify({
		records: seqNums.map((seqNum) => ({
			seq_num: seqNum,
			timestamp: 1000 + seqNum,
			headers: [],
			body: `r-${seqNum}`,
		})),
		tail: { seq_num: tailSeqNum, timestamp: 1000 + tailSeqNum },
	})}\n\n`;
}

function makeStream(
	origin: string,
	transport: SessionTransports,
	maxAttempts = 3,
) {
	const stream = new S2({
		accessToken: "test-token",
		endpoints: { account: origin, basin: origin },
		retry: {
			maxAttempts,
			minBaseDelayMillis: 1,
			maxBaseDelayMillis: 5,
		},
	})
		.basin("test-basin")
		.stream("test-stream", { forceTransport: transport });
	cleanup(() => withinDeadline(stream.close()));
	return stream;
}

describe("Fetch SSE read session EOF without [DONE]", () => {
	it.each(["records", "batches"] as const)(
		"retries EOF without [DONE] on %s and resumes from last delivered position",
		async (mode) => {
			const queries: URLSearchParams[] = [];
			const server = await serveHttp1((req, res) => {
				const query = new URL(req.url ?? "/", "http://localhost").searchParams;
				const attempt = queries.length;
				queries.push(query);

				res.writeHead(200, { "content-type": "text/event-stream" });
				if (attempt === 0) {
					// Premature EOF: no data: [DONE] event.
					res.write(sseBatchEvent([0, 1], 4));
					res.end();
					return;
				}
				const start = Number(query.get("seq_num") ?? "0");
				res.write(sseBatchEvent([start, start + 1], 4));
				res.write("data: [DONE]\n\n");
				res.end();
			});
			cleanup(server.close);

			const stream = makeStream(server.origin, "fetch", 3);
			const input: ReadInput = {
				start: { from: { seqNum: 0 } },
				stop: { untilTimestamp: new Date(5000) },
			};

			const seqNums: number[] = [];
			if (mode === "records") {
				const session = await stream.readSession(input);
				for await (const rec of session) {
					seqNums.push(rec.seqNum);
				}
			} else {
				const session = await stream.readBatchSession(input);
				for await (const batch of session) {
					seqNums.push(...batch.records.map((r) => r.seqNum));
				}
			}

			expect(seqNums).toEqual([0, 1, 2, 3]);
			expect(queries).toHaveLength(2);
			expect(queries[1]?.get("seq_num")).toBe("2");
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"surfaces retryable STREAM_CLOSED_PREMATURELY on EOF without [DONE] once retries are exhausted",
		async () => {
			const server = await serveHttp1((_req, res) => {
				res.writeHead(200, { "content-type": "text/event-stream" });
				res.write(sseBatchEvent([0], 5));
				res.end();
			});
			cleanup(server.close);

			const stream = makeStream(server.origin, "fetch", 1);
			const session = await stream.readSession({
				start: { from: { seqNum: 0 } },
				stop: { waitSecs: 10 },
			});

			const delivered: number[] = [];
			const err = await withinDeadline(
				(async () => {
					for await (const rec of session) {
						delivered.push(rec.seqNum);
					}
				})(),
				2_000,
			).catch((e) => e);

			expect(delivered).toEqual([0]);
			expect(err).toBeInstanceOf(S2Error);
			expect(err.code).toBe("STREAM_CLOSED_PREMATURELY");
			expect(isRetryable(err)).toBe(true);
		},
		TEST_TIMEOUT_MS,
	);
});

describe("Live-tailing read sessions without stop options", () => {
	it.each([
		["s2s", "clean-eof", "records"],
		["s2s", "clean-eof", "batches"],
		["s2s", "terminal-200", "records"],
		["s2s", "terminal-200", "batches"],
		["fetch", "eof-no-done", "records"],
		["fetch", "eof-no-done", "batches"],
		["fetch", "done-event", "records"],
		["fetch", "done-event", "batches"],
	] as const)(
		"retries premature end (%s / %s / %s) from last delivered position and fails once retries are exhausted",
		async (transport, eofKind, mode) => {
			const queries: URLSearchParams[] = [];

			let origin: string;
			if (transport === "s2s") {
				const server = await serveHttp2((stream, headers) => {
					const path = String(headers[":path"] ?? "/");
					const query = new URL(path, "http://localhost").searchParams;
					const attempt = queries.length;
					queries.push(query);

					stream.respond({ ":status": 200 });
					if (attempt === 0) {
						stream.write(s2sBatchFrame([0, 1], 3));
					} else if (attempt === 1) {
						const start = Number(query.get("seq_num") ?? "0");
						stream.write(s2sBatchFrame([start], 3));
					}
					if (eofKind === "terminal-200") {
						stream.end(s2sTerminal200Frame());
					} else {
						stream.end();
					}
				});
				cleanup(server.close);
				origin = server.origin;
			} else {
				const server = await serveHttp1((req, res) => {
					const query = new URL(req.url ?? "/", "http://localhost")
						.searchParams;
					const attempt = queries.length;
					queries.push(query);

					res.writeHead(200, { "content-type": "text/event-stream" });
					if (attempt === 0) {
						res.write(sseBatchEvent([0, 1], 3));
					} else if (attempt === 1) {
						const start = Number(query.get("seq_num") ?? "0");
						res.write(sseBatchEvent([start], 3));
					}
					if (eofKind === "done-event") {
						res.write("data: [DONE]\n\n");
					}
					res.end();
				});
				cleanup(server.close);
				origin = server.origin;
			}

			// Attempt 0 yields [0, 1] then closes (resets budget), attempt 1 yields [2] then closes
			// (resets budget), attempt 2 yields nothing and closes -> fails because maxAttempts=2
			// allows 1 retry without progress (attempt 2 -> attempt 3).
			const stream = makeStream(origin, transport, 2);
			const delivered: number[] = [];

			const run = async () => {
				if (mode === "records") {
					const session = await stream.readSession({
						start: { from: { seqNum: 0 } },
					});
					for await (const rec of session) {
						delivered.push(rec.seqNum);
					}
				} else {
					const session = await stream.readBatchSession({
						start: { from: { seqNum: 0 } },
					});
					for await (const batch of session) {
						delivered.push(...batch.records.map((r) => r.seqNum));
					}
				}
			};

			const err = await withinDeadline(run(), 3_000).catch((e) => e);
			expect(delivered).toEqual([0, 1, 2]);
			expect(err).toBeInstanceOf(S2Error);
			expect(err.code).toBe("STREAM_CLOSED_PREMATURELY");
			expect(isRetryable(err)).toBe(true);
			// Attempt 0 -> [0,1] (resets retry budget), attempt 1 resumes at seq_num=2 -> [2]
			// (resets budget), attempt 2 resumes at seq_num=3 -> empty EOF -> exhausts maxAttempts=2.
			expect(queries).toHaveLength(3);
			expect(queries[1]?.get("seq_num")).toBe("2");
			expect(queries[2]?.get("seq_num")).toBe("3");
		},
		TEST_TIMEOUT_MS,
	);
});

describe("Bounded read sessions with stop options finish cleanly", () => {
	const stopCases: Array<[string, ReadInput["stop"]]> = [
		["count", { limits: { count: 2 } }],
		["bytes", { limits: { bytes: 500 } }],
		["untilTimestamp", { untilTimestamp: new Date(5000) }],
		["waitSecs=0", { waitSecs: 0 }],
	];

	it.each(stopCases)(
		"finishes cleanly on S2S EOF and Fetch [DONE] when stop option %s is set",
		async (_label, stop) => {
			for (const transport of ["s2s", "fetch"] as const) {
				let requests = 0;
				let origin: string;
				if (transport === "s2s") {
					const server = await serveHttp2((stream) => {
						requests++;
						stream.respond({ ":status": 200 });
						stream.write(s2sBatchFrame([0, 1], 2));
						stream.end();
					});
					cleanup(server.close);
					origin = server.origin;
				} else {
					const server = await serveHttp1((_req, res) => {
						requests++;
						res.writeHead(200, { "content-type": "text/event-stream" });
						res.write(sseBatchEvent([0, 1], 2));
						res.write("data: [DONE]\n\n");
						res.end();
					});
					cleanup(server.close);
					origin = server.origin;
				}

				const stream = makeStream(origin, transport, 3);
				const recSession = await stream.readSession({
					start: { from: { seqNum: 0 } },
					stop,
				});
				const recs: number[] = [];
				for await (const rec of recSession) {
					recs.push(rec.seqNum);
				}
				expect(recs).toEqual([0, 1]);

				const batchSession = await stream.readBatchSession({
					start: { from: { seqNum: 0 } },
					stop,
				});
				const batchRecs: number[] = [];
				for await (const batch of batchSession) {
					batchRecs.push(...batch.records.map((r) => r.seqNum));
				}
				expect(batchRecs).toEqual([0, 1]);
				expect(requests).toBe(2);
			}
		},
		TEST_TIMEOUT_MS,
	);
});
