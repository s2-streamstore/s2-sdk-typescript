import { ProtocolError, ValidationError } from "../error.js";
import { toCamelCase } from "./case-transform.js";

export function unknownVariant(value: object | string) {
	if (typeof value === "string") return { unknown: value };
	const [tag] = Object.keys(value);
	if (tag === undefined)
		throw new ProtocolError("Missing variant name in response");
	return { unknown: tag };
}

// Inspect the tag before converting field names so a new tag cannot alias a known one.
export function decodeVariant<T extends object | null | undefined>(
	value: T,
	...known: string[]
) {
	if (value != null && !known.some((tag) => Object.hasOwn(value, tag))) {
		return unknownVariant(value);
	}
	return toCamelCase<T>(value);
}

export function validateVariant(
	field: string,
	value: object | null | undefined,
	...known: string[]
) {
	if (value == null) return;
	const tags = Object.entries(value).filter(([, item]) => item !== undefined);
	if (tags.length !== 1 || !known.includes(tags[0]![0])) {
		throw new ValidationError(
			`Invalid ${field}: expected exactly one of ${known.join(", ")}`,
		);
	}
}
