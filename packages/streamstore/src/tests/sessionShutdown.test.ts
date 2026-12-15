import { expect, it, vi } from "vitest";
import {
	AppendInput,
	AppendRecord,
	ServerError,
	SessionClosedError,
} from "../index.js";
import { type AppendResult, err, ok, okClose } from "../lib/result.js";
import { RetryAppendSession } from "../lib/retry.js";
import type { TransportAppendSession } from "../lib/stream/types.js";
import { withinDeadline } from "./helpers.js";

const input = AppendInput.create([AppendRecord.string({ body: "hello" })]);
const ack = ok({
	start: { seqNum: 0, timestamp: 0 },
	end: { seqNum: 1, timestamp: 0 },
	tail: { seqNum: 1, timestamp: 0 },
});

// Regression: #162
it("drains the accepted batch when the acknowledgment reader cancels", async () => {
	const close = vi.fn(async () => okClose());
	const session = await RetryAppendSession.create(async () => ({
		submit: async () => ack,
		close,
	}));
	const ticket = await session.submit(input);
	await session.acks().cancel();
	expect(close).toHaveBeenCalledOnce();
	expect((await ticket.ack()).end.seqNum).toBe(1);
	await expect(session.submit(input)).rejects.toBeInstanceOf(
		SessionClosedError,
	);
	await session.close();
});

// Regression: #162
it.each(["open", "submit"])(
	"stops retries when aborted during backoff after a failed %s",
	async (phase) => {
		vi.useFakeTimers();
		try {
			const unavailable = new ServerError({
				message: "unavailable",
				status: 503,
			});
			const submit = vi.fn(async () => err(unavailable));
			const open = vi.fn(async (): Promise<TransportAppendSession> => {
				if (phase === "open") throw unavailable;
				return { submit, close: async () => okClose() };
			});
			const session = await RetryAppendSession.create(open, undefined, {
				maxAttempts: 5,
				minBaseDelayMillis: 100,
				maxBaseDelayMillis: 100,
				appendRetryPolicy: "all",
			});
			const ticket = await session.submit(input);
			await vi.advanceTimersByTimeAsync(0);
			await vi.advanceTimersToNextTimerAsync();
			expect(open).toHaveBeenCalledTimes(2);
			if (phase === "submit") expect(submit).toHaveBeenCalledTimes(2);
			await session.writable.abort("stop");
			await expect(ticket.ack()).rejects.toThrow();
			await vi.advanceTimersByTimeAsync(2000);
			expect(open).toHaveBeenCalledTimes(2);
		} finally {
			vi.useRealTimers();
		}
	},
	2000,
);

// Regression: #177
it("rejects a blocked submission on close while draining the accepted batch", async () => {
	let acknowledge!: (result: AppendResult) => void;
	const pending = new Promise<AppendResult>((resolve) => {
		acknowledge = resolve;
	});
	const submit = vi.fn(() => pending);
	const session = await RetryAppendSession.create(
		async () => ({ submit, close: async () => okClose() }),
		{ maxInflightBatches: 1 },
	);
	const first = await session.submit(input);
	const blocked = session.submit(input);
	const closing = session.close();
	await expect(withinDeadline(blocked)).rejects.toBeInstanceOf(
		SessionClosedError,
	);
	acknowledge(ack);
	await withinDeadline(Promise.all([first.ack(), closing]));
	expect(submit).toHaveBeenCalledOnce();
}, 2000);

// Regression: #179
it("stops an idle pump on abort before close can wake it", async () => {
	const session = await RetryAppendSession.create(async () => ({
		submit: async () => ack,
		close: async () => okClose(),
	}));
	const ticket = await session.submit(input);
	await ticket.ack();
	const pump = session["pumpPromise"];
	expect(pump).toBeDefined();
	await session.writable.abort("stop");
	await withinDeadline(pump!);
	await withinDeadline(session.close());
}, 2000);
