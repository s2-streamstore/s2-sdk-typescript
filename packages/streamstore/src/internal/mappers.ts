/**
 * Internal type mappers between SDK types and generated types.
 *
 * Used for hot-path types (records, append/read responses) and stream config.
 * Info and metric types are used directly from generated types.
 */

import { ProtocolError, ValidationError } from "../error.js";
import * as API from "../generated/types.gen.js";
import { decodeFromBase64, encodeToBase64 } from "../lib/base64.js";
import type * as InternalTypes from "../lib/stream/types.js";
import * as Types from "../types.js";
import { integer, responseInteger, U32_MAX } from "./numbers.js";

// =============================================================================
// Utilities
// =============================================================================

const textEncoder = new TextEncoder();

function toBytes(value: string | Uint8Array): Uint8Array {
	return typeof value === "string" ? textEncoder.encode(value) : value;
}

function toBase64(value: string | Uint8Array): string {
	return encodeToBase64(toBytes(value));
}

function fromBase64(value: string): Uint8Array {
	return decodeFromBase64(value);
}

// =============================================================================
// Stream Position Mapper
// =============================================================================

/**
 * Convert API StreamPosition to SDK StreamPosition.
 */
export function fromAPIStreamPosition(
	pos: API.StreamPosition,
): Types.StreamPosition {
	return {
		seqNum: responseInteger("seq_num", pos?.seq_num),
		timestamp: responseInteger("timestamp", pos.timestamp),
	};
}

/**
 * Convert API AppendAck to SDK AppendAck.
 */
export function fromAPIAppendAck(ack: API.AppendAck): Types.AppendAck {
	return {
		start: fromAPIStreamPosition(ack?.start),
		end: fromAPIStreamPosition(ack?.end),
		tail: fromAPIStreamPosition(ack?.tail),
	};
}

/**
 * Convert API TailResponse to SDK TailResponse.
 */
export function fromAPITailResponse(res: API.TailResponse): Types.TailResponse {
	return {
		tail: fromAPIStreamPosition(res?.tail),
	};
}

// =============================================================================
// Record Mappers - Append
// =============================================================================

/**
 * Convert SDK AppendRecord to API AppendRecord (for JSON/REST API).
 */
export function toAPIAppendRecord(
	record: Types.AppendRecord,
): API.AppendRecord {
	const isStringRecord = "body" in record && typeof record.body === "string";

	if (isStringRecord) {
		const stringRecord = record as Types.StringAppendRecord;
		return {
			body: stringRecord.body,
			headers: stringRecord.headers?.map(([name, value]) => [name, value]),
			timestamp: stringRecord.timestamp,
		};
	} else {
		const bytesRecord = record as Types.BytesAppendRecord;
		return {
			body: toBase64(bytesRecord.body),
			headers: bytesRecord.headers?.map(([name, value]) => [
				toBase64(name),
				toBase64(value),
			]),
			timestamp: bytesRecord.timestamp,
		};
	}
}

// =============================================================================
// Record Mappers - Read
// =============================================================================

/**
 * Convert API SequencedRecord to SDK ReadRecord (string format).
 */
function fromAPISequencedRecordString(
	record: API.SequencedRecord,
): Types.ReadRecord<"string"> {
	if (!record || typeof record !== "object") {
		throw new ProtocolError("Invalid record in response");
	}
	let headers: ReadonlyArray<readonly [string, string]> = [];
	if (record.headers != null) {
		if (Array.isArray(record.headers)) {
			headers = record.headers.map((entry) => {
				if (
					!Array.isArray(entry) ||
					entry.length !== 2 ||
					typeof entry[0] !== "string" ||
					typeof entry[1] !== "string"
				) {
					throw new ProtocolError("Invalid record headers in response");
				}
				return [entry[0], entry[1]] as const;
			});
		} else if (typeof record.headers === "object") {
			headers = Object.entries(record.headers as Record<string, unknown>).map(
				([name, value]) => {
					if (typeof value !== "string") {
						throw new ProtocolError("Invalid record headers in response");
					}
					return [name, value] as const;
				},
			);
		} else {
			throw new ProtocolError("Invalid record headers in response");
		}
	}
	if (record.body != null && typeof record.body !== "string") {
		throw new ProtocolError("Invalid record body in response");
	}

	return {
		seqNum: responseInteger(
			"seq_num",
			record.seq_num,
			Number.MAX_SAFE_INTEGER - 1,
		),
		timestamp: responseInteger("timestamp", record.timestamp),
		body: record.body ?? "",
		headers,
	};
}

/**
 * Convert API SequencedRecord to SDK ReadRecord (bytes format).
 */
function fromAPISequencedRecordBytes(
	record: API.SequencedRecord,
): Types.ReadRecord<"bytes"> {
	if (!record || typeof record !== "object") {
		throw new ProtocolError("Invalid record in response");
	}
	let body: Uint8Array;
	const rawBody: unknown = record.body;
	if (rawBody == null || rawBody === "") {
		body = new Uint8Array();
	} else if (typeof rawBody === "string") {
		body = fromBase64(rawBody);
	} else if (rawBody instanceof Uint8Array) {
		body = rawBody;
	} else {
		throw new ProtocolError("Invalid record body in response");
	}

	let headers: ReadonlyArray<readonly [Uint8Array, Uint8Array]> = [];
	if (record.headers != null) {
		if (Array.isArray(record.headers)) {
			headers = record.headers.map((entry: unknown) => {
				if (!Array.isArray(entry) || entry.length !== 2) {
					throw new ProtocolError("Invalid record headers in response");
				}
				const [name, value] = entry as [unknown, unknown];
				const nameBytes =
					typeof name === "string"
						? fromBase64(name)
						: name instanceof Uint8Array
							? name
							: undefined;
				const valueBytes =
					typeof value === "string"
						? fromBase64(value)
						: value instanceof Uint8Array
							? value
							: undefined;
				if (!nameBytes || !valueBytes) {
					throw new ProtocolError("Invalid record headers in response");
				}
				return [nameBytes, valueBytes] as const;
			});
		} else if (typeof record.headers === "object") {
			headers = Object.entries(record.headers as Record<string, unknown>).map(
				([name, value]) => {
					if (typeof value !== "string") {
						throw new ProtocolError("Invalid record headers in response");
					}
					return [fromBase64(name), fromBase64(value)] as const;
				},
			);
		} else {
			throw new ProtocolError("Invalid record headers in response");
		}
	}

	return {
		seqNum: responseInteger(
			"seq_num",
			record.seq_num,
			Number.MAX_SAFE_INTEGER - 1,
		),
		timestamp: responseInteger("timestamp", record.timestamp),
		body,
		headers,
	};
}

// =============================================================================
// Response Mappers
// =============================================================================

/** Input type for read batch mappers - accepts both API and internal types. */
type ReadBatchInput<Format extends "string" | "bytes"> =
	API.ReadBatch | InternalTypes.ReadBatch<Format>;

/**
 * Convert API/internal ReadBatch to SDK ReadBatch (string format).
 */
export function fromAPIReadBatchString<
	Format extends "string" | "bytes" = "string",
>(batch: ReadBatchInput<Format>): Types.ReadBatch<"string"> {
	return {
		records: batch.records.map((r) =>
			fromAPISequencedRecordString(r as API.SequencedRecord),
		),
		tail: batch.tail ? fromAPIStreamPosition(batch.tail) : undefined,
	};
}

/**
 * Convert API/internal ReadBatch to SDK ReadBatch (bytes format).
 */
export function fromAPIReadBatchBytes<
	Format extends "string" | "bytes" = "bytes",
>(batch: ReadBatchInput<Format>): Types.ReadBatch<"bytes"> {
	return {
		records: batch.records.map((r) =>
			fromAPISequencedRecordBytes(r as API.SequencedRecord),
		),
		tail: batch.tail ? fromAPIStreamPosition(batch.tail) : undefined,
	};
}

// =============================================================================
// Read Input Mapper
// =============================================================================

/**
 * Convert SDK ReadInput (camelCase) to flat query parameters for the API (snake_case).
 */
export function toAPIReadQuery(input?: Types.ReadInput): {
	seq_num?: number;
	timestamp?: number;
	tail_offset?: number;
	clamp?: boolean;
	count?: number;
	bytes?: number;
	until?: number;
	wait?: number;
} {
	if (!input) {
		return {};
	}

	const query: ReturnType<typeof toAPIReadQuery> = {};

	const { from, clamp } = input.start ?? {};
	const { limits, untilTimestamp, waitSecs } = input.stop ?? {};
	const { count, bytes } = limits ?? {};
	if (from !== undefined) {
		const { seqNum, timestamp, tailOffset } = from ?? {};
		if (
			[seqNum, timestamp, tailOffset].filter((value) => value !== undefined)
				.length !== 1
		)
			throw new ValidationError("Specify one read start position");
		if (seqNum !== undefined) query.seq_num = integer("seqNum", seqNum);
		if (timestamp !== undefined)
			query.timestamp = integer("timestamp", timestamp);
		if (tailOffset !== undefined)
			query.tail_offset = integer("tailOffset", tailOffset);
	}

	if (clamp !== undefined) query.clamp = clamp;
	if (count !== undefined) query.count = integer("count", count, 1);
	if (bytes !== undefined) query.bytes = integer("bytes", bytes, 1);
	if (untilTimestamp !== undefined)
		query.until = integer("untilTimestamp", untilTimestamp);
	if (waitSecs !== undefined)
		query.wait = integer("waitSecs", waitSecs, 0, U32_MAX);

	return query;
}
