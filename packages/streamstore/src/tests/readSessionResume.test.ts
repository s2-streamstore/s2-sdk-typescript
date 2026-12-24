import { create, toBinary } from "@bufbuild/protobuf";
import { describe, expect, it } from "vitest";
import * as Proto from "../generated/proto/s2.js";
import { S2 } from "../index.js";
import { frameMessage } from "../lib/stream/transport/s2s/framing.js";
import type { SessionTransports } from "../lib/stream/types.js";
import {
	cleanupAfterEach,
	type LocalServer,
	serveHttp1,
	serveHttp2,
	sleep,
	withinDeadline,
} from "./helpers.js";

const TEST_TIMEOUT_MS = 15_000;
const TRANSPORTS: SessionTransports[] = ["fetch", "s2s"];
const cleanup = cleanupAfterEach();

type BatchSpec = {
	records: number[];
	tail?: number;
};

type AttemptPlan = {
	batches: BatchSpec[];
	outcome: "clean" | "retryable-error";
};

function s2sBatchFrame(batch: BatchSpec): Buffer {
	return Buffer.from(
		frameMessage({
			terminal: false,
			body: toBinary(
				Proto.ReadBatchSchema,
				create(Proto.ReadBatchSchema, {
					records: batch.records.map((seqNum) => ({
						seqNum: BigInt(seqNum),
						timestamp: BigInt(1000 + seqNum),
						headers: [],
						body: new TextEncoder().encode(`r-${seqNum}`),
					})),
					...(batch.tail !== undefined
						? {
								tail: {
									seqNum: BigInt(batch.tail),
									timestamp: BigInt(1000 + batch.tail),
								},
							}
						: {}),
				}),
			),
		}),
	);
}

function s2sTerminalFrame(statusCode: number, body: string): Buffer {
	return Buffer.from(
		frameMessage({
			terminal: true,
			statusCode,
			body: new TextEncoder().encode(body),
		}),
	);
}

function sseBatchEvent(batch: BatchSpec): string {
	const payload: {
		records: Array<{
			seq_num: number;
			timestamp: number;
			headers: [];
			body: string;
		}>;
		tail?: { seq_num: number; timestamp: number };
	} = {
		records: batch.records.map((seqNum) => ({
			seq_num: seqNum,
			timestamp: 1000 + seqNum,
			headers: [],
			body: `r-${seqNum}`,
		})),
	};
	if (batch.tail !== undefined) {
		payload.tail = {
			seq_num: batch.tail,
			timestamp: 1000 + batch.tail,
		};
	}
	return `event: batch\ndata: ${JSON.stringify(payload)}\n\n`;
}

async function startReadServer(
	transport: SessionTransports,
	planForRequest: (query: URLSearchParams, attemptIndex: number) => AttemptPlan,
): Promise<LocalServer & { queries: URLSearchParams[] }> {
	const queries: URLSearchParams[] = [];

	if (transport === "s2s") {
		const server = await serveHttp2((stream, headers) => {
			const path = String(headers[":path"] ?? "/");
			const query = new URL(path, "http://localhost").searchParams;
			const attemptIndex = queries.length;
			queries.push(query);

			const plan = planForRequest(query, attemptIndex);
			stream.respond({ ":status": 200 });
			for (const batch of plan.batches) {
				stream.write(s2sBatchFrame(batch));
			}
			if (plan.outcome === "retryable-error") {
				stream.end(
					s2sTerminalFrame(
						503,
						JSON.stringify({ code: "unavailable", message: "transient" }),
					),
				);
			} else {
				stream.end();
			}
		});
		cleanup(server.close);
		return { ...server, queries };
	}

	const server = await serveHttp1((req, res) => {
		const query = new URL(req.url ?? "/", "http://localhost").searchParams;
		const attemptIndex = queries.length;
		queries.push(query);

		const plan = planForRequest(query, attemptIndex);
		res.writeHead(200, { "content-type": "text/event-stream" });
		for (const batch of plan.batches) {
			res.write(sseBatchEvent(batch));
		}
		if (plan.outcome === "retryable-error") {
			res.write(
				'event: error\ndata: {"status":503,"code":"unavailable","message":"transient"}\n\n',
			);
			res.end();
		} else {
			res.end();
		}
	});
	cleanup(server.close);
	return { ...server, queries };
}

function makeStream(origin: string, transport: SessionTransports) {
	const stream = new S2({
		accessToken: "test-token",
		endpoints: { account: origin, basin: origin },
		retry: {
			maxAttempts: 3,
			minBaseDelayMillis: 1,
			maxBaseDelayMillis: 5,
		},
	})
		.basin("test-basin")
		.stream("test-stream", { forceTransport: transport });
	cleanup(() => withinDeadline(stream.close()));
	return stream;
}

describe.each(TRANSPORTS)(
	"ReadSession delivery-tracked resume position (%s)",
	(transport) => {
		it(
			"advances nextReadPosition per delivered record and reconnects after buffered records drain without skips or duplicates",
			async () => {
				const server = await startReadServer(transport, (query, attempt) => {
					if (attempt === 0) {
						return {
							batches: [{ records: [0, 1, 2], tail: 6 }],
							outcome: "retryable-error",
						};
					}
					const start = Number(query.get("seq_num") ?? "0");
					const remaining: number[] = [];
					for (let seq = start; seq < 6; seq++) {
						remaining.push(seq);
					}
					return {
						batches: [{ records: remaining, tail: 6 }],
						outcome: "clean",
					};
				});
				const stream = makeStream(server.origin, transport);

				const session = await stream.readSession({
					start: { from: { seqNum: 0 } },
					stop: { limits: { count: 6 } },
				});
				const reader = session.getReader();

				// Acquiring a reader does not start the request.
				await sleep(30);
				expect(session.nextReadPosition()).toBeUndefined();
				expect(session.lastObservedTail()).toBeUndefined();
				expect(server.queries).toHaveLength(0);

				// Deliver record 0; records 1 and 2 remain buffered.
				const r0 = await withinDeadline(reader.read());
				expect(r0.done).toBe(false);
				expect(r0.value?.seqNum).toBe(0);
				expect(session.nextReadPosition()?.seqNum).toBe(1);
				expect(session.lastObservedTail()?.seqNum).toBe(6);

				// Still no reconnect while buffered records remain undelivered.
				await sleep(30);
				expect(server.queries).toHaveLength(1);
				expect(session.nextReadPosition()?.seqNum).toBe(1);

				// Deliver buffered records 1 and 2.
				const r1 = await withinDeadline(reader.read());
				expect(r1.value?.seqNum).toBe(1);
				expect(session.nextReadPosition()?.seqNum).toBe(2);

				const r2 = await withinDeadline(reader.read());
				expect(r2.value?.seqNum).toBe(2);
				expect(session.nextReadPosition()?.seqNum).toBe(3);

				// Next pull observes the transport error and reconnects from seq_num 3.
				const delivered = [
					r0.value!.seqNum,
					r1.value!.seqNum,
					r2.value!.seqNum,
				];
				for (const expectedSeq of [3, 4, 5]) {
					const next = await withinDeadline(reader.read());
					expect(next.done).toBe(false);
					expect(next.value?.seqNum).toBe(expectedSeq);
					expect(session.nextReadPosition()?.seqNum).toBe(expectedSeq + 1);
					delivered.push(next.value!.seqNum);
				}

				const end = await withinDeadline(reader.read());
				expect(end.done).toBe(true);
				reader.releaseLock();

				expect(delivered).toEqual([0, 1, 2, 3, 4, 5]);
				expect(server.queries).toHaveLength(2);
				expect(server.queries[1]?.get("seq_num")).toBe("3");
				expect(server.queries[1]?.get("count")).toBe("3");
			},
			TEST_TIMEOUT_MS,
		);

		it(
			"does not skip undelivered buffered records when resuming a new session from nextReadPosition after abort",
			async () => {
				const server = await startReadServer(transport, (query) => {
					const start = Number(query.get("seq_num") ?? "0");
					if (start === 0) {
						return {
							batches: [
								{ records: [0, 1, 2], tail: 5 },
								{ records: [3, 4], tail: 6 },
							],
							outcome: "clean",
						};
					}
					const remaining: number[] = [];
					for (let seq = start; seq < 5; seq++) {
						remaining.push(seq);
					}
					return {
						batches: [{ records: remaining, tail: 6 }],
						outcome: "clean",
					};
				});
				const stream = makeStream(server.origin, transport);

				const abort = new AbortController();
				const session1 = await stream.readSession(
					{
						start: { from: { seqNum: 0 } },
						stop: { limits: { count: 5 } },
					},
					{ signal: abort.signal },
				);
				const reader1 = session1.getReader();

				const first = await withinDeadline(reader1.read());
				expect(first.value?.seqNum).toBe(0);
				expect(session1.nextReadPosition()?.seqNum).toBe(1);
				// Tail reflects only the batch currently being delivered, not the queued second batch.
				expect(session1.lastObservedTail()?.seqNum).toBe(5);

				// Abort while records 1..4 are buffered and undelivered.
				abort.abort();
				await expect(withinDeadline(reader1.read())).rejects.toMatchObject({
					name: "AbortedError",
				});
				reader1.releaseLock();
				expect(session1.nextReadPosition()?.seqNum).toBe(1);

				// Resume from the reported nextReadPosition.
				const resumeFrom = session1.nextReadPosition()!.seqNum;
				const session2 = await stream.readSession({
					start: { from: { seqNum: resumeFrom } },
					stop: { limits: { count: 5 - 1 } },
				});
				const delivered: number[] = [first.value!.seqNum];
				for await (const rec of session2) {
					delivered.push(rec.seqNum);
				}

				expect(delivered).toEqual([0, 1, 2, 3, 4]);
				expect(server.queries).toHaveLength(2);
				expect(server.queries[1]?.get("seq_num")).toBe("1");
			},
			TEST_TIMEOUT_MS,
		);

		it(
			"delivers multiple queued batches before reconnecting and reports each batch tail only when delivered",
			async () => {
				const server = await startReadServer(transport, (query, attempt) => {
					if (attempt === 0) {
						return {
							batches: [
								{ records: [0, 1], tail: 4 },
								{ records: [2, 3], tail: 6 },
							],
							outcome: "retryable-error",
						};
					}
					const start = Number(query.get("seq_num") ?? "0");
					const remaining: number[] = [];
					for (let seq = start; seq < 6; seq++) {
						remaining.push(seq);
					}
					return {
						batches: [{ records: remaining, tail: 6 }],
						outcome: "clean",
					};
				});
				const stream = makeStream(server.origin, transport);

				const session = await stream.readSession({
					start: { from: { seqNum: 0 } },
					stop: { limits: { count: 6 } },
				});
				const reader = session.getReader();

				// Nothing is reported before the first read.
				await sleep(30);
				expect(session.nextReadPosition()).toBeUndefined();
				expect(session.lastObservedTail()).toBeUndefined();

				const observed: Array<{
					seqNum: number;
					next: number | undefined;
					tail: number | undefined;
				}> = [];
				while (true) {
					const step = await withinDeadline(reader.read());
					if (step.done) break;
					observed.push({
						seqNum: step.value.seqNum,
						next: session.nextReadPosition()?.seqNum,
						tail: session.lastObservedTail()?.seqNum,
					});
				}
				reader.releaseLock();

				expect(observed).toEqual([
					{ seqNum: 0, next: 1, tail: 4 },
					{ seqNum: 1, next: 2, tail: 4 },
					{ seqNum: 2, next: 3, tail: 6 },
					{ seqNum: 3, next: 4, tail: 6 },
					{ seqNum: 4, next: 5, tail: 6 },
					{ seqNum: 5, next: 6, tail: 6 },
				]);
				expect(server.queries).toHaveLength(2);
				expect(server.queries[1]?.get("seq_num")).toBe("4");
			},
			TEST_TIMEOUT_MS,
		);
	},
);
