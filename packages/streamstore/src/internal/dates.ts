import { ProtocolError, ValidationError } from "../error.js";
import { integer, responseInteger, U32_MAX } from "./numbers.js";

function dateMillis(value: Date): number {
	let ms: number;
	try {
		ms = Date.prototype.getTime.call(value);
	} catch {
		throw new ValidationError("Expected a Date");
	}
	if (!Number.isFinite(ms)) throw new ValidationError("Invalid Date");
	return ms;
}

export function expiration(
	value: Date | null | undefined,
): string | null | undefined {
	if (value == null) return value;
	const date = new Date(dateMillis(value));
	const year = date.getUTCFullYear();
	if (year < 0 || year > 9999)
		throw new ValidationError("expiresAt must be within years 0000 to 9999");
	return value instanceof PreciseDate
		? value.toISOString()
		: date.toISOString();
}

export function metricSeconds(
	value: Date | number | undefined,
): number | undefined {
	if (value === undefined) return undefined;
	const seconds =
		typeof value === "number" ? value : Math.floor(dateMillis(value) / 1000);
	return integer("metrics timestamp", seconds, 0, U32_MAX);
}

export function metricDate(seconds: unknown): Date {
	return new Date(
		responseInteger("metrics timestamp", seconds, U32_MAX) * 1000,
	);
}

// S2 sends sub-millisecond digits. Keep them for ISO and JSON round trips
// unless the caller has changed the date.
class PreciseDate extends Date {
	readonly #millis: number;
	readonly #digits: string;

	constructor(date: Date, digits: string) {
		super(date.getTime());
		this.#millis = date.getTime();
		this.#digits = digits;
	}

	override toISOString(): string {
		const iso = super.toISOString();
		return this.getTime() === this.#millis
			? iso.slice(0, -1) + this.#digits + "Z"
			: iso;
	}
}

const rfc3339 =
	/^(\d{4}-\d\d-\d\d)[Tt](?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.(\d+))?(?:[Zz]|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;

export function responseDate(value: string): Date {
	const match = typeof value === "string" && rfc3339.exec(value);
	if (match) {
		const day = new Date(match[1] + "T00:00:00Z");
		const date = new Date(value);
		if (
			Number.isFinite(day.getTime()) &&
			day.toISOString().startsWith(match[1]!) &&
			date.getUTCFullYear() >= 0 &&
			date.getUTCFullYear() <= 9999
		) {
			const digits = match[2]?.slice(3);
			return digits ? new PreciseDate(date, digits) : date;
		}
	}
	throw new ProtocolError("Invalid or unrepresentable date in response");
}

export function optionalDate(
	value: string | null | undefined,
): Date | null | undefined {
	return value == null ? value : responseDate(value);
}
