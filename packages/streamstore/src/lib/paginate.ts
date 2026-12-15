import createDebug from "debug";
import { integer } from "../internal/numbers.js";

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
 * @template TArgs The query arguments type (excluding startAfter)
 */
export type PageFetcher<TItem, TArgs> = (
	args: TArgs & { startAfter?: string },
) => Promise<{ items: TItem[]; hasMore: boolean }>;

/**
 * Arguments for listAll pagination methods.
 * Omits startAfter since pagination is handled automatically.
 * Adds includeDeleted option to include resources pending deletion.
 */
export type ListAllArgs<TArgs> = Omit<TArgs, "startAfter"> & {
	/** Include resources that are pending deletion (default: false). */
	includeDeleted?: boolean;
};

/**
 * Creates a lazy async iterable that automatically paginates through all results.
 *
 * @template TItem The type of items being paginated
 * @template TArgs The query arguments type
 * @param fetcher Function that fetches a single page of results
 * @param args Query arguments (startAfter is managed internally)
 * @param getCursor Function to extract the cursor value from an item for the next page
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
	if (
		args &&
		typeof args === "object" &&
		"limit" in args &&
		args.limit !== undefined
	) {
		integer("limit", args.limit as number, 0, 1000);
	}
	return {
		[Symbol.asyncIterator]: async function* () {
			let cursor: string | undefined;

			while (true) {
				debug({ args, cursor });
				const { items, hasMore } = await fetcher({
					...args,
					startAfter: cursor,
				});

				for (const item of items) {
					yield item;
				}

				if (!hasMore || items.length === 0) {
					break;
				}

				// Safe: we just checked items.length > 0
				cursor = getCursor(items[items.length - 1]!);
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
