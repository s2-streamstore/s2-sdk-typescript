import { describe, expect, it } from "vitest";
import { ReadUnwrittenError, ServerError } from "../error.js";
import { createClient, createConfig } from "../generated/client/index.js";
import { fromAPIStreamPosition } from "../internal/mappers.js";
import { FetchReadSession } from "../lib/stream/transport/fetch/index.js";

/**
 * Issue #257 (camelCase polish): ReadUnwrittenError.tail exposes the public
 * StreamPosition shape and is only constructed when the 416 payload contains a
 * valid tail.
 */
describe("ReadUnwrittenError.tail", () => {
	it("exposes the tail as a camelCase StreamPosition", () => {
		const err = new ReadUnwrittenError({
			tail: { seqNum: 42, timestamp: 1000 },
		});

		expect(err.tail).toEqual({ seqNum: 42, timestamp: 1000 });
		expect(err.tail).not.toHaveProperty("seq_num");
		expect(err.message).toContain("seqNum=42");
		expect(err.status).toBe(416);
		expect(err.code).toBeUndefined();
		expect(err.hasNoSideEffects()).toBe(true);
		expect(err.isRetryable()).toBe(false);
	});

	it("maps the wire payload used by transports to the public shape", () => {
		const tail = fromAPIStreamPosition({ seq_num: 7, timestamp: 456 });

		expect(tail).toEqual({ seqNum: 7, timestamp: 456 });
	});

	it("maps fetch readSession 416 payload tails to ReadUnwrittenError and keeps tailless 416 as ServerError", async () => {
		const withTail = createClient(
			createConfig({
				auth: "ignored",
				baseUrl: "http://example.test/v1",
				fetch: (async () =>
					new Response(
						JSON.stringify({
							tail: { seq_num: 3, timestamp: 1234 },
						}),
						{
							status: 416,
							statusText: "Range Not Satisfiable",
							headers: { "content-type": "application/json" },
						},
					)) as unknown as typeof fetch,
			}),
		);

		await expect(
			FetchReadSession.create(withTail, "test-stream", { seq_num: 999_999 }),
		).rejects.toMatchObject({
			name: "ReadUnwrittenError",
			status: 416,
			code: undefined,
			tail: { seqNum: 3, timestamp: 1234 },
		});

		const withoutTail = createClient(
			createConfig({
				auth: "ignored",
				baseUrl: "http://example.test/v1",
				fetch: (async () =>
					new Response("out of range", {
						status: 416,
						statusText: "Range Not Satisfiable",
					})) as unknown as typeof fetch,
			}),
		);

		const err = await FetchReadSession.create(withoutTail, "test-stream", {
			seq_num: 999_999,
		}).catch((e) => e);
		expect(err).toBeInstanceOf(ServerError);
		expect(err).not.toBeInstanceOf(ReadUnwrittenError);
		expect((err as ServerError).status).toBe(416);
		expect((err as ServerError).serverMessage).toBe("out of range");
	});
});
