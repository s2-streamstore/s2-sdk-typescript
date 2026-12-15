import { describe, expect, it } from "vitest";
import { EventStream, type SseMessage } from "../lib/event-stream.js";

/**
 * Regression tests for SSE boundary detection (issue #118).
 *
 * The findBoundary function is not exported, so we test it indirectly
 * through the EventStream class. We construct a ReadableStream of
 * Uint8Array chunks containing SSE messages separated by various
 * newline pair combinations and verify EventStream correctly splits
 * and parses them.
 */

const encoder = new TextEncoder();

function streamFromBytes(bytes: Uint8Array): ReadableStream<Uint8Array> {
	return new ReadableStream({
		start(controller) {
			controller.enqueue(bytes);
			controller.close();
		},
	});
}

function streamFromChunks(chunks: Uint8Array[]): ReadableStream<Uint8Array> {
	let index = 0;
	return new ReadableStream({
		pull(controller) {
			if (index < chunks.length) {
				controller.enqueue(chunks[index]!);
				index++;
			} else {
				controller.close();
			}
		},
	});
}

function parseString(
	msg: SseMessage<string>,
): { done: false; value: string } | { done: true } {
	if (msg.event === "done") return { done: true };
	return { done: false, value: msg.data ?? "" };
}

async function collectStream<T>(stream: EventStream<T>): Promise<T[]> {
	const results: T[] = [];
	const reader = stream.getReader();
	while (true) {
		const { done, value } = await reader.read();
		if (done) break;
		results.push(value);
	}
	return results;
}

function buildTwoMessageBuffer(boundary: string): Uint8Array {
	const raw = "data:hello" + boundary + "data:world" + boundary;
	return encoder.encode(raw);
}

describe("EventStream boundary detection (issue #118)", () => {
	const boundaries: { name: string; seq: string; length: number }[] = [
		{ name: "LF+LF", seq: "\n\n", length: 2 },
		{ name: "CR+CR", seq: "\r\r", length: 2 },
		{ name: "LF+CR", seq: "\n\r", length: 2 },
		{ name: "CRLF+CRLF", seq: "\r\n\r\n", length: 4 },
		{ name: "LF+CRLF", seq: "\n\r\n", length: 3 },
		{ name: "CRLF+CR", seq: "\r\n\r", length: 3 },
		{ name: "CRLF+LF", seq: "\r\n\n", length: 3 },
		{ name: "CR+CRLF", seq: "\r\r\n", length: 3 },
	];

	describe("splits two messages with each boundary variant", () => {
		for (const { name, seq } of boundaries) {
			it("splits messages separated by " + name, async () => {
				const buf = buildTwoMessageBuffer(seq);
				const body = streamFromBytes(buf);
				const stream = new EventStream<string>(body, parseString);
				const results = await collectStream(stream);
				expect(results).toEqual(["hello", "world"]);
			});
		}
	});

	describe("splits three messages with each boundary variant", () => {
		for (const { name, seq } of boundaries) {
			it("splits three messages separated by " + name, async () => {
				const raw = "data:one" + seq + "data:two" + seq + "data:three" + seq;
				const buf = encoder.encode(raw);
				const body = streamFromBytes(buf);
				const stream = new EventStream<string>(body, parseString);
				const results = await collectStream(stream);
				expect(results).toEqual(["one", "two", "three"]);
			});
		}
	});

	describe("boundary at different positions in buffer", () => {
		it("detects boundary at the very start of the buffer", async () => {
			const raw = "\n\ndata:first\n\n";
			const buf = encoder.encode(raw);
			const body = streamFromBytes(buf);
			const stream = new EventStream<string>(body, parseString);
			const results = await collectStream(stream);
			expect(results).toEqual(["first"]);
		});

		it("detects boundary at end of buffer after message content", async () => {
			const raw = "data:only\r\n\r\n";
			const buf = encoder.encode(raw);
			const body = streamFromBytes(buf);
			const stream = new EventStream<string>(body, parseString);
			const results = await collectStream(stream);
			expect(results).toEqual(["only"]);
		});

		it("detects boundary with content before and after", async () => {
			const raw = "data:alpha\r\rdata:beta\r\r";
			const buf = encoder.encode(raw);
			const body = streamFromBytes(buf);
			const stream = new EventStream<string>(body, parseString);
			const results = await collectStream(stream);
			expect(results).toEqual(["alpha", "beta"]);
		});
	});

	describe("no false positives on single newlines", () => {
		it("does not split on a single LF within a message", async () => {
			const raw = "data:line1\ndata:line2\n\n";
			const buf = encoder.encode(raw);
			const body = streamFromBytes(buf);
			const stream = new EventStream<string>(body, parseString);
			const results = await collectStream(stream);
			expect(results).toEqual(["line1\nline2"]);
		});

		it("does not split on a single CR within a message", async () => {
			const raw = "data:line1\rdata:line2\r\r";
			const buf = encoder.encode(raw);
			const body = streamFromBytes(buf);
			const stream = new EventStream<string>(body, parseString);
			const results = await collectStream(stream);
			expect(results).toEqual(["line1\nline2"]);
		});

		it("does not split on a single CRLF within a message", async () => {
			const raw = "data:line1\r\ndata:line2\r\n\r\n";
			const buf = encoder.encode(raw);
			const body = streamFromBytes(buf);
			const stream = new EventStream<string>(body, parseString);
			const results = await collectStream(stream);
			expect(results).toEqual(["line1\nline2"]);
		});

		it("errors when EOF leaves an incomplete message with no newline", async () => {
			const raw = "data:incomplete";
			const buf = encoder.encode(raw);
			const body = streamFromBytes(buf);
			const stream = new EventStream<string>(body, parseString);
			await expect(collectStream(stream)).rejects.toMatchObject({
				name: "ConnectionLostError",
			});
		});

		it("errors when EOF leaves a partially framed message", async () => {
			const raw = "data:incomplete\n";
			const buf = encoder.encode(raw);
			const body = streamFromBytes(buf);
			const stream = new EventStream<string>(body, parseString);
			await expect(collectStream(stream)).rejects.toMatchObject({
				name: "ConnectionLostError",
			});
		});
	});

	describe("boundary detection across chunk boundaries", () => {
		it("detects boundary split across two chunks", async () => {
			const chunk1 = encoder.encode("data:hello\n");
			const chunk2 = encoder.encode("\ndata:world\n\n");
			const body = streamFromChunks([chunk1, chunk2]);
			const stream = new EventStream<string>(body, parseString);
			const results = await collectStream(stream);
			expect(results).toEqual(["hello", "world"]);
		});

		it("detects CRLF+CRLF boundary split across two chunks", async () => {
			const chunk1 = encoder.encode("data:hello\r\n\r");
			const chunk2 = encoder.encode("\ndata:world\r\n\r\n");
			const body = streamFromChunks([chunk1, chunk2]);
			const stream = new EventStream<string>(body, parseString);
			const results = await collectStream(stream);
			expect(results).toEqual(["hello", "world"]);
		});

		it("handles message data arriving one byte at a time", async () => {
			const full = encoder.encode("data:slow\n\n");
			const chunks: Uint8Array[] = [];
			for (let i = 0; i < full.length; i++) {
				chunks.push(full.slice(i, i + 1));
			}
			const body = streamFromChunks(chunks);
			const stream = new EventStream<string>(body, parseString);
			const results = await collectStream(stream);
			expect(results).toEqual(["slow"]);
		});

		it("does not silently drop buffered data when EOF cuts off a later message", async () => {
			const first = encoder.encode("data:first\n\n");
			const second = encoder.encode("data:second");
			const body = streamFromChunks([first, second]);
			const stream = new EventStream<string>(body, parseString);
			const reader = stream.getReader();

			await expect(reader.read()).resolves.toEqual({
				done: false,
				value: "first",
			});
			await expect(reader.read()).rejects.toMatchObject({
				name: "ConnectionLostError",
			});
		});
	});

	describe("mixed boundary types in a single stream", () => {
		it("handles different boundary types between consecutive messages", async () => {
			const raw = "data:a\n\ndata:b\r\rdata:c\r\n\r\ndata:d\n\r";
			const buf = encoder.encode(raw);
			const body = streamFromBytes(buf);
			const stream = new EventStream<string>(body, parseString);
			const results = await collectStream(stream);
			// \n\r after "data:d" is a valid LF+CR boundary, so "d" is emitted too
			expect(results).toEqual(["a", "b", "c", "d"]);
		});

		it("handles all 8 boundary variants in sequence", async () => {
			const parts = [
				"data:m1\n\n",
				"data:m2\r\r",
				"data:m3\n\r",
				"data:m4\r\n\r\n",
				"data:m5\n\r\n",
				"data:m6\r\n\r",
				"data:m7\r\n\n",
				"data:m8\r\r\n",
			];
			const raw = parts.join("");
			const buf = encoder.encode(raw);
			const body = streamFromBytes(buf);
			const stream = new EventStream<string>(body, parseString);
			const results = await collectStream(stream);
			expect(results).toEqual(["m1", "m2", "m3", "m4", "m5", "m6", "m7", "m8"]);
		});
	});

	describe("SSE fields are parsed correctly with various boundaries", () => {
		it("parses event, id, and data fields with LF+CR boundary", async () => {
			const raw = "event:update\nid:42\ndata:payload\n\r";
			const buf = encoder.encode(raw);
			const body = streamFromBytes(buf);

			const messages: SseMessage<string>[] = [];
			const stream = new EventStream<string>(body, (msg) => {
				messages.push(msg);
				return { done: false, value: msg.data ?? "" };
			});
			const results = await collectStream(stream);
			expect(results).toEqual(["payload"]);
			expect(messages[0]?.event).toBe("update");
			expect(messages[0]?.id).toBe("42");
		});

		it("parses multi-line data with CR+CRLF boundary", async () => {
			const raw = "data:line1\rdata:line2\rdata:line3\r\r\n";
			const buf = encoder.encode(raw);
			const body = streamFromBytes(buf);
			const stream = new EventStream<string>(body, parseString);
			const results = await collectStream(stream);
			expect(results).toEqual(["line1\nline2\nline3"]);
		});
	});
});

// Regression: #144
describe("SSE values and end markers", () => {
	it("should not drop falsy values like 0", async () => {
		const bytes = encoder.encode("data:0\n\n");
		const body = streamFromBytes(bytes);
		const stream = new EventStream<number>(body, (msg: SseMessage<string>) => {
			return { done: false, value: Number(msg.data) };
		});
		const results = await collectStream(stream);
		expect(results).toEqual([0]);
	});

	it("should correctly parse SSE lines with no colon", async () => {
		const bytes = encoder.encode("data\n\n");
		const body = streamFromBytes(bytes);
		let capturedMessage: SseMessage<string> | undefined;
		const stream = new EventStream<string>(body, (msg: SseMessage<string>) => {
			capturedMessage = msg;
			return { done: false, value: msg.data ?? "" };
		});
		const results = await collectStream(stream);
		expect(capturedMessage).toBeDefined();
		expect(capturedMessage!.data).toBe("");
		expect(results).toEqual([""]);
	});

	it("should stop processing after done is returned", async () => {
		const bytes = encoder.encode("data:first\n\ndata:second\n\n");
		const body = streamFromBytes(bytes);
		let callCount = 0;
		const stream = new EventStream<string>(body, (msg: SseMessage<string>) => {
			callCount++;
			if (callCount === 1) {
				return { done: true };
			}
			return { done: false, value: "should-not-appear" };
		});
		const results = await collectStream(stream);
		expect(results).toEqual([]);
		expect(callCount).toBe(1);
	});
});

// Regression: #161
/**
 * Creates a controllable upstream that counts how many times it has been pulled.
 */
function createCountingUpstream(messageCount: number) {
	let pullCount = 0;
	const encoder = new TextEncoder();

	const stream = new ReadableStream<Uint8Array>({
		pull(controller) {
			pullCount++;
			if (pullCount > messageCount) {
				controller.close();
				return;
			}
			const message = `data: message ${pullCount}\n\n`;
			controller.enqueue(encoder.encode(message));
		},
	});

	return {
		stream,
		get pullCount() {
			return pullCount;
		},
	};
}

describe("SSE backpressure", () => {
	it("does not pull from upstream when downstream has not requested more data", async () => {
		const upstream = createCountingUpstream(20);

		const eventStream = new EventStream<string>(upstream.stream, (msg) => {
			if (msg.data === undefined) return { done: false };
			return { done: false, value: msg.data };
		});

		const reader = eventStream.getReader();

		// Read exactly one message
		const first = await reader.read();
		expect(first.done).toBe(false);
		expect(first.value).toBe("message 1");

		// Give any pending microtasks/macrotasks a chance to run
		await new Promise((resolve) => setTimeout(resolve, 50));

		// The upstream should NOT have been pulled excessively.
		// With proper backpressure, pull() returns after satisfying demand.
		// The default HWM for ReadableStream is 1, so after enqueueing 1 item
		// and the consumer reading it, at most ~2-3 pulls are reasonable
		// (1 to fill the internal queue, 1 to satisfy the read, possibly 1 more).
		// Without the fix, all 20 messages would be pulled.
		expect(upstream.pullCount).toBeLessThanOrEqual(3);

		// Read the second message to verify the stream still works
		const second = await reader.read();
		expect(second.done).toBe(false);
		expect(second.value).toBe("message 2");

		await reader.cancel();
	});

	it("eventually delivers all messages when consumer reads them all", async () => {
		const totalMessages = 10;
		const upstream = createCountingUpstream(totalMessages);

		const eventStream = new EventStream<string>(upstream.stream, (msg) => {
			if (msg.data === undefined) return { done: false };
			return { done: false, value: msg.data };
		});

		const reader = eventStream.getReader();
		const received: string[] = [];

		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			received.push(value);
		}

		expect(received).toHaveLength(totalMessages);
		for (let i = 0; i < totalMessages; i++) {
			expect(received[i]).toBe(`message ${i + 1}`);
		}
	});

	it("handles batch messages with backpressure", async () => {
		const encoder = new TextEncoder();
		let pulled = false;

		// Upstream sends a single batch message
		const upstream = new ReadableStream<Uint8Array>({
			pull(controller) {
				if (!pulled) {
					pulled = true;
					const message = `data: [1,2,3]\n\n`;
					controller.enqueue(encoder.encode(message));
				} else {
					controller.close();
				}
			},
		});

		const eventStream = new EventStream<number>(upstream, (msg) => {
			if (msg.data === undefined) return { done: false };
			const arr = JSON.parse(msg.data) as number[];
			return { done: false, batch: true, value: arr };
		});

		const reader = eventStream.getReader();
		const results: number[] = [];

		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			results.push(value);
		}

		expect(results).toEqual([1, 2, 3]);
	});
});

// Regression: #184
/**
 * Build a minimal EventStream whose upstream yields the given SSE chunks
 * and then closes.
 */
function makeEventStream(chunks: string[]): EventStream<string> {
	const encoder = new TextEncoder();
	const body = new ReadableStream<Uint8Array>({
		start(controller) {
			for (const chunk of chunks) {
				controller.enqueue(encoder.encode(chunk));
			}
			controller.close();
		},
	});

	return new EventStream<string>(body, (msg) => {
		if (msg.data === undefined) return { done: true };
		return { done: false, value: msg.data };
	});
}

describe("SSE iterator cleanup", () => {
	it("return() after exhaustion returns { done: true } without throwing", async () => {
		const stream = makeEventStream(["data: hello\n\n"]);

		// Force the polyfill path by grabbing the iterator directly.
		// We access the polyfill by calling [Symbol.asyncIterator]() which
		// may use the native path. To reliably test the polyfill, we
		// temporarily remove the native implementation.
		const proto = ReadableStream.prototype as any;
		const original = proto[Symbol.asyncIterator];
		proto[Symbol.asyncIterator] = undefined;
		try {
			const iter = stream[Symbol.asyncIterator]();

			// Consume the single item
			const first = await iter.next();
			expect(first).toEqual({ done: false, value: "hello" });

			// Exhaust the stream
			const second = await iter.next();
			expect(second).toEqual({ done: true, value: undefined });

			// BUG: Before the fix, this throws ERR_INVALID_STATE because
			// the reader lock was already released in next().
			const result = await iter.return!();
			expect(result).toEqual({ done: true, value: undefined });
		} finally {
			proto[Symbol.asyncIterator] = original;
		}
	});

	it("throw() after exhaustion returns { done: true } without throwing", async () => {
		const stream = makeEventStream(["data: world\n\n"]);

		const proto = ReadableStream.prototype as any;
		const original = proto[Symbol.asyncIterator];
		proto[Symbol.asyncIterator] = undefined;
		try {
			const iter = stream[Symbol.asyncIterator]();

			// Consume and exhaust
			await iter.next();
			await iter.next();

			// BUG: Before the fix, this also throws ERR_INVALID_STATE.
			const result = await iter.throw!(new Error("test"));
			expect(result).toEqual({ done: true, value: undefined });
		} finally {
			proto[Symbol.asyncIterator] = original;
		}
	});

	it("return() before exhaustion cancels cleanly", async () => {
		const stream = makeEventStream(["data: a\n\ndata: b\n\n"]);

		const proto = ReadableStream.prototype as any;
		const original = proto[Symbol.asyncIterator];
		proto[Symbol.asyncIterator] = undefined;
		try {
			const iter = stream[Symbol.asyncIterator]();

			// Read one item but don't exhaust
			const first = await iter.next();
			expect(first).toEqual({ done: false, value: "a" });

			// Early return should work fine (reader still attached)
			const result = await iter.return!();
			expect(result).toEqual({ done: true, value: undefined });
		} finally {
			proto[Symbol.asyncIterator] = original;
		}
	});
});
