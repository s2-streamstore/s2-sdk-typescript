import type { AppendRecord } from "./lib/stream/types.js";
import { MIN_RECORD_BYTES } from "./limits.js";

/**
 * Calculate the UTF-8 byte length of a string.
 * Handles all Unicode characters including surrogate pairs correctly.
 *
 * @param str The string to measure
 * @returns The byte length when encoded as UTF-8
 */
export function utf8ByteLength(str: string): number {
	let bytes = 0;
	for (let i = 0; i < str.length; i++) {
		const code = str.charCodeAt(i);

		if (code <= 0x7f) {
			bytes += 1;
		} else if (code <= 0x7ff) {
			bytes += 2;
		} else if (code >= 0xd800 && code <= 0xdbff) {
			// high surrogate
			if (i + 1 < str.length) {
				const next = str.charCodeAt(i + 1);
				if (next >= 0xdc00 && next <= 0xdfff) {
					// valid surrogate pair → 4 bytes in UTF-8
					bytes += 4;
					i++; // skip low surrogate
				} else {
					// unpaired high surrogate → treat as 3 bytes (replacement-style)
					bytes += 3;
				}
			} else {
				// unpaired high surrogate at end of string
				bytes += 3;
			}
		} else if (code >= 0xdc00 && code <= 0xdfff) {
			// lone low surrogate — treat as 3 bytes
			bytes += 3;
		} else {
			bytes += 3;
		}
	}
	return bytes;
}

type MeteredRecord = {
	readonly body?: string | Uint8Array;
	readonly headers?: ReadonlyArray<
		readonly [string | Uint8Array, string | Uint8Array]
	>;
};

function fieldBytes(value: string | Uint8Array): number {
	return typeof value === "string" ? utf8ByteLength(value) : value.byteLength;
}

function recordBytes({ body, headers }: MeteredRecord): number {
	let size = MIN_RECORD_BYTES;
	if (body) size += fieldBytes(body);
	if (headers) {
		for (const [name, value] of headers) {
			size += 2 + fieldBytes(name) + fieldBytes(value);
		}
	}
	return size;
}

/** Calculate metered bytes from a record or batch, counting strings as UTF-8. */
export function meteredBytes(
	input: MeteredRecord | { readonly records: readonly MeteredRecord[] },
): number {
	if ("records" in input) {
		return input.records.reduce(
			(size, record) => size + recordBytes(record),
			0,
		);
	}
	return recordBytes(input);
}

/** Command records have exactly one header with an empty name. */
export function isCommandRecord({ headers }: MeteredRecord): boolean {
	return headers?.length === 1 && headers[0]![0].length === 0;
}

export function computeAppendRecordFormat(
	record: AppendRecord,
): "string" | "bytes" {
	let result: "string" | "bytes" = "string";

	if (record.body && typeof record.body !== "string") {
		result = "bytes";
	}
	if (
		record.headers &&
		Array.isArray(record.headers) &&
		record.headers.some(
			([k, v]) => typeof k !== "string" || typeof v !== "string",
		)
	) {
		result = "bytes";
	}

	return result;
}
