import { ValidationError } from "../error.js";
import { camelToSnakeString } from "./case-transform.js";

/**
 * A string enum the server may extend: one of the known values, or a value
 * added after this SDK version was released.
 */
export type Open<T extends string> = T | (string & {});

/**
 * A kind of a tagged union that this SDK version does not know. `unknown` is
 * the kind's name as the server sent it.
 */
export interface UnknownVariant {
	readonly unknown: string;
}

/**
 * Returns `value` if it holds one of the `known` kinds, and otherwise names
 * the kind the server sent. `value` has camelCase keys.
 */
export function openUnion<T extends object>(
	value: T | null | undefined,
	known: readonly string[],
): T | UnknownVariant | null | undefined {
	if (value === null || value === undefined) {
		return value;
	}
	const keys = Object.keys(value);
	if (keys.some((key) => known.includes(key))) {
		return value;
	}
	return { unknown: camelToSnakeString(keys[0] ?? "") };
}

/**
 * Rejects a kind this SDK version does not know: only its name was kept, so
 * sending it back would drop what it held.
 *
 * @throws {ValidationError}
 */
export function checkKnownVariant(name: string, value: unknown): void {
	if (
		typeof value === "object" &&
		value !== null &&
		Object.hasOwn(value, "unknown")
	) {
		throw new ValidationError(
			`${name} holds a kind this SDK version does not know: ${String(
				(value as UnknownVariant).unknown,
			)}`,
		);
	}
}
