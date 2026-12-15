/**
 * Internal type mappers between SDK types and generated types.
 *
 * Used for hot-path types (records, append/read responses) and stream config.
 * Info and metric types are used directly from generated types.
 */

import * as API from "../generated/types.gen.js";
import { decodeFromBase64, encodeToBase64 } from "../lib/base64.js";
import type * as InternalTypes from "../lib/stream/types.js";
import * as Types from "../types.js";
import { epochMillis } from "../utils.js";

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

/** Convert milliseconds to Date. */
function toDate(ms: number): Date {
	return new Date(ms);
}

/** Convert Date or milliseconds to milliseconds. */
function toEpochMs(
	value: number | Date | undefined | null,
): number | undefined {
	return value == null ? undefined : epochMillis(value);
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
		seqNum: pos.seq_num,
		timestamp: toDate(pos.timestamp),
	};
}

/**
 * Convert API AppendAck to SDK AppendAck.
 */
export function fromAPIAppendAck(ack: API.AppendAck): Types.AppendAck {
	return {
		start: fromAPIStreamPosition(ack.start),
		end: fromAPIStreamPosition(ack.end),
		tail: fromAPIStreamPosition(ack.tail),
	};
}

/**
 * Convert API TailResponse to SDK TailResponse.
 */
export function fromAPITailResponse(res: API.TailResponse): Types.TailResponse {
	return {
		tail: fromAPIStreamPosition(res.tail),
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
			timestamp: toEpochMs(stringRecord.timestamp),
		};
	} else {
		const bytesRecord = record as Types.BytesAppendRecord;
		return {
			body: toBase64(bytesRecord.body),
			headers: bytesRecord.headers?.map(([name, value]) => [
				toBase64(name),
				toBase64(value),
			]),
			timestamp: toEpochMs(bytesRecord.timestamp),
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
	let headers: ReadonlyArray<readonly [string, string]> = [];
	if (record.headers) {
		if (Array.isArray(record.headers)) {
			headers = record.headers.map(([name, value]) => [name, value] as const);
		} else if (typeof record.headers === "object") {
			headers = Object.entries(record.headers as Record<string, string>);
		}
	}

	return {
		seqNum: record.seq_num,
		timestamp: toDate(record.timestamp),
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
	let body: Uint8Array;
	if (!record.body) {
		body = new Uint8Array();
	} else if (typeof record.body === "string") {
		body = fromBase64(record.body);
	} else {
		body = record.body as Uint8Array;
	}

	let headers: ReadonlyArray<readonly [Uint8Array, Uint8Array]> = [];
	if (record.headers) {
		if (Array.isArray(record.headers)) {
			headers = record.headers.map(([name, value]) => {
				const nameBytes =
					typeof name === "string" ? fromBase64(name) : (name as Uint8Array);
				const valueBytes =
					typeof value === "string" ? fromBase64(value) : (value as Uint8Array);
				return [nameBytes, valueBytes] as const;
			});
		} else if (typeof record.headers === "object") {
			headers = Object.entries(record.headers as Record<string, string>).map(
				([name, value]) => [fromBase64(name), fromBase64(value)] as const,
			);
		}
	}

	return {
		seqNum: record.seq_num,
		timestamp: toDate(record.timestamp),
		body,
		headers,
	};
}

// =============================================================================
// Response Mappers
// =============================================================================

/** Input type for read batch mappers - accepts both API and internal types. */
type ReadBatchInput<Format extends "string" | "bytes"> =
	| API.ReadBatch
	| InternalTypes.ReadBatch<Format>;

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
	if (from) {
		if ("seqNum" in from) {
			query.seq_num = Math.floor(from.seqNum);
		} else if ("timestamp" in from) {
			query.timestamp = epochMillis(from.timestamp);
		} else if ("tailOffset" in from) {
			query.tail_offset = Math.floor(from.tailOffset);
		}
	}

	if (clamp !== undefined) query.clamp = clamp;
	if (count !== undefined) query.count = Math.floor(count);
	if (bytes !== undefined) query.bytes = Math.floor(bytes);
	if (untilTimestamp !== undefined) query.until = epochMillis(untilTimestamp);
	if (waitSecs !== undefined) query.wait = Math.max(0, Math.floor(waitSecs));

	return query;
}

// =============================================================================
// Stream config
// =============================================================================

/** Convert SDK RetentionPolicy (ageSecs) to API RetentionPolicy (age). */
export function toAPIRetentionPolicy(
	policy: Types.RetentionPolicy | null | undefined,
): API.RetentionPolicy | null | undefined {
	if (policy === null) return null;
	if (policy === undefined) return undefined;
	if ("ageSecs" in policy) {
		return { age: Math.floor(policy.ageSecs) };
	}
	return "infinite" in policy ? { infinite: policy.infinite } : policy;
}

/** Convert API RetentionPolicy (age) to SDK RetentionPolicy (ageSecs). */
function toSDKRetentionPolicy(
	policy: API.RetentionPolicy | null | undefined,
): Types.RetentionPolicy | null | undefined {
	if (policy === null) return null;
	if (policy === undefined) return undefined;
	if ("age" in policy) {
		return { ageSecs: policy.age };
	}
	return policy; // { infinite: ... } passes through
}

/** Normalize deleteOnEmpty.minAgeSecs (floor and clamp to >= 0). */
export function toAPIDeleteOnEmpty(
	deleteOnEmpty: Types.DeleteOnEmptyConfig | null | undefined,
): any {
	if (!deleteOnEmpty) return deleteOnEmpty;
	const { minAgeSecs, ...rest } = deleteOnEmpty;
	return {
		...rest,
		minAgeSecs:
			minAgeSecs === undefined
				? undefined
				: Math.max(0, Math.floor(minAgeSecs)),
	};
}

/** Convert SDK StreamConfig to API format (handles retentionPolicy.ageSecs → age). */
export function toAPIStreamConfig(
	config: Types.StreamConfig | null | undefined,
): any {
	if (config === null || config === undefined) return config;
	const { retentionPolicy, deleteOnEmpty, storageClass, timestamping } = config;
	return {
		retentionPolicy: toAPIRetentionPolicy(retentionPolicy),
		deleteOnEmpty: toAPIDeleteOnEmpty(deleteOnEmpty),
		storageClass,
		timestamping:
			timestamping == null || "toJSON" in timestamping
				? timestamping
				: {
						mode: timestamping.mode,
						uncapped: timestamping.uncapped,
					},
	};
}

/** Convert API StreamConfig to SDK format (handles retentionPolicy.age → ageSecs). */
export function toSDKStreamConfig(config: any): Types.StreamConfig {
	return {
		...config,
		retentionPolicy: toSDKRetentionPolicy(config?.retentionPolicy),
	};
}
