import { describe, expect, it, vi } from "vitest";
import { S2 } from "../index.js";
import { filterAsync, type PageFetcher, paginate } from "../lib/paginate.js";

/** Collect all items from an async iterable into an array. */
async function collect<T>(iterable: AsyncIterable<T>): Promise<T[]> {
	const result: T[] = [];
	for await (const item of iterable) {
		result.push(item);
	}
	return result;
}

describe("paginate", () => {
	it("should yield all items across multiple pages", async () => {
		const fetcher: PageFetcher<{ name: string }, {}> = vi
			.fn()
			.mockResolvedValueOnce({
				items: [{ name: "a" }, { name: "b" }],
				hasMore: true,
			})
			.mockResolvedValueOnce({
				items: [{ name: "c" }, { name: "d" }],
				hasMore: false,
			});

		const result = await collect(paginate(fetcher, {}, (item) => item.name));

		expect(result).toEqual([
			{ name: "a" },
			{ name: "b" },
			{ name: "c" },
			{ name: "d" },
		]);
		expect(fetcher).toHaveBeenCalledTimes(2);
	});

	it("should handle a single page with hasMore=false", async () => {
		const fetcher: PageFetcher<{ name: string }, {}> = vi
			.fn()
			.mockResolvedValueOnce({
				items: [{ name: "only" }],
				hasMore: false,
			});

		const result = await collect(paginate(fetcher, {}, (item) => item.name));

		expect(result).toEqual([{ name: "only" }]);
		expect(fetcher).toHaveBeenCalledTimes(1);
	});

	it("should handle an empty first page", async () => {
		const fetcher: PageFetcher<{ name: string }, {}> = vi
			.fn()
			.mockResolvedValueOnce({
				items: [],
				hasMore: false,
			});

		const result = await collect(paginate(fetcher, {}, (item) => item.name));

		expect(result).toEqual([]);
		expect(fetcher).toHaveBeenCalledTimes(1);
	});

	it("checks the final key before yielding a retried page", async () => {
		const page = (id: string, has_more: boolean) =>
			Response.json({ access_tokens: [{ id }], has_more });
		const fetch = vi
			.fn<(request: Request) => Promise<Response>>()
			.mockResolvedValueOnce(page("\u{10000}", true))
			.mockResolvedValueOnce(new Response(null, { status: 503 }))
			.mockResolvedValueOnce(page("\u{10000}", false));
		vi.stubGlobal("fetch", fetch);
		const client = new S2({
			accessToken: "test",
			retry: { maxAttempts: 2, minBaseDelayMillis: 0, maxBaseDelayMillis: 0 },
		});
		try {
			const tokens = client.accessTokens
				.listAll({ startAfter: "\ue000" })
				[Symbol.asyncIterator]();
			const first = await tokens.next();
			expect(first.value.id).toBe("\u{10000}");
			first.value.id = "changed";
			await expect(tokens.next()).rejects.toMatchObject({
				name: "ProtocolError",
				message: expect.stringContaining(
					"listAllAccessTokens after 2 attempts",
				),
			});
			expect(
				fetch.mock.calls.map(([request]) => [
					new URL(request.url).searchParams.get("start_after"),
					request.headers.get("s2-attempt"),
				]),
			).toEqual([
				["\ue000", "1"],
				["\u{10000}", "1"],
				["\u{10000}", "2"],
			]);
		} finally {
			client.close();
			vi.unstubAllGlobals();
		}
	});

	it("rejects an empty page that promises more items", async () => {
		const fetcher: PageFetcher<{ name: string }, {}> = vi
			.fn()
			.mockResolvedValueOnce({
				items: [],
				hasMore: true,
			});

		await expect(
			collect(paginate(fetcher, {}, (item) => item.name)),
		).rejects.toMatchObject({ name: "ProtocolError" });
		expect(fetcher).toHaveBeenCalledTimes(1);
	});
});

describe("filterAsync", () => {
	it("should filter items based on the predicate", async () => {
		async function* source() {
			yield 1;
			yield 2;
			yield 3;
			yield 4;
			yield 5;
		}

		const result = await collect(filterAsync(source(), (n) => n % 2 === 0));

		expect(result).toEqual([2, 4]);
	});

	it("should preserve order of items", async () => {
		async function* source() {
			yield "c";
			yield "a";
			yield "b";
		}

		const result = await collect(filterAsync(source(), () => true));

		expect(result).toEqual(["c", "a", "b"]);
	});

	it("should handle empty async iterable", async () => {
		async function* source(): AsyncGenerator<number> {
			// yields nothing
		}

		const result = await collect(filterAsync(source(), () => true));

		expect(result).toEqual([]);
	});

	it("should yield nothing when predicate matches no items", async () => {
		async function* source() {
			yield 1;
			yield 2;
			yield 3;
		}

		const result = await collect(filterAsync(source(), () => false));

		expect(result).toEqual([]);
	});
});

describe("paginate + filterAsync (regression #115)", () => {
	/**
	 * Regression test for issue #115:
	 * When an entire page consists of items that would be filtered out
	 * (e.g. deleted resources), paginate must NOT stop early.
	 * Previously, filtering was done inside the paginate fetcher, which
	 * caused paginate to see an empty items array and break out of its
	 * loop even though hasMore was true.
	 *
	 * The fix moved filtering outside paginate via filterAsync.
	 */
	it("should not stop prematurely when a full page of items is filtered out", async () => {
		type Item = { name: string; deleted: boolean };

		// Page 1: two items, both deleted -- all will be filtered
		// Page 2: two items, both active -- these must still be yielded
		const fetcher: PageFetcher<Item, {}> = vi
			.fn()
			.mockResolvedValueOnce({
				items: [
					{ name: "del-1", deleted: true },
					{ name: "del-2", deleted: true },
				],
				hasMore: true,
			})
			.mockResolvedValueOnce({
				items: [
					{ name: "live-1", deleted: false },
					{ name: "live-2", deleted: false },
				],
				hasMore: false,
			});

		const allItems = paginate(fetcher, {}, (item) => item.name);
		const filtered = filterAsync(allItems, (item) => !item.deleted);

		const result = await collect(filtered);

		// The key assertion: we must still see items from page 2
		expect(result).toEqual([
			{ name: "live-1", deleted: false },
			{ name: "live-2", deleted: false },
		]);
		// Both pages must have been fetched
		expect(fetcher).toHaveBeenCalledTimes(2);
	});

	it("should handle multiple consecutive pages of filtered-out items", async () => {
		type Item = { name: string; deleted: boolean };

		// Pages 1, 2, 3: all deleted items
		// Page 4: active items
		const fetcher: PageFetcher<Item, {}> = vi
			.fn()
			.mockResolvedValueOnce({
				items: [{ name: "del-1", deleted: true }],
				hasMore: true,
			})
			.mockResolvedValueOnce({
				items: [{ name: "del-2", deleted: true }],
				hasMore: true,
			})
			.mockResolvedValueOnce({
				items: [{ name: "del-3", deleted: true }],
				hasMore: true,
			})
			.mockResolvedValueOnce({
				items: [
					{ name: "live-1", deleted: false },
					{ name: "live-2", deleted: false },
				],
				hasMore: false,
			});

		const allItems = paginate(fetcher, {}, (item) => item.name);
		const filtered = filterAsync(allItems, (item) => !item.deleted);

		const result = await collect(filtered);

		expect(result).toEqual([
			{ name: "live-1", deleted: false },
			{ name: "live-2", deleted: false },
		]);
		expect(fetcher).toHaveBeenCalledTimes(4);
	});

	it("should yield active items from mixed pages while skipping deleted ones", async () => {
		type Item = { name: string; deleted: boolean };

		// Page 1: mix of active and deleted
		// Page 2: all deleted
		// Page 3: mix of active and deleted
		const fetcher: PageFetcher<Item, {}> = vi
			.fn()
			.mockResolvedValueOnce({
				items: [
					{ name: "a", deleted: false },
					{ name: "b", deleted: true },
					{ name: "c", deleted: false },
				],
				hasMore: true,
			})
			.mockResolvedValueOnce({
				items: [
					{ name: "d", deleted: true },
					{ name: "e", deleted: true },
				],
				hasMore: true,
			})
			.mockResolvedValueOnce({
				items: [
					{ name: "f", deleted: true },
					{ name: "g", deleted: false },
				],
				hasMore: false,
			});

		const allItems = paginate(fetcher, {}, (item) => item.name);
		const filtered = filterAsync(allItems, (item) => !item.deleted);

		const result = await collect(filtered);

		expect(result).toEqual([
			{ name: "a", deleted: false },
			{ name: "c", deleted: false },
			{ name: "g", deleted: false },
		]);
		expect(fetcher).toHaveBeenCalledTimes(3);
	});

	it("should pass correct cursors through pages of deleted items", async () => {
		type Item = { name: string; deleted: boolean };

		const fetcher: PageFetcher<Item, {}> = vi
			.fn()
			.mockResolvedValueOnce({
				items: [{ name: "del-a", deleted: true }],
				hasMore: true,
			})
			.mockResolvedValueOnce({
				items: [{ name: "live-b", deleted: false }],
				hasMore: false,
			});

		const allItems = paginate(fetcher, {}, (item) => item.name);
		const filtered = filterAsync(allItems, (item) => !item.deleted);

		const result = await collect(filtered);

		expect(result).toEqual([{ name: "live-b", deleted: false }]);

		// Verify correct cursor was used for the second page fetch.
		// The cursor should be "del-a" (the last item from page 1),
		// even though that item will be filtered out.
		expect(fetcher).toHaveBeenNthCalledWith(1, { startAfter: undefined });
		expect(fetcher).toHaveBeenNthCalledWith(2, { startAfter: "del-a" });
	});

	it("should return empty when all pages contain only deleted items", async () => {
		type Item = { name: string; deleted: boolean };

		const fetcher: PageFetcher<Item, {}> = vi
			.fn()
			.mockResolvedValueOnce({
				items: [{ name: "del-1", deleted: true }],
				hasMore: true,
			})
			.mockResolvedValueOnce({
				items: [{ name: "del-2", deleted: true }],
				hasMore: false,
			});

		const allItems = paginate(fetcher, {}, (item) => item.name);
		const filtered = filterAsync(allItems, (item) => !item.deleted);

		const result = await collect(filtered);

		expect(result).toEqual([]);
		expect(fetcher).toHaveBeenCalledTimes(2);
	});
});
