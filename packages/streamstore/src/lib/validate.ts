import { ValidationError } from "../error.js";

/**
 * Checks a caller-supplied integer: a sequence number, timestamp, count or
 * byte limit. Values are never rounded or clamped, so anything a JavaScript
 * number cannot hold exactly is rejected.
 */
export function checkInteger(
	name: string,
	value: number,
	range: { min?: number; max?: number } = {},
): number {
	const { min = 0, max = Number.MAX_SAFE_INTEGER } = range;
	if (typeof value !== "number" || !Number.isSafeInteger(value)) {
		throw new ValidationError(`${name} must be an integer`);
	}
	if (value < min || value > max) {
		throw new ValidationError(
			max === Number.MAX_SAFE_INTEGER
				? `${name} must be at least ${min}`
				: `${name} must be between ${min} and ${max}`,
		);
	}
	return value;
}

/** Checks a caller-supplied duration in milliseconds, which may be fractional. */
export function checkMillis(
	name: string,
	value: number,
	options: { positive?: boolean } = {},
): number {
	if (typeof value !== "number" || !Number.isFinite(value)) {
		throw new ValidationError(`${name} must be a finite number`);
	}
	if (options.positive ? value <= 0 : value < 0) {
		throw new ValidationError(
			`${name} must be ${options.positive ? "greater than 0" : "at least 0"}`,
		);
	}
	return value;
}

function checkDate(name: string, value: Date): number {
	// `getTime` is called through the prototype so a Date from another realm works.
	let millis = Number.NaN;
	try {
		millis = Date.prototype.getTime.call(value);
	} catch {}
	if (Number.isNaN(millis)) {
		throw new ValidationError(`${name} must be a valid Date`);
	}
	return millis;
}

/** RFC 3339 text for a wall-clock input, which must fall in years 0000 to 9999. */
export function toRfc3339(name: string, value: Date | string): string {
	const date = new Date(checkDate(name, new Date(value)));
	const year = date.getUTCFullYear();
	if (year < 0 || year > 9999) {
		throw new ValidationError(`${name} must be between years 0000 and 9999`);
	}
	return date.toISOString();
}

/** Whole Unix seconds for a metrics timestamp, floored to the second. */
export function toUnixSeconds(name: string, value: Date): number {
	const seconds = Math.floor(checkDate(name, value) / 1000);
	if (seconds < 0 || seconds > 2 ** 32 - 1) {
		throw new ValidationError(
			`${name} must be between 1970-01-01 and 2106-02-07`,
		);
	}
	return seconds;
}
