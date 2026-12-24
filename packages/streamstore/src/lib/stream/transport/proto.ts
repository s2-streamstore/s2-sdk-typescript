import {
	create,
	fromBinary,
	type MessageInitShape,
	toBinary,
} from "@bufbuild/protobuf";
import { ProtocolError } from "../../../error.js";
import * as Proto from "../../../generated/proto/s2.js";
import type * as API from "../../../generated/types.gen.js";
import { fromAPIAppendAck } from "../../../internal/mappers.js";
import type * as Types from "../../../types.js";
import type { AppendRecord, ReadBatch, ReadRecord } from "../types.js";

const textEncoder = new TextEncoder();
// S2 records can be fragments of larger strings. A leading U+FEFF is data.
const textDecoder = new TextDecoder("utf-8", { ignoreBOM: true });

const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

export function bigintToSafeNumber(value: bigint, field: string): number {
	if (value < 0n || value > MAX_SAFE_BIGINT) {
		throw new ProtocolError(
			`${field} exceeds JavaScript Number.MAX_SAFE_INTEGER or is negative`,
		);
	}
	return Number(value);
}

const toBytes = (value?: string | Uint8Array | null): Uint8Array => {
	if (value === undefined || value === null) {
		return new Uint8Array();
	}
	return typeof value === "string" ? textEncoder.encode(value) : value;
};

const toProtoHeaders = (
	headers: AppendRecord["headers"],
): Array<MessageInitShape<typeof Proto.HeaderSchema>> => {
	if (!headers) {
		return [];
	}
	return (headers as Array<[string | Uint8Array, string | Uint8Array]>).map(
		([name, value]) => ({
			name: toBytes(name),
			value: toBytes(value),
		}),
	);
};

const toProtoAppendRecord = (
	record: AppendRecord,
): MessageInitShape<typeof Proto.AppendRecordSchema> => {
	return {
		timestamp: record.timestamp == null ? undefined : BigInt(record.timestamp),
		headers: toProtoHeaders(record.headers),
		body: toBytes(record.body),
	};
};

const fromProtoPosition = (
	position: Proto.StreamPosition | undefined,
): API.StreamPosition | undefined => {
	if (!position) {
		return undefined;
	}
	return {
		seq_num: bigintToSafeNumber(position.seqNum, "StreamPosition.seqNum"),
		timestamp: bigintToSafeNumber(
			position.timestamp,
			"StreamPosition.timestamp",
		),
	};
};

// @bufbuild/protobuf reuses one shared empty Uint8Array singleton; return a fresh
// empty instance so transferring a record's buffer cannot affect other reads.
const ownBytes = (value?: Uint8Array): Uint8Array =>
	value && value.length > 0 ? value : new Uint8Array();

const fromProtoSequencedRecord = (
	record: Proto.SequencedRecord,
): ReadBatch<"bytes">["records"][number] => {
	return {
		seq_num: bigintToSafeNumber(record.seqNum, "SequencedRecord.seqNum"),
		timestamp: bigintToSafeNumber(
			record.timestamp,
			"SequencedRecord.timestamp",
		),
		headers:
			record.headers?.map(
				(header) =>
					[ownBytes(header.name), ownBytes(header.value)] as [
						Uint8Array,
						Uint8Array,
					],
			) ?? [],
		body: ownBytes(record.body),
	};
};

/**
 * Convert a raw protobuf SequencedRecord to the requested ReadRecord format.
 * Used by the S2S transport for record conversion.
 */
export function convertProtoRecord<
	Format extends "string" | "bytes" = "string",
>(
	record: {
		seqNum?: bigint;
		timestamp?: bigint;
		headers?: Array<{ name?: Uint8Array; value?: Uint8Array }>;
		body?: Uint8Array;
	},
	format: Format,
): ReadRecord<Format> {
	if (record.seqNum === undefined || record.timestamp === undefined) {
		throw new ProtocolError("SequencedRecord missing seqNum or timestamp");
	}
	if (format === "bytes") {
		return {
			seq_num: bigintToSafeNumber(record.seqNum, "SequencedRecord.seqNum"),
			timestamp: bigintToSafeNumber(
				record.timestamp,
				"SequencedRecord.timestamp",
			),
			headers: record.headers?.map(
				(h) =>
					[ownBytes(h.name), ownBytes(h.value)] as [Uint8Array, Uint8Array],
			),
			body: record.body ? ownBytes(record.body) : undefined,
		} as ReadRecord<Format>;
	}
	const headerEntries = record.headers?.map(
		(h) =>
			[
				h.name ? textDecoder.decode(h.name) : "",
				h.value ? textDecoder.decode(h.value) : "",
			] as [string, string],
	);
	return {
		seq_num: bigintToSafeNumber(record.seqNum, "SequencedRecord.seqNum"),
		timestamp: bigintToSafeNumber(
			record.timestamp,
			"SequencedRecord.timestamp",
		),
		headers: headerEntries,
		body: record.body ? textDecoder.decode(record.body) : undefined,
	} as ReadRecord<Format>;
}

export const buildProtoAppendInput = (
	input: Types.AppendInput,
): Proto.AppendInput => {
	return create(Proto.AppendInputSchema, {
		records: [...input.records].map((record) => toProtoAppendRecord(record)),
		fencingToken:
			input.fencingToken === null
				? undefined
				: (input.fencingToken ?? undefined),
		matchSeqNum:
			input.matchSeqNum !== undefined ? BigInt(input.matchSeqNum) : undefined,
	});
};

const ensureUint8Array = (data: ArrayBuffer | Uint8Array): Uint8Array => {
	return data instanceof Uint8Array ? data : new Uint8Array(data);
};

export const encodeProtoAppendInput = (
	input: Types.AppendInput,
): Uint8Array => {
	return toBinary(Proto.AppendInputSchema, buildProtoAppendInput(input));
};

export const decodeProtoAppendAck = (
	data: ArrayBuffer | Uint8Array,
): Proto.AppendAck => {
	return fromBinary(Proto.AppendAckSchema, ensureUint8Array(data));
};

export const protoAppendAckToJson = (ack: Proto.AppendAck): Types.AppendAck => {
	const start = fromProtoPosition(ack.start);
	const end = fromProtoPosition(ack.end);

	const tail = fromProtoPosition(ack.tail);
	if (!start || !end || !tail)
		throw new ProtocolError("AppendAck missing start, end or tail");
	return fromAPIAppendAck({ start, end, tail });
};

export const decodeProtoReadBatch = (
	data: ArrayBuffer | Uint8Array,
): ReadBatch<"bytes"> => {
	const protoBatch = fromBinary(Proto.ReadBatchSchema, ensureUint8Array(data));
	return {
		records: protoBatch.records.map((record) =>
			fromProtoSequencedRecord(record),
		),
		tail: fromProtoPosition(protoBatch.tail),
	};
};
