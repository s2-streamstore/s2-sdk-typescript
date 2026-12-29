import { describe, expect, it, vi } from "vitest";
import { Batcher } from "../batching.js";
import {
	AbortedError,
	ProtocolError,
	S2Error,
	ServerError,
	SessionClosedError,
	ValidationError,
} from "../error.js";
import {
	AppendInput,
	AppendRecord,
	type AppendSessionState,
	S2,
} from "../index.js";
import type { AppendResult, CloseResult } from "../lib/result.js";
import { err, ok, okClose } from "../lib/result.js";
import { RetryAppendSession } from "../lib/retry.js";
import {
	type AcksStream,
	type AppendRecord as AppendRecordType,
	type AppendSession,
	BatchSubmitTicket,
	type TransportAppendSession,
} from "../lib/stream/types.js";
import { ProducerImpl as Producer } from "../producer.js";
import type { AppendAck } from "../types.js";
import { waitFor, withinDeadline } from "./helpers.js";

function sessionState(failure?: S2Error): AppendSessionState {
	const counts = {
		unackedBytes: 0,
		unackedBatches: 0,
		ackedBatches: 0,
		lastAck: undefined,
	};
	return failure
		? { ...counts, status: "failed", failure }
		: { ...counts, status: "open", failure: undefined };
}

class MockAppendSession implements AppendSession {
	async flush() {}
	readonly readable = new ReadableStream<AppendAck>();
	readonly writable = new WritableStream<AppendInput>();
	private readonly acksStream: AcksStream =
		new ReadableStream<AppendAck>() as AcksStream;

	private readonly received: string[] = [];
	private seq = 0;
	private closed = false;

	async submit(input: AppendInput): Promise<BatchSubmitTicket> {
		if (this.closed) {
			throw new Error("session closed");
		}

		const batch = Array.isArray(input.records)
			? input.records
			: [input.records];
		for (const record of batch) {
			if (typeof record.body !== "string") {
				throw new Error("expected string body in test harness");
			}
			this.received.push(record.body);
		}

		const ack: AppendAck = {
			start: { seqNum: this.seq, timestamp: 0 },
			end: { seqNum: this.seq + batch.length, timestamp: 0 },
			tail: { seqNum: this.seq + batch.length, timestamp: 0 },
		};

		this.seq += batch.length;

		return new BatchSubmitTicket(Promise.resolve(ack), 0, batch.length);
	}

	async close(): Promise<void> {
		this.closed = true;
	}

	acks(): AcksStream {
		return this.acksStream;
	}

	state = sessionState;

	async [Symbol.asyncDispose](): Promise<void> {
		await this.close();
	}

	getValues(): string[] {
		return this.received;
	}
}

class AsyncMockAppendSession implements AppendSession {
	async flush() {}
	readonly readable = new ReadableStream<AppendAck>();
	readonly writable = new WritableStream<AppendInput>();
	private readonly acksStream: AcksStream =
		new ReadableStream<AppendAck>() as AcksStream;

	private readonly received: string[] = [];
	private seq = 0;
	private closed = false;
	private callCount = 0;

	async submit(input: AppendInput): Promise<BatchSubmitTicket> {
		if (this.closed) {
			throw new Error("session closed");
		}

		const batch = Array.isArray(input.records)
			? input.records
			: [input.records];
		for (const record of batch) {
			if (typeof record.body !== "string") {
				throw new Error("expected string body in test harness");
			}
		}

		const submitDelay = this.callCount === 0 ? 10 : 0;
		this.callCount += 1;
		const ackDelay = submitDelay + 5;

		return new Promise<BatchSubmitTicket>((resolve) => {
			setTimeout(() => {
				const start = this.seq;
				for (const record of batch) {
					this.received.push(record.body as string);
				}
				this.seq += batch.length;
				const ackPromise = new Promise<AppendAck>((ackResolve) => {
					setTimeout(() => {
						ackResolve({
							start: { seqNum: start, timestamp: 0 },
							end: { seqNum: this.seq, timestamp: 0 },
							tail: { seqNum: this.seq, timestamp: 0 },
						});
					}, ackDelay);
				});
				resolve(new BatchSubmitTicket(ackPromise, 0, batch.length));
			}, submitDelay);
		});
	}

	async close(): Promise<void> {
		this.closed = true;
	}

	acks(): AcksStream {
		return this.acksStream;
	}

	state = sessionState;

	async [Symbol.asyncDispose](): Promise<void> {
		await this.close();
	}

	getValues(): string[] {
		return this.received;
	}
}

type Deferred<T> = {
	promise: Promise<T>;
	resolve: (value: T) => void;
	reject: (reason: unknown) => void;
};

function deferred<T>(): Deferred<T> {
	let resolve!: (value: T) => void;
	let reject!: (reason: unknown) => void;
	const promise = new Promise<T>((resolvePromise, rejectPromise) => {
		resolve = resolvePromise;
		reject = rejectPromise;
	});
	return { promise, resolve, reject };
}

type PendingSubmission = {
	input: AppendInput;
	ack: Deferred<AppendAck>;
};

class ControlledAppendSession implements AppendSession {
	async flush() {}
	readonly readable = new ReadableStream<AppendAck>();
	readonly writable = new WritableStream<AppendInput>();
	private readonly acksStream = new ReadableStream<AppendAck>() as AcksStream;
	private readonly pendingSubmissions: PendingSubmission[] = [];
	private readonly submissionWaiters: Array<
		(submission: PendingSubmission) => void
	> = [];
	private readonly submitFailure?: { submitNumber: number; error: S2Error };

	submissionCount = 0;

	constructor(submitFailure?: { submitNumber: number; error: S2Error }) {
		this.submitFailure = submitFailure;
	}

	async submit(input: AppendInput): Promise<BatchSubmitTicket> {
		const submission = { input, ack: deferred<AppendAck>() };
		this.submissionCount += 1;
		const waiter = this.submissionWaiters.shift();
		if (waiter) {
			waiter(submission);
		} else {
			this.pendingSubmissions.push(submission);
		}

		if (this.submitFailure?.submitNumber === this.submissionCount) {
			await new Promise<void>((resolve) => setTimeout(resolve, 0));
			throw this.submitFailure.error;
		}

		return new BatchSubmitTicket(
			submission.ack.promise,
			0,
			input.records.length,
		);
	}

	nextSubmission(): Promise<PendingSubmission> {
		const submission = this.pendingSubmissions.shift();
		if (submission) {
			return Promise.resolve(submission);
		}
		return new Promise((resolve) => this.submissionWaiters.push(resolve));
	}

	async close(): Promise<void> {}

	acks(): AcksStream {
		return this.acksStream;
	}

	state() {
		return sessionState(this.submitFailure?.error);
	}

	async [Symbol.asyncDispose](): Promise<void> {
		await this.close();
	}
}

function makeAck(startSeqNum: number, recordCount: number): AppendAck {
	return {
		start: { seqNum: startSeqNum, timestamp: 0 },
		end: { seqNum: startSeqNum + recordCount, timestamp: 0 },
		tail: { seqNum: startSeqNum + recordCount, timestamp: 0 },
	};
}

async function expectPending(promise: Promise<unknown>): Promise<void> {
	const pending = Symbol("pending");
	const state = await Promise.race([
		promise.then(
			() => "fulfilled" as const,
			() => "rejected" as const,
		),
		new Promise<typeof pending>((resolve) =>
			setTimeout(() => resolve(pending), 10),
		),
	]);
	expect(state).toBe(pending);
}

describe("Producer", () => {
	// spec: r1 A8a
	it("canceling the ack reader flushes a partial batch and waits for its ack", async () => {
		const session = new ControlledAppendSession();
		const producer = new Producer(
			new Batcher({ lingerMillis: 60_000 }),
			session,
		);
		const ticket = await producer.submit(AppendRecord.string({ body: "a" }));
		const cancel = producer.readable.cancel();
		const batch = await withinDeadline(session.nextSubmission());
		await expectPending(cancel);
		batch.ack.resolve(makeAck(0, 1));
		await withinDeadline(cancel);
		expect((await ticket.ack()).seqNum).toBe(0);
	});

	it("preserves record order when batching", async () => {
		const session = new MockAppendSession();
		const producer = new Producer(
			new Batcher({ lingerMillis: 0, maxBatchRecords: 5 }),
			session,
		);

		const total = 100;
		for (let i = 0; i < total; i++) {
			await producer.submit(AppendRecord.string({ body: `rec-${i}` }));
		}

		await producer.close();

		expect(session.getValues()).toEqual(
			Array.from({ length: total }, (_v, i) => `rec-${i}`),
		);
	});

	it("takes each record at submit or write, before the batch flushes", async () => {
		const session = new MockAppendSession();
		const producer = new Producer(
			new Batcher({ lingerMillis: 60_000 }),
			session,
		);
		const record = { body: "one", meteredBytes: 1 };
		const first = producer.submit(record);
		record.body = "two";
		await first;
		const writer = producer.writable.getWriter();
		const second = writer.write(record);
		record.body = "three";
		const third = writer.write(record);
		record.body = "reused";
		await withinDeadline(Promise.all([second, third, writer.close()]));
		expect(session.getValues()).toEqual(["one", "two", "three"]);
	});

	it("rejects only the submit of an invalid hand-built record", async () => {
		const session = new MockAppendSession();
		const producer = new Producer(
			new Batcher({ lingerMillis: 10, maxBatchRecords: 3 }),
			session,
		);

		await producer.submit(AppendRecord.string({ body: "a" }));
		await expect(
			producer.submit({
				body: "bad",
				timestamp: Number.NaN,
				meteredBytes: 11,
			} as AppendRecordType),
		).rejects.toBeInstanceOf(S2Error);
		await producer.submit(AppendRecord.string({ body: "b" }));
		await withinDeadline(producer.close());

		expect(session.getValues()).toEqual(["a", "b"]);
	});

	it("waits for appendSession submissions to preserve ordering", async () => {
		const session = new AsyncMockAppendSession();
		const producer = new Producer(
			new Batcher({
				lingerMillis: 0,
				maxBatchRecords: 2,
				matchSeqNum: 0,
			}),
			session,
		);

		const submissions = [];
		for (let i = 0; i < 4; i++) {
			submissions.push(
				producer.submit(AppendRecord.string({ body: `rec-${i}` })),
			);
		}
		await Promise.all(submissions);

		await producer.close();
		await waitFor(() => session.getValues().length === 4);

		expect(session.getValues()).toEqual(["rec-0", "rec-1", "rec-2", "rec-3"]);
	});

	it("flush emits the current partial batch and waits for all prior acks", async () => {
		const session = new ControlledAppendSession();
		const producer = new Producer(
			new Batcher({
				lingerMillis: 60_000,
				maxBatchRecords: 2,
			}),
			session,
		);

		const tickets = await Promise.all([
			producer.submit(AppendRecord.string({ body: "a" })),
			producer.submit(AppendRecord.string({ body: "b" })),
			producer.submit(AppendRecord.string({ body: "c" })),
		]);
		const fullBatchSubmission = await session.nextSubmission();
		const flushPromise = producer.flush();
		const partialBatchSubmission = await session.nextSubmission();

		expect(fullBatchSubmission.input.records).toHaveLength(2);
		expect(partialBatchSubmission.input.records).toHaveLength(1);

		const fullBatchAck = makeAck(41, 2);
		fullBatchSubmission.ack.resolve(fullBatchAck);
		await Promise.all([tickets[0].ack(), tickets[1].ack()]);
		await expectPending(flushPromise);

		const partialBatchAck = makeAck(43, 1);
		partialBatchSubmission.ack.resolve(partialBatchAck);
		await flushPromise;

		const recordAcks = await Promise.all(tickets.map((ticket) => ticket.ack()));
		expect(recordAcks.map((ack) => ack.seqNum)).toEqual([41, 42, 43]);
		expect(recordAcks[0]?.batch).toBe(fullBatchAck);
		expect(recordAcks[1]?.batch).toBe(fullBatchAck);
		expect(recordAcks[2]?.batch).toBe(partialBatchAck);

		await producer.close();
	});

	it("flush is reusable, does nothing when empty, and excludes later submissions", async () => {
		const session = new ControlledAppendSession();
		const producer = new Producer(
			new Batcher({
				lingerMillis: 60_000,
				maxBatchRecords: 100,
			}),
			session,
		);

		await producer.flush();
		expect(session.submissionCount).toBe(0);

		const firstTicket = await producer.submit(
			AppendRecord.string({ body: "before" }),
		);
		const firstFlushPromise = producer.flush();
		const firstSubmission = await session.nextSubmission();
		const laterTicketPromise = producer.submit(
			AppendRecord.string({ body: "after" }),
		);

		firstSubmission.ack.resolve(makeAck(0, 1));
		await firstFlushPromise;
		const laterTicket = await laterTicketPromise;
		expect((await firstTicket.ack()).seqNum).toBe(0);
		expect(session.submissionCount).toBe(1);

		const secondFlushPromise = producer.flush();
		const secondSubmission = await session.nextSubmission();
		secondSubmission.ack.resolve(makeAck(1, 1));
		await secondFlushPromise;
		expect((await laterTicket.ack()).seqNum).toBe(1);

		await producer.close();
	});

	it.each(["submit", "ack"] as const)(
		"flush propagates %s failures from prior submissions",
		async (failurePhase) => {
			const error = new ServerError({
				message: `${failurePhase} failed`,
				status: 412,
			});
			const session = new ControlledAppendSession(
				failurePhase === "submit" ? { submitNumber: 2, error } : undefined,
			);
			const producer = new Producer(
				new Batcher({
					lingerMillis: 60_000,
					maxBatchRecords: 1,
				}),
				session,
			);

			const firstTicket = await producer.submit(
				AppendRecord.string({ body: "first" }),
			);
			const secondTicket = await producer.submit(
				AppendRecord.string({ body: "second" }),
			);
			const firstSubmission = await session.nextSubmission();
			const failingSubmission = await session.nextSubmission();
			const flushPromise = producer.flush();
			// A failed session settles every batch it accepted.
			firstSubmission.ack.reject(error);
			if (failurePhase === "ack") {
				failingSubmission.ack.reject(error);
			}

			await Promise.all([
				expect(firstTicket.ack()).rejects.toBe(error),
				// Never sent if the session rejected its batch.
				failurePhase === "submit"
					? expect(secondTicket.ack()).rejects.toBeInstanceOf(
							SessionClosedError,
						)
					: expect(secondTicket.ack()).rejects.toBe(error),
				expect(flushPromise).rejects.toBe(error),
			]);
			await expect(producer.flush()).rejects.toBe(error);
			await expect(producer.close()).rejects.toBe(error);
		},
	);

	// spec: r1 A4, A7
	it("cuts the batch before later submissions even with writes queued", async () => {
		const session = new ControlledAppendSession();
		const producer = new Producer(
			new Batcher({ lingerMillis: 60_000 }),
			session,
		);
		const writer = producer.writable.getWriter();
		const record = (body: string) => AppendRecord.string({ body });
		await writer.write(record("accepted"));
		const writes = [writer.write(record("a")), writer.write(record("b"))];
		const first = producer.flush();
		const later = producer.submit(record("later"));
		const batch = await withinDeadline(session.nextSubmission());
		const bodies = batch.input.records.map((r) => r.body);
		expect(bodies).toContain("accepted");
		expect(bodies).not.toContain("later");
		expect(bodies).not.toContain("b");
		batch.ack.resolve(makeAck(0, bodies.length));
		await withinDeadline(first);
		await Promise.all([...writes, later]);
		const closing = writer.close();
		const rest = await withinDeadline(session.nextSubmission());
		expect(
			[...bodies, ...rest.input.records.map((r) => r.body)].sort(),
		).toEqual(["a", "accepted", "b", "later"]);
		rest.ack.resolve(makeAck(bodies.length, rest.input.records.length));
		await withinDeadline(closing);
	});

	it("direct close drains accepted records and rejects undispatched writes", async () => {
		const session = new MockAppendSession();
		const producer = new Producer(
			new Batcher({ lingerMillis: 60_000 }),
			session,
		);
		const writer = producer.writable.getWriter();
		await writer.write(AppendRecord.string({ body: "accepted" }));
		const queued = Promise.allSettled(
			["a", "b"].map((body) => writer.write(AppendRecord.string({ body }))),
		);
		await producer.close();
		expect((await queued)[1]).toMatchObject({
			status: "rejected",
			reason: { name: "SessionClosedError" },
		});
		expect(session.getValues()).toContain("accepted");
		expect(session.getValues()).not.toContain("b");
		await producer.flush();
	});

	it("an invalid writable record does not fail an accepted flush or close", async () => {
		const session = new MockAppendSession();
		const producer = new Producer(
			new Batcher({ maxBatchBytes: 16, lingerMillis: 60_000 }),
			session,
		);
		const writer = producer.writable.getWriter();
		await writer.write(AppendRecord.string({ body: "ok" }));
		await expect(
			writer.write(AppendRecord.string({ body: "too large" })),
		).rejects.toBeInstanceOf(ValidationError);
		await producer.flush();
		expect(session.getValues()).toEqual(["ok"]);
		await producer.close();
	});

	it.each<{
		name: string;
		session?: AppendSession;
		drop: (writer: WritableStreamDefaultWriter<AppendRecordType>) => void;
	}>([
		{
			name: "a write rejected after writer.close()",
			drop: (writer) => {
				void writer.write(AppendRecord.string({ body: "a" })).catch(() => {});
				void writer.close().catch(() => {});
				void writer.write(AppendRecord.string({ body: "x" })).catch(() => {});
			},
		},
		{
			name: "an abort with writes queued",
			drop: (writer) => {
				for (const body of ["a", "b", "c"]) {
					void writer.write(AppendRecord.string({ body })).catch(() => {});
				}
				void writer.abort("stop").catch(() => {});
			},
		},
		{
			name: "a failed sink write with writes queued",
			session: new ControlledAppendSession({
				submitNumber: 1,
				error: new ServerError({ message: "append failed", status: 500 }),
			}),
			drop: (writer) => {
				for (const body of ["a", "b", "c", "d", "e"]) {
					void writer.write(AppendRecord.string({ body })).catch(() => {});
				}
			},
		},
	])("close settles after $name", async ({ session, drop }) => {
		const producer = new Producer(
			new Batcher({ lingerMillis: 0, maxBatchRecords: 1 }),
			session ?? new MockAppendSession(),
		);
		drop(producer.writable.getWriter());

		await withinDeadline(producer.close().catch(() => {}));
	});

	it("close ends a pipe into the writable", async () => {
		const producer = new Producer(
			new Batcher({ lingerMillis: 0 }),
			new MockAppendSession(),
		);
		const piped = new ReadableStream<AppendRecordType>().pipeTo(
			producer.writable,
		);

		await producer.close();
		await expect(withinDeadline(piped)).rejects.toBeInstanceOf(
			SessionClosedError,
		);
	});

	describe("backpressure teardown with RetryAppendSession", () => {
		function createControllableTransport() {
			const sent: Array<{
				bodies: string[];
				ack: Deferred<AppendResult>;
			}> = [];
			const closeCalls: Array<{ cancel?: boolean } | undefined> = [];
			let seq = 0;

			const transport: TransportAppendSession = {
				submit(input, onSend) {
					onSend();
					const bodies = input.records.map((r) => String(r.body));
					const ack = deferred<AppendResult>();
					sent.push({ bodies, ack });
					return ack.promise;
				},
				async close(options): Promise<CloseResult> {
					closeCalls.push(options);
					return okClose();
				},
			};

			const ackNext = (index: number) => {
				const entry = sent[index];
				if (!entry) return;
				const start = seq;
				seq += entry.bodies.length;
				entry.ack.resolve(ok(makeAck(start, entry.bodies.length)));
			};

			return { transport, sent, closeCalls, ackNext };
		}

		// spec: r1 A6, A8a, A9
		it("publishes the closing batch before tickets or readers resume", async () => {
			const { transport, sent, ackNext } = createControllableTransport();
			const session = await RetryAppendSession.create(async () => transport);
			const producer = new Producer(
				new Batcher({ lingerMillis: 60_000 }),
				session,
			);
			const reader = producer.readable.getReader();
			const record = AppendRecord.string({ body: "x" });
			const first = await producer.submit(record);
			const last = await producer.submit(record);
			const pending = producer.state();
			expect(pending).toEqual({
				status: "open",
				failure: undefined,
				unackedBytes: 2 * record.meteredBytes,
				unackedRecords: 2,
				ackedRecords: 0,
				lastAck: undefined,
			});
			expect(session.state().unackedBatches).toBe(0);
			const closing = producer.close();
			expect(producer.state().status).toBe("closing");
			await waitFor(() => sent.length === 1);
			expect(session.state()).toMatchObject({
				unackedBatches: 1,
				unackedBytes: pending.unackedBytes,
			});
			const read = reader.read();
			ackNext(0);
			const ack = await first.ack();
			expect(producer.state()).toEqual({
				status: "closed",
				failure: undefined,
				unackedBytes: 0,
				unackedRecords: 0,
				ackedRecords: 2,
				lastAck: ack.batch,
			});
			expect((await read).value).toEqual({ seqNum: 0, batch: ack.batch });
			expect(await last.ack()).toEqual({ seqNum: 1, batch: ack.batch });
			expect(pending.unackedRecords).toBe(2);
			Object.assign(ack.batch.end, { seqNum: 99 });
			Object.assign(producer.state().lastAck!.end, { seqNum: 88 });
			await withinDeadline(closing);
			expect(producer.state().lastAck?.end.seqNum).toBe(2);
			expect(session.state().lastAck?.end.seqNum).toBe(2);
		});

		// spec: r1 A4c, A8a, A9
		it("drains a submit that had capacity even if close runs in the same turn", async () => {
			const { transport, sent, ackNext } = createControllableTransport();
			const session = await RetryAppendSession.create(async () => transport);
			const producer = new Producer(
				new Batcher({ lingerMillis: 60_000 }),
				session,
			);
			const submission = producer.submit(AppendRecord.string({ body: "x" }));
			expect(producer.state()).toMatchObject({
				status: "open",
				unackedRecords: 1,
				unackedBytes: 9,
			});
			const closing = producer.close();
			expect(producer.state().status).toBe("closing");
			await waitFor(() => sent.length === 1);
			ackNext(0);
			await withinDeadline(closing);
			expect((await (await submission).ack()).seqNum).toBe(0);
			expect(producer.state()).toMatchObject({
				status: "closed",
				unackedRecords: 0,
				ackedRecords: 1,
			});
		});

		// spec: r1 A6, A9
		it("delivers a valid ack before a protocol error in the same response", async () => {
			const { transport, sent, ackNext } = createControllableTransport();
			const session = await RetryAppendSession.create(async () => transport);
			const producer = new Producer(
				new Batcher({ maxBatchRecords: 1 }),
				session,
			);
			const ticket = await producer.submit(
				AppendRecord.string({ body: "one" }),
			);
			await waitFor(() => sent.length === 1);
			const read = producer.readable.getReader().read();
			ackNext(0);
			transport.onIdleEnd!(new ProtocolError("Unexpected ack"));

			const ack = await withinDeadline(ticket.ack());
			expect((await withinDeadline(read)).value).toEqual(ack);
			const failure = session.state().failure;
			expect(failure).toBeInstanceOf(ProtocolError);
			expect(producer.state()).toEqual({
				status: "failed",
				failure,
				ackedRecords: 1,
				lastAck: ack.batch,
				unackedRecords: 0,
				unackedBytes: 0,
			});
			await expect(producer.close()).rejects.toBe(failure);
		});

		// spec: r1 A4a, A4c, T8
		it.each(["session", "producer"])(
			"canceling a blocked %s submit admits the next record in order",
			async (kind) => {
				const { transport, sent, ackNext } = createControllableTransport();
				const limit = 1024 * 1024;
				const session = await RetryAppendSession.create(async () => transport, {
					maxUnackedBytes: limit,
				});
				const producer =
					kind === "producer"
						? new Producer(
								new Batcher({ maxBatchBytes: limit / 2, maxBatchRecords: 1 }),
								session,
							)
						: undefined;
				const submit = async (body: string, signal?: AbortSignal) => {
					const record = AppendRecord.string({ body });
					return producer
						? producer.submit(record, { signal })
						: session.submit(AppendInput.create([record]), { signal });
				};
				const full = "a".repeat(limit / 2 - 8);
				await expect(
					submit("skip", AbortSignal.abort()),
				).rejects.toBeInstanceOf(AbortedError);
				await submit(full);
				await submit("b");
				const controller = new AbortController();
				const blocked = submit(full, controller.signal);
				const linked = submit("skip", controller.signal);
				const next = submit("c");
				await expectPending(next);
				const reason = new Error("skip");
				controller.abort(reason);
				const [error, linkedError] = await withinDeadline(
					Promise.all([blocked.catch((e) => e), linked.catch((e) => e)]),
				);
				expect(linkedError).toBeInstanceOf(AbortedError);
				expect(error).toMatchObject({ name: "AbortedError", cause: reason });
				expect(error.hasNoSideEffects()).toBe(true);
				await withinDeadline(next);
				await waitFor(() => sent.length === 3);
				expect(sent.map(({ bodies }) => bodies[0]?.[0])).toEqual([
					"a",
					"b",
					"c",
				]);
				expect((producer ?? session).state().unackedBytes).toBe(limit / 2 + 18);
				ackNext(0);
				ackNext(1);
				ackNext(2);
				await withinDeadline((producer ?? session).close());
			},
		);

		it("withdraws a producer reservation while an earlier write is blocked", async () => {
			const { transport, sent, ackNext } = createControllableTransport();
			const session = await RetryAppendSession.create(async () => transport);
			// Hold the pump on its second submission so the third write cannot finish.
			const submitBatch = session.submitOwned.bind(session);
			const resume = deferred<void>();
			vi.spyOn(session, "submitOwned")
				.mockImplementationOnce(submitBatch)
				.mockImplementationOnce(async (...args) => {
					await resume.promise;
					return submitBatch(...args);
				});
			const producer = new Producer(
				new Batcher({ maxBatchRecords: 1 }),
				session,
			);
			const submit = (body: string, signal?: AbortSignal) =>
				producer.submit(AppendRecord.string({ body }), { signal });
			await submit("a");
			await submit("b");
			const third = submit("c");
			await waitFor(() => producer.state().unackedRecords === 3);
			await expectPending(third);
			const controller = new AbortController();
			const canceled = submit("skip", controller.signal);
			controller.abort();
			await expect(withinDeadline(canceled)).rejects.toBeInstanceOf(
				AbortedError,
			);
			resume.resolve();
			for (let i = 0; i < 3; i++) {
				await waitFor(() => sent.length > i);
				ackNext(i);
			}
			await withinDeadline(third);
			await withinDeadline(producer.flush());
			await withinDeadline(producer.close());
			expect(sent.map((entry) => entry.bodies)).toEqual([["a"], ["b"], ["c"]]);
		});

		// spec: r1 A7, T8
		it.each(["session", "producer"])(
			"canceling %s ack and flush waits preserves the batch and other waits",
			async (kind) => {
				const { transport, sent, ackNext } = createControllableTransport();
				const session = await RetryAppendSession.create(async () => transport);
				const producer =
					kind === "producer"
						? new Producer(new Batcher({ lingerMillis: 60_000 }), session)
						: undefined;
				const target = producer ?? session;
				const record = AppendRecord.string({ body: "ok" });
				const controller = new AbortController();
				const options = { signal: controller.signal };
				const ticket = producer
					? await producer.submit(record, options)
					: await session.submit(AppendInput.create([record]), options);
				const other = ticket.ack();
				const waits = [ticket.ack(options), target.flush(options)];
				const reason = new Error("stop waiting");
				controller.abort(reason);
				await Promise.all(
					waits.map((wait) =>
						expect(withinDeadline<unknown>(wait)).rejects.toMatchObject({
							name: "AbortedError",
							cause: reason,
						}),
					),
				);
				await expectPending(other);
				await waitFor(() => sent.length === 1);
				const flush = target.flush();
				await expectPending(flush);
				ackNext(0);
				await withinDeadline(flush);
				expect(await ticket.ack(options)).toBe(await other);
				await target.close();
				await target.flush();
				expect(sent).toHaveLength(1);
			},
		);

		// spec: r1 A7
		it("flush uses the accepted batch boundary and reports the session failure", async () => {
			const { transport, sent, ackNext } = createControllableTransport();
			const session = await RetryAppendSession.create(async () => transport);
			const batch = AppendInput.create([AppendRecord.string({ body: "a" })]);
			await session.flush();
			const first = await session.submit(batch);
			const before = session.flush();
			await session.submit(batch);
			const last = await session.submit(batch);
			const after = session.flush();
			await waitFor(() => sent.length === 3);
			await expectPending(before);
			ackNext(0);
			const error = new ServerError({
				message: "sequence mismatch",
				status: 412,
			});
			sent[1]!.ack.resolve(err(error));
			await withinDeadline(first.ack());
			await withinDeadline(before);
			await expect(after).rejects.toBeInstanceOf(ServerError);
			const state = session.state();
			expect(state).toMatchObject({
				status: "failed",
				failure: { status: 412 },
				unackedBytes: 0,
				unackedBatches: 0,
				ackedBatches: 1,
				lastAck: await first.ack(),
			});
			await expect(last.ack()).rejects.toBeInstanceOf(SessionClosedError);
			await expect(session.close()).rejects.toBe(session.state().failure);
			await expect(session.flush()).rejects.toBe(session.state().failure);
		});

		// spec: r1 C2, A4a, A7
		it("counts partial batches and grants freed bytes in submission order during flush", async () => {
			const { transport, sent, ackNext } = createControllableTransport();
			const limit = 1024 * 1024;
			const session = await RetryAppendSession.create(async () => transport, {
				maxUnackedBytes: limit,
			});
			const producer = new Producer(
				new Batcher({
					maxBatchBytes: limit / 2,
					lingerMillis: 60_000,
				}),
				session,
			);
			// Seven bytes left cannot hold even an empty record.
			const full = AppendRecord.string({ body: "x".repeat(limit / 2 - 8 - 7) });
			const small = AppendRecord.string({ body: "s".repeat(8) });
			await producer.submit(full);
			await waitFor(() => sent.length === 1);
			await producer.submit(small);
			const next = producer.submit(full);
			const last = producer.submit(small);
			await expectPending(next);
			await expectPending(last);
			expect(producer.state()).toMatchObject({
				unackedRecords: 2,
				unackedBytes: full.meteredBytes + small.meteredBytes,
			});

			const flush = producer.flush();
			await waitFor(() => sent.length === 2);
			ackNext(0);
			await withinDeadline(Promise.all([next, last]));
			await expectPending(flush);
			ackNext(1);
			await withinDeadline(flush);

			const close = producer.close();
			await waitFor(() => sent.length === 4);
			expect(sent.map(({ bodies }) => bodies[0]?.[0])).toEqual([
				"x",
				"s",
				"x",
				"s",
			]);
			ackNext(2);
			ackNext(3);
			await withinDeadline(close);
		});

		// spec: r1 C2, A4c, A8a
		it("holds five MiB by default and rejects waiting writes on close", async () => {
			const { transport, sent, ackNext } = createControllableTransport();
			const session = await RetryAppendSession.create(async () => transport);
			const producer = new Producer(new Batcher(), session);
			const full = AppendRecord.string({ body: "x".repeat(1024 * 1024 - 8) });
			for (let i = 0; i < 5; i++) await withinDeadline(producer.submit(full));
			await waitFor(() => sent.length === 5);
			const write = producer.writable.getWriter().write(full);
			await expectPending(write);
			const close = producer.close();
			await expect(withinDeadline(write)).rejects.toBeInstanceOf(
				SessionClosedError,
			);
			for (let i = 0; i < 5; i++) ackNext(i);
			await withinDeadline(close);
			expect(sent).toHaveLength(5);
		});

		// spec: r1 C2
		it("rejects an undersized producer budget before locking the batcher", async () => {
			const { transport } = createControllableTransport();
			const session = await RetryAppendSession.create(async () => transport, {
				maxUnackedBytes: 1024 * 1024,
			});
			const batcher = new Batcher({ maxBatchBytes: 512 * 1024 + 1 });
			expect(() => new Producer(batcher, session)).toThrow(ValidationError);
			expect(batcher.writable.locked).toBe(false);
			expect(batcher.readable.locked).toBe(false);
			await session.close();
		});

		// spec: r1 A8c
		it("streams only new acks and keeps them readable after an idle abort", async () => {
			const { transport, sent, ackNext } = createControllableTransport();
			const session = await RetryAppendSession.create(async () => transport);
			const producer = new Producer(
				new Batcher({ maxBatchRecords: 1 }),
				session,
			);
			const append = async (index: number) => {
				const ticket = await producer.submit(
					AppendRecord.string({ body: String(index) }),
				);
				await waitFor(() => sent.length === index + 1);
				ackNext(index);
				await withinDeadline(ticket.ack());
			};

			await append(0);
			const batches = session.acks().getReader();
			const records = producer.readable.getReader();
			await append(1);
			await withinDeadline(producer.writable.abort());
			await withinDeadline(producer.close());

			expect((await batches.read()).value?.start.seqNum).toBe(1);
			expect((await records.read()).value?.seqNum).toBe(1);
			expect((await batches.read()).done).toBe(true);
			expect((await records.read()).done).toBe(true);
		});

		// spec: r1 A8c
		it.each(["signal", "writable"] as const)(
			"closes cleanly when %s aborts immediately after reading the final session ack",
			async (trigger) => {
				const { transport, sent, ackNext } = createControllableTransport();
				const controller = new AbortController();
				const session = await RetryAppendSession.create(
					async () => transport,
					undefined,
					undefined,
					"s",
					{ signal: controller.signal },
				);
				const producer = new Producer(
					new Batcher({ maxBatchRecords: 1 }),
					session,
				);
				const batches = session.acks().getReader();
				const records = producer.readable.getReader();

				const ticket = await producer.submit(
					AppendRecord.string({ body: "only" }),
				);
				await waitFor(() => sent.length === 1);
				const batchRead = batches.read();
				ackNext(0);
				// Await directly without an extra Promise.race hop so abort runs in the
				// same microtask turn as the session reader resuming.
				await batchRead;

				if (trigger === "signal") {
					controller.abort();
					await expect(
						session.writable.getWriter().closed,
					).rejects.toMatchObject({
						name: "SessionClosedError",
						message: expect.stringContaining("appendSession (stream=s)"),
					});
				} else {
					await withinDeadline(producer.writable.abort());
				}

				await withinDeadline(producer.close());
				expect(session.state().failure).toBeUndefined();
				expect((await ticket.ack()).seqNum).toBe(0);
				expect((await records.read()).value?.seqNum).toBe(0);
				expect((await records.read()).done).toBe(true);
			},
		);

		it("keeps long linger and ack deadlines across timer boundaries", async () => {
			vi.useFakeTimers();
			try {
				const delay = 2 ** 31 + 1000;
				const { transport, sent, ackNext } = createControllableTransport();
				const session = await RetryAppendSession.create(
					async () => transport,
					{},
					{ maxAttempts: 1, requestTimeoutMillis: delay },
				);
				const producer = new Producer(
					new Batcher({ lingerMillis: delay }),
					session,
				);
				const ticket = await producer.submit(
					AppendRecord.string({ body: "a" }),
				);
				await vi.advanceTimersByTimeAsync(delay - 1);
				expect(sent).toHaveLength(0);
				await vi.advanceTimersByTimeAsync(1);
				expect(sent).toHaveLength(1);
				await vi.advanceTimersByTimeAsync(delay - 1);
				ackNext(0);
				await ticket.ack();
				await producer.close();
			} finally {
				vi.useRealTimers();
			}
		});

		it("writer.abort() under backpressure rejects a blocked write and cancels inflight retries", async () => {
			const { transport, sent, closeCalls, ackNext } =
				createControllableTransport();
			const limit = 1024 * 1024;
			const session = await RetryAppendSession.create(
				async () => transport,
				{ maxUnackedBytes: limit },
				{
					maxAttempts: 3,
					requestTimeoutMillis: 10_000,
					minBaseDelayMillis: 1,
					maxBaseDelayMillis: 1,
				},
			);
			const producer = new Producer(
				new Batcher({ lingerMillis: 60_000, maxBatchBytes: limit / 2 }),
				session,
			);
			const writer = producer.writable.getWriter();

			// One full batch and a partial batch leave just eight bytes free.
			const r1 = await producer.submit(
				AppendRecord.string({ body: "a".repeat(limit / 2 - 8) }),
			);
			await waitFor(() => sent.length === 1);
			const r2 = await producer.submit(
				AppendRecord.string({ body: "b".repeat(limit / 2 - 16) }),
			);
			const r3Write = writer.write(AppendRecord.string({ body: "r3" })).then(
				() => undefined,
				(err: unknown) => err,
			);
			await expectPending(r3Write);
			expect(producer.state().unackedBytes).toBe(limit - 8);

			const reason = Symbol("stop");
			await withinDeadline(writer.abort(reason));
			expect(producer.state()).toMatchObject({
				status: "failed",
				failure: { name: "AbortedError", cause: reason },
				unackedBytes: 0,
				unackedRecords: 0,
			});

			// Even if the transport later resolves r1, neither r2 nor r3 may be sent.
			ackNext(0);
			await new Promise((r) => setTimeout(r, 20));
			expect(sent).toHaveLength(1);
			expect(closeCalls).toContainEqual({ cancel: true });

			await expect(withinDeadline(r1.ack())).rejects.toMatchObject({
				name: "AbortedError",
				cause: reason,
			});
			await expect(withinDeadline(r2.ack())).rejects.toMatchObject({
				name: "SessionClosedError",
				cause: expect.objectContaining({ name: "AbortedError", cause: reason }),
			});
			expect(await withinDeadline(r3Write)).toMatchObject({
				name: "SessionClosedError",
				failure: { name: "AbortedError", cause: reason },
			});
			await expect(withinDeadline(producer.close())).rejects.toMatchObject({
				name: "AbortedError",
				cause: reason,
			});
		});

		it("pipeTo source error between writes aborts without appending the partial batch or masking the source error", async () => {
			const { transport, sent, ackNext } = createControllableTransport();
			const session = await RetryAppendSession.create(
				async () => transport,
				undefined,
				{
					maxAttempts: 3,
					requestTimeoutMillis: 10_000,
					minBaseDelayMillis: 1,
					maxBaseDelayMillis: 1,
				},
			);
			const producer = new Producer(
				new Batcher({ lingerMillis: 60_000, maxBatchBytes: 18 }),
				session,
			);

			const sourceError = new Error("upstream failed");
			let step = 0;
			const source = new ReadableStream<AppendRecordType>({
				async pull(controller) {
					step += 1;
					if (step === 1) {
						controller.enqueue(AppendRecord.string({ body: "first" }));
						return;
					}
					if (step === 2) {
						await waitFor(() => sent.length === 1);
						controller.enqueue(AppendRecord.string({ body: "r2" }));
						return;
					}
					await waitFor(() => producer.state().unackedRecords === 2);
					controller.error(sourceError);
				},
			});

			const piped = source.pipeTo(producer.writable);
			await expect(withinDeadline(piped)).rejects.toBe(sourceError);

			ackNext(0);
			await new Promise((r) => setTimeout(r, 20));
			expect(sent.map((entry) => entry.bodies)).toEqual([["first"]]);
			await expect(withinDeadline(producer.close())).rejects.toMatchObject({
				name: "AbortedError",
				cause: sourceError,
			});
		});

		it("flush failure rejects a partial batch while draining an accepted batch", async () => {
			const { transport, sent, ackNext } = createControllableTransport();
			const session = await RetryAppendSession.create(
				async () => transport,
				undefined,
				{ maxAttempts: 1, requestTimeoutMillis: 10_000 },
			);
			const batcher = new Batcher({ lingerMillis: 60_000, maxBatchBytes: 60 });
			const producer = new Producer(batcher, session);
			const r1 = await producer.submit(
				AppendRecord.string({ body: "a".repeat(52) }),
			);
			await waitFor(() => sent.length === 1);
			const r2 = await producer.submit(AppendRecord.string({ body: "b" }));
			const r3 = await producer.submit(AppendRecord.string({ body: "c" }));

			const flushError = new ProtocolError("batch flush failed");
			vi.spyOn(batcher, "flush").mockImplementationOnce(() => {
				throw flushError;
			});

			const flushPromise = producer.flush();
			await Promise.all([
				expect(withinDeadline(r2.ack())).rejects.toBeInstanceOf(
					SessionClosedError,
				),
				expect(withinDeadline(r3.ack())).rejects.toBeInstanceOf(
					SessionClosedError,
				),
			]);

			// Already-accepted r1 still drains cleanly.
			ackNext(0);
			await expect(withinDeadline(r1.ack())).resolves.toMatchObject({
				seqNum: 0,
			});
			await expect(withinDeadline(flushPromise)).rejects.toBe(flushError);
			await expect(withinDeadline(producer.close())).rejects.toBe(flushError);
			expect(sent.map((entry) => entry.bodies)).toEqual([["a".repeat(52)]]);
		});

		it("writer.abort() after a local failure cancels draining batches with the abort reason", async () => {
			const { transport, sent } = createControllableTransport();
			const session = await RetryAppendSession.create(
				async () => transport,
				undefined,
				{ maxAttempts: 3, requestTimeoutMillis: 10_000 },
			);
			const batcher = new Batcher({
				lingerMillis: 60_000,
				maxBatchRecords: 1,
			});
			const producer = new Producer(batcher, session);

			const r1 = await producer.submit(AppendRecord.string({ body: "r1" }));
			await waitFor(() => sent.length === 1);

			const flushError = new ProtocolError("batch flush failed");
			vi.spyOn(batcher, "flush").mockImplementationOnce(() => {
				throw flushError;
			});
			const flushPromise = producer.flush();
			await waitFor(() => (session as any).closing === true);

			// Escalate the stalled drain with writer.abort(): r1 must reject with the
			// caller's abort reason, while flush()/close() still report flushError.
			const abortReason = new Error("stop draining");
			const writer = producer.writable.getWriter();
			await withinDeadline(writer.abort(abortReason));

			await expect(withinDeadline(r1.ack())).rejects.toMatchObject({
				name: "AbortedError",
				cause: abortReason,
			});
			await expect(withinDeadline(flushPromise)).rejects.toBe(flushError);
			await expect(withinDeadline(producer.close())).rejects.toBe(flushError);
		});

		it("writer.abort() falls back to closing a custom AppendSession without a writable abort handler", async () => {
			const parkedSubmit = deferred<BatchSubmitTicket>();
			const customSession: AppendSession = {
				async flush() {},
				readable: new ReadableStream<AppendAck>(),
				writable: new WritableStream<AppendInput>(),
				submit: () => parkedSubmit.promise,
				close: async () => {
					parkedSubmit.reject(new SessionClosedError());
				},
				acks: () => new ReadableStream<AppendAck>() as AcksStream,
				state: sessionState,
				[Symbol.asyncDispose]: async () => {},
			};
			const producer = new Producer(
				new Batcher({ lingerMillis: 0, maxBatchRecords: 1 }),
				customSession,
			);

			const r1 = await producer.submit(AppendRecord.string({ body: "r1" }));
			await waitFor(() => (producer as any).inflightRecords.length === 0);

			const writer = producer.writable.getWriter();
			await withinDeadline(writer.abort("stop"));
			await expect(withinDeadline(r1.ack())).rejects.toBeInstanceOf(
				SessionClosedError,
			);
			await expect(withinDeadline(producer.close())).rejects.toMatchObject({
				name: "AbortedError",
				cause: "stop",
			});
		});
	});

	// spec: r1 A5d
	describe("blocked-dispatch batch packing (single-flight)", () => {
		const flushMicrotasks = async () => {
			for (let i = 0; i < 12; i++) await Promise.resolve();
		};

		function createSingleFlightTransport(options?: {
			singleFlight?: boolean;
			failFirstWith?: S2Error;
			initialSeq?: number;
		}) {
			const sent: Array<{
				bodies: string[];
				matchSeqNum?: number;
				fencingToken?: string;
				ack: Deferred<AppendResult>;
			}> = [];
			let seq = options?.initialSeq ?? 0;
			let failFirst = options?.failFirstWith;

			const makeTransport = (): TransportAppendSession => ({
				singleFlight: options?.singleFlight ?? true,
				submit(input, onSend) {
					onSend();
					const bodies = input.records.map((r) => String(r.body));
					const ack = deferred<AppendResult>();
					sent.push({
						bodies,
						matchSeqNum: input.matchSeqNum,
						fencingToken: input.fencingToken,
						ack,
					});
					if (failFirst) {
						const failure = failFirst;
						failFirst = undefined;
						ack.resolve(err(failure));
					}
					return ack.promise;
				},
				async close(): Promise<CloseResult> {
					return okClose();
				},
			});

			const ackAt = (index: number) => {
				const entry = sent[index];
				if (!entry) throw new Error(`no sent batch at index ${index}`);
				const start = seq;
				seq += entry.bodies.length;
				entry.ack.resolve(ok(makeAck(start, entry.bodies.length)));
			};

			return { makeTransport, sent, ackAt };
		}

		it.each([
			{ lingerMillis: 5, label: "default linger" },
			{ lingerMillis: 0, label: "zero linger" },
		])(
			"packs expired partial batches while blocked and dispatches immediately on idle ($label)",
			async ({ lingerMillis }) => {
				vi.useFakeTimers();
				try {
					const openGate = deferred<void>();
					const { makeTransport, sent, ackAt } = createSingleFlightTransport();
					const session = await RetryAppendSession.create(
						async () => {
							await openGate.promise;
							return makeTransport();
						},
						undefined,
						{ maxAttempts: 1, requestTimeoutMillis: 10_000 },
						"test-stream",
						{ singleFlight: true },
					);
					const producer = new Producer(new Batcher({ lingerMillis }), session);

					// First record starts the idle linger timer; once it fires, the batch
					// enters session.inflight even while the transport is still opening.
					const t0 = await producer.submit(AppendRecord.string({ body: "r0" }));
					await vi.advanceTimersByTimeAsync(lingerMillis);
					expect(session.state().unackedBatches).toBe(1);
					expect(sent).toHaveLength(0);

					// Subsequent records arrive past multiple linger intervals while the
					// first batch is still opening and in flight; they must coalesce into
					// a single partial batch instead of sealing singletons.
					const t1 = await producer.submit(AppendRecord.string({ body: "r1" }));
					await vi.advanceTimersByTimeAsync(lingerMillis + 25);
					const t2 = await producer.submit(AppendRecord.string({ body: "r2" }));
					await vi.advanceTimersByTimeAsync(lingerMillis + 25);
					expect(session.state().unackedBatches).toBe(1);

					openGate.resolve();
					await vi.advanceTimersByTimeAsync(0);
					expect(sent.map((e) => e.bodies)).toEqual([["r0"]]);

					const t3 = await producer.submit(AppendRecord.string({ body: "r3" }));
					await vi.advanceTimersByTimeAsync(lingerMillis + 25);
					expect(session.state().unackedBatches).toBe(1);

					// Acking the first batch makes the session idle and dispatches the
					// expired partial immediately (no extra timer advance).
					ackAt(0);
					await flushMicrotasks();
					expect(sent.map((e) => e.bodies)).toEqual([
						["r0"],
						["r1", "r2", "r3"],
					]);

					// Early ack before linger expires preserves the original deadline.
					if (lingerMillis > 0) {
						const t4 = await producer.submit(
							AppendRecord.string({ body: "r4" }),
						);
						await vi.advanceTimersByTimeAsync(2);
						ackAt(1);
						await flushMicrotasks();
						expect(sent).toHaveLength(2);
						await vi.advanceTimersByTimeAsync(lingerMillis - 2);
						expect(sent.map((e) => e.bodies)).toEqual([
							["r0"],
							["r1", "r2", "r3"],
							["r4"],
						]);
						ackAt(2);
						expect(await t4.ack()).toMatchObject({ seqNum: 4 });
					} else {
						ackAt(1);
					}

					const acks = await Promise.all([
						t0.ack(),
						t1.ack(),
						t2.ack(),
						t3.ack(),
					]);
					expect(acks.map((a) => a.seqNum)).toEqual([0, 1, 2, 3]);
					await producer.close();
				} finally {
					vi.useRealTimers();
				}
			},
		);

		it("does not defer linger on pipelined transports", async () => {
			vi.useFakeTimers();
			try {
				const { makeTransport, sent, ackAt } = createSingleFlightTransport({
					singleFlight: false,
				});
				const session = await RetryAppendSession.create(
					async () => makeTransport(),
					undefined,
					{ maxAttempts: 1, requestTimeoutMillis: 10_000 },
				);
				const producer = new Producer(
					new Batcher({ lingerMillis: 5 }),
					session,
				);

				const t0 = await producer.submit(AppendRecord.string({ body: "r0" }));
				await vi.advanceTimersByTimeAsync(5);
				const t1 = await producer.submit(AppendRecord.string({ body: "r1" }));
				await vi.advanceTimersByTimeAsync(5);
				expect(sent.map((e) => e.bodies)).toEqual([["r0"], ["r1"]]);

				ackAt(0);
				ackAt(1);
				expect((await t0.ack()).seqNum).toBe(0);
				expect((await t1.ack()).seqNum).toBe(1);
				await producer.close();
			} finally {
				vi.useRealTimers();
			}
		});

		it.each([5, 0])(
			"does not cut a successor batch when a backpressured waiter overflows an expired partial (lingerMillis=%d)",
			async (lingerMillis) => {
				vi.useFakeTimers();
				try {
					const maxBatchBytes = 512 * 1024;
					const { makeTransport, sent, ackAt } = createSingleFlightTransport();
					const session = await RetryAppendSession.create(
						async () => makeTransport(),
						{ maxUnackedBytes: 2 * maxBatchBytes },
						{ maxAttempts: 1, requestTimeoutMillis: 10_000 },
						"test-stream",
						{ singleFlight: true },
					);
					const producer = new Producer(
						new Batcher({ lingerMillis, maxBatchBytes }),
						session,
					);

					// Full batch A (512 KiB) sends immediately.
					const a = AppendRecord.string({
						body: "a".repeat(maxBatchBytes - 8),
					});
					// Partial B (512 KiB - 16 B) fits in budget; its linger expires while A is in flight.
					const b = AppendRecord.string({
						body: "b".repeat(maxBatchBytes - 24),
					});
					// Waiting record C (32 B) blocks on capacity and overflows B as soon as A acks.
					const c = AppendRecord.string({ body: "c".repeat(24) });
					const d = AppendRecord.string({ body: "d" });
					const e = AppendRecord.string({ body: "e" });

					const tA = await producer.submit(a);
					await vi.advanceTimersByTimeAsync(0);
					expect(sent.map((x) => x.bodies)).toEqual([[a.body]]);

					const tB = await producer.submit(b);
					await vi.advanceTimersByTimeAsync(20);
					expect(sent).toHaveLength(1);

					const pC = producer.submit(c);
					const pD = producer.submit(d);
					const pE = producer.submit(e);

					// Acking A frees capacity: B seals first and C, D, E pack into one successor batch.
					ackAt(0);
					const [tC, tD, tE] = await Promise.all([pC, pD, pE]);
					await vi.advanceTimersByTimeAsync(0);
					expect(sent.map((x) => x.bodies)).toEqual([[a.body], [b.body]]);

					// Even after C+D+E's linger expires while B is in flight, it waits for B.
					await vi.advanceTimersByTimeAsync(20);
					expect(sent).toHaveLength(2);

					ackAt(1);
					await vi.advanceTimersByTimeAsync(0);
					expect(sent.map((x) => x.bodies)).toEqual([
						[a.body],
						[b.body],
						[c.body, d.body, e.body],
					]);

					ackAt(2);
					const acks = await Promise.all([
						tA.ack(),
						tB.ack(),
						tC.ack(),
						tD.ack(),
						tE.ack(),
					]);
					expect(acks.map((x) => x.seqNum)).toEqual([0, 1, 2, 3, 4]);
					await producer.close();
				} finally {
					vi.useRealTimers();
				}
			},
		);

		it("keeps packing across retry backoff, preserves retry batch membership, and waits for queued sealed batches", async () => {
			vi.useFakeTimers();
			try {
				const { makeTransport, sent, ackAt } = createSingleFlightTransport({
					initialSeq: 10,
					failFirstWith: new ServerError({
						message: "unavailable",
						status: 503,
					}),
				});
				const session = await RetryAppendSession.create(
					async () => makeTransport(),
					undefined,
					{
						maxAttempts: 3,
						minBaseDelayMillis: 50,
						maxBaseDelayMillis: 50,
						requestTimeoutMillis: 10_000,
					},
					"test-stream",
					{ singleFlight: true },
				);
				const producer = new Producer(
					new Batcher({
						lingerMillis: 5,
						maxBatchRecords: 2,
						matchSeqNum: 10,
						fencingToken: "tok",
					}),
					session,
				);

				// First batch fails with 503 and enters backoff (this.session is cleared).
				const t0 = await producer.submit(AppendRecord.string({ body: "r0" }));
				await vi.advanceTimersByTimeAsync(5);
				expect(sent).toHaveLength(1);
				expect(sent[0]).toMatchObject({
					bodies: ["r0"],
					matchSeqNum: 10,
					fencingToken: "tok",
				});

				// While A is backing off, fill a sealed batch S (2 records) plus an
				// expired partial P (1 record).
				const t1 = await producer.submit(AppendRecord.string({ body: "r1" }));
				const t2 = await producer.submit(AppendRecord.string({ body: "r2" }));
				const t3 = await producer.submit(AppendRecord.string({ body: "r3" }));
				await vi.advanceTimersByTimeAsync(10);
				expect(session.state().unackedBatches).toBe(2); // A + S; P stays open

				// Advance past backoff: A retries with identical membership/conditions.
				await vi.advanceTimersByTimeAsync(120);
				expect(sent).toHaveLength(2);
				expect(sent[1]).toMatchObject({
					bodies: ["r0"],
					matchSeqNum: 10,
					fencingToken: "tok",
				});

				// Acking A dispatches S, NOT P (so r4 still joins P while S is in flight).
				ackAt(1);
				await vi.advanceTimersByTimeAsync(0);
				expect(sent).toHaveLength(3);
				expect(sent[2]).toMatchObject({
					bodies: ["r1", "r2"],
					matchSeqNum: 11,
					fencingToken: "tok",
				});

				const t4 = await producer.submit(AppendRecord.string({ body: "r4" }));
				// P hits maxBatchRecords=2 and seals immediately; acking S sends P.
				ackAt(2);
				await vi.advanceTimersByTimeAsync(0);
				expect(sent).toHaveLength(4);
				expect(sent[3]).toMatchObject({
					bodies: ["r3", "r4"],
					matchSeqNum: 13,
					fencingToken: "tok",
				});

				ackAt(3);
				const acks = await Promise.all([
					t0.ack(),
					t1.ack(),
					t2.ack(),
					t3.ack(),
					t4.ack(),
				]);
				expect(acks.map((a) => a.seqNum)).toEqual([10, 11, 12, 13, 14]);
				await producer.close();
			} finally {
				vi.useRealTimers();
			}
		});

		it("seals a deadline-eligible partial batch on idle even before its linger timer fires", async () => {
			vi.useFakeTimers();
			try {
				const { makeTransport, sent, ackAt } = createSingleFlightTransport();
				const session = await RetryAppendSession.create(
					async () => makeTransport(),
					undefined,
					{ maxAttempts: 1, requestTimeoutMillis: 10_000 },
					"test-stream",
					{ singleFlight: true },
				);
				const producer = new Producer(
					new Batcher({ lingerMillis: 0 }),
					session,
				);

				const tA = await producer.submit(AppendRecord.string({ body: "A" }));
				await vi.advanceTimersByTimeAsync(0);
				expect(sent.map((e) => e.bodies)).toEqual([["A"]]);

				// Submit B while A is in flight; do NOT advance timers before A acks.
				const tB = await producer.submit(AppendRecord.string({ body: "B" }));
				ackAt(0);
				await tA.ack();

				// C arrives immediately after A's ticket settles; B must already be sealed.
				const tC = await producer.submit(AppendRecord.string({ body: "C" }));
				await flushMicrotasks();
				expect(sent.map((e) => e.bodies)).toEqual([["A"], ["B"]]);

				ackAt(1);
				await vi.advanceTimersByTimeAsync(0);
				expect(sent.map((e) => e.bodies)).toEqual([["A"], ["B"], ["C"]]);

				ackAt(2);
				expect(
					(await Promise.all([tB.ack(), tC.ack()])).map((a) => a.seqNum),
				).toEqual([1, 2]);
				await producer.close();
			} finally {
				vi.useRealTimers();
			}
		});

		it("cuts immediately on flush() while blocked and ignores late acks after local failure", async () => {
			vi.useFakeTimers();
			try {
				const { makeTransport, sent, ackAt } = createSingleFlightTransport();
				const session = await RetryAppendSession.create(
					async () => makeTransport(),
					undefined,
					{ maxAttempts: 1, requestTimeoutMillis: 10_000 },
					"test-stream",
					{ singleFlight: true },
				);
				const batcher = new Batcher({ lingerMillis: 5 });
				const producer = new Producer(batcher, session);

				const t0 = await producer.submit(AppendRecord.string({ body: "r0" }));
				await vi.advanceTimersByTimeAsync(5);
				expect(sent.map((e) => e.bodies)).toEqual([["r0"]]);

				const t1 = await producer.submit(AppendRecord.string({ body: "r1" }));
				await vi.advanceTimersByTimeAsync(20);
				expect(session.state().unackedBatches).toBe(1);

				// flush() must cut r1 immediately and exclude r2 submitted afterward.
				const flushing = producer.flush();
				const t2 = await producer.submit(AppendRecord.string({ body: "r2" }));
				await vi.advanceTimersByTimeAsync(20);
				expect(session.state().unackedBatches).toBe(2); // r0 + flushed r1

				ackAt(0);
				await vi.advanceTimersByTimeAsync(0);
				expect(sent.map((e) => e.bodies)).toEqual([["r0"], ["r1"]]);

				// Trigger a local failure while r1 is draining and r2 is expired-and-held.
				const flushErr = new ProtocolError("local flush failure");
				vi.spyOn(batcher, "flush").mockImplementationOnce(() => {
					throw flushErr;
				});
				const failedFlush = producer.flush();
				await expect(t2.ack()).rejects.toBeInstanceOf(SessionClosedError);

				// Late ack for r1 must still settle r1 and flushing cleanly without
				// attempting to enqueue r2 into the stopped batcher.
				ackAt(1);
				await Promise.all([
					expect(t0.ack()).resolves.toMatchObject({ seqNum: 0 }),
					expect(t1.ack()).resolves.toMatchObject({ seqNum: 1 }),
					expect(flushing).resolves.toBeUndefined(),
					expect(failedFlush).rejects.toBe(flushErr),
					expect(producer.close()).rejects.toBe(flushErr),
				]);
				expect(sent.map((e) => e.bodies)).toEqual([["r0"], ["r1"]]);
			} finally {
				vi.useRealTimers();
			}
		});

		it("enables blocked-dispatch packing through the public fetch transport", async () => {
			vi.useFakeTimers();
			const waits: Array<() => void> = [];
			const sizes: number[] = [];
			let seq = 0;
			vi.stubGlobal(
				"fetch",
				async (input: Request | string, init?: RequestInit) => {
					const req =
						input instanceof Request ? input : new Request(input, init);
					const n = ((await req.json()) as { records: unknown[] }).records
						.length;
					sizes.push(n);
					await new Promise<void>((r) => waits.push(r));
					const start = seq;
					seq += n;
					return Response.json({
						start: { seq_num: start, timestamp: 1 },
						end: { seq_num: seq, timestamp: 1 },
						tail: { seq_num: seq, timestamp: 1 },
					});
				},
			);
			const s2 = new S2({
				accessToken: "t",
				forceTransport: "fetch",
				retry: { maxAttempts: 1 },
			});
			try {
				const producer = await s2
					.basin("test-basin")
					.stream("s")
					.producer({ lingerMillis: 5 });
				for (let i = 0; i < 5; i++) {
					await producer.submit(AppendRecord.string({ body: `r${i}` }));
					await vi.advanceTimersByTimeAsync(15);
				}
				const closing = producer.close();
				while (seq < 5) {
					waits.shift()?.();
					await vi.advanceTimersByTimeAsync(0);
				}
				await closing;
				expect(sizes).toEqual([1, 4]);
			} finally {
				await s2.close();
				vi.unstubAllGlobals();
				vi.useRealTimers();
			}
		});
	});
});
