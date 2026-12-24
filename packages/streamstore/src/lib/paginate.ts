import createDebug from "debug";
import type { RetryConfig } from "../common.js";
import { ProtocolError, withOpScope } from "../error.js";
import type { Client } from "../generated/client/types.gen.js";
import { integer } from "../internal/numbers.js";
import { withRetries } from "./retry.js";

const debug = createDebug("s2:paginate");

/**
 * Paginated response containing a page of results.
 *
 * @template T The type of items in the page
 */
export interface Page<T> {
	/**
	 * Items in this page.
	 */
	readonly values: readonly T[];
	/**
	 * Whether there are more pages available.
	 * If true, use the last item in `values` as the cursor for the next page.
	 */
	readonly hasMore: boolean;
}

/**
 * A function that fetches a single page of results.
 * @template TItem The type of items in the page
 * @template TArgs The query arguments type
 */
export type PageFetcher<TItem, TArgs> = (
	args: TArgs & { startAfter?: string },
) => Promise<{ items: TItem[]; hasMore: boolean }>;

/**
 * Arguments for listAll pagination methods.
 * Adds includeDeleted option to include resources pending deletion.
 */
export type ListAllArgs<TArgs> = TArgs & {
	/** Include resources that are pending deletion (default: false). */
	includeDeleted?: boolean;
};

/**
 * Creates a lazy async iterable that automatically paginates through all results.
 *
 * @template TItem The type of items being paginated
 * @template TArgs The query arguments type
 * @param fetcher Function that fetches a single page of results
 * @param args Query arguments, including an optional initial startAfter
 * @param getCursor Extract the item key. Page cursors must increase in UTF-8 byte order.
 * @returns An async iterable that yields items one at a time, fetching pages as needed
 *
 * @example
 * ```ts
 * const allBasins = paginate(
 *   (args) => this.list(args).then(r => ({ items: r.basins, hasMore: r.hasMore })),
 *   { prefix: "my-" },
 *   (basin) => basin.name
 * );
 *
 * for await (const basin of allBasins) {
 *   console.log(basin.name);
 * }
 * ```
 */
export function paginate<TItem, TArgs>(
	fetcher: PageFetcher<TItem, TArgs>,
	args: TArgs,
	getCursor: (item: TItem) => string,
): AsyncIterable<TItem> {
	const filters = { ...args } as TArgs & Filters;
	if (filters.limit !== undefined) integer("limit", filters.limit, 0, 1000);
	return iteratePages(filters.startAfter, async (startAfter) => {
		const { items, hasMore } = await fetcher({ ...filters, startAfter });
		return checkedPage(items, hasMore, getCursor, startAfter);
	});
}

const encoder = new TextEncoder();

// UTF-8 sorts by code point. JavaScript compares UTF-16 code units.
function advances(key: string, cursor: string): boolean {
	const a = encoder.encode(key);
	const b = encoder.encode(cursor);
	for (let i = 0; i < Math.min(a.length, b.length); i++) {
		if (a[i] !== b[i]) return a[i]! > b[i]!;
	}
	return a.length > b.length;
}

function checkedPage<T>(
	items: T[],
	hasMore: boolean,
	getCursor: (item: T) => string,
	startAfter?: string,
) {
	if (!Array.isArray(items) || typeof hasMore !== "boolean") {
		throw new ProtocolError("Expected a list of items and a boolean has_more");
	}
	if (!items.length && hasMore) {
		throw new ProtocolError("List page has_more is true with no items");
	}
	let cursor: string | undefined;
	if (items.length) {
		cursor = getCursor(items[items.length - 1]!);
		if (typeof cursor !== "string" || !cursor) {
			throw new ProtocolError("Missing item key in list response");
		}
	}
	if (startAfter && cursor && !advances(cursor, startAfter)) {
		throw new ProtocolError("List page did not advance past start_after");
	}
	return { items, hasMore, cursor };
}

type Filters = { prefix?: string; startAfter?: string; limit?: number };

type ListRequest = {
	client: Client;
	signal: AbortSignal;
	headers: Record<string, string>;
	query: { prefix?: string; start_after?: string; limit?: number };
};

/** @internal */
export function listing<Raw, Item>(options: {
	resource: "Basins" | "Streams" | "NetworkPolicies" | "AccessTokens";
	basin?: string;
	client: Client;
	signal?: AbortSignal;
	retryConfig?: RetryConfig;
	fetchPage: (
		request: ListRequest,
	) => Promise<{ items: Raw[]; hasMore: boolean }>;
	key: (item: Raw) => string;
	transform: (item: Raw) => Item;
}) {
	const { client, signal, basin, retryConfig, resource } = options;

	function prepare({ prefix, startAfter, limit }: Filters, all: boolean) {
		const op = {
			operation: all ? `listAll${resource}` : `list${resource}`,
			basin,
			readOnly: true,
		};
		if (limit !== undefined)
			withOpScope(op, () => integer("limit", limit, 0, 1000));

		const fetchPage = (cursor?: string) =>
			withRetries(
				retryConfig,
				async (signal, headers) => {
					const { items, hasMore } = await options.fetchPage({
						client,
						signal,
						headers,
						query: { prefix, start_after: cursor, limit },
					});
					const page = checkedPage(
						items,
						hasMore,
						options.key,
						all ? cursor : undefined,
					);
					return { ...page, items: items.map(options.transform) };
				},
				{ client, signal, op },
			);
		return { startAfter, fetchPage };
	}

	return {
		list(args: Filters = {}) {
			const { startAfter, fetchPage } = prepare(args, false);
			return fetchPage(startAfter);
		},
		listAll(args: Filters = {}) {
			const { startAfter, fetchPage } = prepare(args, true);
			return iteratePages(startAfter, fetchPage);
		},
	};
}

function iteratePages<T>(
	startAfter: string | undefined,
	fetchPage: (
		cursor?: string,
	) => Promise<{ items: T[]; hasMore: boolean; cursor?: string }>,
): AsyncIterable<T> {
	return {
		[Symbol.asyncIterator]: async function* () {
			let cursor = startAfter;
			while (true) {
				debug({ cursor });
				const page = await fetchPage(cursor);
				yield* page.items;
				if (!page.hasMore) return;
				cursor = page.cursor;
			}
		},
	};
}

/**
 * Filters an async iterable, yielding only items that match the predicate.
 *
 * @template T The type of items in the iterable
 * @param source The async iterable to filter
 * @param predicate Function that returns true for items to keep
 * @returns A new async iterable yielding only matching items
 */
export function filterAsync<T>(
	source: AsyncIterable<T>,
	predicate: (item: T) => boolean,
): AsyncIterable<T> {
	return {
		[Symbol.asyncIterator]: async function* () {
			for await (const item of source) {
				if (predicate(item)) {
					yield item;
				}
			}
		},
	};
}
