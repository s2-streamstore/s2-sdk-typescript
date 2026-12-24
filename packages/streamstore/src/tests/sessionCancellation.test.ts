import { getEventListeners } from "node:events";
import { create, toBinary } from "@bufbuild/protobuf";
import { describe, expect, it } from "vitest";
import { Batcher } from "../batching.js";
import type { RetryConfig } from "../common.js";
import {
	AbortedError,
	IndefiniteAppendError,
	S2Error,
	SessionClosedError,
} from "../error.js";
import * as Proto from "../generated/proto/s2.js";
import { S2 } from "../index.js";
import { frameMessage } from "../lib/stream/transport/s2s/framing.js";
import type { SessionTransports } from "../lib/stream/types.js";
import { ProducerImpl as Producer } from "../producer.js";
import type { S2Stream } from "../stream.js";
import { AppendInput, AppendRecord } from "../types.js";
import {
	cleanupAfterEach,
	type LocalServer,
	s2sAckFrame,
	serveHttp1,
	serveHttp2,
	sleep,
	waitFor,
	withinDeadline,
} from "./helpers.js";

const TEST_TIMEOUT_MS = 15_000;

/**
 * Local server for one transport. A read session gets one record (seq 0,
 * tail 1) and is then held open at the tail. Appends are acked.
 */
interface SessionServer extends LocalServer {
	/** Requests received so far, reads and appends. */
	requests: () => number;
	/** Answers the append a "busy" server holds back. */
	release?: () => void;
}

interface SessionServerOptions {
	/**
	 * How reads are answered: with one record and then held open at the tail
	 * (default), not at all, with a batch that cannot be parsed and then held
	 * open, or with two records well short of the tail and then ended, as a
	 * read that reached its limit.
	 */
	reads?: "batch" | "hold" | "malformed" | "bounded";
	/**
	 * How appends are answered. By default, acked.
	 * - "open": acked, leaving the s2s response open after the client ends.
	 * - "hold": never.
	 * - "fail": a 503 (may have taken effect), then 429s (did not).
	 * - "busy" (fetch only): a 429 once released, a 429, then never.
	 */
	appends?: "open" | "hold" | "fail" | "busy";
}

const TRANSPORTS: SessionTransports[] = ["s2s", "fetch"];

const ABORTED = { name: "AbortedError" };
const SESSION_CLOSED = {
	name: "SessionClosedError",
};

/** The error `promise` rejects with, or undefined if it resolves. */
const rejectionOf = (promise: Promise<unknown>) =>
	promise.then(
		() => undefined,
		(error: S2Error) => error,
	);

/** An append failure's status and body. */
const failure = (status: number, code: string): [number, string] => [
	status,
	JSON.stringify({ code, message: code }),
];
/** The append may have taken effect. */
const UNAVAILABLE = failure(503, "unavailable");
/** The append did not take effect. */
const RATE_LIMITED = failure(429, "rate_limited");

const FROM_START = { start: { from: { seqNum: 0 } } };

const cleanup = cleanupAfterEach();

/** A server for `transport`, closed after the test. */
async function startSessionServer(
	transport: SessionTransports,
	options?: SessionServerOptions,
): Promise<SessionServer> {
	const server =
		transport === "s2s"
			? await startH2Server(options)
			: await startH1Server(options);
	cleanup(server.close);
	return server;
}

/** A stream handle on `server`, closed after the test. */
function streamOn(
	server: SessionServer,
	transport: SessionTransports,
	retry?: RetryConfig,
): S2Stream {
	const stream = new S2({
		accessToken: "token",
		endpoints: { account: server.origin, basin: server.origin },
		retry: {
			maxAttempts: 3,
			minBaseDelayMillis: 1,
			maxBaseDelayMillis: 5,
			...retry,
		},
	})
		.basin("test-basin")
		.stream("stream", { forceTransport: transport });
	cleanup(() => withinDeadline(stream.close()));
	return stream;
}

async function startH2Server(
	options?: SessionServerOptions,
): Promise<SessionServer> {
	let requests = 0;
	const malformedFrame = Buffer.from(
		frameMessage({ terminal: false, body: new Uint8Array([0x0a, 0x64]) }),
	);
	const batchFrame = Buffer.from(
		frameMessage({
			terminal: false,
			body: toBinary(
				Proto.ReadBatchSchema,
				create(Proto.ReadBatchSchema, {
					records: [
						{
							seqNum: 0n,
							timestamp: 1n,
							headers: [],
							body: new TextEncoder().encode("a"),
						},
					],
					tail: { seqNum: 1n, timestamp: 1n },
				}),
			),
		}),
	);
	const boundedFrames = Buffer.from(
		frameMessage({
			terminal: false,
			body: toBinary(
				Proto.ReadBatchSchema,
				create(Proto.ReadBatchSchema, {
					records: ["a", "b"].map((body, seqNum) => ({
						seqNum: BigInt(seqNum),
						timestamp: 1n,
						headers: [],
						body: new TextEncoder().encode(body),
					})),
					tail: { seqNum: 100n, timestamp: 1n },
				}),
			),
		}),
	);
	const ackFrame = s2sAckFrame(1, 2);

	let failures = 0;
	const server = await serveHttp2((stream, headers) => {
		requests++;
		if (headers[":method"] === "POST") {
			if (options?.appends === "fail") {
				stream.once("data", () => {
					const [status, body] = failures++ === 0 ? UNAVAILABLE : RATE_LIMITED;
					stream.respond({ ":status": status });
					stream.end(body);
				});
				return;
			}
			stream.respond({ ":status": 200 });
			if (options?.appends !== "hold") {
				stream.on("data", () => stream.write(ackFrame));
			}
			if (options?.appends !== "open") {
				stream.on("end", () => stream.end());
			}
			return;
		}
		if (options?.reads === "bounded") {
			stream.respond({ ":status": 200 });
			stream.end(boundedFrames);
			return;
		}
		if (options?.reads !== "hold") {
			stream.respond({ ":status": 200 });
			stream.write(
				options?.reads === "malformed" ? malformedFrame : batchFrame,
			);
		}
	});
	return { ...server, requests: () => requests };
}

async function startH1Server(
	options?: SessionServerOptions,
): Promise<SessionServer> {
	let requests = 0;
	const batchEvent = `event: batch\ndata: ${JSON.stringify({
		records: [{ seq_num: 0, timestamp: 1, headers: [], body: "a" }],
		tail: { seq_num: 1, timestamp: 1 },
	})}\n\n`;
	const boundedEvent = `event: batch\ndata: ${JSON.stringify({
		records: ["a", "b"].map((body, seq_num) => ({
			seq_num,
			timestamp: 1,
			headers: [],
			body,
		})),
		tail: { seq_num: 100, timestamp: 1 },
	})}\n\n`;
	const ack = JSON.stringify({
		start: { seq_num: 1, timestamp: 1 },
		end: { seq_num: 2, timestamp: 1 },
		tail: { seq_num: 2, timestamp: 1 },
	});

	let failures = 0;
	let held: (() => void) | undefined;
	const server = await serveHttp1((req, res) => {
		requests++;
		if (req.method === "POST") {
			req.resume();
			req.on("end", () => {
				const respond = ([status, body]: [number, string]) => {
					res.writeHead(status, { "content-type": "application/json" });
					res.end(body);
				};
				if (options?.appends === "hold") return;
				if (options?.appends === "busy") {
					const n = failures++;
					if (n === 0) held = () => respond(RATE_LIMITED);
					if (n === 1) respond(RATE_LIMITED);
					return;
				}
				if (options?.appends === "fail") {
					respond(failures++ === 0 ? UNAVAILABLE : RATE_LIMITED);
				} else {
					respond([200, ack]);
				}
			});
			return;
		}
		if (options?.reads === "bounded") {
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.end(boundedEvent);
			return;
		}
		if (options?.reads !== "hold") {
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.write(
				options?.reads === "malformed"
					? "event: batch\ndata: not json\n\n"
					: batchEvent,
			);
		}
	});
	return { ...server, requests: () => requests, release: () => held?.() };
}

it.each(TRANSPORTS)(
	"client close aborts a pending read and a draining append on %s",
	async (transport) => {
		const server = await startSessionServer(transport, { appends: "hold" });
		const client = new S2({
			accessToken: "test",
			endpoints: { account: server.origin, basin: server.origin },
		});
		cleanup(async () => client.close());
		const stream = client
			.basin("test-basin")
			.stream("events", { forceTransport: transport });
		const session = await stream.appendSession();
		const ticket = await session.submit(
			AppendInput.create([AppendRecord.string({ body: "x" })]),
		);
		const reader = (
			await stream.withStreamConfig({}).readBatchSession(FROM_START)
		).getReader();
		await withinDeadline(reader.read());
		const next = rejectionOf(reader.read());
		await waitFor(() => server.requests() === 2);
		const writer = session.writable.getWriter();
		const writerClosed = rejectionOf(writer.closed);
		const closing = rejectionOf(session.close());
		const ack = rejectionOf(ticket.ack());
		client.close();
		client.close();
		for (const failure of [next, closing, ack, writerClosed]) {
			expect(await withinDeadline(failure)).toMatchObject({
				name: "AbortedError",
			});
		}
		const later = await rejectionOf(
			session.submit(AppendInput.create([AppendRecord.string({ body: "y" })])),
		);
		expect(later).toMatchObject({
			name: "SessionClosedError",
			failure: session.state().failure,
		});
		expect(later?.rootCause()).toBe(session.state().failure);
		expect(later?.hasNoSideEffects()).toBe(true);
		expect(later?.isRetryable()).toBe(false);
		await waitFor(() => server.open() === 0);
		await expect(stream.appendSession()).rejects.toMatchObject({
			name: "ClientClosedError",
		});
		expect(server.requests()).toBe(2);
	},
	TEST_TIMEOUT_MS,
);

it("client close rejects producer records still waiting for the linger timer", async () => {
	const client = new S2({ accessToken: "test" });
	const stream = client
		.basin("test-basin")
		.stream("events", { forceTransport: "fetch" });
	const producer = await stream.producer({ lingerMillis: 60_000 });
	const ticket = await producer.submit(
		AppendRecord.string({ body: "waiting" }),
	);
	client.close();
	await expect(withinDeadline(ticket.ack())).rejects.toMatchObject({
		name: "SessionClosedError",
		cause: { name: "AbortedError" },
	});
	await expect(
		producer.submit(AppendRecord.string({ body: "later" })),
	).rejects.toMatchObject({
		name: "SessionClosedError",
		failure: { name: "AbortedError" },
	});
	await expect(withinDeadline(producer.close())).rejects.toMatchObject({
		name: "AbortedError",
	});
});

const CASES = [
	{ when: "before readSession()", requests: 0 },
	{ when: "right after readSession() is called", requests: 0 },
	{ when: "while the server holds the response", requests: 1 },
	{ when: "while the session waits at the tail", requests: 1 },
] as const;

/**
 * Issue #405: an s2s read session never saw an abort that came before its
 * HTTP/2 stream was set up, and ended quietly on a later one, while the fetch
 * transport rejected with the cancellation error. Whenever the signal aborts,
 * the session must end with that error, without retrying, on both transports.
 */
describe.each(TRANSPORTS)(
	"Issue #405: aborting a %s read session",
	(transport) => {
		it.each(CASES)(
			"ends with ABORTED when the signal aborts $when",
			async ({ when, requests }) => {
				const server = await startSessionServer(transport, {
					reads:
						when === "while the server holds the response" ? "hold" : "batch",
				});
				const stream = streamOn(server, transport);
				const controller = new AbortController();

				if (when === "before readSession()") controller.abort();
				const opening = stream.readSession(FROM_START, {
					signal: controller.signal,
				});
				if (when === "right after readSession() is called") controller.abort();
				const reading = opening.then(async (session) => {
					for await (const _ of session) {
						setTimeout(() => controller.abort(), 10);
					}
				});

				if (when === "while the server holds the response") {
					await waitFor(() => server.requests() === 1);
					controller.abort();
				}
				await expect(withinDeadline(reading)).rejects.toMatchObject(ABORTED);
				expect(server.requests()).toBe(requests);
			},
			TEST_TIMEOUT_MS,
		);
	},
);

/** Runs `fn` as in browsers where streams are not async iterable. */
async function withoutNativeIteration<T>(fn: () => Promise<T>): Promise<T> {
	const proto = ReadableStream.prototype;
	const native = Object.getOwnPropertyDescriptors(proto);
	Reflect.deleteProperty(proto, "values");
	Reflect.deleteProperty(proto, Symbol.asyncIterator);
	try {
		return await fn();
	} finally {
		Object.defineProperties(proto, native);
	}
}

it.each([false, true])(
	"iterates a read session the same without native stream iteration (preventCancel: %s)",
	async (preventCancel) => {
		const stream = streamOn(await startSessionServer("s2s"), "s2s");
		const run = async () => {
			const session = await stream.readSession(FROM_START);
			const iterate = session[Symbol.asyncIterator] as (options: {
				preventCancel: boolean;
			}) => Required<AsyncIterator<unknown>>;
			const iterator = iterate.call(session, { preventCancel });
			const results = [
				await iterator.next(),
				await iterator.return("value"),
				await iterator.return(),
				await iterator.next(),
			];
			expect(session.isOpen()).toBe(preventCancel);
			await session.cancel();
			return results;
		};

		expect(await withoutNativeIteration(run)).toEqual(await run());
	},
);

/**
 * An abort errors the session's stream at once, and cancelling an errored
 * stream rejects. Closing a session that has already ended must do nothing
 * instead, so that cleanup never throws the abort or replaces the caller's own
 * error. Only reading reports the abort.
 */
// spec: r1 R9, R9d
describe.each(TRANSPORTS)("closing an aborted %s read session", (transport) => {
	type Session = ReadableStream<unknown> &
		AsyncIterable<unknown> & { values(): AsyncIterable<unknown> };
	const closers: Record<
		string,
		(session: Session, abort: () => void) => Promise<unknown>
	> = {
		"leaving a loop": async (session, abort) => {
			for await (const _ of session) {
				abort();
				return;
			}
		},
		"leaving a loop without native stream iteration": (session, abort) =>
			withoutNativeIteration(async () => {
				for await (const _ of session.values()) {
					abort();
					return;
				}
			}),
		"reader.cancel()": async (session, abort) => {
			const reader = session.getReader();
			await reader.read();
			abort();
			await reader.cancel();
			reader.releaseLock();
		},
		"cancel()": async (session, abort) => {
			const reader = session.getReader();
			await reader.read();
			reader.releaseLock();
			abort();
			await session.cancel();
		},
	};

	it.each(Object.keys(closers))(
		"%s is quiet and later reads still fail",
		async (closer) => {
			const server = await startSessionServer(transport);
			const stream = streamOn(server, transport);
			for (const open of ["readSession", "readBatchSession"] as const) {
				const controller = new AbortController();
				const session = (await stream[open](FROM_START, {
					signal: controller.signal,
				})) as unknown as Session;
				const closed = closers[closer]!(session, () => controller.abort());

				await expect(withinDeadline(closed)).resolves.toBeUndefined();
				await expect(
					withinDeadline(session.getReader().read()),
				).rejects.toMatchObject(ABORTED);
				await waitFor(() => server.open() === 0);
			}
		},
		TEST_TIMEOUT_MS,
	);
});

/**
 * Issue #142: a read session left its listener on the caller's signal after
 * it ended, so a long-lived signal shared by many sessions collected them.
 */
describe.each(TRANSPORTS)("Issue #142: a %s read session", (transport) => {
	it(
		"removes its listener from the caller's signal when it ends",
		async () => {
			const stream = streamOn(await startSessionServer(transport), transport);
			const signal = new AbortController().signal;

			const session = await stream.readSession(FROM_START, { signal });
			expect(getEventListeners(signal, "abort")).toHaveLength(1);
			for await (const _ of session) break;

			await waitFor(() => getEventListeners(signal, "abort").length === 0);
		},
		TEST_TIMEOUT_MS,
	);
});

/**
 * Disposing a read session while a reader held it threw "ReadableStream is
 * locked" and left the session open. It must end the session, failing the
 * held reader's pending read and closing the request.
 */
describe.each(TRANSPORTS)("disposing a %s read session", (transport) => {
	it(
		"ends it while a reader holds it",
		async () => {
			const server = await startSessionServer(transport);
			const stream = streamOn(server, transport);
			const session = await stream.readSession(FROM_START);
			const reader = session.getReader();
			await reader.read();
			const pending = reader.read();

			await session[Symbol.asyncDispose]();
			await expect(withinDeadline(pending)).rejects.toMatchObject(ABORTED);
			await waitFor(() => server.open() === 0);
		},
		TEST_TIMEOUT_MS,
	);
});

const record = () => AppendInput.create([AppendRecord.string({ body: "b" })]);

/** An append session on `server` that aborts with the returned controller. */
async function abortableSession(
	server: SessionServer,
	transport: SessionTransports,
	options?: { retry?: RetryConfig },
) {
	const controller = new AbortController();
	const session = await streamOn(
		server,
		transport,
		options?.retry,
	).appendSession(undefined, { signal: controller.signal });
	return { controller, session };
}

/**
 * Issue #406: `S2Stream.close()` with sessions open never settled on s2s when
 * the handle was the endpoint's last pool user, since a graceful HTTP/2 close
 * waits for open streams, and resolved at once otherwise. No transport ended
 * the sessions opened from the handle. It must end them, then settle, whether
 * or not another handle shares the connection, and leave that handle's
 * sessions alone.
 */
describe.each(TRANSPORTS)(
	"Issue #406: closing a %s stream handle",
	(transport) => {
		it.each([
			{ others: "no other handle on the endpoint", otherHandle: false },
			{ others: "another handle reading on the endpoint", otherHandle: true },
		])(
			"ends its sessions and settles with $others",
			async ({ otherHandle }) => {
				const server = await startSessionServer(transport);
				let otherRecords: AsyncIterator<unknown> | undefined;
				if (otherHandle) {
					const other = streamOn(server, transport);
					otherRecords = (await other.readSession(FROM_START))[
						Symbol.asyncIterator
					]();
					await otherRecords.next();
				}
				const stream = streamOn(server, transport);
				const records = (await stream.readSession(FROM_START))[
					Symbol.asyncIterator
				]();
				await records.next();
				const appends = await stream.appendSession();
				await (await appends.submit(record())).ack();

				await withinDeadline(stream.close());
				await expect(withinDeadline(records.next())).rejects.toBeInstanceOf(
					AbortedError,
				);
				await expect(appends.submit(record())).rejects.toBeInstanceOf(
					SessionClosedError,
				);
				if (otherRecords) {
					// Still waiting at the tail: neither failed nor reconnected.
					const outcome = await Promise.race([
						otherRecords.next().then(
							() => "delivered",
							(error) => `failed: ${error}`,
						),
						sleep(100).then(() => "waiting"),
					]);
					expect(outcome).toBe("waiting");
				}
			},
			TEST_TIMEOUT_MS,
		);

		// A read that reached its limit has fetched every record, but the reader
		// has not taken them all yet.
		it(
			"ends a read session whose records are fetched but not yet read",
			async () => {
				const server = await startSessionServer(transport, {
					reads: "bounded",
				});
				const stream = streamOn(server, transport);
				const records = (
					await stream.readSession({
						...FROM_START,
						stop: { limits: { count: 2 } },
					})
				)[Symbol.asyncIterator]();
				await records.next();
				// Wait for the read to end, by which time both records were fetched.
				await waitFor(() => server.open() === 0);

				await withinDeadline(stream.close());
				await expect(withinDeadline(records.next())).rejects.toBeInstanceOf(
					AbortedError,
				);
			},
			TEST_TIMEOUT_MS,
		);

		// A failed read must not keep its stream open: the server still holds it.
		it(
			"settles after one of its read sessions failed",
			async () => {
				const server = await startSessionServer(transport, {
					reads: "malformed",
				});
				const stream = streamOn(server, transport);

				const session = await stream.readSession(FROM_START);
				await expect(
					withinDeadline(session[Symbol.asyncIterator]().next()),
				).rejects.toBeInstanceOf(S2Error);
				await withinDeadline(stream.close());
			},
			TEST_TIMEOUT_MS,
		);
	},
);

// spec: r1 A3b, A8a
it.each(TRANSPORTS)(
	"closing a %s stream drains its producer's partial batch",
	async (transport) => {
		const server = await startSessionServer(transport);
		const stream = streamOn(server, transport);
		const producer = await stream.producer({ lingerMillis: 60_000 });
		const ticket = await producer.submit(AppendRecord.string({ body: "last" }));
		expect(server.requests()).toBe(0);
		await withinDeadline(stream.close());
		await withinDeadline(ticket.ack());
		await withinDeadline(producer.close());
		expect(server.requests()).toBe(1);
	},
);

// spec: r1 A8c
it("aborting an idle producer closes its writer before it can accept a record", async () => {
	const server = await startSessionServer("fetch");
	const controller = new AbortController();
	const producer = await streamOn(server, "fetch").producer(undefined, {
		signal: controller.signal,
	});
	const writer = producer.writable.getWriter();
	controller.abort();
	const write = writer.write(AppendRecord.string({ body: "a" }));
	await expect(withinDeadline(write)).rejects.toBeInstanceOf(
		SessionClosedError,
	);
	await withinDeadline(producer.close());
	expect(server.requests()).toBe(0);
});

// spec: r1 A8c
it("closes an idle producer when the signal aborts before a queued write is accepted", async () => {
	const server = await startSessionServer("fetch");
	const { controller, session } = await abortableSession(server, "fetch");
	// Construct synchronously so the first write is queued before the sink starts.
	const producer = new Producer(new Batcher(), session);
	const writer = producer.writable.getWriter();
	const write = writer.write(AppendRecord.string({ body: "a" }));
	controller.abort();
	await expect(withinDeadline(write)).rejects.toBeInstanceOf(
		SessionClosedError,
	);
	await withinDeadline(producer.close());
	expect(server.requests()).toBe(0);
});

/**
 * Issue #410: an s2s append session mistook its signal's abort for a dropped
 * connection, and reconnected. On both transports, an abort must fail inflight
 * appends with `ABORTED` and later ones with `SESSION_CLOSED`, without
 * reconnecting.
 */
describe.each(TRANSPORTS)(
	"Issue #410: aborting a %s append session",
	(transport) => {
		it(
			"rejects appendSession() when the signal has already aborted",
			async () => {
				const server = await startSessionServer(transport);

				await expect(
					streamOn(server, transport).appendSession(undefined, {
						signal: AbortSignal.abort(),
					}),
				).rejects.toMatchObject(ABORTED);
				expect(server.requests()).toBe(0);
			},
			TEST_TIMEOUT_MS,
		);

		// spec: r1 A8c
		it(
			"closes cleanly and rejects later appends when aborted after an ack",
			async () => {
				const server = await startSessionServer(transport, {
					appends: "open",
				});
				const { controller, session } = await abortableSession(
					server,
					transport,
				);
				await (await session.submit(record())).ack();

				controller.abort();
				await expect(
					withinDeadline(session.submit(record())),
				).rejects.toMatchObject(SESSION_CLOSED);
				await withinDeadline(session.close());
				expect(session.state().failure).toBeUndefined();
				const reader = session.readable.getReader();
				expect((await withinDeadline(reader.read())).done).toBe(true);
				// Cancelled, not left for the server to end.
				await waitFor(() => server.open() === 0);
				expect(server.requests()).toBe(1);
				expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
			},
			TEST_TIMEOUT_MS,
		);

		it(
			"cancels an append the server has not acked",
			async () => {
				const server = await startSessionServer(transport, {
					appends: "hold",
				});
				const { controller, session } = await abortableSession(
					server,
					transport,
				);
				const ack = (await session.submit(record())).ack();
				await waitFor(() => server.requests() === 1);

				controller.abort();
				await expect(withinDeadline(ack)).rejects.toMatchObject(ABORTED);
				await expect(session.readable.getReader().read()).rejects.toBe(
					session.state().failure,
				);
				await waitFor(() => server.open() === 0);
				expect(server.requests()).toBe(1);
			},
			TEST_TIMEOUT_MS,
		);
	},
);

/**
 * Issue #378: a failed append session rejected later batches with its own
 * error, so a batch never sent could be reported as
 * `IndefiniteAppendError`. As in the Go SDK, only the batches it held
 * get its error, and the rest `SESSION_CLOSED`. So do a Producer's records.
 */
describe.each(TRANSPORTS)(
	"Issue #378: a failed %s append session",
	(transport) => {
		it(
			"rejects later batches as closed",
			async () => {
				const server = await startSessionServer(transport, {
					appends: "fail",
				});
				const session = await streamOn(server, transport).appendSession();
				const sent = (await session.submit(record())).ack();
				await expect(withinDeadline(sent)).rejects.toBeInstanceOf(
					IndefiniteAppendError,
				);

				await expect(session.submit(record())).rejects.toMatchObject(
					SESSION_CLOSED,
				);
			},
			TEST_TIMEOUT_MS,
		);

		it(
			"gives its error only to the Producer records it accepted",
			async () => {
				const server = await startSessionServer(transport, {
					appends: "hold",
				});
				const controller = new AbortController();
				const producer = await streamOn(server, transport).producer(
					{ lingerMillis: 60_000, maxBatchBytes: 20 },
					{ signal: controller.signal },
				);
				// The first record fills its batch. The second is still lingering at abort.
				const sent = await producer.submit(
					AppendRecord.string({ body: "first-batch!" }),
				);
				await waitFor(() => server.requests() === 1);
				const unsent = await producer.submit(
					AppendRecord.string({ body: "b" }),
				);

				controller.abort();
				const [sentError, unsentError] = await withinDeadline(
					Promise.all([rejectionOf(sent.ack()), rejectionOf(unsent.ack())]),
				);
				expect(sentError).toMatchObject(ABORTED);
				expect(unsentError).toMatchObject(SESSION_CLOSED);
			},
			TEST_TIMEOUT_MS,
		);
	},
);

/**
 * Fetch sends one append at a time, so a batch can wait unsent in its queue.
 * It cannot have taken effect: noSideEffects must still retry it, and a
 * failed session must reject it as closed.
 */
describe("a batch fetch queued but never sent", () => {
	it(
		"is retried under noSideEffects",
		async () => {
			const server = await startSessionServer("fetch", { appends: "busy" });
			const { controller, session } = await abortableSession(server, "fetch", {
				retry: { appendRetryPolicy: "noSideEffects" },
			});
			await session.submit(record());
			await waitFor(() => server.requests() === 1);
			await session.submit(record());
			server.release?.();
			// The second 429 also fails the queued batch.
			await waitFor(() => server.requests() === 3);
			controller.abort();
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"rejects as closed when the session aborts",
		async () => {
			const server = await startSessionServer("fetch", { appends: "hold" });
			const { controller, session } = await abortableSession(server, "fetch");
			const sent = (await session.submit(record())).ack();
			await waitFor(() => server.requests() === 1);
			const queued = (await session.submit(record())).ack();

			controller.abort();
			const [sentError, queuedError] = await withinDeadline(
				Promise.all([rejectionOf(sent), rejectionOf(queued)]),
			);
			expect(sentError).toMatchObject(ABORTED);
			expect(queuedError).toMatchObject(SESSION_CLOSED);
			expect(queuedError?.cause).toMatchObject(ABORTED);
			expect(queuedError?.hasNoSideEffects()).toBe(true);
		},
		TEST_TIMEOUT_MS,
	);
});

/**
 * `fetch` rejects with whatever reason the caller passed to `abort()`, so a
 * one-shot request aborted with a reason used to fail with status 0 instead
 * of `ABORTED`.
 */
describe("aborting a one-shot request", () => {
	it(
		"fails with ABORTED whatever reason abort() is given",
		async () => {
			const server = await startSessionServer("fetch", { reads: "hold" });
			const stream = streamOn(server, "fetch");
			const controller = new AbortController();

			const tail = stream.checkTail({ signal: controller.signal });
			await waitFor(() => server.requests() === 1);
			controller.abort("done");

			await expect(withinDeadline(tail)).rejects.toBeInstanceOf(AbortedError);
		},
		TEST_TIMEOUT_MS,
	);
});
