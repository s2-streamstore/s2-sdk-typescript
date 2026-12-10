import { S2Endpoints, type S2EndpointsInit } from "./endpoints.js";
import { ValidationError } from "./error.js";
import type { CompressionType } from "./lib/stream/transport/s2s/framing.js";
import type { Http2Settings } from "./lib/stream/types.js";

/**
 * Compression algorithm for s2s session frame bodies.
 *
 * - `"none"` (default): no compression.
 * - `"gzip"`: requires Node.js with `zlib` (always available).
 * - `"zstd"`: requires Node.js v22.15+ for built-in zstd support.
 */
export type S2Compression = CompressionType;

/**
 * Policy for retrying append operations.
 *
 * - `all`: Retry all append operations, including those that may have side effects.
 *   Use when duplicate records on the stream are acceptable.
 * - `noSideEffects`: Retry when it can be determined that the request had no side effects.
 *   Certain server errors (`rate_limited`, `hot_server`) and pre-connection client errors
 *   (`ECONNREFUSED`, `UND_ERR_CONNECT_TIMEOUT`) are safe to retry since they guarantee no
 *   mutation occurred.
 */
export type AppendRetryPolicy = "all" | "noSideEffects";

/**
 * Retry configuration for handling transient failures.
 */
export type RetryConfig = {
	/**
	 * Total number of attempts, including the initial try.
	 * Must be >= 1. A value of 1 means no retries.
	 * @default 3
	 */
	maxAttempts?: number;

	/**
	 * Minimum delay in milliseconds for exponential backoff.
	 * The first retry will have a delay in the range [minBaseDelayMillis, 2*minBaseDelayMillis).
	 * @default 100
	 */
	minBaseDelayMillis?: number;

	/**
	 * Maximum base delay in milliseconds for exponential backoff.
	 * Once the exponential backoff reaches this value, it stays capped here.
	 * Note: actual delay with jitter can be up to 2*maxBaseDelayMillis.
	 * A unary call waits longer when the server sends a larger `retry-after-ms`.
	 * @default 1000
	 */
	maxBaseDelayMillis?: number;

	/**
	 * Policy for retrying append operations.
	 * @default "all"
	 */
	appendRetryPolicy?: AppendRetryPolicy;

	/**
	 * Maximum time in milliseconds the server may take to respond to one
	 * attempt of a unary call, or to acknowledge a batch on an append session,
	 * before the attempt fails with `TimeoutError`.
	 *
	 * When unset, defaults to 5000ms.
	 *
	 * @deprecated Use `requestTimeoutMillis` on {@link S2ClientOptions} instead.
	 */
	requestTimeoutMillis?: number;

	/**
	 * Maximum time in milliseconds to wait for connection establishment.
	 * This is a "fail fast" timeout that aborts slow connections early.
	 * Connection time counts toward requestTimeoutMillis.
	 *
	 * Only applies to S2S (HTTP/2) transport when establishing new connections.
	 * Reused pooled connections are not subject to this timeout.
	 *
	 * @default 3000
	 * @deprecated Use `connectionTimeoutMillis` on {@link S2ClientOptions} instead.
	 */
	connectionTimeoutMillis?: number;
};

export type S2EnvironmentConfig = Partial<S2ClientOptions>;

export class S2Environment {
	public static parse(): S2EnvironmentConfig {
		const config: S2EnvironmentConfig = {};

		const token = process.env.S2_ACCESS_TOKEN;
		if (token) {
			config.accessToken = token;
		}

		const accountEndpoint = process.env.S2_ACCOUNT_ENDPOINT;
		const basinEndpoint = process.env.S2_BASIN_ENDPOINT;
		if (accountEndpoint || basinEndpoint) {
			if (!accountEndpoint || !basinEndpoint) {
				throw new ValidationError(
					"Both S2_ACCOUNT_ENDPOINT and S2_BASIN_ENDPOINT must be set together",
				);
			}
			config.endpoints = new S2Endpoints({
				account: accountEndpoint,
				basin: basinEndpoint,
			});
		}

		return config;
	}
}

/**
 * Configuration for constructing the top-level `S2` client.
 *
 * - The client authenticates using a Bearer access token on every request.
 */
export type S2ClientOptions = {
	/**
	 * Access token used for HTTP Bearer authentication.
	 * Typically obtained via your S2 account or created using `s2.accessTokens.issue`.
	 */
	accessToken: string;
	/**
	 * Endpoint configuration for the S2 environment.
	 *
	 * Defaults to AWS (`a.s2.dev` and `{basin}.b.s2.dev`) with the API base path inferred as `/v1`.
	 */
	endpoints?: S2Endpoints | S2EndpointsInit;
	/**
	 * Maximum time in milliseconds the server may take to respond to one
	 * attempt of a unary call, or to acknowledge a batch on an append session,
	 * before the attempt fails with `TimeoutError`.
	 *
	 * When unset, defaults to 5000ms.
	 */
	requestTimeoutMillis?: number;
	/**
	 * Maximum time in milliseconds to wait for connection establishment.
	 * This is a "fail fast" timeout that aborts slow connections early.
	 * Connection time counts toward requestTimeoutMillis.
	 *
	 * Only applies to S2S (HTTP/2) transport when establishing new connections.
	 * Reused pooled connections are not subject to this timeout.
	 *
	 * @default 3000
	 */
	connectionTimeoutMillis?: number;
	/**
	 * Retry configuration for handling transient failures.
	 * Applies to management operations (basins, streams, tokens) and stream operations (read, append).
	 * @default { maxAttempts: 3, minBaseDelayMillis: 100, maxBaseDelayMillis: 1000, appendRetryPolicy: "all" }
	 */
	retry?: RetryConfig;
	/**
	 * Compression for s2s session frame bodies. The configured algorithm is
	 * applied to outgoing frame bodies and advertised via `Accept-Encoding`
	 * so the server may compress responses. Incoming frames are always
	 * decompressed based on the per-frame flag, regardless of this setting.
	 *
	 * Defaults to `"none"`.
	 */
	compression?: S2Compression;
	/**
	 * HTTP/2 flow-control tuning for sessions using the s2s transport.
	 *
	 * The defaults (10 MiB windows) suit most workloads; raise the windows to
	 * keep high-throughput reads saturated over high-latency links. Ignored
	 * by the fetch transport.
	 */
	http2?: Http2Settings;
};

/**
 * Per-request options that apply to all SDK operations.
 */
export type S2RequestOptions = {
	/**
	 * Optional abort signal to cancel the underlying HTTP request.
	 */
	signal?: AbortSignal;
};
