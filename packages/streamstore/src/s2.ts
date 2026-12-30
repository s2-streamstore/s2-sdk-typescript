import { S2AccessTokens } from "./accessTokens.js";
import { type BasinOptions, S2Basin } from "./basin.js";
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
import { resolveAccessToken } from "./lib/access-token.js";
import { createApiClient } from "./lib/client.js";
import { ClientLifecycle } from "./lib/lifecycle.js";
import * as Redacted from "./lib/redacted.js";
import {
	type ResponseCallback,
	resolveMaxResponseBytes,
	resolveOnResponse,
	resolveUserAgentSuffix,
} from "./lib/response.js";
import { DEFAULT_RETRY_CONFIG } from "./lib/retry.js";
import { resolveHttp2Settings } from "./lib/stream/http2-settings.js";
import { detectRuntime } from "./lib/stream/runtime.js";
import type { Http2Settings, SessionTransports } from "./lib/stream/types.js";
import { resolveTimingConfig, type TimingConfig } from "./lib/timing.js";
import { S2Locations } from "./locations.js";
import { S2Metrics } from "./metrics.js";
import { S2NetworkPolicies } from "./networkPolicies.js";

interface DerivedS2Init {
	accessToken: Redacted.Redacted;
	lifecycle: ClientLifecycle;
	endpoints: S2Endpoints;
	retryConfig: Required<RetryConfig>;
	compression: S2Compression;
	http2: Http2Settings;
	forceTransport?: SessionTransports;
	timing?: TimingConfig;
	userAgentSuffix?: string;
	onResponse?: ResponseCallback;
	maxResponseBytes?: number;
}

// Handoff for `S2.prototype.withAccessToken` so the public constructor signature stays clean.
let pendingDerivedInit: DerivedS2Init | undefined;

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
	private readonly lifecycle: ClientLifecycle;
	private readonly endpoints: S2Endpoints;
	private readonly retryConfig: Required<RetryConfig>;
	private readonly compression: S2Compression;
	private readonly http2: Http2Settings;
	private readonly forceTransport?: SessionTransports;
	private readonly timing?: TimingConfig;
	private readonly userAgentSuffix?: string;
	private readonly onResponse?: ResponseCallback;
	private readonly maxResponseBytes?: number;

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
		const derived = pendingDerivedInit;
		if (derived) {
			pendingDerivedInit = undefined;
			this.accessToken = derived.accessToken;
			this.lifecycle = derived.lifecycle;
			this.endpoints = derived.endpoints;
			this.retryConfig = derived.retryConfig;
			this.compression = derived.compression;
			this.http2 = derived.http2;
			this.forceTransport = derived.forceTransport;
			this.timing = derived.timing;
			this.userAgentSuffix = derived.userAgentSuffix;
			this.onResponse = derived.onResponse;
			this.maxResponseBytes = derived.maxResponseBytes;
		} else {
			const {
				accessToken,
				endpoints,
				compression = "none",
				http2,
				forceTransport,
				timing,
				userAgentSuffix,
				onResponse,
				maxResponseBytes,
			} = options ?? {};
			this.accessToken = resolveAccessToken(accessToken);
			this.lifecycle = new ClientLifecycle();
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
			this.timing = resolveTimingConfig(timing);
			this.userAgentSuffix = resolveUserAgentSuffix(userAgentSuffix);
			this.onResponse = resolveOnResponse(onResponse);
			this.maxResponseBytes = resolveMaxResponseBytes(maxResponseBytes);
		}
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
				userAgentSuffix: this.userAgentSuffix,
				onResponse: this.onResponse,
				maxResponseBytes: this.maxResponseBytes,
			},
		);

		this.basins = S2Basins._create(this.client, this.retryConfig);
		this.accessTokens = S2AccessTokens._create(this.client, this.retryConfig);
		this.networkPolicies = S2NetworkPolicies._create(
			this.client,
			this.retryConfig,
		);
		this.locations = S2Locations._create(this.client, this.retryConfig);
		this.metrics = S2Metrics._create(this.client, this.retryConfig);
	}

	private derive(
		overrides: Partial<
			Pick<
				DerivedS2Init,
				"accessToken" | "timing" | "userAgentSuffix" | "onResponse"
			>
		>,
	): S2 {
		pendingDerivedInit = {
			accessToken:
				overrides.accessToken !== undefined
					? overrides.accessToken
					: this.accessToken,
			lifecycle: this.lifecycle,
			endpoints: this.endpoints,
			retryConfig: { ...this.retryConfig },
			compression: this.compression,
			http2: { ...this.http2 },
			forceTransport: this.forceTransport,
			timing: "timing" in overrides ? overrides.timing : this.timing,
			userAgentSuffix:
				"userAgentSuffix" in overrides
					? overrides.userAgentSuffix
					: this.userAgentSuffix,
			onResponse:
				"onResponse" in overrides ? overrides.onResponse : this.onResponse,
			maxResponseBytes: this.maxResponseBytes,
		};
		try {
			return new S2(undefined as unknown as S2ClientOptions);
		} finally {
			pendingDerivedInit = undefined;
		}
	}

	/**
	 * Return a new client authenticating with `accessToken` while sharing this
	 * client's connection pool and {@link close} lifecycle.
	 *
	 * Endpoints, retry settings, timeouts, compression, and transport settings
	 * are inherited from this client. Calling `close()` on either client closes
	 * the shared client and pool. Parent handles, sibling handles, and
	 * already-opened sessions keep their own access tokens.
	 *
	 * @throws {ValidationError} If `accessToken` is empty or invalid in an HTTP header.
	 */
	public withAccessToken(accessToken: string): S2 {
		return this.derive({ accessToken: resolveAccessToken(accessToken) });
	}

	/**
	 * Return a new client configured with opt-in monotonic timing callbacks
	 * (`onAppend`, `onRead`) while sharing this client's connection pool and
	 * {@link close} lifecycle.
	 *
	 * Callbacks omitted (`undefined`) inherit from this client; functions replace
	 * any inherited callback (never chained); `null` explicitly suppresses
	 * inheritance without reading timing clocks.
	 *
	 * @throws {ValidationError} If `timing` or either callback is invalid.
	 */
	public withTiming(timing: TimingConfig): S2 {
		return this.derive({
			timing: resolveTimingConfig(timing, this.timing, true),
		});
	}

	/**
	 * Return a new client appending `suffix` to the default `User-Agent` header
	 * while sharing this client's connection pool and {@link close} lifecycle.
	 *
	 * Pass `null` to suppress an inherited suffix and restore the default
	 * `User-Agent`. Ignored on runtimes where `User-Agent` cannot be set.
	 *
	 * @throws {ValidationError} If `suffix` is not a non-empty printable ASCII string or `null`.
	 */
	public withUserAgentSuffix(suffix: string | null): S2 {
		return this.derive({
			userAgentSuffix: resolveUserAgentSuffix(suffix, true),
		});
	}

	/**
	 * Return a new client configured with a synchronous HTTP response observer
	 * while sharing this client's connection pool and {@link close} lifecycle.
	 *
	 * Replaces any inherited callback (never chained). Pass `null` to suppress
	 * inheritance.
	 *
	 * @throws {ValidationError} If `onResponse` is not a function or `null`.
	 */
	public withOnResponse(onResponse: ResponseCallback | null): S2 {
		return this.derive({
			onResponse: resolveOnResponse(onResponse, true),
		});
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
	 * @param options Optional basin handle overrides (such as `accessToken`).
	 * @throws {ValidationError} If the basin name or `options.accessToken` is invalid.
	 */
	public basin(name: string, options?: BasinOptions) {
		validateBasinName(name);
		const rawToken = options?.accessToken;
		const accessToken =
			rawToken !== undefined ? resolveAccessToken(rawToken) : this.accessToken;
		const timing = resolveTimingConfig(options?.timing, this.timing);
		return new S2Basin(name, {
			accessToken,
			lifecycle: this.lifecycle,
			baseUrl: this.endpoints.basinBaseUrl(name),
			includeBasinHeader: this.endpoints.includeBasinHeader,
			retryConfig: this.retryConfig,
			compression: this.compression,
			http2: this.http2,
			forceTransport: this.forceTransport,
			timing,
			userAgentSuffix: this.userAgentSuffix,
			onResponse: this.onResponse,
			maxResponseBytes: this.maxResponseBytes,
		});
	}
}
