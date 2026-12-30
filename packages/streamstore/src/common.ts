import { S2Endpoints, type S2EndpointsInit } from "./endpoints.js";
import { ValidationError } from "./error.js";
import type { ResponseCallback } from "./lib/response.js";
import type { CompressionType } from "./lib/stream/transport/s2s/framing.js";
import type { Http2Settings, SessionTransports } from "./lib/stream/types.js";
import type { TimingConfig } from "./lib/timing.js";

/**
 * Compression for unary requests and sessions on Node.js and Bun.
 *
 * - `"none"` (default): no compression.
 * - `"gzip"`: uses built-in gzip support.
 * - `"zstd"`: requires built-in zstd support.
 */
export type S2Compression = CompressionType;

/**
 * Policy for retrying append operations.
 *
 * - `all`: Retry all append operations, including those that may have side effects.
 *   Use when duplicate records on the stream are acceptable.
 * - `noSideEffects`: Retry when it can be determined that the request had no side effects.
 *   Certain server errors (`rate_limited`, `hot_server`, `unprocessed`) and pre-connection client errors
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
	 * Timeout in milliseconds for requests.
	 *
	 * Applies per attempt on unary requests (extended by `waitSecs` on long-poll
	 * reads) and to waiting for an append ack on retrying append sessions.
	 *
	 * @default 5000
	 * @deprecated Use `requestTimeoutMillis` on {@link S2ClientOptions} instead.
	 */
	requestTimeoutMillis?: number;

	/**
	 * Time in milliseconds to connect, including TLS, for HTTP/2 sessions and
	 * compressed unary requests on Node.js. The request timeout starts after
	 * connecting. When using fetch, the request timeout covers both phases.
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

		const env = typeof process === "undefined" ? undefined : process.env;
		let token = env?.S2_ACCESS_TOKEN;
		if (token) {
			// Keep the token available to object spread without exposing it to console.dir.
			Object.defineProperty(config, "accessToken", {
				enumerable: true,
				configurable: true,
				get: () => token,
				set: (value: string | undefined) => {
					token = value;
				},
			});
		}
		const redacted = () => {
			const view = { ...config };
			if (view.accessToken !== undefined) view.accessToken = "<redacted>";
			return view;
		};
		Object.defineProperties(config, {
			toJSON: { value: redacted },
			[Symbol.for("nodejs.util.inspect.custom")]: { value: redacted },
		});
		const account = env?.S2_ACCOUNT_ENDPOINT;
		const basin = env?.S2_BASIN_ENDPOINT;
		if (account || basin) {
			if (!account || !basin)
				throw new ValidationError(
					"Set S2_ACCOUNT_ENDPOINT and S2_BASIN_ENDPOINT together",
				);
			config.endpoints = new S2Endpoints({ account, basin });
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
	 * Provide both hosts with the same scheme and no path (or use
	 * {@link S2Endpoints.single} for a single-host server). The SDK adds `/v1`.
	 * Defaults to `a.s2.dev` and `{basin}.b.s2.dev` over HTTPS.
	 */
	endpoints?: S2Endpoints | S2EndpointsInit;
	/**
	 * Timeout in milliseconds for requests.
	 *
	 * Applies per attempt on unary requests (extended by `waitSecs` on long-poll
	 * reads) and to waiting for an append ack on retrying append sessions.
	 *
	 * @default 5000
	 */
	requestTimeoutMillis?: number;
	/**
	 * Time in milliseconds to connect, including TLS, for HTTP/2 connections and
	 * compressed unary requests on Node.js. The request timeout starts after
	 * connecting. When using fetch, the request timeout covers both phases.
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
	 * Compress requests and session messages of at least 1 KiB when it saves space.
	 * Accept uncompressed responses and the selected encoding. Defaults to `"none"`.
	 */
	compression?: S2Compression;
	/**
	 * HTTP/2 flow-control tuning for sessions using the s2s transport.
	 *
	 * The per-stream window defaults to 10 MiB. Raise it to
	 * keep high-throughput reads saturated over high-latency links. Ignored
	 * by the fetch transport.
	 */
	http2?: Http2Settings;
	/**
	 * Transport for unary calls and sessions: `"s2s"` (HTTP/2) or `"fetch"`.
	 * A stream's own `forceTransport` overrides this for its sessions.
	 *
	 * On Node.js and Bun 1.4.0+, unary calls to HTTPS endpoints use HTTP/2 by
	 * default (falling back to `fetch` when the server does not offer HTTP/2 or
	 * `globalThis.fetch` has been replaced). Other runtimes always use `fetch`
	 * for unary calls (on Bun below 1.4.0, `"s2s"` still forces sessions).
	 */
	forceTransport?: SessionTransports;
	/**
	 * Opt-in monotonic timing callbacks (`onAppend` and `onRead`).
	 *
	 * Unset by default (no timing clocks are read). Inherited by derived handles
	 * when omitted, replaced when set, and suppressed when set to `null`.
	 */
	timing?: TimingConfig;
	/**
	 * Optional suffix appended to the default `User-Agent` header
	 * (`s2-sdk-typescript/<version> <suffix>`).
	 *
	 * Must be a non-empty printable ASCII string (`0x21..=0x7E` plus internal
	 * ASCII spaces `0x20`) with no leading/trailing whitespace or control
	 * characters. Ignored on runtimes where `User-Agent` cannot be set (browsers).
	 */
	userAgentSuffix?: string;
	/**
	 * Opt-in synchronous observer invoked once per actual HTTP response as soon
	 * as response headers arrive (before reading or decoding the body).
	 *
	 * Inherited by derived handles; replaced (never chained) or suppressed via
	 * `withOnResponse(null)`.
	 */
	onResponse?: ResponseCallback;
	/**
	 * Maximum size in bytes accepted for buffered unary response bodies.
	 *
	 * Must be a positive safe integer at most {@link MAX_RESPONSE_BYTES} (8 MiB).
	 * Defaults to 8 MiB. Does not limit cumulative bytes across long-lived
	 * streaming read sessions.
	 */
	maxResponseBytes?: number;
};

/**
 * Per-request options that apply to all SDK operations.
 */
export type S2RequestOptions = {
	/**
	 * Cancel the operation. For ack() and flush(), this cancels only the wait.
	 */
	signal?: AbortSignal;
};
