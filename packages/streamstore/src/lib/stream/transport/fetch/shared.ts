import type { S2RequestOptions } from "../../../../common.js";
import { ProtocolError, S2Error, s2Error } from "../../../../error.js";
import type { Client } from "../../../../generated/client/index.js";
import type * as API from "../../../../generated/index.js";
import { append, read } from "../../../../generated/index.js";
import { toAPIAppendRecord } from "../../../../internal/mappers.js";
import type * as Types from "../../../../types.js";
import { computeAppendRecordFormat } from "../../../../utils.js";
import { appendAckFromJson, validateAppendAck } from "../../../ack.js";
import type { AcceptedBatch } from "../../../append-core.js";
import { streamConfigHeaders } from "../../../stream-config.js";
import type { ReadArgs, ReadBatch } from "../../types.js";

let protoCodec: typeof import("../proto.js") | undefined;

const loadProtoCodec = async () => {
	try {
		protoCodec ??= await import("../proto.js");
		return protoCodec;
	} catch (cause) {
		throw new ProtocolError(
			`failed to load the protobuf codec: ${cause instanceof Error ? cause.message : String(cause)}`,
			{ cause },
		);
	}
};

function decodeProto<T>(label: string, decode: () => T): T {
	try {
		return decode();
	} catch (cause) {
		if (cause instanceof S2Error) {
			throw cause;
		}
		throw new ProtocolError(
			`failed to decode ${label} protobuf response: ${cause instanceof Error ? cause.message : String(cause)}`,
			{ cause },
		);
	}
}

type RequestOptionsWithHeaders = S2RequestOptions & {
	headers?: Record<string, string>;
};

function mergeHeaders(
	...headersList: Array<Record<string, string> | undefined>
): Record<string, string> | undefined {
	const merged = Object.assign(
		{},
		...headersList.filter((headers): headers is Record<string, string> =>
			Boolean(headers),
		),
	);

	return Object.keys(merged).length > 0 ? merged : undefined;
}

export async function streamRead<Format extends "string" | "bytes" = "string">(
	stream: string,
	client: Client,
	args?: ReadArgs<Format>,
	options?: RequestOptionsWithHeaders,
) {
	const { as, ignore_command_records, stream_config, ...queryParams } =
		args ?? {};
	const { headers: customHeaders, ...requestOptions } = options ?? {};
	const wantsBytes = (as ?? "string") === "bytes";
	let response: any;
	try {
		response = await read({
			client,
			path: {
				stream,
			},
			headers: mergeHeaders(
				customHeaders,
				streamConfigHeaders(stream_config),
				wantsBytes ? { Accept: "application/protobuf" } : undefined,
			),
			query: queryParams,
			parseAs: wantsBytes ? "arrayBuffer" : undefined,
			...requestOptions,
		});
	} catch (error) {
		throw s2Error(error);
	}

	if (wantsBytes) {
		const { decodeProtoReadBatch } = await loadProtoCodec();
		const batch = decodeProto("ReadBatch", () =>
			decodeProtoReadBatch(response.data as ArrayBuffer),
		);
		return batch as ReadBatch<Format>;
	}

	const res: ReadBatch<"string"> = {
		...response.data,
		records:
			response.data.records?.map((record: API.SequencedRecord) => ({
				...record,
				headers: record.headers || undefined,
			})) ?? [],
	};
	return res as ReadBatch<Format>;
}

type FetchAppendOptions = RequestOptionsWithHeaders & {
	preferProtobuf?: boolean;
};

const hasBytesRecords = (input: Types.AppendInput) =>
	input.records.some((record) => computeAppendRecordFormat(record) === "bytes");

/**
 * The protobuf encoding of `input`, if `streamAppend` would send it as
 * protobuf and the codec is loaded; the first protobuf append loads it.
 */
export function encodeAppendInputIfReady(
	input: Types.AppendInput,
): Uint8Array | undefined {
	return protoCodec && hasBytesRecords(input)
		? protoCodec.encodeProtoAppendInput(input)
		: undefined;
}

export function streamAppend(
	stream: string,
	client: Client,
	input: Types.AppendInput,
	options?: FetchAppendOptions,
) {
	return streamAppendBatch(
		stream,
		client,
		{
			recordCount: input.records.length,
			matchSeqNum: input.matchSeqNum,
			meteredBytes: input.meteredBytes,
			body: input,
		},
		options,
	);
}

export async function streamAppendBatch(
	stream: string,
	client: Client,
	batch: AcceptedBatch,
	options?: FetchAppendOptions,
) {
	const {
		preferProtobuf,
		headers: customHeaders,
		...requestOptions
	} = options ?? {};

	const input = batch.body;
	let response: any;

	if (
		input instanceof Uint8Array ||
		hasBytesRecords(input) ||
		preferProtobuf === true
	) {
		const {
			decodeProtoAppendAck,
			encodeProtoAppendInput,
			protoAppendAckToJson,
		} = await loadProtoCodec();
		const protoBody =
			input instanceof Uint8Array ? input : encodeProtoAppendInput(input);

		const headers = mergeHeaders(customHeaders, {
			Accept: "application/protobuf",
			"Content-Type": "application/protobuf",
		});

		try {
			response = await append({
				client,
				path: {
					stream,
				},
				body: protoBody as unknown as API.AppendInput,
				bodySerializer: null,
				parseAs: "arrayBuffer",
				headers,
				...requestOptions,
			});
		} catch (error) {
			throw s2Error(error);
		}

		const ack = decodeProto("AppendAck", () =>
			protoAppendAckToJson(decodeProtoAppendAck(response.data as ArrayBuffer)),
		);
		validateAppendAck(ack, batch);
		return ack;
	}

	const encodedRecords: API.AppendRecord[] = [...input.records].map(
		toAPIAppendRecord,
	);

	try {
		response = await append({
			client,
			path: {
				stream,
			},
			body: {
				fencing_token: input.fencingToken,
				match_seq_num: input.matchSeqNum,
				records: encodedRecords,
			},
			headers: customHeaders,
			...requestOptions,
		});
	} catch (error) {
		throw s2Error(error);
	}
	const ack = appendAckFromJson(response.data);
	validateAppendAck(ack, batch);
	return ack;
}
