import { describe, expect, it, vi } from "vitest";
import { pipeSseFrames, subscribeSse } from "../client-utils.js";

// Regression: #234
function textFrame(id: number, data: string): string {
	return `id: ${id}\ndata: ${data}\n\n`;
}

/** An endless SSE body that records whether it was canceled. */
function endlessBody(): {
	body: ReadableStream<Uint8Array>;
	wasCancelled: () => boolean;
} {
	const encoder = new TextEncoder();
	let cancelled = false;
	let nextId = 1;
	const body = new ReadableStream<Uint8Array>({
		pull(controller) {
			controller.enqueue(encoder.encode(textFrame(nextId, `chunk-${nextId}`)));
			nextId += 1;
		},
		cancel() {
			cancelled = true;
		},
	});
	return { body, wasCancelled: () => cancelled };
}

describe("SSE cancellation", () => {
	it("cancels the source body when the consumer breaks without an abort signal", async () => {
		const { body, wasCancelled } = endlessBody();

		for await (const frame of pipeSseFrames(body)) {
			expect(frame.data).toBe("chunk-1");
			break;
		}

		// Cancellation propagates through the pipeThrough chain asynchronously.
		await vi.waitFor(() => {
			expect(wasCancelled()).toBe(true);
		});
	});

	it("cancels the source body when the consumer throws mid-iteration", async () => {
		const { body, wasCancelled } = endlessBody();

		await expect(
			(async () => {
				for await (const _frame of pipeSseFrames(body)) {
					throw new Error("consumer failure");
				}
			})(),
		).rejects.toThrow("consumer failure");

		await vi.waitFor(() => {
			expect(wasCancelled()).toBe(true);
		});
	});

	it("still cancels via the abort signal", async () => {
		const { body, wasCancelled } = endlessBody();
		const controller = new AbortController();

		for await (const _frame of pipeSseFrames(body, controller.signal)) {
			controller.abort();
		}

		await vi.waitFor(() => {
			expect(wasCancelled()).toBe(true);
		});
	});

	it("consumes a finite body to completion without error", async () => {
		const encoder = new TextEncoder();
		const body = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(encoder.encode(textFrame(1, "a")));
				controller.enqueue(encoder.encode(textFrame(2, "b")));
				controller.close();
			},
		});

		const got: string[] = [];
		for await (const frame of pipeSseFrames(body)) {
			got.push(frame.data);
		}
		expect(got).toEqual(["a", "b"]);
	});
});

// Regression: #249
function sseFrame(id: number, data: unknown): string {
	return `id: ${id}\ndata: ${JSON.stringify(data)}\n\n`;
}

/** A body that yields `prefix`, then errors mid-stream. */
function erroringBody(prefix: string): ReadableStream<Uint8Array> {
	const encoder = new TextEncoder();
	let sent = false;
	return new ReadableStream<Uint8Array>({
		pull(controller) {
			if (!sent) {
				sent = true;
				controller.enqueue(encoder.encode(prefix));
				return;
			}
			controller.error(new Error("Network failure during pull"));
		},
	});
}

function sseResponse(body: BodyInit | null, status = 200): Response {
	return new Response(body, {
		status,
		headers: { "Content-Type": "text/event-stream" },
	});
}

async function collect<T>(
	iterable: AsyncIterable<T>,
	limit: number,
): Promise<T[]> {
	const out: T[] = [];
	for await (const item of iterable) {
		out.push(item);
		if (out.length >= limit) break;
	}
	return out;
}

describe("SSE reconnection", () => {
	it("reconnects from the last cursor when the stream errors mid-iteration", async () => {
		const responses = [
			sseResponse(erroringBody(sseFrame(1, { n: 1 }))),
			sseResponse(sseFrame(2, { n: 2 })),
		];
		const urls: string[] = [];
		const fetch: typeof globalThis.fetch = async (input) => {
			urls.push(typeof input === "string" ? input : input.toString());
			const next = responses.shift();
			if (!next) throw new Error("unexpected extra fetch");
			return next;
		};

		const got = await collect(
			subscribeSse<{ n: number }>({
				url: "/replay",
				fetch,
				reconnectBackoffMs: [0],
			}),
			2,
		);

		expect(got).toEqual([{ n: 1 }, { n: 2 }]);
		// Reconnect resumed from the cursor advanced by frame id 1.
		expect(urls[1]).toBe("/replay?from=1");
	});

	it("rethrows the mid-stream error when reconnect is disabled", async () => {
		const fetch: typeof globalThis.fetch = async () =>
			sseResponse(erroringBody(sseFrame(1, { n: 1 })));

		const iter = subscribeSse<{ n: number }>({
			url: "/replay",
			fetch,
			reconnectBackoffMs: [],
		});

		await expect(collect(iter, 5)).rejects.toThrow(
			"Network failure during pull",
		);
	});
});
