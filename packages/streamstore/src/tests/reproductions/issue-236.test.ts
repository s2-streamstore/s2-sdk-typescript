import { describe, expect, it } from "vitest";
import { BatchTransform } from "../../batch-transform.js";
import {
	FencingTokenMismatchError,
	S2Error,
	SessionClosedError,
} from "../../error.js";
import { AppendRecord } from "../../index.js";
import {
	type AcksStream,
	type AppendSession,
	BatchSubmitTicket,
} from "../../lib/stream/types.js";
import { Producer } from "../../producer.js";
import { type AppendAck, type AppendInput } from "../../types.js";

/**
 * Issue #236: after a pump failure, submit() wrapped the error in a generic
 * S2Error while close() rethrew the original, so takeover errors lost their
 * FencingTokenMismatchError type. The fix rethrows the original from both.
 */

/** An append session that rejects every submit with a fencing mismatch. */
class FencedAppendSession implements AppendSession {
	readonly readable = new ReadableStream<AppendAck>();
	readonly writable = new WritableStream<AppendInput>();
	private readonly acksStream: AcksStream =
		new ReadableStream<AppendAck>() as AcksStream;

	constructor(private readonly error: FencingTokenMismatchError) {}

	async submit(_input: AppendInput): Promise<BatchSubmitTicket> {
		throw this.error;
	}

	async close(): Promise<void> {}

	acks(): AcksStream {
		return this.acksStream;
	}

	lastAckedPosition(): AppendAck | undefined {
		return undefined;
	}

	failureCause(): undefined {
		return undefined;
	}

	async [Symbol.asyncDispose](): Promise<void> {
		await this.close();
	}
}

function makeProducer(error: FencingTokenMismatchError): Producer {
	return new Producer(
		new BatchTransform({ lingerDurationMillis: 0, maxBatchRecords: 1 }),
		new FencedAppendSession(error),
	);
}

describe("Issue #236: submit() preserves the pump error via rootCause()", () => {
	it("surfaces SessionClosedError wrapping the original FencingTokenMismatchError from later submits", async () => {
		const fencing = new FencingTokenMismatchError({
			message: "fencing token mismatch",
			currentFencingToken: "other-writer",
		});
		const producer = makeProducer(fencing);

		// The session rejects the first batch, so its record was never sent.
		const ticket = await producer.submit(AppendRecord.string({ body: "a" }));
		await expect(ticket.ack()).rejects.toBeInstanceOf(SessionClosedError);

		// Later submits reject with SessionClosedError exposing the fencing failure.
		const submitErr = await producer
			.submit(AppendRecord.string({ body: "b" }))
			.catch((e) => e);
		expect(submitErr).toBeInstanceOf(SessionClosedError);
		expect((submitErr as SessionClosedError).failure).toBe(fencing);
		expect((submitErr as S2Error).rootCause()).toBe(fencing);

		// close() rethrows the original failure directly.
		await expect(producer.close()).rejects.toBe(fencing);
	});

	it("keeps the root cause recognizable across submit and close", async () => {
		const fencing = new FencingTokenMismatchError({
			message: "fencing token mismatch",
			currentFencingToken: "other-writer",
		});
		const producer = makeProducer(fencing);

		const ticket = await producer.submit(AppendRecord.string({ body: "a" }));
		await ticket.ack().catch(() => {});

		const errors: unknown[] = [];
		try {
			await producer.submit(AppendRecord.string({ body: "fence" }));
		} catch (err) {
			errors.push(err);
		}
		try {
			await producer.close();
		} catch (err) {
			errors.push(err);
		}

		expect(errors).toHaveLength(2);
		expect(
			errors.every(
				(err) =>
					err instanceof S2Error &&
					err.rootCause() instanceof FencingTokenMismatchError,
			),
		).toBe(true);
	});
});
