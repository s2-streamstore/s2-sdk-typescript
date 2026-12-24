import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	ConnectError,
	IndefiniteAppendError,
	type S2Error,
	ServerError,
	withPriorUncertainty,
} from "../error.js";
import { AppendInput, AppendRecord } from "../types.js";

vi.mock("../lib/stream/transport/fetch/shared.js", () => ({
	streamAppend: vi.fn(),
	streamRead: vi.fn(),
}));

import { streamAppend } from "../lib/stream/transport/fetch/shared.js";
import { S2Stream } from "../stream.js";

describe("Unary append retry policy", () => {
	beforeEach(() => {
		vi.resetAllMocks();
	});

	it("retries with appendRetryPolicy=noSideEffects when error has no side effects (rate_limited)", async () => {
		const appendMock = vi.mocked(streamAppend);
		appendMock
			.mockRejectedValueOnce(
				new ServerError({
					message: "rate limited",
					status: 429,
					code: "rate_limited",
				}),
			)
			.mockResolvedValue({
				start: { seqNum: 0, timestamp: 0 },
				end: { seqNum: 1, timestamp: 0 },
				tail: { seqNum: 1, timestamp: 0 },
			});

		const stream = S2Stream._create("test", {} as any, {} as any, {
			appendRetryPolicy: "noSideEffects",
			maxAttempts: 2,
			minBaseDelayMillis: 1,
			maxBaseDelayMillis: 1,
		});

		const ack = await stream.append(
			AppendInput.create([AppendRecord.string({ body: "x" })]),
		);

		expect(ack.start.seqNum).toBe(0);
		expect(appendMock).toHaveBeenCalledTimes(2);
	});

	it("retries with appendRetryPolicy=noSideEffects when error has no side effects (ConnectError)", async () => {
		const appendMock = vi.mocked(streamAppend);
		appendMock
			.mockRejectedValueOnce(
				new ConnectError("Connection failed: ECONNREFUSED"),
			)
			.mockResolvedValue({
				start: { seqNum: 0, timestamp: 0 },
				end: { seqNum: 1, timestamp: 0 },
				tail: { seqNum: 1, timestamp: 0 },
			});

		const stream = S2Stream._create("test", {} as any, {} as any, {
			appendRetryPolicy: "noSideEffects",
			maxAttempts: 2,
			minBaseDelayMillis: 1,
			maxBaseDelayMillis: 1,
		});

		const ack = await stream.append(
			AppendInput.create([AppendRecord.string({ body: "x" })]),
		);

		expect(ack.start.seqNum).toBe(0);
		expect(appendMock).toHaveBeenCalledTimes(2);
	});

	it("retries with appendRetryPolicy=noSideEffects when error has no side effects (hot_server)", async () => {
		const appendMock = vi.mocked(streamAppend);
		appendMock
			.mockRejectedValueOnce(
				new ServerError({
					message: "hot server",
					status: 502,
					code: "hot_server",
				}),
			)
			.mockResolvedValue({
				start: { seqNum: 0, timestamp: 0 },
				end: { seqNum: 1, timestamp: 0 },
				tail: { seqNum: 1, timestamp: 0 },
			});

		const stream = S2Stream._create("test", {} as any, {} as any, {
			appendRetryPolicy: "noSideEffects",
			maxAttempts: 2,
			minBaseDelayMillis: 1,
			maxBaseDelayMillis: 1,
		});

		const ack = await stream.append(
			AppendInput.create([AppendRecord.string({ body: "x" })]),
		);

		expect(ack.start.seqNum).toBe(0);
		expect(appendMock).toHaveBeenCalledTimes(2);
	});

	it("does not retry with appendRetryPolicy=noSideEffects when error may have side effects", async () => {
		const appendMock = vi.mocked(streamAppend);
		appendMock.mockRejectedValueOnce(
			new ServerError({ message: "transient", status: 503 }),
		);

		const stream = S2Stream._create("test", {} as any, {} as any, {
			appendRetryPolicy: "noSideEffects",
			maxAttempts: 2,
			minBaseDelayMillis: 1,
			maxBaseDelayMillis: 1,
		});

		await expect(
			stream.append(AppendInput.create([AppendRecord.string({ body: "x" })])),
		).rejects.toBeInstanceOf(ServerError);

		expect(appendMock).toHaveBeenCalledTimes(1);
	});

	it("does not retry with appendRetryPolicy=noSideEffects even when matchSeqNum is present", async () => {
		const appendMock = vi.mocked(streamAppend);
		appendMock.mockRejectedValueOnce(
			new ServerError({ message: "unavailable", status: 503 }),
		);

		const stream = S2Stream._create("test", {} as any, {} as any, {
			appendRetryPolicy: "noSideEffects",
			maxAttempts: 2,
			minBaseDelayMillis: 1,
			maxBaseDelayMillis: 1,
		});

		await expect(
			stream.append(
				AppendInput.create([AppendRecord.string({ body: "x" })], {
					matchSeqNum: 0,
				}),
			),
		).rejects.toBeInstanceOf(ServerError);

		expect(appendMock).toHaveBeenCalledTimes(1);
	});

	it("retries with appendRetryPolicy=all regardless of error type", async () => {
		const appendMock = vi.mocked(streamAppend);
		appendMock
			.mockRejectedValueOnce(
				new ServerError({ message: "transient", status: 503 }),
			)
			.mockResolvedValue({
				start: { seqNum: 0, timestamp: 0 },
				end: { seqNum: 1, timestamp: 0 },
				tail: { seqNum: 1, timestamp: 0 },
			});

		const stream = S2Stream._create("test", {} as any, {} as any, {
			appendRetryPolicy: "all",
			maxAttempts: 2,
			minBaseDelayMillis: 1,
			maxBaseDelayMillis: 1,
		});

		const ack = await stream.append(
			AppendInput.create([AppendRecord.string({ body: "x" })]),
		);

		expect(ack.start.seqNum).toBe(0);
		expect(appendMock).toHaveBeenCalledTimes(2);
	});
});

function serverError(status: number, code: string): ServerError {
	return new ServerError({ message: code, status, code });
}

describe("withPriorUncertainty", () => {
	it("leaves a definite error unchanged without prior uncertainty", () => {
		const error = serverError(429, "rate_limited");
		expect(withPriorUncertainty(error, false)).toBe(error);
	});

	it("leaves an already indefinite error unchanged", () => {
		const error = serverError(503, "unavailable");
		expect(withPriorUncertainty(error, true)).toBe(error);
	});

	it("wraps a definite error as a distinct IndefiniteAppendError and does not double wrap", () => {
		const final = serverError(429, "rate_limited");
		const wrapped = withPriorUncertainty(final, true);
		expect(wrapped).toBeInstanceOf(IndefiniteAppendError);
		expect(wrapped).not.toBeInstanceOf(ServerError);
		expect(wrapped.hasNoSideEffects()).toBe(false);
		expect(wrapped.isRetryable()).toBe(true);
		expect("status" in wrapped).toBe(false);
		expect("code" in wrapped).toBe(false);
		expect(wrapped.cause).toBe(final);
		expect((wrapped as IndefiniteAppendError).finalAttemptError).toBe(final);
		expect(wrapped.rootCause()).toBe(final);
		expect(withPriorUncertainty(wrapped, true)).toBe(wrapped);
	});
});

describe("Unary append uncertainty across retries", () => {
	beforeEach(() => {
		vi.resetAllMocks();
	});

	const ack = {
		start: { seqNum: 0, timestamp: 0 },
		end: { seqNum: 1, timestamp: 0 },
		tail: { seqNum: 1, timestamp: 0 },
	};

	function makeStream(maxAttempts: number) {
		return S2Stream._create("test", {} as any, {} as any, {
			appendRetryPolicy: "all",
			maxAttempts,
			minBaseDelayMillis: 1,
			maxBaseDelayMillis: 1,
		});
	}

	it("indefinite then definite: whole append reported indefinite, final error retained", async () => {
		vi.mocked(streamAppend)
			.mockRejectedValueOnce(serverError(503, "unavailable"))
			.mockRejectedValueOnce(serverError(429, "rate_limited"));

		const error = (await makeStream(2)
			.append(AppendInput.create([AppendRecord.string({ body: "x" })]))
			.catch((e) => e)) as S2Error;

		expect(error).toBeInstanceOf(IndefiniteAppendError);
		expect(error).not.toBeInstanceOf(ServerError);
		expect(error.hasNoSideEffects()).toBe(false);
		expect(error.isRetryable()).toBe(true);
		const inner = (error as IndefiniteAppendError).finalAttemptError;
		expect(inner).toBeInstanceOf(ServerError);
		expect((inner as ServerError).code).toBe("rate_limited");
		expect((inner as ServerError).status).toBe(429);
		expect(error.message).toContain("after 2 attempts");
	});

	it("indefinite then non-retryable definite: wraps and stops retrying", async () => {
		vi.mocked(streamAppend)
			.mockRejectedValueOnce(serverError(503, "unavailable"))
			.mockRejectedValueOnce(serverError(403, "permission_denied"));

		const error = (await makeStream(3)
			.append(AppendInput.create([AppendRecord.string({ body: "x" })]))
			.catch((e) => e)) as S2Error;

		expect(error).toBeInstanceOf(IndefiniteAppendError);
		expect(error.isRetryable()).toBe(false);
		expect(error.hasNoSideEffects()).toBe(false);
		const inner = (error as IndefiniteAppendError).finalAttemptError;
		expect((inner as ServerError).status).toBe(403);
		expect(vi.mocked(streamAppend)).toHaveBeenCalledTimes(2);
	});

	it("definite then definite: final error returned unwrapped", async () => {
		vi.mocked(streamAppend)
			.mockRejectedValueOnce(serverError(429, "rate_limited"))
			.mockRejectedValueOnce(serverError(429, "rate_limited"));

		const error = (await makeStream(2)
			.append(AppendInput.create([AppendRecord.string({ body: "x" })]))
			.catch((e) => e)) as S2Error;

		expect(error).not.toBeInstanceOf(IndefiniteAppendError);
		expect(error).toBeInstanceOf(ServerError);
		expect(error.hasNoSideEffects()).toBe(true);
	});

	it("indefinite then indefinite: final error returned unwrapped", async () => {
		vi.mocked(streamAppend)
			.mockRejectedValueOnce(serverError(503, "unavailable"))
			.mockRejectedValueOnce(serverError(503, "unavailable"));

		const error = (await makeStream(2)
			.append(AppendInput.create([AppendRecord.string({ body: "x" })]))
			.catch((e) => e)) as S2Error;

		expect(error).not.toBeInstanceOf(IndefiniteAppendError);
		expect(error).toBeInstanceOf(ServerError);
		expect(error.hasNoSideEffects()).toBe(false);
	});

	it("success after indefinite failure returns the ack", async () => {
		vi.mocked(streamAppend)
			.mockRejectedValueOnce(serverError(503, "unavailable"))
			.mockResolvedValue(ack);

		const result = await makeStream(2).append(
			AppendInput.create([AppendRecord.string({ body: "x" })]),
		);
		expect(result.start.seqNum).toBe(0);
	});
});
