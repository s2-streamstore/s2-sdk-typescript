// =============================================================================
// Core Client
// =============================================================================

export { S2Basin } from "./basin.js";
export { S2Environment } from "./common.js";
export { S2Endpoints } from "./endpoints.js";
/** Top-level entrypoint for the SDK. */
export { S2 } from "./s2.js";
export { S2Stream } from "./stream.js";

// =============================================================================
// Management Classes
// =============================================================================

export { S2AccessTokens } from "./accessTokens.js";
export { S2Basins } from "./basins.js";
export { S2Locations } from "./locations.js";
export { S2Metrics } from "./metrics.js";
export { S2NetworkPolicies } from "./networkPolicies.js";
export { S2Streams } from "./streams.js";

// =============================================================================
// High-Level Helpers
// =============================================================================

export {
	BatchAccumulator,
	Batcher,
	type BatcherOptions,
	type BatchOptions,
	batchRecords,
} from "./batching.js";
/** High-level producer with automatic batching. */
export {
	type Producer,
	type ProducerOptions,
	type RecordAck,
	RecordSubmitTicket,
} from "./producer.js";

// =============================================================================
// SDK Types
// =============================================================================

// Core types for streaming operations
// Stream types
// Basin types
// Access token types
// Metrics types
export type {
	AccessTokenInfo,
	AccessTokenScope,
	AccountMetricsInput,
	AccumulationMetric,
	AppendAck,
	AppendSessionOptions,
	AwsPrivateNet,
	AwsPrivateNetPolicy,
	BasinConfig,
	BasinInfo,
	BasinMetricsInput,
	BasinState,
	BytesAppendRecord,
	CreateBasinInput,
	CreateBasinResponse,
	CreateNetworkPolicyInput,
	CreateStreamInput,
	CreateStreamResponse,
	DeleteBasinInput,
	DeleteNetworkPolicyInput,
	DeleteOnEmptyConfig,
	DeleteStreamInput,
	EncryptionAlgorithm,
	EncryptionKeyInput,
	EnsureBasinInput,
	EnsureBasinResponse,
	EnsureStreamInput,
	EnsureStreamResponse,
	GaugeMetric,
	GetBasinConfigInput,
	GetDefaultLocationResponse,
	GetNetworkPolicyInput,
	GetStreamConfigInput,
	IssueAccessTokenInput,
	IssueAccessTokenResponse,
	LabelMetric,
	ListAccessTokensInput,
	ListAccessTokensResponse,
	ListAllAccessTokensInput,
	ListAllBasinsInput,
	ListAllNetworkPoliciesInput,
	ListAllStreamsInput,
	ListBasinsInput,
	ListBasinsResponse,
	ListLocationsResponse,
	ListNetworkPoliciesInput,
	ListNetworkPoliciesResponse,
	ListStreamsInput,
	ListStreamsResponse,
	LocationInfo,
	Metric,
	MetricSetResponse,
	NetworkPolicy,
	NetworkPolicyInfo,
	Operation,
	PrivateNet,
	PrivateNetPolicy,
	ProvisionResult,
	PublicNetPolicy,
	ReadBatch,
	ReadFrom,
	ReadInput,
	ReadLimits,
	ReadRecord,
	ReadStart,
	ReadStop,
	ReconfigureBasinInput,
	ReconfigureBasinResponse,
	ReconfigureStreamInput,
	ReconfigureStreamResponse,
	RecordMetric,
	ResourceSet,
	RetentionPolicy,
	RevokeAccessTokenInput,
	ScalarMetric,
	SetDefaultLocationInput,
	SetDefaultLocationResponse,
	StreamConfig,
	StreamInfo,
	StreamMetricsInput,
	StreamPosition,
	StreamReconfiguration,
	StringAppendRecord,
	TailResponse,
	TimeseriesInterval,
	TimestampingConfig,
	TimestampingMode,
} from "./types.js";
/**
 * Record types and factory functions for append operations.
 *
 * Use `AppendRecord.string()`, `AppendRecord.bytes()` to create records.
 * Use `AppendInput.create()` to create validated append inputs.
 */
export {
	AppendInput,
	AppendRecord,
	EncryptionKey,
	EncryptionKeyFormatError,
	EncryptionKeyLengthError,
} from "./types.js";

// =============================================================================
// API Types (Wire Format)
// =============================================================================

// Commonly used enums and config types (re-exported for convenience)
export type {
	// Metric types
	AccountMetricSet,
	BasinMetricSet,
	InfiniteRetention,
	LocationName,
	// Scope configuration
	PermittedOperationGroups,
	StreamMetricSet,
} from "./generated/types.gen.js";
/**
 * Generated API types matching the wire format (snake_case field names).
 * Use these when you need to work with raw API data or understand the wire protocol.
 */
export * as API from "./generated/types.gen.js";

// =============================================================================
// Client Configuration
// =============================================================================

export type {
	AppendRetryPolicy,
	RetryConfig,
	S2ClientOptions,
	S2Compression,
	S2RequestOptions,
} from "./common.js";
export type { S2EndpointsInit } from "./endpoints.js";
export type { ResponseCallback, ResponseEvent } from "./lib/response.js";
export type {
	AppendTimingEvent,
	AppendTimingOperation,
	ReadTimingEvent,
	ReadTimingOperation,
	RecordTiming,
	SeqNumRange,
	TimingConfig,
} from "./lib/timing.js";

// =============================================================================
// Error Types
// =============================================================================

export type { ErrorCode } from "./error.js";
export {
	AbortedError,
	ClientClosedError,
	ConnectError,
	ConnectionLostError,
	FencingTokenMismatchError,
	IndefiniteAppendError,
	ProtocolError,
	ReadUnwrittenError,
	ResponseTooLargeError,
	S2Error,
	SeqNumMismatchError,
	ServerError,
	SessionClosedError,
	TimeoutError,
	ValidationError,
} from "./error.js";

// =============================================================================
// Streaming Types
// =============================================================================

export type { BasinOptions, StreamOptions } from "./basin.js";
export type {
	AppendSessionState,
	ProducerState,
} from "./lib/stream/append-state.js";
export type {
	CaughtUpBatch,
	CaughtUpBoundary,
} from "./lib/stream/caught-up-tracker.js";
export { CaughtUpTracker } from "./lib/stream/caught-up-tracker.js";
export type {
	AcksStream,
	AppendHeaders,
	AppendSession,
	Http2Settings,
	ReadBatchSession,
	ReadHeaders,
	ReadSession,
	SessionTransports,
	TransportConfig,
} from "./lib/stream/types.js";
export { BatchSubmitTicket } from "./lib/stream/types.js";

// =============================================================================
// Utilities
// =============================================================================

export { randomToken } from "./lib/base64.js";
export type { ListAllArgs, Page, PageFetcher } from "./lib/paginate.js";
export { paginate } from "./lib/paginate.js";
export type { Redacted } from "./lib/redacted.js";
export {
	MAX_APPEND_BYTES,
	MAX_APPEND_RECORDS,
	MAX_FENCING_TOKEN_BYTES,
	MAX_RESPONSE_BYTES,
	MIN_RECORD_BYTES,
} from "./limits.js";
export { isCommandRecord, meteredBytes, utf8ByteLength } from "./utils.js";
