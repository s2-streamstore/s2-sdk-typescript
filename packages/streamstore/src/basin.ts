import { validateBasinName } from "./basins.js";
import type { RetryConfig, S2Compression } from "./common.js";
import type { Client } from "./generated/client/types.gen.js";
import { createApiClient } from "./lib/client.js";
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

		this.streams = new S2Streams(this.client, this.retryConfig, name);
	}

	/**
	 * Create a stream-scoped helper bound to `this` basin.
	 * @param name Stream name (1-253 bytes, no NUL bytes)
	 * @throws {ValidationError} If the stream name, `encryptionKey`, or `streamConfig` is invalid.
	 */
	public stream(name: string, options?: StreamOptions) {
		validateStreamName(name);
		const streamConfig = resolveStreamConfig(options?.streamConfig);
		return new S2Stream(
			name,
			this.client,
			{
				...this.transportConfig,
				encryptionKey: resolveEncryptionKey(options?.encryptionKey),
				...(streamConfig !== undefined ? { streamConfig } : {}),
				forceTransport:
					options?.forceTransport ?? this.transportConfig.forceTransport,
			},
			this.retryConfig,
		);
	}
}

export interface StreamOptions {
	forceTransport?: SessionTransports;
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
