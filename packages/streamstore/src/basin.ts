import { validateBasinName } from "./basins.js";
import type { RetryConfig, S2Compression } from "./common.js";
import { ValidationError } from "./error.js";
import type { Client } from "./generated/client/types.gen.js";
import { resolveAccessToken } from "./lib/access-token.js";
import { cloneApiClientWithAuth, createApiClient } from "./lib/client.js";
import type { EncryptionKeyInput } from "./lib/encryption.js";
import { resolveEncryptionKey } from "./lib/encryption.js";
import type { ClientLifecycle } from "./lib/lifecycle.js";
import * as Redacted from "./lib/redacted.js";
import type {
	Http2Settings,
	SessionTransports,
	TransportConfig,
} from "./lib/stream/types.js";
import { resolveStreamConfig } from "./lib/stream-config.js";
import {
	type ResolvedTimingConfig,
	resolveTimingConfig,
	type TimingConfig,
} from "./lib/timing.js";
import { S2Stream } from "./stream.js";
import { S2Streams, validateStreamName } from "./streams.js";
import type * as Types from "./types.js";

export class S2Basin {
	private readonly client: Client;
	private readonly transportConfig: TransportConfig;
	private readonly retryConfig?: RetryConfig;
	public readonly name: string;
	public readonly streams: S2Streams;

	/**
	 * Create a basin-scoped client that talks to `https://{basin}.b.s2.dev/v1`.
	 *
	 * Use this to work with streams inside a single basin.
	 * @param name Basin name
	 * @param options Configuration for the basin-scoped client
	 */
	constructor(
		name: string,
		options: {
			accessToken: Redacted.Redacted;
			lifecycle?: ClientLifecycle;
			baseUrl: string;
			includeBasinHeader: boolean;
			retryConfig?: RetryConfig;
			compression?: S2Compression;
			http2?: Http2Settings;
			forceTransport?: SessionTransports;
			timing?: ResolvedTimingConfig;
		},
	) {
		validateBasinName(name);
		this.name = name;
		this.retryConfig = options.retryConfig && { ...options.retryConfig };
		this.transportConfig = {
			baseUrl: options.baseUrl,
			accessToken: options.accessToken,
			basinName: options.includeBasinHeader ? name : undefined,
			basin: name,
			connectionTimeoutMillis: options.retryConfig?.connectionTimeoutMillis,
			requestTimeoutMillis: options.retryConfig?.requestTimeoutMillis,
			retry: this.retryConfig,
			lifecycle: options.lifecycle,
			compression: options.compression,
			http2: options.http2 && { ...options.http2 },
			forceTransport: options.forceTransport,
			timing: options.timing,
		};
		const headers: Record<string, string> = {};
		if (options.includeBasinHeader) {
			headers["s2-basin"] = name;
		}
		this.client = createApiClient(
			options.baseUrl,
			() => Redacted.value(this.transportConfig.accessToken),
			headers,
			this.transportConfig,
		);

		this.streams = S2Streams._create(this.client, this.retryConfig, name);
	}

	/**
	 * Return a new basin handle authenticating with `accessToken` while sharing
	 * the parent client's connection pool and `close()` lifecycle.
	 *
	 * All other settings are inherited from this handle. Parent handles, sibling
	 * handles, and already-opened sessions keep their own access tokens.
	 *
	 * @throws {ValidationError} If `accessToken` is empty or invalid in an HTTP header.
	 */
	public withAccessToken(accessToken: string): S2Basin {
		const token = resolveAccessToken(accessToken);
		return new S2Basin(this.name, {
			accessToken: token,
			lifecycle: this.transportConfig.lifecycle,
			baseUrl: this.transportConfig.baseUrl,
			includeBasinHeader: this.transportConfig.basinName !== undefined,
			retryConfig: this.retryConfig,
			compression: this.transportConfig.compression,
			http2: this.transportConfig.http2,
			forceTransport: this.transportConfig.forceTransport,
			timing: this.transportConfig.timing,
		});
	}

	/**
	 * Return a new basin handle configured with opt-in monotonic timing callbacks
	 * (`onAppend`, `onRead`; A10, R11) while sharing the parent client's
	 * connection pool and `close()` lifecycle (C13).
	 *
	 * Callbacks omitted (`undefined`) inherit from this handle; functions replace
	 * any inherited callback (never chained); `null` explicitly suppresses
	 * inheritance with zero timing overhead.
	 *
	 * @throws {ValidationError} If `timing` or either callback is invalid.
	 */
	public withTiming(timing: TimingConfig): S2Basin {
		if (!timing || typeof timing !== "object" || Array.isArray(timing)) {
			throw new ValidationError("timing must be an object");
		}
		const resolvedTiming = resolveTimingConfig(
			timing,
			this.transportConfig.timing,
		);
		return new S2Basin(this.name, {
			accessToken: this.transportConfig.accessToken,
			lifecycle: this.transportConfig.lifecycle,
			baseUrl: this.transportConfig.baseUrl,
			includeBasinHeader: this.transportConfig.basinName !== undefined,
			retryConfig: this.retryConfig,
			compression: this.transportConfig.compression,
			http2: this.transportConfig.http2,
			forceTransport: this.transportConfig.forceTransport,
			timing: resolvedTiming,
		});
	}

	/**
	 * Create a stream-scoped helper bound to `this` basin.
	 * @param name Stream name (1-253 bytes, no NUL bytes)
	 * @throws {ValidationError} If the stream name, `accessToken`, `encryptionKey`, or `streamConfig` is invalid.
	 */
	public stream(name: string, options?: StreamOptions) {
		validateStreamName(name);
		const rawToken = options?.accessToken;
		const accessToken =
			rawToken !== undefined
				? resolveAccessToken(rawToken)
				: this.transportConfig.accessToken;
		const streamConfig = resolveStreamConfig(options?.streamConfig);
		const timing = resolveTimingConfig(
			options?.timing,
			this.transportConfig.timing,
		);
		const transportConfig: TransportConfig = {
			...this.transportConfig,
			accessToken,
			encryptionKey: resolveEncryptionKey(options?.encryptionKey),
			...(streamConfig !== undefined ? { streamConfig } : {}),
			forceTransport:
				options?.forceTransport ?? this.transportConfig.forceTransport,
			timing,
		};
		const client =
			rawToken !== undefined
				? (cloneApiClientWithAuth(this.client, () =>
						Redacted.value(accessToken),
					) ?? this.client)
				: this.client;
		return S2Stream._create(name, client, transportConfig, this.retryConfig);
	}
}

export interface BasinOptions {
	/**
	 * Override the access token used by this basin handle and any stream handles
	 * or sessions derived from it, while sharing the parent client's connection
	 * pool and `close()` lifecycle.
	 */
	accessToken?: string;
	/**
	 * Override opt-in monotonic timing callbacks (`onAppend`, `onRead`; A10, R11)
	 * on this basin handle and any stream handles or sessions derived from it.
	 */
	timing?: TimingConfig;
}

export interface StreamOptions {
	/**
	 * Override the access token used by this stream handle and any sessions
	 * opened from it, while sharing the parent client's connection pool and
	 * `close()` lifecycle.
	 */
	accessToken?: string;
	forceTransport?: SessionTransports;
	/**
	 * Override opt-in monotonic timing callbacks (`onAppend`, `onRead`; A10, R11)
	 * on this stream handle and any sessions opened from it.
	 */
	timing?: TimingConfig;
	/**
	 * Client-supplied encryption key for record data-plane calls (`append()`,
	 * `read()`, and sessions opened from this handle).
	 *
	 * Accepts standard padded base64 text or raw key bytes. Key length validation
	 * beyond non-emptiness is left to the server, since the required length
	 * depends on the stream's cipher. `checkTail()` never sends an encryption key
	 * header.
	 */
	encryptionKey?: EncryptionKeyInput;
	/**
	 * Create-on-first-use stream configuration sent on every `append()`, `read()`,
	 * `checkTail()`, and session opened from this handle.
	 *
	 * Applied only if a request auto-creates the stream. Unset fields inherit the
	 * basin's default stream configuration, and the configuration is ignored by the
	 * server if the stream already exists.
	 */
	streamConfig?: Types.StreamConfig;
}
