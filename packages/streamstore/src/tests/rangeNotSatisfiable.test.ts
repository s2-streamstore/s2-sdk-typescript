import { afterEach, describe, expect, it, vi } from "vitest";
import { createApiClient } from "../lib/client.js";
import { FetchReadSession } from "../lib/stream/transport/fetch/index.js";

/**
 * Issue #257 (camelCase polish): the 416 error's tail exposed the
 * wire-format seq_num. It now uses the public StreamPosition shape.
 */
describe("ReadUnwrittenError.tail", () => {
	afterEach(() => vi.unstubAllGlobals());

	it("maps fetch readSession 416 payload tails to the public shape", async () => {
		vi.stubGlobal(
			"fetch",
			(async () =>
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
		);
		const client = createApiClient("http://example.test/v1", () => "t", {});

		await expect(
			FetchReadSession.create(client, "test-stream", { seq_num: 999_999 }),
		).rejects.toMatchObject({
			name: "ReadUnwrittenError",
			status: 416,
			tail: { seqNum: 3, timestamp: new Date(1234) },
		});
	});
});
