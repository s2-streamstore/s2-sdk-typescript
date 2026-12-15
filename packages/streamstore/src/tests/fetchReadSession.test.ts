import { describe, expect, it, vi } from "vitest";
import {
	ConnectionLostError,
	ReadUnwrittenError,
	S2Error,
	ServerError,
} from "../error.js";
import { FetchReadSession } from "../lib/stream/transport/fetch/index.js";
import { readResponseError } from "../lib/stream/transport/fetch/shared.js";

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
});

// Regression: #154
describe("read response errors", () => {
	it("handles string error (non-JSON response body) gracefully", () => {
		const result = readResponseError(
			{ status: 502, statusText: "Bad Gateway" },
			"Bad Gateway",
		);

		expect(result).toBeInstanceOf(ServerError);
		expect((result as ServerError).serverMessage).toBe("Bad Gateway");
		expect(result.message).toBe("HTTP 502: Bad Gateway");
		expect((result as ServerError).status).toBe(502);
		expect((result as ServerError).code).toBeUndefined();
	});

	it("handles object error with message correctly", () => {
		const result = readResponseError(
			{ status: 404, statusText: "Not Found" },
			{ message: "Stream not found", code: "stream_not_found" },
		);

		expect(result).toBeInstanceOf(ServerError);
		expect((result as ServerError).serverMessage).toBe("Stream not found");
		expect(result.message).toBe(
			"stream_not_found (HTTP 404): Stream not found",
		);
		expect((result as ServerError).code).toBe("stream_not_found");
		expect((result as ServerError).status).toBe(404);
	});

	it("keeps 416 with string error as plain ServerError (no fabricated tail)", () => {
		const result = readResponseError(
			{ status: 416, statusText: "Range Not Satisfiable" },
			"Requested Range Not Satisfiable",
		);

		expect(result).toBeInstanceOf(ServerError);
		expect(result).not.toBeInstanceOf(ReadUnwrittenError);
		expect((result as ServerError).status).toBe(416);
		expect((result as ServerError).serverMessage).toBe(
			"Requested Range Not Satisfiable",
		);
		expect(result.message).toBe("HTTP 416: Requested Range Not Satisfiable");
	});

	it("handles null error gracefully", () => {
		const result = readResponseError(
			{ status: 500, statusText: "Internal Server Error" },
			null,
		);

		expect(result).toBeInstanceOf(S2Error);
		expect(result).toBeInstanceOf(ServerError);
		expect((result as ServerError).serverMessage).toBe("500");
		expect(result.message).toBe("HTTP 500");
		expect((result as ServerError).status).toBe(500);
	});
});

// Regression: #166
it.each(["return", "throw"])(
	"cancels the response on early iterator %s",
	async (stop) => {
		const cancel = vi.fn();
		const session = FetchReadSession._createForTesting(
			new ReadableStream<Uint8Array>({
				start(controller) {
					controller.enqueue(
						new TextEncoder().encode(
							'event: ping\ndata: {"timestamp":123,"tail":{"seq_num":0,"timestamp":1}}\n\n',
						),
					);
				},
				cancel,
			}),
			"string",
		);
		// Exercise the fallback used in runtimes without native async iteration.
		const native = Reflect.get(ReadableStream.prototype, Symbol.asyncIterator);
		let iterator: ReturnType<(typeof session)[typeof Symbol.asyncIterator]>;
		try {
			Reflect.set(ReadableStream.prototype, Symbol.asyncIterator, undefined);
			iterator = session[Symbol.asyncIterator]();
		} finally {
			Reflect.set(ReadableStream.prototype, Symbol.asyncIterator, native);
		}
		expect((await iterator.next()).done).toBe(false);
		if (stop === "return") await iterator.return!();
		else {
			const error = new Error("consumer failed");
			await expect(iterator.throw!(error)).rejects.toBe(error);
		}
		expect(cancel).toHaveBeenCalledTimes(1);
		expect(session.locked).toBe(false);
	},
	2000,
);
