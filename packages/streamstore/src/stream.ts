import type { RetryConfig, S2RequestOptions } from "./common.js";
import { S2Error, withS2Data } from "./error.js";
import type { Client } from "./generated/client/types.gen.js";
import { checkTail } from "./generated/index.js";
import {
	fromAPIReadBatchBytes,
	fromAPIReadBatchString,
	fromAPITailResponse,
	toAPIReadQuery,
} from "./internal/mappers.js";
import {
	type EncryptionKeyInput,
	resolveEncryptionKey,
	S2_ENCRYPTION_KEY_HEADER,
} from "./lib/encryption.js";
import * as Redacted from "./lib/redacted.js";
import { withRetries } from "./lib/retry.js";
import { createSessionTransport } from "./lib/stream/factory.js";
import {
	streamAppend,
	streamRead,
} from "./lib/stream/transport/fetch/shared.js";
import type {
	AppendSession,
	ReadArgs,
	ReadSession,
	SessionTransport,
	TransportConfig,
} from "./lib/stream/types.js";
import {
	resolveStreamConfig,
	streamConfigHeaders,
} from "./lib/stream-config.js";
import * as Types from "./types.js";
import { isCommandRecord } from "./utils.js";

type RequestOptionsWithHeaders = S2RequestOptions & {
	headers?: Record<string, string>;
};

/**
 * Basin-scoped stream helper for append/read operations.
 *
 * Created via {@link S2Basin.stream}. Provides direct methods plus factories for read/append sessions.
 */
export class S2Stream {
	private readonly client: Client;
	private readonly transportConfig: TransportConfig;
	private readonly retryConfig?: RetryConfig;
	private _transportPromise?: Promise<SessionTransport>;
	private closed = false;
	private closePromise?: Promise<void>;

	public readonly name: string;

	constructor(
		name: string,
		client: Client,
		transportConfig: TransportConfig,
		retryConfig?: RetryConfig,
	) {
		const { streamConfig: rawStreamConfig, ...restTransportConfig } =
			transportConfig;
		const streamConfig = resolveStreamConfig(rawStreamConfig);
		this.name = name;
		this.client = client;
		this.transportConfig =
			streamConfig !== undefined
				? { ...restTransportConfig, streamConfig }
				: restTransportConfig;
		this.retryConfig = retryConfig;
	}

	/**
	 * Get or create the transport instance
	 */
	private async getTransport(): Promise<SessionTransport> {
		this.ensureOpen();
		if (!this._transportPromise) {
			this._transportPromise = createSessionTransport(
				this.transportConfig,
			).catch((err) => {
				this._transportPromise = undefined;
				throw err;
			});
		}
		return this._transportPromise;
	}

	private ensureOpen(): void {
		if (this.closed) {
			throw new S2Error({ message: "S2Stream is closed" });
		}
	}

	private withDataPlaneHeaders(
		options?: S2RequestOptions,
		streamConfig?: Types.StreamConfig,
	): RequestOptionsWithHeaders | undefined {
		const encryptionKey = this.transportConfig.encryptionKey;
		const configHeaders = streamConfigHeaders(streamConfig);
		if (!encryptionKey && !configHeaders) {
			return options;
		}

		const requestOptions = (options ?? {}) as RequestOptionsWithHeaders;
		return {
			...requestOptions,
			headers: {
				...(requestOptions.headers ?? {}),
				...(encryptionKey
					? { [S2_ENCRYPTION_KEY_HEADER]: Redacted.value(encryptionKey) }
					: {}),
				...configHeaders,
			},
		};
	}

	private withStreamConfigHeaders(
		options?: S2RequestOptions,
		streamConfig?: Types.StreamConfig,
	): RequestOptionsWithHeaders | undefined {
		const configHeaders = streamConfigHeaders(streamConfig);
		if (!configHeaders) {
			return options;
		}

		const requestOptions = (options ?? {}) as RequestOptionsWithHeaders;
		return {
			...requestOptions,
			headers: {
				...(requestOptions.headers ?? {}),
				...configHeaders,
			},
		};
	}

	/**
	 * Return a new stream handle that sends the supplied encryption key on append/read requests.
	 */
	public withEncryptionKey(encryptionKey: EncryptionKeyInput): S2Stream {
		return new S2Stream(
			this.name,
			this.client,
			{
				...this.transportConfig,
				encryptionKey: resolveEncryptionKey(encryptionKey),
			},
			this.retryConfig,
		);
	}

	/**
	 * Return a new stream handle that sends the supplied stream configuration
	 * in the `s2-stream-config` header on append, read, and `checkTail()` requests.
	 *
	 * Applied only if a request auto-creates the stream; ignored if it already exists.
	 *
	 * @throws {S2Error} If `streamConfig` is invalid.
	 */
	public withStreamConfig(streamConfig: Types.StreamConfig): S2Stream {
		return new S2Stream(
			this.name,
			this.client,
			{
				...this.transportConfig,
				streamConfig: resolveStreamConfig(streamConfig),
			},
			this.retryConfig,
		);
	}

	/**
	 * Check the tail of the stream.
	 *
	 * Returns the next sequence number and timestamp to be assigned (`tail`).
	 * Sends `s2-stream-config` when configured on the stream handle or in `options`
	 * (applied only if `checkTail()` auto-creates the stream). Never sends
	 * `s2-encryption-key`.
	 */
	public async checkTail(
		options?: Types.CheckTailOptions,
	): Promise<Types.TailResponse> {
		this.ensureOpen();
		const { streamConfig, ...requestOptions } = options ?? {};
		const effectiveStreamConfig =
			streamConfig !== undefined
				? resolveStreamConfig(streamConfig)
				: this.transportConfig.streamConfig;
		const callOptions = this.withStreamConfigHeaders(
			requestOptions,
			effectiveStreamConfig,
		);
		return await withRetries(
			this.retryConfig,
			async () => {
				const response = await withS2Data(() =>
					checkTail({
						client: this.client,
						path: {
							stream: this.name,
						},
						...callOptions,
					}),
				);
				return fromAPITailResponse(response);
			},
			requestOptions.signal,
		);
	}

	/**
	 * Read records from the stream.
	 *
	 * - When `as: "bytes"` is provided, bodies and headers are decoded from base64 to `Uint8Array`.
	 * - Supports starting position by `seq_num`, `timestamp`, or `tail_offset` and can clamp to the tail.
	 * - Non-streaming reads are bounded by `count` and `bytes` (defaults 1000 and 1 MiB).
	 * - When `ignoreCommandRecords` is set, command records are filtered from the single
	 *   returned batch, which may then be empty. Use `readSession` to keep reading until
	 *   data records are found.
	 * - `streamConfig` (from the stream handle or input) is applied only if the read auto-creates the stream.
	 */
	public async read<Format extends "string" | "bytes" = "string">(
		input?: Types.ReadInput,
		options?: S2RequestOptions & { as?: Format },
	): Promise<Types.ReadBatch<Format>> {
		this.ensureOpen();
		const { as, ...requestOptions } = options ?? {};
		const effectiveStreamConfig =
			input?.streamConfig !== undefined
				? resolveStreamConfig(input.streamConfig)
				: this.transportConfig.streamConfig;
		const callOptions = this.withDataPlaneHeaders(
			requestOptions,
			effectiveStreamConfig,
		);
		return await withRetries(
			this.retryConfig,
			async () => {
				// Convert ReadInput to ReadArgs using mapper
				const readArgs: ReadArgs<Format> = {
					...toAPIReadQuery(input),
					as,
					ignore_command_records: input?.ignoreCommandRecords,
				} as ReadArgs<Format>;
				const genBatch = await streamRead(
					this.name,
					this.client,
					readArgs,
					callOptions,
				);
				// Convert from API to SDK ReadBatch
				const batch = (
					as === "bytes"
						? fromAPIReadBatchBytes(genBatch)
						: fromAPIReadBatchString(genBatch)
				) as Types.ReadBatch<Format>;
				if (!input?.ignoreCommandRecords) {
					return batch;
				}
				return {
					...batch,
					records: batch.records.filter((r) => !isCommandRecord(r)),
				};
			},
			options?.signal,
		);
	}
	/**
	 * Append a batch of records to the stream.
	 *
	 * - Supports conditional appends via `fencingToken` and `matchSeqNum` in the input.
	 * - Returns the acknowledged range and the stream tail after the append.
	 * - A batch may contain both string and bytes records.
	 * - `streamConfig` (from the stream handle or input) is applied only if the append auto-creates the stream.
	 *
	 * Use {@link AppendInput.create} to construct a validated AppendInput.
	 * For high-throughput sequential appends, use `appendSession()` instead.
	 *
	 * @param input The append input containing records and optional conditions
	 * @param options Optional request options
	 */
	public async append(
		input: Types.AppendInput,
		options?: S2RequestOptions,
	): Promise<Types.AppendAck> {
		this.ensureOpen();
		Types.validateAppendInput(input);
		const effectiveStreamConfig =
			input.streamConfig !== undefined
				? resolveStreamConfig(input.streamConfig)
				: this.transportConfig.streamConfig;
		const callOptions = this.withDataPlaneHeaders(
			options,
			effectiveStreamConfig,
		);
		return await withRetries(
			this.retryConfig,
			async () => {
				return await streamAppend(this.name, this.client, input, callOptions);
			},
			options?.signal,
			(config, error) => {
				if ((config.appendRetryPolicy ?? "all") === "noSideEffects") {
					return error.hasNoSideEffects();
				}
				return true;
			},
			true,
		);
	}
	/**
	 * Open a streaming read session
	 *
	 * Use the returned session as an async iterable or as a readable stream.
	 * When `as: "bytes"` is provided, bodies and headers are decoded to `Uint8Array`.
	 * `streamConfig` (from the stream handle or input) is sent whenever the session
	 * connects and is applied only if the read auto-creates the stream.
	 *
	 * Once `options.signal` aborts, at any point, the session ends with an
	 * `S2Error` with code `ABORTED` (status 499) on either transport: a pending
	 * `readSession()` rejects with it, and reading the session throws it. An
	 * abort is never retried.
	 */
	public async readSession<Format extends "string" | "bytes" = "string">(
		input?: Types.ReadInput,
		options?: S2RequestOptions & { as?: Format },
	): Promise<ReadSession<Format>> {
		this.ensureOpen();
		const { as, ...requestOptions } = options ?? {};
		const effectiveStreamConfig =
			input?.streamConfig !== undefined
				? resolveStreamConfig(input.streamConfig)
				: this.transportConfig.streamConfig;
		// Convert ReadInput to ReadArgs eagerly so post-call mutations cannot leak across the async gap.
		const readArgs: ReadArgs<Format> = {
			...toAPIReadQuery(input),
			as,
			ignore_command_records: input?.ignoreCommandRecords,
			stream_config: effectiveStreamConfig,
		} as ReadArgs<Format>;
		const transport = await this.getTransport();
		this.ensureOpen(); // Re-check after async gap
		return await transport.makeReadSession(this.name, readArgs, requestOptions);
	}
	/**
	 * Create an append session that guarantees ordering of submissions.
	 *
	 * Use this to coordinate high-throughput, sequential appends with backpressure.
	 * Records can be either string or bytes format - the format is specified in each record.
	 * `streamConfig` (from the stream handle or `sessionOptions.streamConfig`) is sent
	 * whenever the session connects and is applied only if the append auto-creates the stream.
	 *
	 * Aborting `requestOptions.signal` fails the session with code `ABORTED`,
	 * without retrying: `appendSession()` rejects if it has already aborted, and
	 * otherwise appends that may have reached the server do. As after any
	 * failure, other appends reject with code `SESSION_CLOSED`.
	 *
	 * @param sessionOptions Options that control append session behavior
	 * @param requestOptions Optional request options
	 */
	public async appendSession(
		sessionOptions?: Types.AppendSessionOptions,
		requestOptions?: S2RequestOptions,
	): Promise<AppendSession> {
		this.ensureOpen();
		const effectiveStreamConfig =
			sessionOptions?.streamConfig !== undefined
				? resolveStreamConfig(sessionOptions.streamConfig)
				: this.transportConfig.streamConfig;
		const effectiveSessionOptions =
			sessionOptions !== undefined || effectiveStreamConfig !== undefined
				? { ...sessionOptions, streamConfig: effectiveStreamConfig }
				: undefined;
		const transport = await this.getTransport();
		this.ensureOpen(); // Re-check after async gap
		return await transport.makeAppendSession(
			this.name,
			effectiveSessionOptions,
			requestOptions,
		);
	}
	/**
	 * Close the stream handle and every session opened from it.
	 *
	 * Read sessions end with an `S2Error` with code `ABORTED`, as when their
	 * `signal` aborts. Append sessions close as {@link AppendSession.close}
	 * does, waiting for inflight appends to settle; their errors surface on
	 * the sessions, not here. The transport is then released, and `close()`
	 * resolves whether or not other handles share its connection. Later calls
	 * on the handle throw.
	 */
	public async close(): Promise<void> {
		if (this.closePromise) {
			return this.closePromise;
		}

		this.closePromise = (async () => {
			if (this.closed) {
				return;
			}
			this.closed = true;
			if (this._transportPromise) {
				try {
					// A failed creation was already surfaced to the session caller,
					// and there is no transport to close.
					const transport = await this._transportPromise.catch(() => undefined);
					await transport?.close();
				} finally {
					this._transportPromise = undefined;
				}
			}
		})();

		try {
			await this.closePromise;
		} finally {
			this.closePromise = undefined;
		}
	}

	async [Symbol.asyncDispose](): Promise<void> {
		await this.close();
	}
}
