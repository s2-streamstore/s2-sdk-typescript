import type { IncomingMessage, ServerResponse } from "node:http";
import type { ServerHttp2Session, ServerHttp2Stream } from "node:http2";
import { describe, expect, it } from "vitest";
import {
	FencingTokenMismatchError,
	IndefiniteAppendError,
	S2Error,
	SeqNumMismatchError,
	ServerError,
	SessionClosedError,
} from "../../error.js";
import * as Proto from "../../generated/proto/s2.js";
import {
	type AppendAck,
	AppendInput,
	AppendRecord,
	type AppendSession,
	type Producer,
	S2,
} from "../../index.js";
import {
	frameMessage,
	S2SFrameParser,
} from "../../lib/stream/transport/s2s/framing.js";
import {
	cleanupAfterEach,
	serveHttp1,
	serveHttp2,
	sleep,
	withinDeadline,
} from "../helpers.js";
import { caseTitle, loadVectors } from "./vectors.js";

type Position = { seq_num: string; timestamp: string };
type Ack = { start: Position; end: Position; tail: Position };
type ExpectedError = {
	type: string;
	status?: number;
	code?: string;
	has_no_side_effects?: boolean;
	is_retryable?: boolean;
	root_cause?: string;
	assignable_seq_num?: string;
	current_fencing_token?: string;
	failure?: ExpectedError | null;
	final_attempt_error?: ExpectedError;
};
type State = {
	status?: string;
	failure?: ExpectedError | null;
	unacked_bytes?: number;
	unacked_batches?: number;
	unacked_records?: number;
	acked_batches?: number;
	acked_records?: number;
	last_ack?: Ack | null;
};
type Outcome =
	| "ok"
	| "accepted"
	| "pending"
	| { error: ExpectedError }
	| { ack: Ack }
	| { record_ack: { seq_num: string; batch?: Ack } };
type Step = {
	op: string;
	id?: string;
	expect?: Outcome | State;
	state?: State;
	pending?: boolean;
	records?: { body_len: number; timestamp?: string }[];
	body_len?: number;
	timestamp?: string;
	match_seq_num?: string;
	fencing_token?: string;
	attempt?: number;
	new_connection?: boolean;
	response?: { status: number; code?: string; message?: string };
	record_count?: number;
	start?: Position;
	end?: Position;
	tail?: Position;
	reconnect_advised?: boolean;
	status?: number;
	code?: string;
	message?: string;
	assignable_seq_num?: string;
	current_fencing_token?: string;
};
type AppendStateCase = {
	rule: string;
	name: string;
	mode: "session" | "producer";
	transport?: "s2s";
	connect_error?: boolean;
	max_attempts?: number;
	append_retry_policy?: "all" | "no_side_effects";
	max_unacked_bytes?: number;
	max_batch_bytes?: number;
	max_batch_records?: number;
	match_seq_num?: string;
	steps: Step[] | { if_representable: Step[]; otherwise: Step[] };
};

type Transport = "s2s" | "fetch";

type SentInput = {
	recordCount: number;
	matchSeqNum?: string;
	fencingToken?: string;
};

/** A request as the mock server sees it. */
type ServerRequest = {
	attempt: string | undefined;
	connection: unknown;
	inputs: SentInput[];
	/** Whether a step of the case inspected a batch of this request. */
	inspected: boolean;
	closed: boolean;
	wake: () => void;
	/** Start a `200` response, where the response is a stream. */
	respond?: () => void;
	ack(ack: Ack, reconnectAdvised: boolean): void;
	error(status: number, body: string): void;
	cleanEnd(): void;
	truncatedEnd(): void;
	malformedFrame(): void;
	disconnect(): void;
};

const STEP_TIMEOUT_MS = 3_000;

function protoPosition(p: Position) {
	return { seqNum: BigInt(p.seq_num), timestamp: BigInt(p.timestamp) };
}

function protoAck(ack: Ack): Uint8Array {
	return Proto.AppendAck.toBinary({
		start: protoPosition(ack.start),
		end: protoPosition(ack.end),
		tail: protoPosition(ack.tail),
	});
}

function sentInput(body: Uint8Array): SentInput {
	const input = Proto.AppendInput.fromBinary(body);
	return {
		recordCount: input.records.length,
		matchSeqNum: input.matchSeqNum?.toString(),
		fencingToken: input.fencingToken,
	};
}

function s2sRequest(
	stream: ServerHttp2Stream,
	attempt: string | undefined,
): ServerRequest {
	const parser = new S2SFrameParser();
	const request: ServerRequest = {
		attempt,
		connection: stream.session as ServerHttp2Session,
		inputs: [],
		inspected: false,
		closed: false,
		wake: () => {},
		ack: (ack, reconnectAdvised) => {
			const frame = Buffer.from(
				frameMessage({ terminal: false, body: protoAck(ack) }),
			);
			if (reconnectAdvised) {
				frame[3]! |= 0x10;
			}
			stream.write(frame);
		},
		error: (status, body) => {
			if (!stream.headersSent) {
				stream.respond({ ":status": status });
				stream.end(body);
				return;
			}
			stream.end(
				Buffer.from(
					frameMessage({
						terminal: true,
						statusCode: status,
						body: new TextEncoder().encode(body),
					}),
				),
			);
		},
		respond: () => stream.respond({ ":status": 200 }),
		cleanEnd: () => stream.end(),
		truncatedEnd: () => stream.end(Buffer.from([0, 0])),
		malformedFrame: () => {
			stream.write(
				Buffer.from(
					// Field 1 with a wire type that does not exist.
					frameMessage({ terminal: false, body: new Uint8Array([0x0f]) }),
				),
			);
		},
		disconnect: () => stream.session?.destroy(),
	};
	stream.on("data", (chunk: Buffer) => {
		parser.push(chunk);
		for (let frame = parser.parseFrame(); frame; frame = parser.parseFrame()) {
			request.inputs.push(sentInput(frame.body));
		}
		request.wake();
	});
	stream.on("close", () => {
		request.closed = true;
		request.wake();
	});
	return request;
}

function fetchRequest(
	req: IncomingMessage,
	res: ServerResponse,
): ServerRequest {
	const chunks: Buffer[] = [];
	const protobuf = String(req.headers.accept).includes("protobuf");
	const request: ServerRequest = {
		attempt: req.headers["s2-attempt"] as string | undefined,
		connection: req.socket,
		inputs: [],
		inspected: false,
		closed: false,
		wake: () => {},
		ack: (ack) => {
			if (protobuf) {
				res.writeHead(200, { "content-type": "application/protobuf" });
				res.end(protoAck(ack));
			} else {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(
					JSON.stringify(ack, (_, v) => (/^\d+$/.test(v) ? Number(v) : v)),
				);
			}
		},
		error: (status, body) => {
			res.writeHead(status, { "content-type": "application/json" });
			res.end(body);
		},
		cleanEnd: () => {
			throw new Error("not an s2s request");
		},
		truncatedEnd: () => {
			throw new Error("not an s2s request");
		},
		malformedFrame: () => {
			throw new Error("not an s2s request");
		},
		disconnect: () => req.socket.destroy(),
	};
	req.on("data", (chunk: Buffer) => chunks.push(chunk));
	req.on("end", () => {
		const body = Buffer.concat(chunks);
		if (String(req.headers["content-type"]).includes("protobuf")) {
			request.inputs.push(sentInput(body));
		} else {
			const json = JSON.parse(body.toString());
			request.inputs.push({
				recordCount: json.records.length,
				matchSeqNum: json.match_seq_num?.toString(),
				fencingToken: json.fencing_token ?? undefined,
			});
		}
		request.wake();
	});
	res.on("close", () => {
		request.closed = true;
		request.wake();
	});
	return request;
}

function errorBody(
	step: Pick<
		Step,
		"code" | "message" | "assignable_seq_num" | "current_fencing_token"
	>,
): string {
	if (step.assignable_seq_num !== undefined) {
		return `{"seq_num_mismatch": ${step.assignable_seq_num}}`;
	}
	if (step.current_fencing_token !== undefined) {
		return JSON.stringify({
			fencing_token_mismatch: step.current_fencing_token,
		});
	}
	return JSON.stringify({ code: step.code, message: step.message ?? "" });
}

function ackJson(ack: AppendAck): Ack {
	const position = (p: { seqNum: number; timestamp: number }) => ({
		seq_num: String(p.seqNum),
		timestamp: String(p.timestamp),
	});
	return {
		start: position(ack.start),
		end: position(ack.end),
		tail: position(ack.tail),
	};
}

/** The fields of `error` that `expected` constrains. */
function errorJson(error: unknown, expected: ExpectedError): ExpectedError {
	if (!(error instanceof S2Error)) {
		throw error;
	}
	const actual: ExpectedError = { type: error.constructor.name };
	if ("status" in expected) {
		actual.status = (error as ServerError).status;
	}
	if ("code" in expected) {
		actual.code = (error as ServerError).code;
	}
	if ("has_no_side_effects" in expected) {
		actual.has_no_side_effects = error.hasNoSideEffects();
	}
	if ("is_retryable" in expected) {
		actual.is_retryable = error.isRetryable();
	}
	if ("root_cause" in expected) {
		actual.root_cause = error.rootCause().constructor.name;
	}
	if ("assignable_seq_num" in expected) {
		actual.assignable_seq_num = String(
			(error as SeqNumMismatchError).assignableSeqNum,
		);
	}
	if ("current_fencing_token" in expected) {
		actual.current_fencing_token = (
			error as FencingTokenMismatchError
		).currentFencingToken;
	}
	if ("failure" in expected) {
		const failure = (error as SessionClosedError).failure;
		actual.failure =
			failure === undefined || !expected.failure
				? (failure ?? null) && errorJson(failure, { type: "" })
				: errorJson(failure, expected.failure);
	}
	if (expected.final_attempt_error) {
		actual.final_attempt_error = errorJson(
			(error as IndefiniteAppendError).finalAttemptError,
			expected.final_attempt_error,
		);
	}
	return actual;
}

type Settled =
	| { ok: true; value: unknown }
	| { ok: false; error: unknown }
	| undefined;

/** A started operation of the case, by step `id`. */
class Operation {
	settled: Settled;
	/** For a submit: accepted, and the next await is for its ticket. */
	accepted = false;
	readonly abort = new AbortController();

	constructor(public promise: Promise<unknown>) {
		this.watch();
	}

	watch(): void {
		this.settled = undefined;
		const promise = this.promise;
		promise.then(
			(value) => {
				if (this.promise === promise) this.settled = { ok: true, value };
			},
			(error) => {
				if (this.promise === promise) this.settled = { ok: false, error };
			},
		);
	}

	async outcome(): Promise<NonNullable<Settled>> {
		await withinDeadline(
			this.promise.catch(() => {}),
			STEP_TIMEOUT_MS,
		);
		// The watcher was attached first, so it has run.
		return this.settled!;
	}
}

async function runCase(
	c: AppendStateCase,
	steps: Step[],
	transport: Transport,
	cleanup: (fn: () => Promise<unknown>) => void,
): Promise<void> {
	const requests: ServerRequest[] = [];
	let wakeRequests = () => {};
	const onRequest = (request: ServerRequest) => {
		requests.push(request);
		wakeRequests();
	};
	const server =
		transport === "s2s"
			? await serveHttp2((stream, headers) =>
					onRequest(s2sRequest(stream, headers["s2-attempt"] as string)),
				)
			: await serveHttp1((req, res) => onRequest(fetchRequest(req, res)));
	cleanup(server.close);
	let origin = server.origin;
	if (c.connect_error) {
		// Nothing listens on the port once the server has closed.
		await server.close();
		origin = server.origin;
	}

	const client = new S2({
		accessToken: "token",
		endpoints: { account: origin, basin: origin },
		retry: {
			maxAttempts: c.max_attempts ?? 3,
			minBaseDelayMillis: 0,
			maxBaseDelayMillis: 0,
			appendRetryPolicy:
				c.append_retry_policy === "no_side_effects" ? "noSideEffects" : "all",
		},
	});
	cleanup(() => client.close());
	const stream = client
		.basin("test-basin")
		.stream("stream", { forceTransport: transport });
	const sessionAbort = new AbortController();
	const matchSeqNum =
		c.match_seq_num === undefined ? undefined : Number(c.match_seq_num);
	let session: AppendSession | undefined;
	let producer: Producer | undefined;
	if (c.mode === "session") {
		session = await stream.appendSession(
			{ maxUnackedBytes: c.max_unacked_bytes },
			{ signal: sessionAbort.signal },
		);
	} else {
		producer = await stream.producer(
			{
				maxUnackedBytes: c.max_unacked_bytes,
				maxBatchBytes: c.max_batch_bytes,
				maxBatchRecords: c.max_batch_records,
				matchSeqNum,
				lingerDurationMillis: 60_000,
			},
			{ signal: sessionAbort.signal },
		);
	}
	const target = (session ?? producer)!;

	const operations = new Map<string, Operation>();
	let nextRequest = 0;
	let current: ServerRequest | undefined;
	/** The current request's batches that a step has inspected. */
	let inspectedInputs = 0;
	const seenConnections = new Set<unknown>();

	const waitUntil = async (
		condition: () => boolean,
		subscribe: (wake: () => void) => void,
		what: string,
	) => {
		const deadline = Date.now() + STEP_TIMEOUT_MS;
		while (!condition()) {
			const left = deadline - Date.now();
			if (left <= 0) {
				throw new Error(`timed out waiting for ${what}`);
			}
			await Promise.race([new Promise<void>(subscribe), sleep(left)]);
		}
	};

	const popRequest = async (): Promise<ServerRequest> => {
		await waitUntil(
			() => requests.length > nextRequest,
			(wake) => {
				wakeRequests = wake;
			},
			"a request",
		);
		current = requests[nextRequest++]!;
		inspectedInputs = 0;
		return current;
	};

	const state = (expected: State): State => {
		const now = target.state();
		return {
			status: now.status,
			failure: now.failure
				? errorJson(now.failure, expected.failure ?? { type: "" })
				: null,
			unacked_bytes: now.unackedBytes,
			...("unackedBatches" in now
				? {
						unacked_batches: now.unackedBatches,
						acked_batches: now.ackedBatches,
					}
				: {
						unacked_records: now.unackedRecords,
						acked_records: now.ackedRecords,
					}),
			last_ack: now.lastAck ? ackJson(now.lastAck) : null,
		};
	};
	const checkState = (expected: State | undefined, step: Step) => {
		if (expected) {
			expect(state(expected), JSON.stringify(step)).toMatchObject(expected);
		}
	};

	const checkOutcome = (
		settled: NonNullable<Settled>,
		expected: Outcome,
		step: Step,
	) => {
		const label = JSON.stringify(step);
		if (typeof expected === "object" && "error" in expected) {
			if (settled.ok) {
				throw new Error(`expected an error: ${label}`);
			}
			expect(errorJson(settled.error, expected.error), label).toEqual(
				expected.error,
			);
			return;
		}
		if (!settled.ok) {
			throw new Error(`unexpected error for ${label}`, {
				cause: settled.error,
			});
		}
		if (typeof expected === "string") {
			return;
		}
		if ("ack" in expected) {
			expect(ackJson(settled.value as AppendAck), label).toEqual(expected.ack);
			return;
		}
		const recordAck = settled.value as { seqNum: number; batch: AppendAck };
		expect(String(recordAck.seqNum), label).toBe(expected.record_ack.seq_num);
		if (expected.record_ack.batch) {
			expect(ackJson(recordAck.batch), label).toEqual(
				expected.record_ack.batch,
			);
		}
	};

	const record = (spec: { body_len: number; timestamp?: string }) =>
		AppendRecord.bytes({
			body: new Uint8Array(spec.body_len),
			timestamp:
				spec.timestamp === undefined ? undefined : Number(spec.timestamp),
		});

	for (const step of steps) {
		const expected = step.expect as Outcome;
		switch (step.op) {
			case "check":
				checkState(step.expect as State, step);
				break;
			case "submit": {
				const operation = new Operation(Promise.resolve());
				const options = { signal: operation.abort.signal };
				operation.promise = session
					? // Built inside the promise, so an invalid batch rejects it.
						(async () =>
							session.submit(
								AppendInput.create(step.records!.map(record), {
									matchSeqNum:
										step.match_seq_num === undefined
											? undefined
											: Number(step.match_seq_num),
									fencingToken: step.fencing_token,
								}),
								options,
							))()
					: producer!.submit(
							record({ body_len: step.body_len!, timestamp: step.timestamp }),
							options,
						);
				operation.watch();
				operations.set(step.id!, operation);
				if (expected === "pending") {
					await sleep(5);
					expect(operation.settled, JSON.stringify(step)).toBeUndefined();
					break;
				}
				const settled = await operation.outcome();
				checkOutcome(settled, expected, step);
				if (settled.ok) {
					operation.accepted = true;
					operation.promise = (
						settled.value as { ack(): Promise<unknown> }
					).ack();
					operation.watch();
				}
				break;
			}
			case "cancel_submit":
				operations.get(step.id!)!.abort.abort();
				break;
			case "flush":
			case "close": {
				const operation = new Operation(
					step.op === "flush" ? target.flush() : target.close(),
				);
				operations.set(step.id!, operation);
				if (!step.pending) {
					checkOutcome(await operation.outcome(), expected, step);
					checkState(step.state, step);
				}
				break;
			}
			case "await": {
				const operation = operations.get(step.id!)!;
				const settled = await operation.outcome();
				checkOutcome(settled, expected, step);
				checkState(step.state, step);
				if (settled.ok && expected === "accepted") {
					operation.accepted = true;
					operation.promise = (
						settled.value as { ack(): Promise<unknown> }
					).ack();
					operation.watch();
				}
				break;
			}
			case "abort":
				sessionAbort.abort();
				break;
			case "client_close":
				await client.close();
				break;
			case "expect_request": {
				const request = await popRequest();
				expect(request.attempt, JSON.stringify(step)).toBe(
					String(step.attempt),
				);
				if (step.new_connection && transport === "s2s") {
					expect(
						seenConnections.has(request.connection),
						JSON.stringify(step),
					).toBe(false);
				}
				seenConnections.add(request.connection);
				if (step.response) {
					request.error(step.response.status, errorBody(step.response));
				} else {
					request.respond?.();
				}
				break;
			}
			case "expect_send": {
				if (
					transport === "fetch" &&
					(!current || inspectedInputs > 0 || current.closed)
				) {
					await popRequest();
				}
				const request = current!;
				request.inspected = true;
				await waitUntil(
					() => request.inputs.length > inspectedInputs,
					(wake) => {
						request.wake = wake;
					},
					"a batch",
				);
				const input = request.inputs[inspectedInputs++]!;
				expect(input, JSON.stringify(step)).toEqual({
					recordCount: step.record_count,
					matchSeqNum: step.match_seq_num,
					fencingToken: step.fencing_token,
				});
				break;
			}
			case "send_ack":
				current!.ack(
					{ start: step.start!, end: step.end!, tail: step.tail! },
					step.reconnect_advised === true,
				);
				break;
			case "send_error":
				current!.error(step.status!, errorBody(step));
				break;
			case "send_clean_end":
				current!.cleanEnd();
				break;
			case "send_truncated_end":
				current!.truncatedEnd();
				break;
			case "send_malformed_frame":
				current!.malformedFrame();
				break;
			case "disconnect":
				current!.disconnect();
				break;
			case "expect_attempt_closed": {
				const request = current!;
				await waitUntil(
					() => request.closed,
					(wake) => {
						request.wake = wake;
					},
					"the request to close",
				);
				break;
			}
			default:
				throw new Error(`unknown step ${step.op}`);
		}
	}

	// Give a wrong extra request or batch time to arrive.
	await sleep(20);
	expect(requests.length, "unexpected extra request").toBe(nextRequest);
	for (const request of requests) {
		if (request.inspected && request === current) {
			expect(request.inputs.length, "unexpected extra batch").toBe(
				inspectedInputs,
			);
		}
	}
}

// spec: r1 A1, A2, A3, A3a, A3b, A4, A4a, A4b, A4c, A5, A5a, A6, A6a, A6b, A7, A8, A8a, A8b, A8c, A9, A9a, A9b, A9c, A9d, A9e, C12, E5, E5c, E6, T2c, T4, T5a, T6a, T6b, T9
describe("append_state.json vectors", () => {
	const cleanup = cleanupAfterEach();
	const cases = loadVectors<AppendStateCase>("append_state.json");
	const runnable = cases.flatMap((c, i) => {
		const title = caseTitle(c, i);
		if (
			c.match_seq_num !== undefined &&
			!Number.isSafeInteger(Number(c.match_seq_num))
		) {
			return [];
		}
		const steps = Array.isArray(c.steps)
			? c.steps
			: // A batch ending past 2^53 - 1 cannot be acked exactly.
				c.steps.otherwise;
		const transports: Transport[] = c.transport ? ["s2s"] : ["s2s", "fetch"];
		return transports.map(
			(transport) => [`${title} (${transport})`, c, steps, transport] as const,
		);
	});
	it.each(runnable)("%s", async (_, c, steps, transport) => {
		await runCase(c, steps, transport, cleanup);
	});
});
