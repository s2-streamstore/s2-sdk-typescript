import {
	FencingTokenMismatchError,
	type ReadRecord,
	ReadUnwrittenError,
} from "@s2-dev/streamstore";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { openTestProducer } from "../../../test-helpers.js";

/**
 * Issue #237: `createResumableStream` called `makeStream().tee()` before
 * validation, leaking both teed branches on every early return. After the
 * fix, the caller's stream is only created once validation succeeds.
 */

const mock = vi.hoisted(() => ({
	handle: {} as Record<string, unknown>,
}));

vi.mock("@s2-dev/streamstore", async () => {
	const actual = await vi.importActual<typeof import("@s2-dev/streamstore")>(
		"@s2-dev/streamstore",
	);
	class MockS2 {
		basin() {
			return { stream: () => mock.handle };
		}
	}
	return { ...actual, S2: MockS2 };
});

/** A ReadBatch whose single record is a terminal fence ("stream done"). */
const doneBatch = {
	records: [
		{
			headers: [["", "fence"]],
			body: "end-abc12",
		},
	],
};

function makeCtx(waitUntilPromises: Promise<unknown>[] = []) {
	return import("../../index.js").then(({ createResumableStreamContext }) =>
		createResumableStreamContext({
			batchSize: 1,
			lingerDuration: 0,
			waitUntil: (p) => {
				waitUntilPromises.push(p.catch(() => {}));
			},
		}),
	);
}

describe("Issue #237: no stream is created when validation fails", () => {
	const savedEnv: Record<string, string | undefined> = {};

	beforeAll(() => {
		for (const key of [
			"S2_ACCESS_TOKEN",
			"S2_BASIN",
			"S2_ACCOUNT_ENDPOINT",
			"S2_BASIN_ENDPOINT",
		]) {
			savedEnv[key] = process.env[key];
		}

		process.env.S2_ACCESS_TOKEN = "ignored";
		process.env.S2_BASIN = "test-basin";
		process.env.S2_ACCOUNT_ENDPOINT = "http://localhost:80";
		process.env.S2_BASIN_ENDPOINT = "http://localhost:80";
	});

	afterAll(() => {
		for (const [key, value] of Object.entries(savedEnv)) {
			if (value === undefined) {
				delete process.env[key];
			} else {
				process.env[key] = value;
			}
		}
		vi.restoreAllMocks();
	});

	it("does not invoke makeStream when the stream is already done", async () => {
		mock.handle = {
			read: () => Promise.resolve(doneBatch),
		};
		const makeStream = vi.fn(() => new ReadableStream<string>());
		const ctx = await makeCtx();

		const result = await ctx.resumableStream("done-stream", makeStream);

		expect(result).toBeNull();
		expect(makeStream).not.toHaveBeenCalled();
	}, 10_000);

	it("does not invoke makeStream when the status check fails", async () => {
		mock.handle = {
			read: () => Promise.reject(new Error("boom")),
		};
		const makeStream = vi.fn(() => new ReadableStream<string>());
		const ctx = await makeCtx();

		const result = await ctx.resumableStream("broken-stream", makeStream);

		expect(result).toBeNull();
		expect(makeStream).not.toHaveBeenCalled();
	}, 10_000);

	it("does not invoke makeStream when another writer holds the fence", async () => {
		mock.handle = {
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
		const ctx = await makeCtx();

		const result = await ctx.resumableStream("contested-stream", makeStream);

		expect(result).toBeNull();
		expect(makeStream).not.toHaveBeenCalled();
	}, 10_000);

	it("does not invoke makeStream when the fence append fails", async () => {
		mock.handle = {
			read: () =>
				Promise.reject(
					new ReadUnwrittenError({
						tail: { seqNum: 0, timestamp: 0 },
					}),
				),
			append: () => Promise.reject(new Error("append failed")),
		};
		const makeStream = vi.fn(() => new ReadableStream<string>());
		const ctx = await makeCtx();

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
		mock.handle = {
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
		const ctx = await makeCtx(waitUntilPromises);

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
