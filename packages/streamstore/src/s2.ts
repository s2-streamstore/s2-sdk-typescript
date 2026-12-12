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
import { validateRetryConfig } from "./lib/retry.js";
import {
	canSetUserAgentHeader,
	DEFAULT_USER_AGENT,
} from "./lib/stream/runtime.js";
import type { Http2Settings } from "./lib/stream/types.js";
import { S2Locations } from "./locations.js";
import { S2Metrics } from "./metrics.js";
import { S2NetworkPolicies } from "./networkPolicies.js";

/**
 * Characters valid in an HTTP header value, which the token is sent in,
 * with no trailing space or tab (invalid in HTTP/2 per RFC 9113 §8.2.1).
 */
const ACCESS_TOKEN_REGEX = /^[\t\x20-\x7e\x80-\xff]*[\x21-\x7e\x80-\xff]$/;

/**
 * Top-level S2 SDK client.
 *
 * - Authenticates with an access token and exposes account-scoped helpers for basins, streams, access tokens and metrics.
 */
export class S2 {
	private readonly accessToken: Redacted.Redacted;
	private readonly client: Client;
	private readonly endpoints: S2Endpoints;
	private readonly retryConfig: RetryConfig;
	private readonly compression?: S2Compression;
	private readonly http2?: Http2Settings;
	private readonly lifecycle = new ClientLifecycle();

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

	/**
	 * Create a new S2 client.
	 *
	 * @param options Access token configuration.
	 * @throws {ValidationError} If the access token is empty or not valid in an HTTP header.
	 */
	constructor(options: S2ClientOptions) {
		const { accessToken } = options;
		if (
			typeof accessToken !== "string" ||
			!ACCESS_TOKEN_REGEX.test(accessToken)
		) {
			throw new ValidationError(
				"Invalid access token: it must be non-empty and valid in an HTTP header.",
			);
		}
		this.accessToken = Redacted.make(accessToken);
		// Merge timeout config: top-level options take precedence over retry.* for backwards compatibility
		this.retryConfig = {
			...options.retry,
			...(options.requestTimeoutMillis !== undefined && {
				requestTimeoutMillis: options.requestTimeoutMillis,
			}),
			...(options.connectionTimeoutMillis !== undefined && {
				connectionTimeoutMillis: options.connectionTimeoutMillis,
			}),
		};
		validateRetryConfig(this.retryConfig);
		this.endpoints =
			options.endpoints instanceof S2Endpoints
				? options.endpoints
				: new S2Endpoints(options.endpoints);
		this.compression = options.compression;
		// Copy so later mutation of the caller's object cannot skew pool keying.
		this.http2 = options.http2 ? { ...options.http2 } : undefined;
		const headers: Record<string, string> = {};
		if (canSetUserAgentHeader()) {
			headers["user-agent"] = DEFAULT_USER_AGENT;
		}
		this.client = createApiClient(
			this.endpoints.accountBaseUrl(),
			() => Redacted.value(this.accessToken),
			headers,
		);

		this.basins = new S2Basins(this.client, this.retryConfig, this.lifecycle);
		this.accessTokens = new S2AccessTokens(
			this.client,
			this.retryConfig,
			this.lifecycle,
		);
		this.networkPolicies = new S2NetworkPolicies(
			this.client,
			this.retryConfig,
			this.lifecycle,
		);
		this.locations = new S2Locations(
			this.client,
			this.retryConfig,
			this.lifecycle,
		);
		this.metrics = new S2Metrics(this.client, this.retryConfig, this.lifecycle);
	}

	/**
	 * Create a client from `S2_ACCESS_TOKEN`, and from `S2_ACCOUNT_ENDPOINT` and
	 * `S2_BASIN_ENDPOINT` when both are set. Empty endpoint variables count as unset.
	 *
	 * @param options Other client settings.
	 * @throws {ValidationError} If `S2_ACCESS_TOKEN` is unset or empty, or only one endpoint variable is set.
	 */
	public static fromEnv(
		options?: Omit<S2ClientOptions, "accessToken" | "endpoints">,
	): S2 {
		const env = S2Environment.parse();
		if (!env.accessToken) {
			throw new ValidationError("S2_ACCESS_TOKEN is not set");
		}
		return new S2({
			...options,
			accessToken: env.accessToken,
			endpoints: env.endpoints,
		});
	}

	/**
	 * Create a basin-scoped client bound to a specific basin name.
	 *
	 * @param name Basin name (8-48 characters, lowercase alphanumeric and hyphens, no leading/trailing hyphens).
	 * @throws {ValidationError} If the basin name is invalid.
	 */
	public basin(name: string) {
		this.lifecycle.ensureOpen();
		validateBasinName(name);
		return new S2Basin(name, {
			accessToken: this.accessToken,
			baseUrl: this.endpoints.basinBaseUrl(name),
			includeBasinHeader: this.endpoints.includeBasinHeader,
			retryConfig: this.retryConfig,
			compression: this.compression,
			http2: this.http2,
			lifecycle: this.lifecycle,
		});
	}

	/**
	 * Close the client. Every open append session, producer and read session
	 * of the client fails with an `AbortedError`, and later calls on the
	 * client and its basin and stream handles throw a `ClientClosedError`.
	 * Calling it again does nothing.
	 */
	public async close(): Promise<void> {
		this.lifecycle.close();
	}
}
