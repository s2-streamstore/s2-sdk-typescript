import { expect, it, vi } from "vitest";
import { ConnectError, ServerError, SessionClosedError } from "../error.js";
import { type AppendResult, err, okClose } from "../lib/result.js";
import { RetryAppendSession } from "../lib/retry.js";
import { AppendInput, AppendRecord } from "../types.js";
import { waitFor, withinDeadline } from "./helpers.js";

// Regression: #150
it.each([1, 3])(
	"limits failed connection attempts to %i",
	async (maxAttempts) => {
		const connect = vi.fn(async () => {
			throw new ConnectError("connection refused");
		});
		const session = await RetryAppendSession.create(connect, undefined, {
			maxAttempts,
			minBaseDelayMillis: 0,
			maxBaseDelayMillis: 0,
		});
		const ticket = await session.submit(
			AppendInput.create([AppendRecord.string({ body: "hello" })]),
		);
		await expect(withinDeadline(ticket.ack())).rejects.toBeInstanceOf(
			ConnectError,
		);
		expect(session.failureCause()?.message).toContain("connection refused");
		if (maxAttempts > 1)
			expect(session.failureCause()?.message).toContain("after 3 attempts");
		expect(connect).toHaveBeenCalledTimes(maxAttempts);
	},
);

// Regression: #135
it("does not retry under noSideEffects once a non-idempotent pipelined batch was sent", async () => {
	// Sends every batch, and answers only when told to.
	const answers: Array<(result: AppendResult) => void> = [];
	let sessions = 0;
	const session = await RetryAppendSession.create(
		async () => {
			sessions++;
			return {
				submit: (_input: AppendInput, onSend?: () => void) => {
					onSend?.();
					return new Promise<AppendResult>((resolve) => {
						answers.push(resolve);
					});
				},
				close: async () => okClose(),
			};
		},
		undefined,
		{
			appendRetryPolicy: "noSideEffects",
			minBaseDelayMillis: 1,
			maxBaseDelayMillis: 1,
		},
	);
	const head = await session.submit(
		AppendInput.create([AppendRecord.string({ body: "a" })], {
			matchSeqNum: 0,
		}),
	);
	const pipelined = await session.submit(
		AppendInput.create([AppendRecord.string({ body: "b" })]),
	);
	await waitFor(() => answers.length === 2);

	// The server rejected the head before processing the next batch.
	answers[0]!(
		err(
			new ServerError({
				message: "rate limited",
				status: 429,
				code: "rate_limited",
			}),
		),
	);
	await expect(withinDeadline(head.ack())).rejects.toMatchObject({
		code: "rate_limited",
	});
	await expect(pipelined.ack()).rejects.toBeInstanceOf(SessionClosedError);
	expect(sessions).toBe(1);
});
