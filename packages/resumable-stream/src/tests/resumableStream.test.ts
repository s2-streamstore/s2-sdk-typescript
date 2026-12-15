import {
	FencingTokenMismatchError,
	type ReadRecord,
	ReadUnwrittenError,
	type S2,
} from "@s2-dev/streamstore";
import { describe, expect, it, vi } from "vitest";
import { openTestProducer } from "../../test-helpers.js";
import { createResumableStreamContext } from "../index.js";

/** A ReadBatch whose single record is a terminal fence ("stream done"). */
const doneBatch = {
	records: [
		{
			headers: [["", "fence"]],
			body: "end-abc12",
		},
	],
};

function makeCtx(handle: object, waitUntilPromises: Promise<unknown>[] = []) {
	return createResumableStreamContext({
		s2: { basin: () => ({ stream: () => handle }) } as unknown as S2,
		basin: "test-basin",
		batchSize: 1,
		lingerDuration: 0,
		waitUntil: (promise) => {
			waitUntilPromises.push(promise.catch(() => {}));
		},
	});
}

// Regression: #194
it("returns null when the read session fails to open", async () => {
	const readSession = vi.fn().mockRejectedValue(new Error("Not Found (404)"));
	const ctx = makeCtx({ readSession });
	expect(await ctx.resumeStream("missing-stream")).toBeNull();
	expect(readSession).toHaveBeenCalledOnce();
}, 2000);

// Regression: #237
describe("stream creation and durable replay", () => {
	it("does not invoke makeStream when the stream is already done", async () => {
		const handle = {
			read: () => Promise.resolve(doneBatch),
		};
		const makeStream = vi.fn(() => new ReadableStream<string>());
		const ctx = makeCtx(handle);

		const result = await ctx.resumableStream("done-stream", makeStream);

		expect(result).toBeNull();
		expect(makeStream).not.toHaveBeenCalled();
	}, 10_000);

	it("does not invoke makeStream when the status check fails", async () => {
		const handle = {
			read: () => Promise.reject(new Error("boom")),
		};
		const makeStream = vi.fn(() => new ReadableStream<string>());
		const ctx = makeCtx(handle);

		const result = await ctx.resumableStream("broken-stream", makeStream);

		expect(result).toBeNull();
		expect(makeStream).not.toHaveBeenCalled();
	}, 10_000);

	it("does not invoke makeStream when another writer holds the fence", async () => {
		const handle = {
			read: () =>
				Promise.reject(
					new ReadUnwrittenError({
						tail: { seqNum: 0, timestamp: 0 },
					}),
				),
			append: () =>
				Promise.reject(
					new FencingTokenMismatchError({
						message: "fencing token mismatch",
						currentFencingToken: "other-writer",
					}),
				),
			// resumeStream path; reject so it resolves to null.
			readSession: () => Promise.reject(new Error("Not Found (404)")),
		};
		const makeStream = vi.fn(() => new ReadableStream<string>());
		const ctx = makeCtx(handle);

		const result = await ctx.resumableStream("contested-stream", makeStream);

		expect(result).toBeNull();
		expect(makeStream).not.toHaveBeenCalled();
	}, 10_000);

	it("does not invoke makeStream when the fence append fails", async () => {
		const handle = {
			read: () =>
				Promise.reject(
					new ReadUnwrittenError({
						tail: { seqNum: 0, timestamp: 0 },
					}),
				),
			append: () => Promise.reject(new Error("append failed")),
		};
		const makeStream = vi.fn(() => new ReadableStream<string>());
		const ctx = makeCtx(handle);

		const result = await ctx.resumableStream("unappendable-stream", makeStream);

		expect(result).toBeNull();
		expect(makeStream).not.toHaveBeenCalled();
	}, 10_000);

	it("creates the stream once, never calls tee(), and lazily tails durable values from S2", async () => {
		const stored: ReadRecord<"string">[] = [];
		const readSessionSpy = vi.fn();
		const toText = (v: string | Uint8Array) =>
			typeof v === "string" ? v : new TextDecoder().decode(v);
		const pushRecords = (
			records: ReadonlyArray<{
				body: string | Uint8Array;
				headers?: ReadonlyArray<
					readonly [string | Uint8Array, string | Uint8Array]
				>;
			}>,
		) => {
			const start = stored.length;
			for (const rec of records) {
				stored.push({
					seqNum: stored.length,
					body: toText(rec.body),
					headers: (rec.headers ?? []).map(([k, v]) => [toText(k), toText(v)]),
					timestamp: Date.now(),
				});
			}
			return {
				start: { seqNum: start, timestamp: 0 },
				end: { seqNum: stored.length, timestamp: 0 },
				tail: { seqNum: stored.length, timestamp: 0 },
			};
		};
		const handle = {
			read: () =>
				Promise.reject(
					new ReadUnwrittenError({
						tail: { seqNum: 0, timestamp: 0 },
					}),
				),
			append: (input: { records: Parameters<typeof pushRecords>[0] }) =>
				Promise.resolve(pushRecords(input.records)),
			producer: openTestProducer,
			appendSession: () =>
				Promise.resolve({
					readable: new ReadableStream(),
					writable: new WritableStream(),
					acks: () => new ReadableStream(),
					lastAckedPosition: () => undefined,
					failureCause: () => undefined,
					submit: async (input: {
						records: Parameters<typeof pushRecords>[0];
					}) => {
						const ack = pushRecords(input.records);
						return {
							ack: async () => ack,
							bytes: 0,
							numRecords: input.records.length,
						};
					},
					close: () => Promise.resolve(),
					[Symbol.asyncDispose]: () => Promise.resolve(),
				}),
			readSession: (input?: { start?: { from?: { seqNum?: number } } }) => {
				readSessionSpy();
				const from = input?.start?.from?.seqNum ?? 0;
				return Promise.resolve(
					new ReadableStream<ReadRecord<"string">>({
						start(controller) {
							for (const rec of stored.filter((r) => r.seqNum >= from)) {
								controller.enqueue(rec);
							}
							controller.close();
						},
					}),
				);
			},
			close: () => Promise.resolve(),
		};
		const teeSpy = vi.fn();
		const makeStream = vi.fn(() => {
			const stream = new ReadableStream<string>({
				start(controller) {
					controller.enqueue("x");
					controller.enqueue("y");
					controller.close();
				},
			});
			stream.tee = (() => {
				teeSpy();
				throw new Error("tee must not be called");
			}) as typeof stream.tee;
			return stream;
		});
		const waitUntilPromises: Promise<unknown>[] = [];
		const ctx = makeCtx(handle, waitUntilPromises);

		const result = await ctx.resumableStream("fresh-stream", makeStream);

		expect(makeStream).toHaveBeenCalledTimes(1);
		expect(teeSpy).not.toHaveBeenCalled();
		expect(readSessionSpy).not.toHaveBeenCalled();
		expect(result).not.toBeNull();

		await Promise.all(waitUntilPromises);

		const got: string[] = [];
		const reader = result!.getReader();
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			got.push(value);
		}
		expect(got).toEqual(["x", "y"]);
	}, 10_000);
});
