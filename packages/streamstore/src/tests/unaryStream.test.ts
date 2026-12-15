import { beforeEach, describe, expect, it, vi } from "vitest";
import { ConnectError, s2Error } from "../error.js";
import { AppendInput, AppendRecord } from "../types.js";

vi.mock("../lib/stream/transport/fetch/shared.js", () => ({
	streamAppend: vi.fn(),
	streamRead: vi.fn(),
}));

import * as SharedTransport from "../lib/stream/transport/fetch/shared.js";
import { S2Stream } from "../stream.js";

describe("filtering command records (#164, #231)", () => {
	beforeEach(() => {
		vi.resetAllMocks();
	});

	it("filters command records from the single batch and passes the flag through", async () => {
		const streamReadMock = vi.mocked(SharedTransport.streamRead);
		streamReadMock.mockResolvedValueOnce({
			records: [
				{
					seq_num: 0,
					timestamp: 0,
					body: "fence-token",
					headers: [["", "fence"]],
				},
				{
					seq_num: 1,
					timestamp: 1,
					body: "real-data",
					headers: [["key", "value"]],
				},
			],
			tail: { seq_num: 2, timestamp: 2 },
		} as any);

		const stream = new S2Stream("test-stream", {} as any, {} as any);

		const result = await stream.read({
			start: { from: { seqNum: 0 } },
			ignoreCommandRecords: true,
		});

		expect(streamReadMock).toHaveBeenCalledTimes(1);
		expect(streamReadMock.mock.calls[0]?.[2]).toMatchObject({
			seq_num: 0,
			ignore_command_records: true,
		});
		expect(result.records).toHaveLength(1);
		expect(result.records[0]!.body).toBe("real-data");
	});

	it("returns an empty batch (no extra requests) when all records are command records", async () => {
		const streamReadMock = vi.mocked(SharedTransport.streamRead);
		streamReadMock.mockResolvedValueOnce({
			records: [
				{
					seq_num: 0,
					timestamp: 0,
					body: "fence-token",
					headers: [["", "fence"]],
				},
				{
					seq_num: 1,
					timestamp: 1,
					body: "trim-token",
					headers: [["", "trim"]],
				},
			],
			tail: { seq_num: 2, timestamp: 2 },
		} as any);

		const stream = new S2Stream("test-stream", {} as any, {} as any);

		const result = await stream.read({
			start: { from: { seqNum: 0 } },
			ignoreCommandRecords: true,
		});

		// #231: exactly one request, regardless of the count budget.
		expect(streamReadMock).toHaveBeenCalledTimes(1);
		expect(result.records).toEqual([]);
	});

	it("does not amplify requests when count is set and the batch is command-only", async () => {
		const streamReadMock = vi.mocked(SharedTransport.streamRead);
		streamReadMock.mockResolvedValueOnce({
			records: [
				{
					seq_num: 0,
					timestamp: 0,
					body: "cmd",
					headers: [["", "fence"]],
				},
			],
			tail: { seq_num: 1, timestamp: 1 },
		} as any);

		const stream = new S2Stream("test-stream", {} as any, {} as any);

		const result = await stream.read({
			start: { from: { seqNum: 0 } },
			stop: { limits: { count: 1 } },
			ignoreCommandRecords: true,
		});

		expect(streamReadMock).toHaveBeenCalledTimes(1);
		expect(result.records).toEqual([]);
	});

	it("does not filter when ignoreCommandRecords is false", async () => {
		const streamReadMock = vi.mocked(SharedTransport.streamRead);
		streamReadMock.mockResolvedValueOnce({
			records: [
				{
					seq_num: 0,
					timestamp: 0,
					body: "cmd",
					headers: [["", "fence"]],
				},
			],
			tail: { seq_num: 1, timestamp: 1 },
		} as any);

		const stream = new S2Stream("test-stream", {} as any, {} as any);

		const result = await stream.read({
			start: { from: { seqNum: 0 } },
			ignoreCommandRecords: false,
		});

		expect(streamReadMock).toHaveBeenCalledTimes(1);
		expect(streamReadMock.mock.calls[0]?.[2]).toMatchObject({
			seq_num: 0,
			ignore_command_records: false,
		});
		expect(result.records).toHaveLength(1);
		expect(result.records[0]!.body).toBe("cmd");
	});
});

// Regression: #327
describe("retrying connection timeouts", () => {
	beforeEach(() => {
		vi.resetAllMocks();
	});

	it("classifies UND_ERR_CONNECT_TIMEOUT from sdk as having no side effects", () => {
		const raw = new TypeError("fetch failed");
		(raw as any).cause = { code: "UND_ERR_CONNECT_TIMEOUT" };
		const error = s2Error(raw);
		expect(error).toBeInstanceOf(ConnectError);
		expect(error.hasNoSideEffects()).toBe(true);
	});

	it("retries the append under appendRetryPolicy=noSideEffects", async () => {
		const appendMock = vi.mocked(SharedTransport.streamAppend);
		appendMock
			.mockRejectedValueOnce(new ConnectError("connect timeout"))
			.mockResolvedValue({
				start: { seqNum: 0, timestamp: 0 },
				end: { seqNum: 1, timestamp: 0 },
				tail: { seqNum: 1, timestamp: 0 },
			});

		const stream = new S2Stream("test", {} as any, {} as any, {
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
});
