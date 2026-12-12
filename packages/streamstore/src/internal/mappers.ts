/**
 * Internal type mappers between SDK types and generated types.
 *
 * Used for hot-path types (records, append/read responses) and stream config.
 * Info and metric types are used directly from generated types.
 */

import * as API from "../generated/types.gen.js";
import { decodeFromBase64, encodeToBase64 } from "../lib/base64.js";
import type * as InternalTypes from "../lib/stream/types.js";
import { checkInteger } from "../lib/validate.js";
import * as Types from "../types.js";
import { checkKnownVariant, openUnion } from "./open.js";

const MAX_U32 = 2 ** 32 - 1;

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
		seqNum: pos.seq_num,
		timestamp: pos.timestamp,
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
		timestamp: record.timestamp,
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
		timestamp: record.timestamp,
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

	if (input.start?.from) {
		const from = input.start.from;
		if ("seqNum" in from) {
			query.seq_num = checkInteger("start.from.seqNum", from.seqNum);
		} else if ("timestamp" in from) {
			query.timestamp = checkInteger("start.from.timestamp", from.timestamp);
		} else if ("tailOffset" in from) {
			query.tail_offset = checkInteger(
				"start.from.tailOffset",
				from.tailOffset,
			);
		}
	}

	if (input.start?.clamp !== undefined) {
		query.clamp = input.start.clamp;
	}

	if (input.stop?.limits) {
		if (input.stop.limits.count !== undefined) {
			query.count = checkInteger("stop.limits.count", input.stop.limits.count, {
				min: 1,
			});
		}
		if (input.stop.limits.bytes !== undefined) {
			query.bytes = checkInteger("stop.limits.bytes", input.stop.limits.bytes, {
				min: 1,
			});
		}
	}

	if (input.stop?.untilTimestamp !== undefined) {
		query.until = checkInteger(
			"stop.untilTimestamp",
			input.stop.untilTimestamp,
		);
	}

	if (input.stop?.waitSecs !== undefined) {
		query.wait = checkInteger("stop.waitSecs", input.stop.waitSecs, {
			max: MAX_U32,
		});
	}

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
	checkKnownVariant("retentionPolicy", policy);
	if ("ageSecs" in policy) {
		return { age: checkInteger("retentionPolicy.ageSecs", policy.ageSecs) };
	}
	return policy as API.RetentionPolicy; // { infinite: ... } passes through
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
	return openUnion(policy, ["infinite"]) as Types.RetentionPolicy;
}

/** Validate deleteOnEmpty.minAgeSecs. */
export function toAPIDeleteOnEmpty(
	deleteOnEmpty: Types.DeleteOnEmptyConfig | null | undefined,
): any {
	if (!deleteOnEmpty) return deleteOnEmpty;
	return {
		...deleteOnEmpty,
		minAgeSecs:
			deleteOnEmpty.minAgeSecs === undefined
				? undefined
				: checkInteger("deleteOnEmpty.minAgeSecs", deleteOnEmpty.minAgeSecs),
	};
}

/** Convert SDK StreamConfig to API format (handles retentionPolicy.ageSecs → age). */
export function toAPIStreamConfig(
	config: Types.StreamConfig | null | undefined,
): any {
	if (config === null || config === undefined) return config;
	return {
		...config,
		deleteOnEmpty: toAPIDeleteOnEmpty(config.deleteOnEmpty),
		retentionPolicy: toAPIRetentionPolicy(config.retentionPolicy),
	};
}

/** Convert API StreamConfig to SDK format (handles retentionPolicy.age → ageSecs). */
export function toSDKStreamConfig(config: any): Types.StreamConfig {
	return {
		...config,
		retentionPolicy: toSDKRetentionPolicy(config?.retentionPolicy),
	};
}
