import { ProtocolError, ValidationError } from "../error.js";

export const U32_MAX = 2 ** 32 - 1;

export function integer(
	field: string,
	value: number,
	min = 0,
	max = Number.MAX_SAFE_INTEGER,
): number {
	if (!Number.isSafeInteger(value) || value < min || value > max) {
		throw new ValidationError(
			`${field} must be an integer between ${min} and ${max}`,
		);
	}
	return value;
}

export function responseInteger(
	field: string,
	value: unknown,
	max = Number.MAX_SAFE_INTEGER,
): number {
	if (
		typeof value !== "number" ||
		!Number.isSafeInteger(value) ||
		value < 0 ||
		value > max
	) {
		throw new ProtocolError(`Invalid ${field} in response`);
	}
	return value;
}
