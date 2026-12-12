import { describe, expect, it } from "vitest";
import type { RetryConfig, RetryEvent } from "../common.js";
import {
	AbortedError,
	ConnectionLostError,
	ServerError,
	ValidationError,
} from "../error.js";
import { AppendInput, AppendRecord } from "../index.js";
import { AppendCore, acceptBatch } from "../lib/append-core.js";
import { ReadSessionImpl } from "../lib/read-session.js";
import { withRetries } from "../lib/retry.js";

const lost = () => new ConnectionLostError("connection lost");

/** A retry config that records each event, and what the events looked like. */
function observed(extra: RetryConfig = {}) {
	const events: RetryEvent[] = [];
	const retry: RetryConfig = {
		maxAttempts: 3,
		minBaseDelayMillis: 1,
		maxBaseDelayMillis: 1,
		onRetry: (event) => {
			events.push(event);
		},
		...extra,
	};
	const summary = () =>
		events.map(({ error, delayMillis, ...rest }) => ({
			...rest,
			error: error.constructor.name,
			delayed: delayMillis >= 1 && delayMillis < 2,
		}));
	return { retry, events, summary };
}

// spec: r1 T11
describe("onRetry", () => {
	it("reports each retried attempt of a unary call, and not the final error", async () => {
		const { retry, summary } = observed();
		const context = { operation: "checkTail", basin: "b", stream: "s" };
		const failing = withRetries(
			retry,
			async () => {
				throw lost();
			},
			{ context },
		);
		await expect(failing).rejects.toBeInstanceOf(ConnectionLostError);
		// Three attempts, two retries: the third error is final.
		expect(summary()).toEqual([
			{
				...context,
				attempt: 1,
				maxAttempts: 3,
				error: "ConnectionLostError",
				delayed: true,
			},
			{
				...context,
				attempt: 2,
				maxAttempts: 3,
				error: "ConnectionLostError",
				delayed: true,
			},
		]);

		// An error that is not retried is not reported.
		const fatal = observed();
		await expect(
			withRetries(fatal.retry, async () => {
				throw new ValidationError("bad");
			}),
		).rejects.toBeInstanceOf(ValidationError);
		expect(fatal.events).toEqual([]);
	});

	it("ignores what the callback throws or returns", async () => {
		const unhandled: unknown[] = [];
		const onUnhandled = (reason: unknown) => unhandled.push(reason);
		process.on("unhandledRejection", onUnhandled);
		try {
			for (const onRetry of [
				() => {
					throw new Error("observer bug");
				},
				(async () => {
					throw new Error("async observer bug");
				}) as unknown as RetryConfig["onRetry"],
			]) {
				let calls = 0;
				const result = await withRetries(
					{ minBaseDelayMillis: 1, maxBaseDelayMillis: 1, onRetry },
					async () => {
						if (++calls === 1) throw lost();
						return "ok";
					},
				);
				expect(result).toBe("ok");
			}
			await new Promise((resolve) => setTimeout(resolve, 10));
			expect(unhandled).toEqual([]);
		} finally {
			process.off("unhandledRejection", onUnhandled);
		}
	});

	it("reports a read session's retries, without a budget when unbounded, and stops when the callback aborts", async () => {
		const { retry, summary } = observed();
		let requests = 0;
		const session = new ReadSessionImpl<"string">(
			() => ({
				async next() {
					if (++requests <= 2) throw lost();
					return {
						records: [{ seq_num: 0, timestamp: 1, body: "x" }],
						tail: { seq_num: 1, timestamp: 1 },
					};
				},
				end() {},
			}),
			{ seq_num: 0, count: 1 },
			retry,
			{ retryPolicy: "unbounded", context: { operation: "readSession" } },
		);
		const reader = session.getReader();
		expect((await reader.read()).value?.seqNum).toBe(0);
		expect(summary()).toEqual([
			{
				operation: "readSession",
				attempt: 1,
				maxAttempts: undefined,
				error: "ConnectionLostError",
				delayed: true,
			},
			{
				operation: "readSession",
				attempt: 2,
				maxAttempts: undefined,
				error: "ConnectionLostError",
				delayed: true,
			},
		]);

		// Aborting from the callback ends the session without another request.
		const abort = new AbortController();
		let opened = 0;
		const aborting = new ReadSessionImpl<"string">(
			() => {
				opened++;
				return {
					async next() {
						throw lost();
					},
					end() {},
				};
			},
			{ seq_num: 0 },
			{ minBaseDelayMillis: 60_000, onRetry: () => abort.abort() },
			{ signal: abort.signal },
		);
		await expect(aborting.getReader().read()).rejects.toBeInstanceOf(
			AbortedError,
		);
		expect(opened).toBe(1);
	});

	it("reports an append session's retries, and not a move off a draining server after an ack", async () => {
		const { retry, summary } = observed();
		const endings = [
			lost(),
			// The server acks the batch and then drains: a handover, not a retry.
			"ack-then-drain",
			"ack",
		] as const;
		let opened = 0;
		const core = new AppendCore(
			(_attempt, events) => {
				const ending = endings[opened++]!;
				return {
					singleBatch: false,
					send(input, onSent) {
						onSent();
						queueMicrotask(() => {
							if (ending instanceof ConnectionLostError) {
								events.onEnd(ending);
								return;
							}
							events.onOpen();
							const end = sent + input.recordCount;
							events.onAck(
								{
									start: { seqNum: sent, timestamp: 1 },
									end: { seqNum: end, timestamp: 1 },
									tail: { seqNum: end, timestamp: 1 },
								},
								false,
							);
							sent = end;
							if (ending === "ack-then-drain") {
								events.onEnd(
									new ServerError({
										status: 503,
										code: "server_draining",
										message: "draining",
									}),
								);
							}
						});
					},
					finish() {},
					end() {},
				};
			},
			{
				maxUnackedBytes: 1 << 20,
				retry,
				context: { operation: "appendSession", stream: "s" },
			},
		);
		let sent = 0;
		const input = () =>
			acceptBatch(
				AppendInput.create([AppendRecord.string({ body: "x" })]),
				() => {
					throw new Error("unused");
				},
			);
		await core.enqueue(input());
		await core.enqueue(input());
		expect(opened).toBe(3);
		expect(summary()).toEqual([
			{
				operation: "appendSession",
				stream: "s",
				attempt: 1,
				maxAttempts: 3,
				error: "ConnectionLostError",
				delayed: true,
			},
		]);
		core.abort(new AbortedError("done"));
	});
});
