import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
	AbortedError,
	attachErrorContext,
	ClientClosedError,
	ConnectError,
	ConnectionLostError,
	ERROR_CODES,
	type ErrorCode,
	FencingTokenMismatchError,
	IndefiniteAppendError,
	ProtocolError,
	ReadUnwrittenError,
	S2Error,
	SeqNumMismatchError,
	ServerError,
	SessionClosedError,
	TimeoutError,
	unprocessedHttp2StreamError,
	ValidationError,
	withPriorUncertainty,
} from "../error.js";
import { AppendInput, AppendRecord, S2 } from "../index.js";
import { FetchReadSession } from "../lib/stream/transport/fetch/index.js";
import {
	cleanupAfterEach,
	serveHttp1,
	serveHttp2,
	withinDeadline,
} from "./helpers.js";

const cleanup = cleanupAfterEach();

// ---------------------------------------------------------------------------
// E4a, E4b: error-codes.json parity
// ---------------------------------------------------------------------------

type ErrorCodeEntry = {
	code: string;
	status: number;
	retryable: boolean;
	side_effects: "none" | "maybe";
};

const errorCodesFile: { codes: ErrorCodeEntry[] } = JSON.parse(
	readFileSync(
		new URL("../../../../s2-specs/s2/v1/error-codes.json", import.meta.url),
		"utf8",
	),
);

// spec: r1 E4a, E4b
describe("error-codes.json parity", () => {
	it("matches s2/v1/error-codes.json 1:1 on status, retryable, side_effects, and status-pairing", () => {
		expect(errorCodesFile.codes.length).toBeGreaterThan(0);

		const specCodes = new Set<string>();
		for (const entry of errorCodesFile.codes) {
			expect(specCodes.has(entry.code), `duplicate code ${entry.code}`).toBe(
				false,
			);
			specCodes.add(entry.code);

			const atListedStatus = new ServerError({
				status: entry.status,
				code: entry.code,
				message: entry.code,
			});
			expect(atListedStatus.knownCode(), entry.code).toBe(entry.code);
			expect(
				atListedStatus.hasErrorCode(entry.code as ErrorCode),
				entry.code,
			).toBe(true);
			expect(atListedStatus.isRetryable(), `${entry.code} retryable`).toBe(
				entry.retryable,
			);
			expect(
				atListedStatus.hasNoSideEffects(),
				`${entry.code} side_effects`,
			).toBe(entry.side_effects === "none");

			// E4b: a code paired with a different status is classified as having no code.
			const wrongStatus = entry.status === 400 ? 418 : 400;
			const atWrongStatus = new ServerError({
				status: wrongStatus,
				code: entry.code,
				message: entry.code,
			});
			expect(atWrongStatus.knownCode(), `${entry.code} @ ${wrongStatus}`).toBe(
				undefined,
			);
			expect(
				atWrongStatus.hasErrorCode(entry.code as ErrorCode),
				`${entry.code} @ ${wrongStatus}`,
			).toBe(false);
			expect(
				atWrongStatus.isRetryable(),
				`${entry.code} @ ${wrongStatus} retryable`,
			).toBe(false);
			expect(
				atWrongStatus.hasNoSideEffects(),
				`${entry.code} @ ${wrongStatus} noSideEffects`,
			).toBe(false);
		}

		expect(new Set(Object.keys(ERROR_CODES))).toEqual(specCodes);
	});
});

// ---------------------------------------------------------------------------
// C8, E1, E2, E2a, E2b, E4a, E4b, E4c, E4e: errors.json conformance vectors
// ---------------------------------------------------------------------------

type ErrorExpect = {
	type: string;
	status: number;
	code: string | null;
	message: string;
	is_retryable: boolean;
	has_no_side_effects: boolean;
	assignable_seq_num?: string;
	current_fencing_token?: string;
	tail?: { seq_num: string; timestamp: string };
};

type ErrorVectorCase = {
	rule: string;
	name: string;
	call: "append" | "read";
	status: number;
	body: string;
	expect:
		| ErrorExpect
		| { if_representable: ErrorExpect; otherwise: ErrorExpect };
};

const errorsVectorFile: { cases: ErrorVectorCase[] } = JSON.parse(
	readFileSync(
		new URL("../../../../s2-specs/sdk/vectors/errors.json", import.meta.url),
		"utf8",
	),
);

const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);

function isRepresentableBigIntStr(value: string | undefined): boolean {
	if (value === undefined) return true;
	const n = BigInt(value);
	return n >= 0n && n <= MAX_SAFE;
}

function resolveExpect(raw: ErrorVectorCase["expect"]): ErrorExpect {
	if (!("if_representable" in raw)) {
		return raw;
	}
	const candidate = raw.if_representable;
	const representable =
		isRepresentableBigIntStr(candidate.assignable_seq_num) &&
		isRepresentableBigIntStr(candidate.tail?.seq_num) &&
		isRepresentableBigIntStr(candidate.tail?.timestamp);
	return representable ? candidate : raw.otherwise;
}

// Include JSON-array body cases even before the s2-specs submodule bumps past them.
const EXTRA_ARRAY_CASES: ErrorVectorCase[] = [
	{
		rule: "E2",
		name: "503 JSON array body",
		call: "append",
		status: 503,
		body: '["server_draining", "maintenance"]',
		expect: {
			type: "ServerError",
			status: 503,
			code: null,
			message: '["server_draining", "maintenance"]',
			is_retryable: true,
			has_no_side_effects: false,
		},
	},
	{
		rule: "E2",
		name: "412 JSON array body",
		call: "append",
		status: 412,
		body: '["seq_num_mismatch", 42]',
		expect: {
			type: "ServerError",
			status: 412,
			code: null,
			message: '["seq_num_mismatch", 42]',
			is_retryable: false,
			has_no_side_effects: true,
		},
	},
	{
		rule: "E2",
		name: "416 JSON array body",
		call: "read",
		status: 416,
		body: '[{"seq_num": 42, "timestamp": 1767996832000}]',
		expect: {
			type: "ServerError",
			status: 416,
			code: null,
			message: '[{"seq_num": 42, "timestamp": 1767996832000}]',
			is_retryable: false,
			has_no_side_effects: true,
		},
	},
	{
		rule: "E2",
		name: "416 nested JSON array tail",
		call: "read",
		status: 416,
		body: '{"tail": [42, 1767996832000]}',
		expect: {
			type: "ServerError",
			status: 416,
			code: null,
			message: '{"tail": [42, 1767996832000]}',
			is_retryable: false,
			has_no_side_effects: true,
		},
	},
];

const existingCaseNames = new Set(errorsVectorFile.cases.map((c) => c.name));
const allErrorVectors: ErrorVectorCase[] = [
	...errorsVectorFile.cases,
	...EXTRA_ARRAY_CASES.filter((c) => !existingCaseNames.has(c.name)),
];

// spec: r1 C8, E1, E2, E2a, E2b, E4a, E4b, E4c, E4e, E7
describe("errors.json conformance vectors", () => {
	it.each(allErrorVectors.map((c) => [`[${c.rule}] ${c.name}`, c] as const))(
		"%s",
		async (_label, c) => {
			const want = resolveExpect(c.expect);
			let requests = 0;
			const server = await serveHttp1((req, res) => {
				requests++;
				req.resume();
				req.on("end", () => {
					const headers: Record<string, string> = {};
					if (c.status >= 300 && c.status < 400) {
						headers.location = "http://elsewhere.invalid/";
					}
					res.writeHead(c.status, headers);
					res.end(c.body);
				});
			});
			cleanup(server.close);

			const client = new S2({
				accessToken: "token",
				endpoints: { account: server.origin, basin: server.origin },
				retry: { maxAttempts: 1, minBaseDelayMillis: 1, maxBaseDelayMillis: 1 },
			});
			cleanup(async () => client.close());
			const stream = client.basin("my-basin").stream("s");

			const err = await (c.call === "append"
				? stream.append(
						AppendInput.create([AppendRecord.string({ body: "x" })]),
					)
				: stream.read({ start: { from: { seqNum: 0 } } })
			).catch((e: unknown) => e);

			expect(requests).toBe(1);
			expect(err).toBeInstanceOf(S2Error);
			expect(err).toBeInstanceOf(ServerError);
			const serverErr = err as ServerError;

			expect(serverErr.name).toBe(want.type);
			expect(serverErr.status).toBe(want.status);
			expect(serverErr.code ?? null).toBe(want.code);
			expect(serverErr.serverMessage).toBe(want.message);
			expect(serverErr.isRetryable()).toBe(want.is_retryable);
			expect(serverErr.hasNoSideEffects()).toBe(want.has_no_side_effects);

			// E7: message identifies operation, basin, and stream without attempt suffix on single try.
			expect(serverErr.message).toContain(c.call);
			expect(serverErr.message).toContain("basin=my-basin");
			expect(serverErr.message).toContain("stream=s");
			expect(serverErr.message).not.toContain("attempts");

			if (want.type === "SeqNumMismatchError") {
				expect(serverErr).toBeInstanceOf(SeqNumMismatchError);
				expect((serverErr as SeqNumMismatchError).assignableSeqNum).toBe(
					Number(want.assignable_seq_num),
				);
			} else if (want.type === "FencingTokenMismatchError") {
				expect(serverErr).toBeInstanceOf(FencingTokenMismatchError);
				expect(
					(serverErr as FencingTokenMismatchError).currentFencingToken,
				).toBe(want.current_fencing_token);
			} else if (want.type === "ReadUnwrittenError") {
				expect(serverErr).toBeInstanceOf(ReadUnwrittenError);
				const unwritten = serverErr as ReadUnwrittenError;
				expect(unwritten.tail.seqNum).toBe(Number(want.tail!.seq_num));
				expect(unwritten.tail.timestamp).toBe(Number(want.tail!.timestamp));
			} else {
				expect(serverErr).not.toBeInstanceOf(SeqNumMismatchError);
				expect(serverErr).not.toBeInstanceOf(FencingTokenMismatchError);
				expect(serverErr).not.toBeInstanceOf(ReadUnwrittenError);
			}
		},
	);

	it("maps SSE error events with status 300-599 to ServerError and invalid statuses to ProtocolError", async () => {
		const encoder = new TextEncoder();
		const readSingleEvent = async (sseText: string) => {
			const body = new ReadableStream<Uint8Array>({
				start(controller) {
					controller.enqueue(encoder.encode(sseText));
					controller.close();
				},
			});
			const session = FetchReadSession._createForTesting(body, "string");
			const reader = session.getReader();
			const first = await reader.read();
			expect(first.done).toBe(false);
			expect(first.value?.ok).toBe(false);
			return first.value && !first.value.ok ? first.value.error : undefined;
		};

		const serverErr = await readSingleEvent(
			'event: error\ndata: {"status":503,"code":"server_draining","message":"draining"}\n\n',
		);
		expect(serverErr).toBeInstanceOf(ServerError);
		expect((serverErr as ServerError).status).toBe(503);
		expect((serverErr as ServerError).code).toBe("server_draining");
		expect((serverErr as ServerError).serverMessage).toBe("draining");
		expect(serverErr?.isRetryable()).toBe(true);
		expect(serverErr?.hasNoSideEffects()).toBe(true);

		for (const bad of [
			'event: error\ndata: {"status":200,"code":"ok","message":"nope"}\n\n',
			'event: error\ndata: {"status":600,"code":"bad","message":"nope"}\n\n',
			"event: error\ndata: not-json\n\n",
		]) {
			const protoErr = await readSingleEvent(bad);
			expect(protoErr).toBeInstanceOf(ProtocolError);
			expect(protoErr?.isRetryable()).toBe(false);
		}
	});
});

// ---------------------------------------------------------------------------
// E2: s2s-frames.json terminal frame vectors
// ---------------------------------------------------------------------------

type S2SFrameVectorCase = {
	rule: string;
	name: string;
	bytes: Array<{ hex: string } | { zeros: number }>;
	expect: {
		messages: unknown[];
		end:
			| { type: "ProtocolError" }
			| {
					type: "ServerError";
					status: number;
					code: string | null;
					message: string;
			  };
	};
};

const s2sFrameVectors = (
	JSON.parse(
		readFileSync(
			new URL(
				"../../../../s2-specs/sdk/vectors/s2s-frames.json",
				import.meta.url,
			),
			"utf8",
		),
	).cases as S2SFrameVectorCase[]
).filter((c) => c.rule === "E2");

// spec: r1 E2
describe("s2s-frames.json E2 terminal frame vectors", () => {
	it.each(s2sFrameVectors.map((c) => [c.name, c] as const))(
		"%s",
		async (_name, c) => {
			const payload = Buffer.concat(
				c.bytes.map((part) =>
					"hex" in part
						? Buffer.from(part.hex, "hex")
						: Buffer.alloc(part.zeros),
				),
			);
			const server = await serveHttp2((stream) => {
				stream.respond({ ":status": 200 });
				stream.end(payload);
			});
			cleanup(server.close);

			const client = new S2({
				accessToken: "token",
				endpoints: { account: server.origin, basin: server.origin },
				retry: { maxAttempts: 1, minBaseDelayMillis: 1, maxBaseDelayMillis: 1 },
			});
			cleanup(async () => client.close());

			const session = await client
				.basin("my-basin")
				.stream("s", { forceTransport: "s2s" })
				.readSession({ start: { from: { seqNum: 0 } } });
			const err = await withinDeadline(
				(async () => {
					for await (const _ of session) {
						// consume until terminal frame
					}
				})(),
				2_000,
			).catch((e: unknown) => e);

			if (c.expect.end.type === "ProtocolError") {
				expect(err).toBeInstanceOf(ProtocolError);
				expect((err as ProtocolError).isRetryable()).toBe(false);
				expect((err as ProtocolError).hasNoSideEffects()).toBe(true);
				return;
			}
			expect(err).toBeInstanceOf(ServerError);
			const serverErr = err as ServerError;
			expect(serverErr.status).toBe(c.expect.end.status);
			expect(serverErr.code ?? null).toBe(c.expect.end.code);
			expect(serverErr.serverMessage).toBe(c.expect.end.message);
			expect(serverErr.hasNoSideEffects()).toBe(true);
			expect(serverErr.message).toContain("readSession");
			expect(serverErr.message).toContain("basin=my-basin");
			expect(serverErr.message).toContain("stream=s");
		},
	);
});

// ---------------------------------------------------------------------------
// E1, E3, E4, E4d: SDK error types table
// ---------------------------------------------------------------------------

// spec: r1 E1, E3, E4, E4d
describe("SDK error types and predicates", () => {
	const cases: Array<{
		name: string;
		err: S2Error;
		retryable: boolean;
		noSideEffects: boolean;
	}> = [
		{
			name: "ValidationError",
			err: new ValidationError("bad input"),
			retryable: false,
			noSideEffects: true,
		},
		{
			name: "ConnectError",
			err: new ConnectError("connection refused"),
			retryable: true,
			noSideEffects: true,
		},
		{
			name: "ConnectionLostError",
			err: new ConnectionLostError("socket reset"),
			retryable: true,
			noSideEffects: false,
		},
		{
			name: "ConnectionLostError",
			err: unprocessedHttp2StreamError("REFUSED_STREAM"),
			retryable: true,
			noSideEffects: true,
		},
		{
			name: "TimeoutError",
			err: new TimeoutError("request timed out"),
			retryable: true,
			noSideEffects: false,
		},
		{
			name: "ProtocolError",
			err: new ProtocolError("malformed frame"),
			retryable: false,
			noSideEffects: false,
		},
		{
			name: "ClientClosedError",
			err: new ClientClosedError(),
			retryable: false,
			noSideEffects: true,
		},
		{
			name: "SessionClosedError",
			err: new SessionClosedError(),
			retryable: false,
			noSideEffects: true,
		},
		{
			name: "AbortedError",
			err: new AbortedError("cancelled"),
			retryable: false,
			noSideEffects: false,
		},
		{
			name: "IndefiniteAppendError",
			err: new IndefiniteAppendError(
				new ServerError({ status: 429, code: "rate_limited", message: "slow" }),
			),
			retryable: true,
			noSideEffects: false,
		},
		{
			name: "IndefiniteAppendError",
			err: new IndefiniteAppendError(
				new SeqNumMismatchError({ assignableSeqNum: 5 }),
			),
			retryable: false,
			noSideEffects: false,
		},
	];

	it.each(
		cases.map((c) => [
			`${c.name} (retryable=${c.retryable}, noSideEffects=${c.noSideEffects})`,
			c,
		]),
	)("%s", (_label, { name, err, retryable, noSideEffects }) => {
		expect(err).toBeInstanceOf(S2Error);
		expect(err).not.toBeInstanceOf(ServerError);
		expect(err.name).toBe(name);
		// E3: only ServerError carries an HTTP status or error code.
		expect("status" in err).toBe(false);
		expect("code" in err).toBe(false);
		expect(err.isRetryable()).toBe(retryable);
		expect(err.hasNoSideEffects()).toBe(noSideEffects);
	});
});

// ---------------------------------------------------------------------------
// E5, E5a, E5b, E5c, E6: Wrapping, rootCause(), and SessionClosedError
// ---------------------------------------------------------------------------

// spec: r1 E5, E5a, E5b, E5c, E6
describe("Wrapper errors, rootCause(), and SessionClosedError", () => {
	it("keeps wrappers distinct from inner errors, sets cause, and unwraps via rootCause()", () => {
		const mismatch = new SeqNumMismatchError({
			assignableSeqNum: 42,
			message: '{"seq_num_mismatch": 42}',
		});
		const indefinite = withPriorUncertainty(mismatch, true);
		expect(indefinite).toBeInstanceOf(IndefiniteAppendError);
		expect(indefinite).not.toBeInstanceOf(ServerError);
		expect(indefinite).not.toBeInstanceOf(SeqNumMismatchError);
		expect("status" in indefinite).toBe(false);
		expect("code" in indefinite).toBe(false);
		expect((indefinite as IndefiniteAppendError).finalAttemptError).toBe(
			mismatch,
		);
		expect(indefinite.cause).toBe(mismatch);
		expect(indefinite.hasNoSideEffects()).toBe(false);
		expect(indefinite.isRetryable()).toBe(false);
		expect(indefinite.rootCause()).toBe(mismatch);

		// Two-layer nesting: SessionClosedError -> IndefiniteAppendError -> SeqNumMismatchError
		const closed = new SessionClosedError(indefinite);
		expect(closed).toBeInstanceOf(SessionClosedError);
		expect(closed).not.toBeInstanceOf(IndefiniteAppendError);
		expect(closed).not.toBeInstanceOf(ServerError);
		expect(closed.failure).toBe(indefinite);
		expect(closed.cause).toBe(indefinite);
		expect(closed.hasNoSideEffects()).toBe(true);
		expect(closed.isRetryable()).toBe(false);
		expect(closed.message).toContain(indefinite.message);
		expect(closed.rootCause()).toBe(mismatch);

		// SessionClosedError is never wrapped in IndefiniteAppendError (E5).
		expect(withPriorUncertainty(closed, true)).toBe(closed);
		// SessionClosedError does not double-wrap itself.
		expect(new SessionClosedError(closed).failure).toBe(indefinite);

		// Clean SessionClosedError stops rootCause() at itself.
		const cleanClosed = new SessionClosedError();
		expect(cleanClosed.failure).toBeUndefined();
		expect(cleanClosed.cause).toBeUndefined();
		expect(cleanClosed.rootCause()).toBe(cleanClosed);

		// AbortedError stops rootCause() without traversing its cause.
		const trigger = new Error("caller aborted");
		const aborted = new AbortedError("cancelled", { cause: trigger });
		expect(aborted.cause).toBe(trigger);
		expect(aborted.rootCause()).toBe(aborted);

		// Wrapped SDK errors never duplicate operation/basin/stream/attempts prefixes.
		const op = {
			operation: "appendSession",
			basin: "alpha-basin",
			stream: "orders",
			readOnly: false,
		};
		const timedOut = attachErrorContext(
			new TimeoutError("Request timed out after 5000ms"),
			op,
			3,
		);
		const closedAfterTimeout = attachErrorContext(
			new SessionClosedError(timedOut),
			op,
			1,
		);
		expect(closedAfterTimeout.message).toBe(
			"appendSession (basin=alpha-basin, stream=orders): session closed: after 3 attempts: Request timed out after 5000ms",
		);
		const indefConnect = attachErrorContext(
			new IndefiniteAppendError(
				new ConnectError("Connection failed: ECONNREFUSED"),
			),
			op,
			3,
		);
		expect(indefConnect.message).toBe(
			"appendSession (basin=alpha-basin, stream=orders) after 3 attempts: append may have taken effect in an earlier attempt; final attempt failed: Connection failed: ECONNREFUSED",
		);
		expect(indefConnect.finalAttemptError.message).toBe(
			"appendSession (basin=alpha-basin, stream=orders) after 3 attempts: Connection failed: ECONNREFUSED",
		);
	});
});

// ---------------------------------------------------------------------------
// E7, C12, T8: Context in error messages and AbortedError cause semantics
// ---------------------------------------------------------------------------

// spec: r1 E7, C12, T8
describe("Error messages (E7) and AbortedError cause semantics", () => {
	it("includes operation, basin, stream, and attempt count on retried failures without replacing the final error", async () => {
		const server = await serveHttp1((req, res) => {
			req.resume();
			req.on("end", () => {
				res.writeHead(503, { "content-type": "application/json" });
				res.end('{"code":"unavailable","message":"backend down"}');
			});
		});
		cleanup(server.close);

		const client = new S2({
			accessToken: "token",
			endpoints: { account: server.origin, basin: server.origin },
			retry: { maxAttempts: 3, minBaseDelayMillis: 1, maxBaseDelayMillis: 1 },
		});
		cleanup(async () => client.close());

		const streamErr = (await client
			.basin("alpha-basin")
			.stream("orders")
			.append(AppendInput.create([AppendRecord.string({ body: "x" })]))
			.catch((e: unknown) => e)) as ServerError;
		expect(streamErr).toBeInstanceOf(ServerError);
		expect(streamErr.status).toBe(503);
		expect(streamErr.code).toBe("unavailable");
		expect(streamErr.serverMessage).toBe("backend down");
		expect(streamErr.message).toContain("append");
		expect(streamErr.message).toContain("basin=alpha-basin");
		expect(streamErr.message).toContain("stream=orders");
		expect(streamErr.message).toContain("after 3 attempts");
		expect(streamErr.message).not.toContain("Max attempts");
		expect(streamErr.stack).toContain(
			"ServerError: append (basin=alpha-basin, stream=orders) after 3 attempts:",
		);

		const basinErr = (await client
			.basin("alpha-basin")
			.streams.list()
			.catch((e: unknown) => e)) as ServerError;
		expect(basinErr).toBeInstanceOf(ServerError);
		expect(basinErr.message).toContain("listStreams");
		expect(basinErr.message).toContain("basin=alpha-basin");
		expect(basinErr.message).toContain("after 3 attempts");
		expect(basinErr.hasNoSideEffects()).toBe(true);

		const accountErr = (await client.basins
			.list()
			.catch((e: unknown) => e)) as ServerError;
		expect(accountErr).toBeInstanceOf(ServerError);
		expect(accountErr.message).toContain("listBasins");
		expect(accountErr.message).toContain("after 3 attempts");
		expect(accountErr.hasNoSideEffects()).toBe(true);
	});

	it("omits cause on AbortedError from S2.close() and preserves signal.reason on AbortSignal abort", async () => {
		const server = await serveHttp1((req) => {
			req.resume();
		});
		cleanup(server.close);

		// 1. S2.close() -> AbortedError with no cause.
		const client1 = new S2({
			accessToken: "token",
			endpoints: { account: server.origin, basin: server.origin },
			retry: { maxAttempts: 1, requestTimeoutMillis: 10_000 },
		});
		const p1 = client1.basins.list();
		setTimeout(() => client1.close(), 15);
		const closeErr = await withinDeadline(p1, 2_000).catch((e: unknown) => e);
		expect(closeErr).toBeInstanceOf(AbortedError);
		expect((closeErr as AbortedError).cause).toBeUndefined();
		expect((closeErr as AbortedError).message).toContain("listBasins");

		// 2. Caller AbortSignal -> AbortedError with cause === signal.reason.
		const client2 = new S2({
			accessToken: "token",
			endpoints: { account: server.origin, basin: server.origin },
			retry: { maxAttempts: 1, requestTimeoutMillis: 10_000 },
		});
		cleanup(async () => client2.close());
		const controller = new AbortController();
		const reason = new Error("stop now");
		const p2 = client2.basins.list(undefined, { signal: controller.signal });
		setTimeout(() => controller.abort(reason), 15);
		const signalErr = await withinDeadline(p2, 2_000).catch((e: unknown) => e);
		expect(signalErr).toBeInstanceOf(AbortedError);
		expect((signalErr as AbortedError).cause).toBe(reason);
		expect((signalErr as AbortedError).message).toContain("listBasins");
	});

	it.each(["unary", "fetchSession"] as const)(
		"surfaces a plain ServerError without retrying when requestTimeoutMillis expires mid-error-body on 412 (%s)",
		async (mode) => {
			let requests = 0;
			const server = await serveHttp1((req, res) => {
				requests++;
				req.resume();
				req.on("end", () => {
					res.writeHead(412, { "content-type": "application/json" });
					res.write('{"seq_num_mismatch":');
					// Stall before completing the body so requestTimeoutMillis fires mid-body.
				});
			});
			cleanup(server.close);

			const client = new S2({
				accessToken: "token",
				endpoints: { account: server.origin, basin: server.origin },
				retry: {
					maxAttempts: 3,
					requestTimeoutMillis: 80,
					minBaseDelayMillis: 1,
					maxBaseDelayMillis: 1,
				},
			});
			cleanup(async () => client.close());

			const stream = client
				.basin("my-basin")
				.stream("s", { forceTransport: "fetch" });
			const input = AppendInput.create([AppendRecord.string({ body: "x" })]);
			const err = await withinDeadline(
				mode === "unary"
					? stream.append(input)
					: (async () => {
							const session = await stream.appendSession();
							const ticket = await session.submit(input);
							return await ticket.ack();
						})(),
				2_000,
			).catch((e: unknown) => e);

			expect(requests).toBe(1);
			expect(err).toBeInstanceOf(ServerError);
			expect(err).not.toBeInstanceOf(SeqNumMismatchError);
			const serverErr = err as ServerError;
			expect(serverErr.status).toBe(412);
			expect(serverErr.code).toBeUndefined();
			expect(serverErr.serverMessage).toBe("412");
			expect(serverErr.hasNoSideEffects()).toBe(true);
			expect(serverErr.isRetryable()).toBe(false);
		},
	);

	it("keeps sent appends indefinite when aborted with a read-side AbortedError", async () => {
		const server = await serveHttp1((req) => {
			req.resume();
		});
		cleanup(server.close);

		const client = new S2({
			accessToken: "token",
			endpoints: { account: server.origin, basin: server.origin },
			retry: { maxAttempts: 1, requestTimeoutMillis: 10_000 },
		});
		cleanup(async () => client.close());

		const readAbort = new AbortController();
		const readPending = client
			.basin("my-basin")
			.stream("src")
			.read(undefined, { signal: readAbort.signal });
		readAbort.abort("stop read");
		const readAbortedErr = await withinDeadline(readPending, 2_000).catch(
			(e: unknown) => e,
		);
		expect(readAbortedErr).toBeInstanceOf(AbortedError);
		expect((readAbortedErr as AbortedError).hasNoSideEffects()).toBe(true);

		const session = await client
			.basin("my-basin")
			.stream("dst", { forceTransport: "fetch" })
			.appendSession();
		const ticket = await session.submit(
			AppendInput.create([AppendRecord.string({ body: "x" })]),
		);
		await new Promise((r) => setTimeout(r, 20));
		await session.writable.abort(readAbortedErr);

		const appendErr = await withinDeadline(ticket.ack(), 2_000).catch(
			(e: unknown) => e,
		);
		expect(appendErr).toBeInstanceOf(AbortedError);
		expect((appendErr as AbortedError).hasNoSideEffects()).toBe(false);
		expect((appendErr as AbortedError).cause).toBe(readAbortedErr);
		expect((appendErr as AbortedError).message).toContain("appendSession");
		expect((appendErr as AbortedError).message).toContain("stream=dst");
	});
});
