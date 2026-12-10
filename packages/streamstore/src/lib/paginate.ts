import createDebug from "debug";
import { ProtocolError } from "../error.js";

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
 * Adds includeDeleted option to include resources pending deletion.
 */
export type ListAllArgs<TArgs> = TArgs & {
	/** Include resources that are pending deletion (default: false). */
	includeDeleted?: boolean;
};

/** Compares strings by Unicode code point, which is also UTF-8 byte order. */
function compareCodePoints(a: string, b: string): number {
	const x = a[Symbol.iterator]();
	const y = b[Symbol.iterator]();
	while (true) {
		const p = x.next();
		const q = y.next();
		if (p.done || q.done) {
			return (p.done ? 0 : 1) - (q.done ? 0 : 1);
		}
		const diff = p.value.codePointAt(0)! - q.value.codePointAt(0)!;
		if (diff !== 0) {
			return diff;
		}
	}
}

/**
 * Checks a page the server sent.
 *
 * @throws {ProtocolError} If following the page could not make progress
 */
export function checkPage<T>(
	items: readonly T[],
	hasMore: boolean,
	startAfter?: string,
	getCursor?: (item: T) => string,
): void {
	if (items.length === 0) {
		if (hasMore) {
			throw new ProtocolError("empty page that reports more pages");
		}
		return;
	}
	if (
		startAfter &&
		getCursor &&
		compareCodePoints(getCursor(items[items.length - 1]!), startAfter) <= 0
	) {
		throw new ProtocolError("page does not advance past startAfter");
	}
}

/**
 * Creates a lazy async iterable that fetches the next page only when the
 * previous one has been consumed.
 *
 * @param fetcher Function that fetches a single page of results
 * @param args Query arguments; `startAfter` is where the first page starts
 * @param getCursor The key of an item, used as `startAfter` for the next page
 */
export function paginate<TItem, TArgs extends { startAfter?: string }>(
	fetcher: PageFetcher<TItem, TArgs>,
	args: TArgs,
	getCursor: (item: TItem) => string,
): AsyncIterable<TItem> {
	return {
		[Symbol.asyncIterator]: async function* () {
			let cursor = args.startAfter;

			while (true) {
				debug({ args, cursor });
				const { items, hasMore } = await fetcher({
					...args,
					startAfter: cursor,
				});
				checkPage(items, hasMore, cursor, getCursor);

				for (const item of items) {
					yield item;
				}

				if (!hasMore) {
					break;
				}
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
