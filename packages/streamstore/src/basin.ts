import { validateBasinName } from "./basins.js";
import type { RetryConfig, S2Compression } from "./common.js";
import type { Client } from "./generated/client/types.gen.js";
import { createApiClient } from "./lib/client.js";
import type { EncryptionKeyInput } from "./lib/encryption.js";
import { resolveEncryptionKey } from "./lib/encryption.js";
import type { ClientLifecycle } from "./lib/lifecycle.js";
import * as Redacted from "./lib/redacted.js";
import {
	canSetUserAgentHeader,
	DEFAULT_USER_AGENT,
} from "./lib/stream/runtime.js";
import type {
	Http2Settings,
	SessionTransports,
	TransportConfig,
} from "./lib/stream/types.js";
import { S2Stream } from "./stream.js";
import { S2Streams, validateStreamName } from "./streams.js";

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
			baseUrl: string;
			includeBasinHeader: boolean;
			retryConfig?: RetryConfig;
			compression?: S2Compression;
			http2?: Http2Settings;
			lifecycle?: ClientLifecycle;
		},
	) {
		validateBasinName(name);
		this.name = name;
		this.retryConfig = options.retryConfig;
		this.transportConfig = {
			baseUrl: options.baseUrl,
			accessToken: options.accessToken,
			basinName: options.includeBasinHeader ? name : undefined,
			basin: name,
			connectionTimeoutMillis: options.retryConfig?.connectionTimeoutMillis,
			requestTimeoutMillis: options.retryConfig?.requestTimeoutMillis,
			retry: options.retryConfig,
			compression: options.compression,
			http2: options.http2,
			lifecycle: options.lifecycle,
		};
		const headers: Record<string, string> = {};
		if (options.includeBasinHeader) {
			headers["s2-basin"] = name;
		}
		if (canSetUserAgentHeader()) {
			headers["user-agent"] = DEFAULT_USER_AGENT;
		}
		this.client = createApiClient(
			options.baseUrl,
			() => Redacted.value(this.transportConfig.accessToken),
			headers,
		);

		this.streams = new S2Streams(
			this.client,
			this.retryConfig,
			options.lifecycle,
			name,
		);
	}

	/**
	 * Create a stream-scoped helper bound to `this` basin.
	 * @param name Stream name (1-512 bytes, no NUL bytes)
	 * @throws {S2Error} If the stream name is invalid.
	 */
	public stream(name: string, options?: StreamOptions) {
		this.transportConfig.lifecycle?.ensureOpen();
		validateStreamName(name);
		return new S2Stream(
			name,
			this.client,
			{
				...this.transportConfig,
				encryptionKey: resolveEncryptionKey(options?.encryptionKey),
				forceTransport: options?.forceTransport,
			},
			this.retryConfig,
		);
	}
}

export interface StreamOptions {
	forceTransport?: SessionTransports;
	/**
	 * Client-supplied encryption key for append/read operations on this stream.
	 *
	 * Accepts either base64-encoded key material or raw bytes.
	 */
	encryptionKey?: EncryptionKeyInput;
}
