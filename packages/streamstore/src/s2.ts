import { S2AccessTokens } from "./accessTokens.js";
import { S2Basin } from "./basin.js";
import { S2Basins, validateBasinName } from "./basins.js";
import {
	type RetryConfig,
	type S2ClientOptions,
	type S2Compression,
	S2Environment,
} from "./common.js";
import { S2Endpoints } from "./endpoints.js";
import { ValidationError } from "./error.js";
import type { Client } from "./generated/client/types.gen.js";
import { createApiClient } from "./lib/client.js";
import { ClientLifecycle } from "./lib/lifecycle.js";
import * as Redacted from "./lib/redacted.js";
import { DEFAULT_RETRY_CONFIG } from "./lib/retry.js";
import { resolveHttp2Settings } from "./lib/stream/http2-settings.js";
import { detectRuntime } from "./lib/stream/runtime.js";
import type { Http2Settings, SessionTransports } from "./lib/stream/types.js";
import { S2Locations } from "./locations.js";
import { S2Metrics } from "./metrics.js";
import { S2NetworkPolicies } from "./networkPolicies.js";

/**
 * Characters valid in an HTTP header value, which the token is sent in,
 * with no trailing space or tab (invalid in HTTP/2 per RFC 9113 §8.2.1).
 */
const ACCESS_TOKEN_REGEX = /^[\t\x20-\x7e\x80-\xff]*[\x21-\x7e\x80-\xff]$/;

function resolveRetryConfig(options: S2ClientOptions): Required<RetryConfig> {
	const { retry = {} } = options;
	if (!retry || typeof retry !== "object" || Array.isArray(retry))
		throw new ValidationError("retry must be an object");
	const {
		maxAttempts = DEFAULT_RETRY_CONFIG.maxAttempts,
		minBaseDelayMillis = DEFAULT_RETRY_CONFIG.minBaseDelayMillis,
		maxBaseDelayMillis = DEFAULT_RETRY_CONFIG.maxBaseDelayMillis,
		appendRetryPolicy = DEFAULT_RETRY_CONFIG.appendRetryPolicy,
		requestTimeoutMillis:
			requestTimeout = DEFAULT_RETRY_CONFIG.requestTimeoutMillis,
		connectionTimeoutMillis:
			connectionTimeout = DEFAULT_RETRY_CONFIG.connectionTimeoutMillis,
	} = retry;
	const {
		requestTimeoutMillis = requestTimeout,
		connectionTimeoutMillis = connectionTimeout,
	} = options;
	if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1)
		throw new ValidationError("maxAttempts must be a positive safe integer");
	if (!Number.isFinite(minBaseDelayMillis) || minBaseDelayMillis < 0)
		throw new ValidationError(
			"minBaseDelayMillis must be finite and non-negative",
		);
	if (
		!Number.isFinite(maxBaseDelayMillis) ||
		maxBaseDelayMillis < minBaseDelayMillis
	)
		throw new ValidationError(
			"maxBaseDelayMillis must be finite and at least minBaseDelayMillis",
		);
	if (appendRetryPolicy !== "all" && appendRetryPolicy !== "noSideEffects")
		throw new ValidationError("appendRetryPolicy must be all or noSideEffects");
	for (const [key, value] of Object.entries({
		requestTimeoutMillis,
		connectionTimeoutMillis,
	})) {
		if (!Number.isFinite(value) || value <= 0)
			throw new ValidationError(`${key} must be finite and positive`);
	}
	return {
		maxAttempts,
		minBaseDelayMillis,
		maxBaseDelayMillis,
		appendRetryPolicy,
		requestTimeoutMillis,
		connectionTimeoutMillis,
	};
}

function validateCompression(compression: S2Compression): void {
	if (compression === "none") return;
	if (compression !== "gzip" && compression !== "zstd")
		throw new ValidationError("compression must be none, gzip or zstd");
	const runtime = detectRuntime();
	if (runtime !== "node" && runtime !== "bun")
		throw new ValidationError("Compression requires Node.js or Bun");
	if (compression === "zstd") {
		const zlib = process.getBuiltinModule?.("zlib");
		if (!zlib?.zstdCompressSync || !zlib.zstdDecompressSync)
			throw new ValidationError(
				"zstd compression is unavailable in this runtime",
			);
	}
}

/**
 * Top-level S2 SDK client.
 *
 * - Authenticates with an access token and exposes account-scoped helpers for basins, streams, access tokens and metrics.
 */
export class S2 implements Disposable {
	private readonly accessToken: Redacted.Redacted;
	private readonly client: Client;
	private readonly lifecycle = new ClientLifecycle();
	private readonly endpoints: S2Endpoints;
	private readonly retryConfig: RetryConfig;
	private readonly compression: S2Compression;
	private readonly http2: Http2Settings;
	private readonly forceTransport?: SessionTransports;

	/**
	 * Account-scoped basin management operations.
	 *
	 * - List, create, ensure, delete and reconfigure basins.
	 */
	public readonly basins: S2Basins;
	/** Manage access tokens for the account (list, issue, revoke). */
	public readonly accessTokens: S2AccessTokens;
	/** Manage network policies for the account (list, create, get, delete). */
	public readonly networkPolicies: S2NetworkPolicies;
	/** Account location operations. */
	public readonly locations: S2Locations;
	/** Account, basin and stream level metrics. */
	public readonly metrics: S2Metrics;

	/** Read the token and optional endpoint pair from the environment. */
	static fromEnv(): S2 {
		const { accessToken, endpoints } = S2Environment.parse();
		if (!accessToken)
			throw new ValidationError("Set S2_ACCESS_TOKEN to a non-empty token");
		return new S2({ accessToken, endpoints });
	}

	/** @throws {ValidationError} If a client setting is invalid. */
	constructor(options: S2ClientOptions) {
		const {
			accessToken,
			endpoints,
			compression = "none",
			http2,
			forceTransport,
		} = options ?? {};
		if (
			typeof accessToken !== "string" ||
			!ACCESS_TOKEN_REGEX.test(accessToken)
		) {
			throw new ValidationError(
				"Invalid access token: it must be non-empty and valid in an HTTP header.",
			);
		}
		this.accessToken = Redacted.make(accessToken);
		this.retryConfig = resolveRetryConfig(options);
		this.endpoints = new S2Endpoints(
			endpoints instanceof S2Endpoints
				? { account: endpoints.account.raw, basin: endpoints.basin.raw }
				: endpoints,
		);
		validateCompression(compression);
		this.compression = compression;
		this.http2 = resolveHttp2Settings(http2);
		if (
			forceTransport !== undefined &&
			forceTransport !== "fetch" &&
			forceTransport !== "s2s"
		)
			throw new ValidationError('forceTransport must be "fetch" or "s2s"');
		this.forceTransport = forceTransport;
		this.client = createApiClient(
			this.endpoints.accountBaseUrl(),
			() => Redacted.value(this.accessToken),
			{},
			{
				compression: this.compression,
				lifecycle: this.lifecycle,
				connectionTimeoutMillis: this.retryConfig.connectionTimeoutMillis,
				http2: this.http2,
				forceTransport: this.forceTransport,
			},
		);

		this.basins = new S2Basins(this.client, this.retryConfig);
		this.accessTokens = new S2AccessTokens(this.client, this.retryConfig);
		this.networkPolicies = new S2NetworkPolicies(this.client, this.retryConfig);
		this.locations = new S2Locations(this.client, this.retryConfig);
		this.metrics = new S2Metrics(this.client, this.retryConfig);
	}

	/** Abort outstanding calls and sessions and release this client's connections. */
	public close(): void {
		this.lifecycle.close();
	}

	[Symbol.dispose](): void {
		this.close();
	}

	/**
	 * Create a basin-scoped client bound to a specific basin name.
	 *
	 * @param name Basin name (8-48 characters, lowercase alphanumeric and hyphens, no leading/trailing hyphens).
	 * @throws {ValidationError} If the basin name is invalid.
	 */
	public basin(name: string) {
		validateBasinName(name);
		return new S2Basin(name, {
			accessToken: this.accessToken,
			lifecycle: this.lifecycle,
			baseUrl: this.endpoints.basinBaseUrl(name),
			includeBasinHeader: this.endpoints.includeBasinHeader,
			retryConfig: this.retryConfig,
			compression: this.compression,
			http2: this.http2,
			forceTransport: this.forceTransport,
		});
	}
}
