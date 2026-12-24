import { afterEach, describe, expect, it, vi } from "vitest";
import { ConnectionLostError, ProtocolError } from "../error.js";
import * as Redacted from "../lib/redacted.js";
import {
	FetchReadSession,
	FetchTransport,
} from "../lib/stream/transport/fetch/index.js";

function sseBody(events: string[]): ReadableStream<Uint8Array> {
	const encoder = new TextEncoder();
	return new ReadableStream<Uint8Array>({
		start(controller) {
			for (const event of events) {
				controller.enqueue(encoder.encode(event));
			}
			controller.close();
		},
	});
}

describe("FetchReadSession", () => {
	it("normalizes batches and pings into read events", async () => {
		const session = FetchReadSession._createForTesting(
			sseBody([
				'event: batch\ndata: {"records":[{"seq_num":0,"timestamp":1,"body":"a"},{"seq_num":1,"timestamp":1,"body":"b"}],"tail":{"seq_num":2,"timestamp":1}}\n\n',
				'event: ping\ndata: {"timestamp":123,"tail":{"seq_num":2,"timestamp":1}}\n\n',
				'event: batch\ndata: {"records":[{"seq_num":2,"timestamp":1,"body":"c"}],"tail":{"seq_num":5,"timestamp":1}}\n\n',
				'event: batch\ndata: {"records":[],"tail":{"seq_num":5,"timestamp":1}}\n\n',
				'event: ping\ndata: {"timestamp":124,"tail":{"seq_num":5,"timestamp":1}}\n\n',
				"data: [DONE]\n\n",
			]),
			"string",
		);

		const reader = session.getReader();
		const results = [];
		while (true) {
			const r = await reader.read();
			if (r.done) break;
			results.push(r.value);
		}

		expect(results).toMatchObject([
			{
				ok: true,
				batch: {
					records: [{ seq_num: 0 }, { seq_num: 1 }],
					tail: { seq_num: 2 },
				},
			},
			{ ok: true, batch: { records: [], tail: { seq_num: 2 } } },
			{
				ok: true,
				batch: { records: [{ seq_num: 2 }], tail: { seq_num: 5 } },
			},
			{ ok: true, batch: { records: [], tail: { seq_num: 5 } } },
			{ ok: true, batch: { records: [], tail: { seq_num: 5 } } },
		]);
		expect(session.lastObservedTail()).toMatchObject({ seq_num: 5 });
	});

	it("converts raw browser body stream errors into transport error results", async () => {
		const body = new ReadableStream<Uint8Array>({
			pull() {
				throw new TypeError("network error");
			},
		});
		const session = FetchReadSession._createForTesting(body, "string");
		const reader = session.getReader();

		const first = await reader.read();
		expect(first.done).toBe(false);
		expect(first.value).toBeDefined();
		const result = first.value!;
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.error).toBeInstanceOf(ConnectionLostError);
			expect(result.error.isRetryable()).toBe(true);
		}

		await expect(reader.read()).resolves.toEqual({
			done: true,
			value: undefined,
		});
	});

	it("fails fast with non-retryable ProtocolError when request construction rejects an invalid header", async () => {
		const fetchSpy = vi.spyOn(globalThis, "fetch");
		const createSpy = vi.spyOn(FetchReadSession, "create");
		const transport = new FetchTransport({
			baseUrl: "http://example.test/v1",
			accessToken: Redacted.make("token"),
			retry: { maxAttempts: 2, minBaseDelayMillis: 1, maxBaseDelayMillis: 5 },
		});
		try {
			const session = await transport.makeReadSession("events", undefined, {
				headers: { "x-invalid": "a\nb" },
			} as any);
			const reader = session.getReader();
			const err = await reader.read().catch((e) => e);
			expect(err).toBeInstanceOf(ProtocolError);
			expect(err.isRetryable()).toBe(false);
			expect(err.message).toMatch(/header/i);
			expect(createSpy).toHaveBeenCalledTimes(1);
			expect(fetchSpy).not.toHaveBeenCalled();
		} finally {
			await transport.close();
		}
	});
});

afterEach(() => {
	vi.restoreAllMocks();
});
