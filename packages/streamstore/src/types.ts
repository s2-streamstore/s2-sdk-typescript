/**
 * S2 SDK Types
 *
 * All public SDK types are defined here. Types use camelCase field names
 * for idiomatic JavaScript/TypeScript usage.
 *
 * Generated types (snake_case, matching API wire format) are available
 * from "./generated/types.gen.js" as the `API` namespace.
 */

import { ValidationError } from "./error.js";
import type * as API from "./generated/types.gen.js";
import { integer } from "./internal/numbers.js";
import type { ListAllArgs } from "./lib/paginate.js";
import {
	MAX_APPEND_BYTES,
	MAX_APPEND_RECORDS,
	MAX_FENCING_TOKEN_BYTES,
} from "./limits.js";
import {
	meteredBytes as calculateMeteredBytes,
	utf8ByteLength,
} from "./utils.js";

export type { EncryptionKeyInput } from "./lib/encryption.js";
export {
	EncryptionKey,
	EncryptionKeyFormatError,
	EncryptionKeyLengthError,
} from "./lib/encryption.js";

// Keep completion for known values while accepting newer server values.
type OpenString<T extends string> = T | (string & Record<never, never>);

/** A response variant this SDK cannot send. The name is exactly as received. */
type UnknownVariant = { readonly unknown: string };

export type BasinState = OpenString<API.BasinState>;
export type EncryptionAlgorithm = OpenString<API.EncryptionAlgorithm>;
export type Operation = OpenString<API.Operation>;
export type ResourceSet = API.ResourceSet | UnknownVariant;
export type TimeseriesInterval = OpenString<API.TimeseriesInterval>;
export type TimestampingMode = OpenString<API.TimestampingMode>;
type MetricUnit = OpenString<API.MetricUnit>;

// =============================================================================
// Stream Position
// =============================================================================

/**
 * Position of a record in a stream.
 */
export interface StreamPosition {
	/** Sequence number assigned by the service. */
	readonly seqNum: number;
	/** Record timestamp in integer milliseconds. */
	readonly timestamp: number;
}

// =============================================================================
// Append Record Types
// =============================================================================

/**
 * Append record with string body and string headers.
 * Use `AppendRecord.string()` to construct instances.
 */
export interface StringAppendRecord {
	readonly body: string;
	readonly headers?: ReadonlyArray<readonly [string, string]>;
	/** Optional timestamp (integer milliseconds). */
	readonly timestamp?: number;
	/** Pre-calculated metered size in bytes. */
	readonly meteredBytes: number;
}

/**
 * Append record with binary body and binary headers.
 * Use `AppendRecord.bytes()` to construct instances.
 */
export interface BytesAppendRecord {
	readonly body: Uint8Array;
	readonly headers?: ReadonlyArray<readonly [Uint8Array, Uint8Array]>;
	/** Optional timestamp (integer milliseconds). */
	readonly timestamp?: number;
	/** Pre-calculated metered size in bytes. */
	readonly meteredBytes: number;
}

/**
 * Record to be appended to a stream.
 * Can be either string format (text) or bytes format (binary).
 */
export type AppendRecord = StringAppendRecord | BytesAppendRecord;

const textEncoder = new TextEncoder();

// Records built by the AppendRecord factories already own copies of their fields.
const ownedRecords = new WeakSet<AppendRecord>();

function own<T extends AppendRecord>(record: T): T {
	ownedRecords.add(record);
	return record;
}

/** @internal */
export function validateFencingToken(token: string): void {
	if (utf8ByteLength(token) > MAX_FENCING_TOKEN_BYTES) {
		throw new ValidationError(
			`fencing token must not exceed ${MAX_FENCING_TOKEN_BYTES} bytes in length`,
		);
	}
}

function copyField<T extends string | Uint8Array>(field: T): T {
	if (typeof field === "string") return field;
	if (
		!ArrayBuffer.isView(field) ||
		Object.prototype.toString.call(field) !== "[object Uint8Array]"
	) {
		throw new ValidationError("Expected a string or Uint8Array");
	}
	// Buffer.slice() would still share the caller's memory.
	return new Uint8Array(field) as T;
}

/** @internal */
export function snapshotAppendRecord(record: AppendRecord): AppendRecord {
	if (!record || typeof record !== "object")
		throw new ValidationError("Expected an append record");
	const { body, headers, timestamp } = record;
	if (headers !== undefined && !Array.isArray(headers))
		throw new ValidationError("Expected an array of headers");
	if (
		body?.length > MAX_APPEND_BYTES ||
		(headers?.length ?? 0) > MAX_APPEND_BYTES / 2
	)
		throw new ValidationError("Record exceeds maximum batch size");
	const copy =
		typeof body === "string"
			? stringRecord({
					body,
					headers: headers as StringAppendRecord["headers"],
					timestamp,
				})
			: bytesRecord({ body, headers, timestamp });
	if (copy.meteredBytes > MAX_APPEND_BYTES)
		throw new ValidationError("Record exceeds maximum batch size");
	return copy;
}

/** @internal */
export function snapshotAppendInput(
	input: Omit<AppendInput, "meteredBytes">,
	reuseOwnedRecords = false,
): AppendInput {
	const { records, matchSeqNum, fencingToken } = input;
	if (!Array.isArray(records))
		throw new ValidationError("Expected an array of records");
	const count = records.length;
	if (count > MAX_APPEND_RECORDS)
		throw new ValidationError(
			`AppendInput cannot contain more than ${MAX_APPEND_RECORDS} records (got ${count})`,
		);
	let totalBytes = 0;
	const owned: AppendRecord[] = [];
	for (let i = 0; i < count; i++) {
		const record = records[i]!;
		const copy =
			reuseOwnedRecords && ownedRecords.has(record)
				? record
				: snapshotAppendRecord(record);
		if (copy.meteredBytes > MAX_APPEND_BYTES)
			throw new ValidationError("Record exceeds maximum batch size");
		owned.push(copy);
		totalBytes += copy.meteredBytes;
		if (totalBytes > MAX_APPEND_BYTES) {
			throw new ValidationError(
				`AppendInput exceeds maximum of ${MAX_APPEND_BYTES} bytes (got ${totalBytes} bytes)`,
			);
		}
	}
	return batchFromOwnedRecords(owned, totalBytes, matchSeqNum, fencingToken);
}

/** @internal The batcher already copied and measured these records on write. */
export function batchFromOwnedRecords(
	records: AppendRecord[],
	meteredBytes: number,
	matchSeqNum?: number,
	fencingToken?: string,
): AppendInput {
	if (!records.length)
		throw new ValidationError("AppendInput must contain at least one record");
	if (records.length > MAX_APPEND_RECORDS || meteredBytes > MAX_APPEND_BYTES)
		throw new ValidationError("AppendInput exceeds the batch limits");
	if (fencingToken != null) validateFencingToken(fencingToken);

	if (matchSeqNum !== undefined) {
		integer(
			"matchSeqNum",
			matchSeqNum,
			0,
			Number.MAX_SAFE_INTEGER - records.length,
		);
	}

	return { records, matchSeqNum, fencingToken, meteredBytes };
}

function stringRecord(
	params: Parameters<typeof AppendRecord.string>[0],
): StringAppendRecord {
	const { body, headers, timestamp } = params;
	const record = {
		body,
		headers: headers?.map(
			([name, value]) => [copyField(name), copyField(value)] as const,
		),
		timestamp:
			timestamp === undefined ? undefined : integer("timestamp", timestamp),
	};
	return { ...record, meteredBytes: calculateMeteredBytes(record) };
}

function bytesRecord(
	params: Parameters<typeof AppendRecord.bytes>[0],
): BytesAppendRecord {
	const { body, headers, timestamp } = params;
	const encode = (field: string | Uint8Array) =>
		typeof field === "string" ? textEncoder.encode(field) : copyField(field);
	const record = {
		body: copyField(body),
		headers: headers?.map(
			([name, value]) => [encode(name), encode(value)] as const,
		),
		timestamp:
			timestamp === undefined ? undefined : integer("timestamp", timestamp),
	};
	return { ...record, meteredBytes: calculateMeteredBytes(record) };
}

/**
 * Factory functions for creating AppendRecord instances.
 */
export namespace AppendRecord {
	/**
	 * Create a string-format append record with pre-calculated metered size.
	 */
	export function string(params: {
		readonly body: string;
		readonly headers?: ReadonlyArray<readonly [string, string]>;
		readonly timestamp?: number;
	}): StringAppendRecord {
		return own(stringRecord(params));
	}

	/**
	 * Create a bytes-format append record with pre-calculated metered size.
	 * String header names and values are encoded as UTF-8.
	 */
	export function bytes(params: {
		readonly body: Uint8Array;
		readonly headers?: ReadonlyArray<
			readonly [string | Uint8Array, string | Uint8Array]
		>;
		readonly timestamp?: number;
	}): BytesAppendRecord {
		return own(bytesRecord(params));
	}

	/**
	 * Create a fence command record.
	 * String-format, but can be batched freely alongside bytes records.
	 */
	export function fence(
		fencingToken: string,
		timestamp?: number,
	): StringAppendRecord {
		validateFencingToken(fencingToken);
		return string({
			body: fencingToken,
			headers: [["", "fence"]],
			timestamp,
		});
	}

	/**
	 * Create a trim command record.
	 * Bytes-format, but can be batched freely alongside string records.
	 */
	export function trim(seqNum: number, timestamp?: number): BytesAppendRecord {
		integer("seqNum", seqNum);
		const buffer = new Uint8Array(8);
		const view = new DataView(buffer.buffer);
		view.setBigUint64(0, BigInt(seqNum), false);

		return bytes({
			body: buffer,
			headers: [["", "trim"]],
			timestamp,
		});
	}

	/**
	 * Maximum body size in bytes for a record with the given headers, such that
	 * a batch containing only that record stays within {@link MAX_APPEND_BYTES}.
	 *
	 * When batching multiple records, the limit applies to the sum of their
	 * metered sizes, so the available body size shrinks accordingly.
	 */
	export function maxBodyBytes(
		headers?: ReadonlyArray<
			readonly [string | Uint8Array, string | Uint8Array]
		>,
	): number {
		return Math.max(0, MAX_APPEND_BYTES - calculateMeteredBytes({ headers }));
	}
}

// =============================================================================
// Read Record Types
// =============================================================================

/**
 * Record read from a stream.
 * The Format type parameter controls whether body and headers are decoded as strings or kept as binary.
 */
export interface ReadRecord<Format extends "string" | "bytes" = "string"> {
	readonly seqNum: number;
	readonly body: Format extends "string" ? string : Uint8Array;
	readonly headers: Format extends "string"
		? ReadonlyArray<readonly [string, string]>
		: ReadonlyArray<readonly [Uint8Array, Uint8Array]>;
	/** Record timestamp in integer milliseconds. */
	readonly timestamp: number;
}

// =============================================================================
// Append Input
// =============================================================================

/**
 * Input for append operations.
 * Use `AppendInput.create()` to construct with validation.
 */
export interface AppendInput {
	readonly records: ReadonlyArray<AppendRecord>;
	readonly matchSeqNum?: number;
	readonly fencingToken?: string;
	/** Pre-calculated total metered size in bytes. */
	readonly meteredBytes: number;
}

/**
 * Factory functions for creating AppendInput instances.
 */
export namespace AppendInput {
	/**
	 * Create an AppendInput with validation.
	 * A batch may contain both string and bytes records.
	 *
	 * @throws {S2Error} If validation fails (empty, too many records, too large, or a record has an invalid `timestamp`)
	 */
	export function create(
		records: ReadonlyArray<AppendRecord>,
		options?: {
			readonly matchSeqNum?: number;
			readonly fencingToken?: string;
		},
	): AppendInput {
		// Factory-built records are not copied again here; `append()` and
		// `submit()` still snapshot the batch when it is passed to them.
		return snapshotAppendInput(
			{
				records,
				matchSeqNum: options?.matchSeqNum,
				fencingToken: options?.fencingToken,
			},
			true,
		);
	}
}

// =============================================================================
// Read Input
// =============================================================================

/**
 * Starting position for reading from a stream. Timestamps are integer milliseconds.
 */
export type ReadFrom =
	| { readonly seqNum: number; timestamp?: never; tailOffset?: never }
	| { readonly timestamp: number; seqNum?: never; tailOffset?: never }
	| { readonly tailOffset: number; seqNum?: never; timestamp?: never };

/**
 * Where to start reading.
 */
export interface ReadStart {
	readonly from?: ReadFrom;
	/** Start from tail if requested position is beyond it. */
	readonly clamp?: boolean;
}

/**
 * Read limits must be positive safe integers. Omit a limit to leave it unbounded.
 */
export interface ReadLimits {
	readonly count?: number;
	readonly bytes?: number;
}

/**
 * When to stop reading.
 */
export interface ReadStop {
	readonly limits?: ReadLimits;
	/** Exclusive stop timestamp in integer milliseconds. */
	readonly untilTimestamp?: number;
	/** Wait for new records for 0 to 4,294,967,295 whole seconds, inclusive. */
	readonly waitSecs?: number;
}

/**
 * Input for read operations.
 */
export interface ReadInput {
	/** Retry within the configured budget (default), or until the read ends or is cancelled. */
	readonly retryPolicy?: "budgeted" | "unbounded";
	readonly start?: ReadStart;
	readonly stop?: ReadStop;
	readonly ignoreCommandRecords?: boolean;
}

// =============================================================================
// Response Types
// =============================================================================

/**
 * Success response to an append request.
 */
export interface AppendAck {
	readonly start: StreamPosition;
	readonly end: StreamPosition;
	readonly tail: StreamPosition;
}

/**
 * Batch of records returned by {@link S2Stream.read} or streamed by
 * {@link S2Stream.readBatchSession}.
 */
export interface ReadBatch<Format extends "string" | "bytes" = "string"> {
	/**
	 * Records that are durably sequenced on the stream.
	 *
	 * Never empty on a {@link S2Stream.readBatchSession} batch.
	 * On a {@link S2Stream.read} call, may be empty when no records match before
	 * reaching the tail (including after `waitSecs` elapses) or hitting a `count`,
	 * `bytes`, or `untilTimestamp` bound.
	 */
	readonly records: ReadonlyArray<ReadRecord<Format>>;
	/**
	 * Sequence number that will be assigned to the next record on the stream, and
	 * timestamp of the last record.
	 *
	 * Included whenever a read reaches the tail without hitting a `count` or
	 * `bytes` limit, as well as on non-empty batches serving recent records.
	 */
	readonly tail?: StreamPosition;
}

/**
 * Response from checking the tail of a stream.
 */
export interface TailResponse {
	readonly tail: StreamPosition;
}

// =============================================================================
// Session Options
// =============================================================================

/**
 * Options for append sessions (backpressure control).
 */
export interface AppendSessionOptions {
	/** Maximum unacknowledged metered bytes. Minimum 1 MiB, default 5 MiB. */
	readonly maxUnackedBytes?: number;
}

// =============================================================================
// Stream Types
// =============================================================================

// Stream input types (explicit interfaces for documentation)

/**
 * Input for listing streams.
 */
export interface ListStreamsInput {
	/**
	 * Filter to streams whose name begins with this prefix.
	 * It must not contain NUL bytes.
	 */
	prefix?: string;
	/**
	 * Filter to streams whose name lexicographically starts after this string.
	 * It must not contain NUL bytes.
	 */
	startAfter?: string;
	/** Number of results, up to a maximum of 1000. */
	limit?: number;
}

export type ListAllStreamsInput = ListAllArgs<ListStreamsInput>;

/**
 * Result of provisioning a resource.
 */
export type ProvisionResult = "created" | "updated" | "noop";

/**
 * Input for creating a stream.
 */
export interface CreateStreamInput {
	/**
	 * Stream name that is unique to the basin.
	 * It can be between 1 and 253 bytes in length, and must not contain NUL bytes.
	 */
	stream: string;
	/** Stream configuration. */
	config?: StreamConfig | null;
}

/**
 * Input for getting stream configuration.
 */
export interface GetStreamConfigInput {
	/** Stream name. */
	stream: string;
}

/**
 * Input for deleting a stream.
 */
export interface DeleteStreamInput {
	/** Stream name. */
	stream: string;
}

/**
 * Input for ensuring a stream.
 */
export interface EnsureStreamInput {
	/** Stream name. */
	stream: string;
	/**
	 * Desired stream configuration before basin defaults are applied.
	 *
	 * Missing fields are filled from the current basin default stream configuration and then
	 * global defaults before comparing or writing. If omitted, the stream is ensured using those
	 * defaults.
	 */
	config?: StreamConfig | null;
}

/**
 * Input for reconfiguring a stream.
 */
export interface ReconfigureStreamInput extends StreamReconfiguration {
	/** Stream name. */
	stream: string;
}

/** Omit a field to keep it or set it to null to restore its default. */
export interface StreamReconfiguration {
	/** Delete-on-empty configuration. */
	deleteOnEmpty?: {
		/** Set to null to restore the default minimum age. */
		minAgeSecs?: number | null;
	} | null;
	/** Retention policy. */
	retentionPolicy?: RetentionPolicy | null;
	/** Storage class. Null restores the basin default. */
	storageClass?: string | null;
	/** Timestamping configuration. */
	timestamping?: TimestampingConfig | null;
}

// Stream response types (explicit interfaces for documentation)

/**
 * Information about a stream.
 */
export interface StreamInfo {
	/** Stream name. */
	name: string;
	/** Creation time. */
	createdAt: Date;
	/** Deletion time, if the stream is being deleted. */
	deletedAt?: Date | null;
	/** Encryption algorithm for this stream, if encryption is enabled. */
	cipher?: EncryptionAlgorithm | null;
}

/**
 * Configuration for automatically deleting a stream when it becomes empty.
 */
export interface DeleteOnEmptyConfig {
	/**
	 * Minimum age in seconds before an empty stream can be deleted.
	 * Set to `0` (default) to disable automatic deletion.
	 */
	minAgeSecs?: number;
}

/**
 * Configuration for timestamping behavior.
 */
export interface TimestampingConfig {
	/**
	 * Timestamping mode for appends that influences how timestamps are handled.
	 * Server defaults to `"client-prefer"`.
	 */
	mode?: TimestampingMode | null;
	/**
	 * Allow client-specified timestamps to exceed the arrival time.
	 * Server defaults to `false`, capping client timestamps at the arrival time.
	 */
	uncapped?: boolean | null;
}

/**
 * Retention policy for records in a stream.
 *
 * Specify either `ageSecs` for time-based retention or `infinite` to retain
 * records indefinitely unless explicitly trimmed.
 */
export type RetentionPolicy =
	| {
			/**
			 * Age in seconds. Records older than this age are automatically trimmed.
			 *
			 * The server requires a value greater than `0`; validation of positivity
			 * is left to the server.
			 */
			ageSecs: number;
	  }
	| {
			/** Records are retained indefinitely unless explicitly trimmed. */
			infinite: API.InfiniteRetention;
	  }
	| UnknownVariant;

/**
 * Configuration for a stream.
 */
export interface StreamConfig {
	/** Configuration for automatically deleting the stream when it becomes empty. */
	deleteOnEmpty?: DeleteOnEmptyConfig | null;
	/** Retention policy for records in the stream. Server defaults to 7 days. */
	retentionPolicy?: RetentionPolicy | null;
	/** [Storage class](https://s2.dev/docs/storage-classes) for the stream. See {@link S2Locations.list}. */
	storageClass?: string | null;
	/** Configuration for timestamping behavior. */
	timestamping?: TimestampingConfig | null;
}

/**
 * Response from listing streams.
 */
export interface ListStreamsResponse {
	/** List of streams. */
	streams: StreamInfo[];
	/** Whether there are more results. */
	hasMore: boolean;
}

/**
 * Response from creating a stream.
 */
export type CreateStreamResponse = StreamInfo;

/**
 * Response from ensuring a stream.
 */
export interface EnsureStreamResponse {
	/**
	 * Provisioning outcome.
	 */
	result: ProvisionResult;
	/** Current stream state. */
	stream: StreamInfo;
}

export type ReconfigureStreamResponse = StreamConfig;

// =============================================================================
// Location Types
// =============================================================================

/**
 * AWS PrivateLink details.
 */
export interface AwsPrivateNet {
	/** Endpoint service name, for creating a VPC endpoint. */
	serviceName: string;
	/**
	 * Private DNS name of the endpoint service. With private DNS enabled on the VPC endpoint,
	 * it resolves to the endpoint, and can be used as the account endpoint so that account
	 * requests also go over PrivateLink.
	 */
	privateDnsName?: string | null;
}

/**
 * How the account can reach a location over a private network. Exactly one kind applies.
 */
export interface PrivateNet {
	/** AWS PrivateLink. Absent for a kind this SDK version does not know. */
	aws?: AwsPrivateNet;
	/** Original name of an unrecognized network kind. */
	unknown?: string;
}

/**
 * Information about a location.
 */
export interface LocationInfo {
	/** Location name. */
	name: API.LocationName;
	/** Whether the location represents a private placement limited by account. */
	isPrivate: boolean;
	/** Storage classes available to the account in this location. */
	storageClasses?: string[] | null;
	/** Default storage class for this location. */
	defaultStorageClass?: string | null;
	/**
	 * [Private networking](https://s2.dev/docs/platform/private-networking) details for the
	 * account in this location, which can differ between accounts.
	 * Absent until the account has a basin in this location, and when the location cannot be
	 * reached over a private network.
	 */
	privateNet?: PrivateNet | null;
}

/**
 * Response from listing locations.
 */
export type ListLocationsResponse = LocationInfo[];

/**
 * Response from getting the default location.
 */
export type GetDefaultLocationResponse = LocationInfo;

/**
 * Input for setting the default location.
 */
export interface SetDefaultLocationInput {
	/** Location name. */
	location: API.LocationName;
}

/**
 * Response from setting the default location.
 */
export type SetDefaultLocationResponse = LocationInfo;

// =============================================================================
// Basin Types
// =============================================================================

// Basin input types (explicit interfaces for documentation)

/**
 * Input for listing basins.
 */
export interface ListBasinsInput {
	/** Filter to basins whose names begin with this prefix. */
	prefix?: string;
	/** Filter to basins whose names lexicographically start after this string. */
	startAfter?: string;
	/** Number of results, up to a maximum of 1000. */
	limit?: number;
}

export type ListAllBasinsInput = ListAllArgs<ListBasinsInput>;

/**
 * Input for creating a basin.
 */
export interface CreateBasinInput {
	/**
	 * Basin name which must be globally unique.
	 * It can be between 8 and 48 characters in length, and comprise lowercase letters, numbers and hyphens.
	 * It cannot begin or end with a hyphen.
	 */
	basin: string;
	/** Basin configuration. */
	config?: BasinConfig | null;
	/** Basin location. */
	location?: API.LocationName | null;
}

/**
 * Input for getting basin configuration.
 */
export interface GetBasinConfigInput {
	/** Basin name. */
	basin: string;
}

/**
 * Input for deleting a basin.
 */
export interface DeleteBasinInput {
	/** Basin name. */
	basin: string;
}

/**
 * Input for ensuring a basin.
 */
export interface EnsureBasinInput {
	/** Basin name. */
	basin: string;
	/**
	 * Desired configuration for the basin.
	 *
	 * If omitted, the basin is ensured with the default configuration.
	 */
	config?: BasinConfig | null;
	/**
	 * Basin location.
	 *
	 * If omitted when creating, uses the default location for the service. Cannot be changed once set.
	 */
	location?: API.LocationName | null;
}

/**
 * Input for reconfiguring a basin.
 */
export interface ReconfigureBasinInput {
	/** Basin name. */
	basin: string;
	/** Create a stream on append. */
	createStreamOnAppend?: boolean | null;
	/** Create a stream on read. */
	createStreamOnRead?: boolean | null;
	/** Default stream configuration updates. */
	defaultStreamConfig?: StreamReconfiguration | null;
	/** Encryption algorithm to apply to newly created streams in this basin. */
	streamCipher?: EncryptionAlgorithm | null;
}

// Basin response types (explicit interfaces for documentation)

/**
 * Information about a basin.
 */
export interface BasinInfo {
	/** Basin name. */
	name: string;
	/** Basin location. */
	location?: API.LocationName | null;
	/** Creation time. */
	createdAt: Date;
	/** Deletion time if the basin is being deleted. */
	deletedAt?: Date | null;
}

/**
 * Basin configuration.
 */
export interface BasinConfig {
	/** Create stream on append if it doesn't exist. */
	createStreamOnAppend?: boolean;
	/** Create stream on read if it doesn't exist. */
	createStreamOnRead?: boolean;
	/** Default stream configuration. */
	defaultStreamConfig?: StreamConfig | null;
	/** Encryption algorithm to apply to newly created streams in this basin. */
	streamCipher?: EncryptionAlgorithm | null;
}

/**
 * Response from listing basins.
 */
export interface ListBasinsResponse {
	/** List of basins. */
	basins: BasinInfo[];
	/** Whether there are more results. */
	hasMore: boolean;
}

/**
 * Response from creating a basin.
 */
export type CreateBasinResponse = BasinInfo;

/**
 * Response from ensuring a basin.
 */
export interface EnsureBasinResponse {
	/**
	 * Provisioning outcome.
	 */
	result: ProvisionResult;
	/** Current basin info. */
	basin: BasinInfo;
}

export type ReconfigureBasinResponse = BasinConfig;

// =============================================================================
// Access Token Types
// =============================================================================

// Access token input types (explicit interfaces for documentation)

/**
 * Input for listing access tokens.
 */
export interface ListAccessTokensInput {
	/**
	 * Filter to access tokens whose ID begins with this prefix.
	 * It must not contain NUL bytes.
	 */
	prefix?: string;
	/**
	 * Filter to access tokens whose ID lexicographically starts after this string.
	 * It must not contain NUL bytes.
	 */
	startAfter?: string;
	/** Number of results, up to a maximum of 1000. */
	limit?: number;
}

export type ListAllAccessTokensInput = ListAccessTokensInput;

/**
 * Scope for an access token.
 */
export interface AccessTokenScope {
	/** Resource set for access tokens. */
	accessTokens?: ResourceSet | null;
	/** Resource set for basins. */
	basins?: ResourceSet | null;
	/** Permitted operation groups. */
	opGroups?: API.PermittedOperationGroups | null;
	/** Operations allowed for the token. */
	ops?: Operation[] | null;
	/** Resource set for streams. */
	streams?: ResourceSet | null;
}

/**
 * Input for issuing an access token.
 */
export interface IssueAccessTokenInput {
	/**
	 * Access token ID.
	 * It must be unique to the account and between 1 and 96 bytes in length, and must not contain NUL bytes.
	 */
	id: string;
	/** Access token scope. */
	scope: AccessTokenScope;
	/**
	 * Namespace streams based on the configured stream-level scope, which must be a prefix.
	 * Stream name arguments will be automatically prefixed, and the prefix will be stripped when listing streams.
	 */
	autoPrefixStreams?: boolean;
	/**
	 * Expiration time as a Date.
	 * If not set, the expiration will be set to that of the requestor's token.
	 */
	expiresAt?: Date | null;
	/**
	 * Slug or full `<slug>.<nonce>` reference of a network policy to restrict the token by.
	 * A slug binds the token to the policy that currently holds it.
	 * If the requestor's token is itself restricted, this must be omitted or name the same policy, which the new token inherits.
	 */
	networkPolicy?: string | null;
}

/**
 * Input for revoking an access token.
 */
export interface RevokeAccessTokenInput {
	/** Access token ID. */
	id: string;
}

// Access token response types (explicit interfaces for documentation)

/**
 * Information about an access token.
 */
export interface AccessTokenInfo {
	/** Access token ID. */
	id: string;
	/** Access token scope. */
	scope: AccessTokenScope;
	/** Whether streams are auto-prefixed. */
	autoPrefixStreams: boolean;
	/** Expiration time. */
	expiresAt?: Date | null;
	/** Full `<slug>.<nonce>` reference of the network policy the token is restricted by, if any. */
	networkPolicy?: string | null;
}

/**
 * Response from listing access tokens.
 */
export interface ListAccessTokensResponse {
	/** List of access tokens. */
	accessTokens: AccessTokenInfo[];
	/** Whether there are more results. */
	hasMore: boolean;
}

/**
 * Response from issuing an access token.
 */
export interface IssueAccessTokenResponse {
	/** The created access token. */
	accessToken: string;
}

// =============================================================================
// Network Policy Types
// =============================================================================

/**
 * What a token may be used from over the public path.
 */
export type PublicNetPolicy =
	| UnknownVariant
	| {
			/** Source addresses that may use the token, in CIDR notation, e.g. `203.0.113.0/24`. Between 1 and 32. */
			cidrs: string[];
	  };

/**
 * AWS PrivateLink restriction.
 */
export interface AwsPrivateNetPolicy {
	/** AWS VPC endpoint IDs through which the token may be used, e.g. `vpce-0a1b2c3d4e5f67890`. Between 1 and 32. */
	vpceIds: string[];
}

/**
 * Private networks a token may be used through.
 */
export type PrivateNetPolicy =
	| UnknownVariant
	| {
			/** AWS PrivateLink. */
			aws: AwsPrivateNetPolicy;
	  };

/**
 * What a token may be used from, per path.
 * At least one of `publicNet` and `privateNet` must be set.
 */
export interface NetworkPolicy {
	/**
	 * Governs requests arriving over the public path.
	 * When omitted, the token cannot be used over the public path.
	 */
	publicNet?: PublicNetPolicy | null;
	/**
	 * Governs requests arriving through a private network.
	 * When omitted, the token cannot be used through a private network.
	 */
	privateNet?: PrivateNetPolicy | null;
}

/**
 * Input for listing network policies.
 */
export interface ListNetworkPoliciesInput {
	/** Filter to policies whose slugs begin with this prefix. */
	prefix?: string;
	/** Filter to policies whose slugs lexicographically start after this string. */
	startAfter?: string;
	/** Number of results, up to a maximum of 1000. */
	limit?: number;
}

export type ListAllNetworkPoliciesInput = ListNetworkPoliciesInput;

/**
 * Input for creating a network policy.
 */
export interface CreateNetworkPolicyInput {
	/** Slug, unique to the account. Up to 96 characters of letters, digits, `-` and `_`. */
	slug: string;
	/** The restriction. Policies are immutable; create a new one to change it. */
	policy: NetworkPolicy;
}

/**
 * Input for getting a network policy.
 */
export interface GetNetworkPolicyInput {
	/** Network policy slug, or full `<slug>.<nonce>` reference. */
	id: string;
}

/**
 * Input for deleting a network policy.
 */
export interface DeleteNetworkPolicyInput {
	/** Network policy slug, or full `<slug>.<nonce>` reference. */
	id: string;
}

/**
 * Information about a network policy.
 */
export interface NetworkPolicyInfo {
	/** Full reference, `<slug>.<nonce>`, which access tokens are bound to. */
	id: string;
	/** Slug chosen at creation. */
	slug: string;
	/** Creation time. */
	createdAt: Date;
	/** The restriction. */
	policy: NetworkPolicy;
}

/**
 * Response from listing network policies.
 */
export interface ListNetworkPoliciesResponse {
	/** Matching network policies. */
	networkPolicies: NetworkPolicyInfo[];
	/** Whether there are more results. */
	hasMore: boolean;
}

// =============================================================================
// Metrics Types
// =============================================================================

// Metrics input types (explicit interfaces for documentation)

/**
 * Input for account-level metrics.
 */
export interface AccountMetricsInput {
	/**
	 * Metric set to return.
	 * `estimated-billable-usage` returns estimated USD by billing dimension and as a `total` series.
	 * Supports hour (default) and day intervals, aggregating finalized hours. Daily points may be partial.
	 * `token-activity` returns one record per given access token, outcome and source address, describing
	 * the most recent such use. It requires `tokenIds`, and may lag by a couple of minutes.
	 */
	set: API.AccountMetricSet;
	/** Start timestamp (Date or integer Unix seconds), if applicable for the metric set. */
	start?: number | Date;
	/** End timestamp (Date or integer Unix seconds), if applicable for the metric set. */
	end?: number | Date;
	/** Interval to aggregate over for timeseries metric sets. */
	interval?: TimeseriesInterval;
	/**
	 * Access token IDs. Between 1 and 50 are required for the `token-activity` metric set.
	 * Tokens with no recorded use are omitted from the response.
	 */
	tokenIds?: string[];
}

/**
 * Input for basin-level metrics.
 */
export interface BasinMetricsInput {
	/** Basin name. */
	basin: string;
	/** Metric set to return. */
	set: API.BasinMetricSet;
	/** Start timestamp (Date or integer Unix seconds), if applicable for the metric set. */
	start?: number | Date;
	/** End timestamp (Date or integer Unix seconds), if applicable for the metric set. */
	end?: number | Date;
	/** Interval to aggregate over for timeseries metric sets. */
	interval?: TimeseriesInterval;
}

/**
 * Input for stream-level metrics.
 */
export interface StreamMetricsInput {
	/** Basin name. */
	basin: string;
	/** Stream name. */
	stream: string;
	/** Metric set to return. */
	set: API.StreamMetricSet;
	/** Start timestamp (Date or integer Unix seconds), if applicable for the metric set. */
	start?: number | Date;
	/** End timestamp (Date or integer Unix seconds), if applicable for the metric set. */
	end?: number | Date;
	/** Interval to aggregate over for timeseries metric sets. */
	interval?: TimeseriesInterval;
}

// =============================================================================
// Metrics Response Types
// =============================================================================

/**
 * A scalar metric with a single value.
 */
export interface ScalarMetric {
	/** Metric name. */
	name: string;
	/** Unit of the metric. */
	unit: MetricUnit;
	/** Metric value. */
	value: number;
}

/**
 * An accumulation metric with timeseries values aggregated over an interval.
 */
export interface AccumulationMetric {
	/** The interval at which data points are accumulated. */
	interval: TimeseriesInterval;
	/** Timeseries name. */
	name: string;
	/** Unit of the metric. */
	unit: MetricUnit;
	/**
	 * Timeseries values.
	 * Each element is a pair `[timestamp, value]`.
	 */
	values: Array<[Date, number]>;
}

/**
 * A gauge metric with instantaneous values at timestamps.
 */
export interface GaugeMetric {
	/** Timeseries name. */
	name: string;
	/** Unit of the metric. */
	unit: MetricUnit;
	/**
	 * Timeseries values.
	 * Each element is a pair `[timestamp, value]`.
	 * The value represents the measurement at the instant of the timestamp.
	 */
	values: Array<[Date, number]>;
}

/**
 * A label metric with string values.
 */
export interface LabelMetric {
	/** Label name. */
	name: string;
	/** Label values. */
	values: Array<string>;
}

/**
 * A record metric: a named set of string attributes observed at a point in time.
 */
export interface RecordMetric {
	/** Record name. */
	name: string;
	/** Time of the metric observation as a Date. */
	timestamp: Date;
	/** Named string attributes of the record, keyed as returned by the service. */
	fields: Record<string, string>;
}

/**
 * A metric in a metric set response.
 * Can be a scalar, accumulation, gauge, label, or record metric.
 */
export type Metric =
	| { scalar: ScalarMetric }
	| { accumulation: AccumulationMetric }
	| { gauge: GaugeMetric }
	| { label: LabelMetric }
	| { record: RecordMetric }
	| UnknownVariant;

/**
 * Response from a metrics query.
 */
export interface MetricSetResponse {
	/** Metrics comprising the set. */
	values: Array<Metric>;
}
