import type { Writable } from "node:stream";
import { create, toBinary } from "@bufbuild/protobuf";
import { expect, it } from "vitest";
import vectors from "../../../../s2-specs/sdk/vectors/read_state.json" with {
	type: "json",
};
import * as Proto from "../generated/proto/s2.js";
import {
	type ReadInput,
	type ReadRecord,
	type ReadSession,
	S2,
} from "../index.js";
import { frameMessage } from "../lib/stream/transport/s2s/framing.js";
import {
	cleanupAfterEach,
	serveHttp1,
	serveHttp2,
	waitFor,
	withinDeadline,
} from "./helpers.js";

const cleanup = cleanupAfterEach();

type Position = { seq_num: string; timestamp: string };
type State = {
	iteration?: string | { record?: string; error?: string };
	next_seq_num: string | null;
	last_observed_tail: Position | null;
	is_caught_up: boolean;
	is_open?: boolean;
};
type Step = {
	op: string;
	records?: (Position & { body_len?: number })[];
	tail?: Position | null;
	reconnect_advised?: boolean;
	status?: number;
	code?: string;
	message?: string;
	until_caught_up?: boolean;
	expect_request?: Record<string, string | boolean | null | undefined>;
	expect?: State | { if_representable: State; otherwise: State };
};
type Case = {
	name: string;
	start: {
		seq_num?: string;
		timestamp?: string;
		tail_offset?: string;
		clamp?: boolean;
	};
	stop?: { bytes?: string; count?: string; until?: string; wait?: string };
	steps: Step[];
};

function representable(c: Case) {
	const safe = (n: string) => Number.isSafeInteger(Number(n));
	return c.steps.every(
		({ records, tail }) =>
			(!tail || (safe(tail.seq_num) && safe(tail.timestamp))) &&
			(!records ||
				records.every(
					(r) =>
						safe(r.timestamp) && Number.isSafeInteger(Number(r.seq_num) + 1),
				)),
	);
}

function readInput({ start, stop }: Case): ReadInput {
	const number = (value?: string) =>
		value === undefined ? undefined : Number(value);
	const from =
		start.seq_num !== undefined
			? { seqNum: Number(start.seq_num) }
			: start.timestamp !== undefined
				? { timestamp: Number(start.timestamp) }
				: start.tail_offset !== undefined
					? { tailOffset: Number(start.tail_offset) }
					: undefined;
	return {
		start: { from, clamp: start.clamp },
		stop: {
			limits: { count: number(stop?.count), bytes: number(stop?.bytes) },
			waitSecs: number(stop?.wait),
			untilTimestamp: number(stop?.until),
		},
	};
}

function send(out: Writable, step: Step, s2s: boolean) {
	const { op, tail, records = [], status, code, message } = step;
	if (op === "disconnect") {
		// An incomplete frame or a missing [DONE] ends the attempt prematurely.
		out.end(s2s ? Buffer.of(0) : "");
	} else if (op === "receive_clean_end") {
		out.end(s2s ? "" : "data: [DONE]\n\n");
	} else if (op === "receive_error") {
		const body = tail
			? {
					tail: {
						seq_num: Number(tail.seq_num),
						timestamp: Number(tail.timestamp),
					},
				}
			: { code, message };
		out.end(
			s2s
				? frameMessage({
						terminal: true,
						statusCode: status,
						body: Buffer.from(JSON.stringify(body)),
					})
				: `event: error\ndata: ${JSON.stringify({ status, ...body })}\n\n`,
		);
	} else if (s2s) {
		const position = (p: Position) => ({
			seqNum: BigInt(p.seq_num),
			timestamp: BigInt(p.timestamp),
		});
		const body = toBinary(
			Proto.ReadBatchSchema,
			create(Proto.ReadBatchSchema, {
				records: records.map((r) => ({
					...position(r),
					headers: [],
					body: Buffer.alloc(r.body_len ?? 0),
				})),
				tail: tail ? position(tail) : undefined,
			}),
		);
		const frame = frameMessage({ terminal: false, body });
		if (step.reconnect_advised) frame[3] = 0x10;
		out.write(frame);
	} else {
		const event = op === "receive_batch" ? "batch" : "ping";
		const data = {
			records: records.map(({ seq_num, timestamp, body_len }) => ({
				seq_num,
				timestamp,
				headers: [],
				body: "x".repeat(body_len ?? 0),
			})),
			tail: tail ?? undefined,
		};
		out.write(
			`event: ${event}\ndata: ${JSON.stringify(data).replace(/"(\d+)"/g, "$1")}\n\n`,
		);
	}
}

function checkState(session: ReadSession, want: State) {
	expect(session.nextSeqNum()?.toString() ?? null).toBe(want.next_seq_num);
	const tail = session.lastObservedTail();
	expect(
		tail
			? { seq_num: String(tail.seqNum), timestamp: String(tail.timestamp) }
			: null,
	).toEqual(want.last_observed_tail);
	expect(session.isCaughtUp()).toBe(want.is_caught_up);
	if (want.is_open !== undefined) expect(session.isOpen()).toBe(want.is_open);
}

async function run(c: Case, transport: "fetch" | "s2s") {
	const s2s = transport === "s2s";
	const requests: { query: URLSearchParams; respond: () => void }[] = [];
	const queued: Step[] = [];
	let output: Writable | undefined;
	function connect(path: string, out: Writable, headers: () => void) {
		const query = new URL(path, "http://localhost").searchParams;
		const respond = () => {
			headers();
			output = out;
			for (const step of queued.splice(0)) send(out, step, s2s);
		};
		requests.push({ query, respond });
		if (requests.length === 1) respond();
	}
	const server = s2s
		? await serveHttp2((stream, headers) => {
				connect(String(headers[":path"]), stream, () =>
					stream.respond({ ":status": 200 }),
				);
			})
		: await serveHttp1((req, res) => {
				connect(req.url!, res, () =>
					res.writeHead(200, { "content-type": "text/event-stream" }),
				);
			});
	cleanup(server.close);
	const sdk = new S2({
		accessToken: "test",
		endpoints: { account: server.origin, basin: server.origin },
		retry: { minBaseDelayMillis: 0, maxBaseDelayMillis: 0 },
	});
	cleanup(async () => sdk.close());
	const abort = new AbortController();
	const session = await sdk
		.basin("test-basin")
		.stream("events", { forceTransport: transport })
		.readSession(readInput(c), { signal: abort.signal });
	let reader: ReadableStreamDefaultReader<ReadRecord<"string">> | undefined;
	let until: AsyncIterator<ReadRecord<"string">> | undefined;
	async function pull(caughtUp: boolean) {
		try {
			if (caughtUp) {
				reader?.releaseLock();
				reader = undefined;
				until ??= session.untilCaughtUp()[Symbol.asyncIterator]();
			} else {
				await until?.return?.();
				until = undefined;
				reader ??= session.getReader();
			}
			const result = until ? await until.next() : await reader!.read();
			if (result.done) {
				until = undefined;
				return "clean";
			}
			return { record: String(result.value.seqNum) };
		} catch (error) {
			until = undefined;
			if (!(error instanceof Error)) throw error;
			return { error: error.name };
		}
	}
	let pending: ReturnType<typeof pull> | undefined;
	let attempts = 0;
	for (const step of c.steps) {
		if (
			[
				"receive_batch",
				"receive_heartbeat",
				"receive_error",
				"receive_clean_end",
				"disconnect",
			].includes(step.op)
		) {
			attempts ||= 1;
			if (output) send(output, step, s2s);
			else queued.push(step);
			continue;
		}
		if (step.op === "next_request") {
			output = undefined;
			pending ??= pull(!!step.until_caught_up);
			const index = attempts++;
			await waitFor(() => requests.length > index, 2000);
			for (const [key, value] of Object.entries(step.expect_request ?? {})) {
				expect(requests[index]!.query.get(key), key).toBe(
					value === null ? null : String(value),
				);
			}
			requests[index]!.respond();
			continue;
		}
		const expected = step.expect!;
		const want =
			"otherwise" in expected
				? representable(c)
					? expected.if_representable
					: expected.otherwise
				: expected;
		switch (step.op) {
			case "check":
				break;
			case "pull":
			case "pull_until_caught_up": {
				const result = await withinDeadline(
					pending ?? pull(step.op === "pull_until_caught_up"),
				);
				pending = undefined;
				// Canceled Web Streams end iteration normally.
				const iteration = want.iteration;
				expect(result).toEqual(
					typeof iteration === "object" &&
						iteration.error === "SessionClosedError"
						? "clean"
						: iteration,
				);
				break;
			}
			case "abort":
				abort.abort();
				break;
			case "close": {
				reader?.releaseLock();
				reader = undefined;
				await session.cancel();
				break;
			}
			default:
				throw new Error(step.op);
		}
		checkState(session, want);
	}
	expect(requests).toHaveLength(attempts);
	await until?.return?.();
	// However the case ended, closing never reports the failure (R9).
	await reader?.cancel();
	reader?.releaseLock();
	await session.cancel();
}

// spec: r1 D4, R6-R10, T6
const cases: Case[] = vectors.cases;
for (const c of cases) {
	it(`s2s: ${c.name}`, () => run(c, "s2s"));
	it.skipIf(c.steps.some((s) => s.reconnect_advised))(`fetch: ${c.name}`, () =>
		run(c, "fetch"),
	);
}
