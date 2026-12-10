/**
 * Copies a caller's input, so that later changes to it do not reach a call
 * that is waiting, retrying or sending. Plain objects, arrays, byte arrays and
 * dates are copied in depth; anything else, such as an `AbortSignal`, is
 * shared.
 */
export function snapshot<T>(value: T): T {
	if (typeof value !== "object" || value === null) {
		return value;
	}
	if (value instanceof Uint8Array) {
		return new Uint8Array(value) as T;
	}
	if (value instanceof Date) {
		return new Date(value.getTime()) as T;
	}
	if (Array.isArray(value)) {
		return value.map(snapshot) as T;
	}
	const prototype = Object.getPrototypeOf(value);
	if (prototype !== Object.prototype && prototype !== null) {
		return value;
	}
	const copy: Record<string, unknown> = {};
	for (const [key, field] of Object.entries(value)) {
		copy[key] = snapshot(field);
	}
	return copy as T;
}
