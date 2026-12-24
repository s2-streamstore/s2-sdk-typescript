import type { ServerResponse } from "node:http";
import type { ServerHttp2Stream } from "node:http2";
import { setImmediate } from "node:timers/promises";
import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { assert, expect, it } from "vitest";
import vectors from "../../../../s2-specs/sdk/vectors/append_state.json" with {
	type: "json",
};
import * as Proto from "../generated/proto/s2.js";
import {
	AppendRecord,
	type AppendSession,
	BatchSubmitTicket,
	type Producer,
	RecordSubmitTicket,
	S2,
	S2Error,
} from "../index.js";
import { supportsHttp2 } from "../lib/stream/runtime.js";
import {
	frameMessage,
	S2SFrameParser,
} from "../lib/stream/transport/s2s/framing.js";
import { startFaultProxy } from "./faultProxy.js";
import {
	cleanupAfterEach,
	serveHttp1,
	serveHttp2,
	waitFor,
	withinDeadline,
} from "./helpers.js";

const cleanup = cleanupAfterEach();

type Position = { seq_num: string; timestamp: string };
type Ack = { start: Position; end: Position; tail: Position };
type Failure = {
	type: string;
	status?: number;
	code?: string;
	assignable_seq_num?: string;
	has_no_side_effects?: boolean;
	is_retryable?: boolean;
	root_cause?: string;
	failure?: Failure | null;
	final_attempt_error?: Failure;
};
type State = {
	status: string;
	unacked_bytes: number;
	acked_records?: number;
	unacked_records?: number;
	acked_batches?: number;
	unacked_batches?: number;
	last_ack?: Ack | null;
	failure?: Failure | null;
};
type Outcome =
	| "accepted"
	| "ok"
	| { ack: Ack }
	| { record_ack: { seq_num: string } }
	| { error: Failure };
type RecordInput = { body_len: number; timestamp?: string };
type Rejection = {
	status: number;
	code?: string;
	message?: string;
	assignable_seq_num?: string;
};
type Step =
	| { op: "check"; expect: State }
	| {
			op: "submit";
			id: string;
			records?: RecordInput[];
			body_len?: number;
			timestamp?: string;
			match_seq_num?: string;
			fencing_token?: string;
			expect: Outcome | "pending";
	  }
	| { op: "cancel_submit"; id: string }
	| {
			op: "flush" | "close";
			id: string;
			pending?: boolean;
			expect: Outcome;
			state?: State;
	  }
	| { op: "await"; id: string; expect: Outcome; state?: State }
	| {
			op: "expect_request";
			attempt: number;
			new_connection?: boolean;
			response?: Rejection;
	  }
	| {
			op: "expect_send";
			record_count: number;
			match_seq_num?: string;
			fencing_token?: string;
	  }
	| ({ op: "send_ack"; reconnect_advised?: boolean } & Ack)
	| ({ op: "send_error" } & Rejection)
	| {
			op:
				| "expect_attempt_closed"
				| "send_clean_end"
				| "send_truncated_end"
				| "send_malformed_frame"
				| "disconnect"
				| "abort"
				| "client_close";
	  };

type Case = {
	name: string;
	mode: "session" | "producer";
	transport?: "s2s";
	max_attempts?: number;
	max_unacked_bytes?: number;
	match_seq_num?: string;
	max_batch_bytes?: number;
	max_batch_records?: number;
	append_retry_policy?: "all" | "no_side_effects";
	connect_error?: boolean;
	steps: Step[] | { if_representable: Step[]; otherwise: Step[] };
};
const cases = vectors.cases as Case[];

function positions<T>(ack: Ack, parse: (s: string) => T) {
	const position = (p: Position) => ({
		seqNum: parse(p.seq_num),
		timestamp: parse(p.timestamp),
	});
	return {
		start: position(ack.start),
		end: position(ack.end),
		tail: position(ack.tail),
	};
}

function checkError(error: unknown, want: Failure | null) {
	if (want === null) {
		expect(error).toBeUndefined();
		return;
	}
	assert.instanceOf(error, S2Error);
	expect(error.name).toBe(want.type);
	if (want.has_no_side_effects !== undefined)
		expect(error.hasNoSideEffects()).toBe(want.has_no_side_effects);
	if (want.is_retryable !== undefined)
		expect(error.isRetryable()).toBe(want.is_retryable);
	if (want.root_cause) expect(error.rootCause().name).toBe(want.root_cause);
	if (want.status !== undefined)
		expect(error).toHaveProperty("status", want.status);
	if (want.code !== undefined) expect(error).toHaveProperty("code", want.code);
	if (want.assignable_seq_num !== undefined)
		expect(error).toHaveProperty(
			"assignableSeqNum",
			Number(want.assignable_seq_num),
		);
	if (want.failure !== undefined)
		checkError("failure" in error ? error.failure : undefined, want.failure);
	if (want.final_attempt_error)
		checkError(
			"finalAttemptError" in error ? error.finalAttemptError : undefined,
			want.final_attempt_error,
		);
}

function checkState(target: AppendSession | Producer, want: State) {
	const state = target.state();
	expect(state.status).toBe(want.status);
	expect(state.unackedBytes).toBe(want.unacked_bytes);
	if ("ackedBatches" in state) {
		expect(state.ackedBatches).toBe(want.acked_batches);
		expect(state.unackedBatches).toBe(want.unacked_batches);
	} else {
		expect(state.ackedRecords).toBe(want.acked_records);
		expect(state.unackedRecords).toBe(want.unacked_records);
	}
	if (want.last_ack !== undefined)
		expect(state.lastAck).toEqual(
			want.last_ack ? positions(want.last_ack, Number) : undefined,
		);
	if (want.failure !== undefined) checkError(state.failure, want.failure);
}

type Sent = {
	record_count: number;
	match_seq_num?: string;
	fencing_token?: string;
};
type Request = {
	attempt: string;
	stream?: ServerHttp2Stream;
	connection?: object;
	response?: ServerResponse;
	sent: Sent[];
	checked: number;
};

async function startServer(s2s: boolean, requests: Request[]) {
	if (s2s)
		return serveHttp2((stream, headers) => {
			const sent: Sent[] = [];
			requests.push({
				attempt: String(headers["s2-attempt"]),
				connection: stream.session,
				stream,
				sent,
				checked: 0,
			});
			const parser = new S2SFrameParser();
			stream.on("data", (chunk: Buffer) => {
				parser.push(chunk);
				for (
					let frame = parser.parseFrame();
					frame;
					frame = parser.parseFrame()
				) {
					const batch = fromBinary(Proto.AppendInputSchema, frame.body);
					sent.push({
						record_count: batch.records.length,
						match_seq_num: batch.matchSeqNum?.toString(),
						fencing_token: batch.fencingToken,
					});
				}
			});
		});
	return serveHttp1((req, response) => {
		const sent: Sent[] = [];
		requests.push({
			attempt: String(req.headers["s2-attempt"]),
			response,
			sent,
			checked: 0,
		});
		const chunks: Buffer[] = [];
		req.on("data", (chunk: Buffer) => chunks.push(chunk));
		req.on("end", () => {
			const batch = JSON.parse(Buffer.concat(chunks).toString());
			sent.push({
				record_count: batch.records.length,
				match_seq_num: batch.match_seq_num?.toString(),
				fencing_token: batch.fencing_token,
			});
		});
	});
}

function rejectRequest(req: Request, error: Rejection, beforeHeaders = false) {
	const { status, assignable_seq_num, code, message } = error;
	const body = JSON.stringify(
		assignable_seq_num !== undefined
			? { seq_num_mismatch: Number(assignable_seq_num) }
			: { code, message },
	);
	if (req.stream) {
		if (beforeHeaders) {
			req.stream.respond({
				":status": status,
				"content-type": "application/json",
			});
			req.stream.end(body);
		} else
			req.stream.end(
				frameMessage({
					terminal: true,
					statusCode: status,
					body: Buffer.from(body),
				}),
			);
	} else {
		req.response!.writeHead(status, { "content-type": "application/json" });
		req.response!.end(body);
	}
}

function sendAck(req: Request, step: Extract<Step, { op: "send_ack" }>) {
	if (req.stream) {
		const body = toBinary(
			Proto.AppendAckSchema,
			create(Proto.AppendAckSchema, positions(step, BigInt)),
		);
		const frame = frameMessage({ terminal: false, body });
		if (step.reconnect_advised) frame[3] = 0x10;
		req.stream.write(frame);
	} else {
		const { start, end, tail } = step;
		req.response!.writeHead(200, { "content-type": "application/json" });
		req.response!.end(
			JSON.stringify({ start, end, tail }).replace(/"(\d+)"/g, "$1"),
		);
	}
}

function record({ body_len, timestamp }: RecordInput) {
	return AppendRecord.string({
		body: "x".repeat(body_len),
		timestamp: timestamp === undefined ? undefined : Number(timestamp),
	});
}

function submit(
	target: AppendSession | Producer,
	step: Extract<Step, { op: "submit" }>,
	signal: AbortSignal,
) {
	if (!("acks" in target)) {
		assert.isDefined(step.body_len);
		return target.submit(
			record({ body_len: step.body_len, timestamp: step.timestamp }),
			{ signal },
		);
	}
	assert.isDefined(step.records);
	const records = step.records.map(record);
	// Pass even an empty batch to submit so it performs validation.
	return target.submit(
		{
			records,
			meteredBytes: records.reduce((total, r) => total + r.meteredBytes, 0),
			matchSeqNum:
				step.match_seq_num === undefined
					? undefined
					: Number(step.match_seq_num),
			fencingToken: step.fencing_token,
		},
		{ signal },
	);
}

function stepsFor({ steps }: Case) {
	if (Array.isArray(steps)) return steps;
	const safe = steps.if_representable.every(
		(step) =>
			step.op !== "send_ack" || Number.isSafeInteger(Number(step.end.seq_num)),
	);
	return safe ? steps.if_representable : steps.otherwise;
}

async function run(c: Case, s2s: boolean) {
	const steps = stepsFor(c);
	const requests: Request[] = [];
	const server = await startServer(s2s, requests);
	if (c.connect_error) await server.close();
	else cleanup(server.close);
	const { hostname, port } = new URL(server.origin);
	const proxy = steps.some((s) => s.op === "disconnect")
		? await startFaultProxy({ host: hostname, port: Number(port) })
		: undefined;
	if (proxy) cleanup(proxy.close);
	const origin = proxy?.origin ?? server.origin;
	const sdk = new S2({
		accessToken: "test",
		endpoints: { account: origin, basin: origin },
		compression: "none",
		retry: {
			maxAttempts: c.max_attempts ?? 3,
			minBaseDelayMillis: 0,
			maxBaseDelayMillis: 0,
			appendRetryPolicy:
				c.append_retry_policy === "no_side_effects" ? "noSideEffects" : "all",
		},
	});
	cleanup(async () => sdk.close());
	const stream = sdk
		.basin("test-basin")
		.stream("events", { forceTransport: s2s ? "s2s" : "fetch" });
	const abort = new AbortController();
	const options = { maxUnackedBytes: c.max_unacked_bytes };
	const signal = { signal: abort.signal };
	const target =
		c.mode === "producer"
			? await stream.producer(
					{
						...options,
						matchSeqNum:
							c.match_seq_num === undefined
								? undefined
								: Number(c.match_seq_num),
						maxBatchBytes: c.max_batch_bytes,
						maxBatchRecords: c.max_batch_records,
						lingerMillis: 60_000,
					},
					signal,
				)
			: await stream.appendSession(options, signal);

	const pending = new Map<string, Promise<unknown>>();
	const signals = new Map<string, AbortController>();
	function save(id: string, operation: Promise<unknown>) {
		pending.set(
			id,
			operation.catch((e: unknown) => e),
		);
	}
	async function check(id: string, want: Outcome | "pending") {
		const operation = pending.get(id);
		assert(operation, id);
		if (want === "pending") {
			const marker = Symbol();
			expect(await Promise.race([operation, setImmediate(marker)])).toBe(
				marker,
			);
			return;
		}
		const result = await withinDeadline(operation);
		pending.delete(id);
		if (want === "accepted") {
			assert(
				result instanceof BatchSubmitTicket ||
					result instanceof RecordSubmitTicket,
				id,
			);
			save(id, result.ack());
		} else if (want === "ok") expect(result).toBeUndefined();
		else if ("error" in want) checkError(result, want.error);
		else if ("ack" in want) expect(result).toEqual(positions(want.ack, Number));
		else
			expect(result).toMatchObject({ seqNum: Number(want.record_ack.seq_num) });
	}

	let opened = 0;
	let current!: Request;
	async function next(attempt: number, newConnection?: boolean) {
		await waitFor(() => requests.length > opened, 2_000);
		const req = requests[opened++]!;
		expect(req.attempt).toBe(String(attempt));
		if (s2s && newConnection) {
			assert(req.connection);
			expect(
				requests
					.slice(0, opened - 1)
					.some((previous) => previous.connection === req.connection),
			).toBe(false);
		}
		return req;
	}

	for (const step of steps) {
		switch (step.op) {
			case "check":
				checkState(target, step.expect);
				break;
			case "submit": {
				const controller = new AbortController();
				signals.set(step.id, controller);
				save(step.id, submit(target, step, controller.signal));
				await check(step.id, step.expect);
				break;
			}
			case "cancel_submit":
				signals.get(step.id)!.abort();
				await expect(
					withinDeadline(pending.get(step.id)!),
				).resolves.toMatchObject({ name: "AbortedError" });
				pending.delete(step.id);
				break;
			case "flush":
			case "close":
				save(step.id, target[step.op]());
				await check(step.id, step.pending ? "pending" : step.expect);
				if (step.state) checkState(target, step.state);
				break;
			case "await":
				await check(step.id, step.expect);
				if (step.state) checkState(target, step.state);
				break;
			case "abort":
				abort.abort();
				break;
			case "client_close":
				sdk.close();
				break;
			case "expect_request":
				current = await next(step.attempt, step.new_connection);
				if (step.response) rejectRequest(current, step.response, true);
				else current.stream?.respond({ ":status": 200 });
				break;
			case "expect_send": {
				if (!s2s && current.checked) current = await next(1);
				const req = current;
				await waitFor(() => req.sent.length > req.checked, 2_000);
				const { record_count, match_seq_num, fencing_token } = step;
				expect(req.sent[req.checked++]).toEqual({
					record_count,
					match_seq_num,
					fencing_token,
				});
				break;
			}
			case "send_ack":
				sendAck(current, step);
				break;
			case "send_error":
				rejectRequest(current, step);
				break;
			case "send_clean_end":
				current.stream!.end();
				break;
			case "send_truncated_end":
				current.stream!.end(Buffer.of(0, 0));
				break;
			case "send_malformed_frame":
				current.stream!.write(
					frameMessage({ terminal: false, body: Buffer.of(255) }),
				);
				break;
			case "disconnect":
				expect(proxy!.reset()).toBeGreaterThan(0);
				break;
			case "expect_attempt_closed":
				await waitFor(
					() => current.stream!.closed || current.stream!.destroyed,
					2_000,
				);
				break;
			default:
				throw new Error("Unknown append step");
		}
	}
	await withinDeadline(Promise.all(pending.values()));
	expect(requests).toHaveLength(opened);
	for (const req of requests)
		if (req.checked) expect(req.sent).toHaveLength(req.checked);
}

// spec: r1 A1-A9, C12, E5, T2, T4, T6, T9
for (const c of cases) {
	const unsafe =
		c.match_seq_num !== undefined &&
		!Number.isSafeInteger(Number(c.match_seq_num));
	// Older Bun versions cannot report dropped HTTP/2 connections.
	const needsReset = stepsFor(c).some((step) => step.op === "disconnect");
	it.skipIf(unsafe || (needsReset && !supportsHttp2()))(`s2s: ${c.name}`, () =>
		run(c, true),
	);
	it.skipIf(unsafe || c.transport === "s2s")(`fetch: ${c.name}`, () =>
		run(c, false),
	);
}
