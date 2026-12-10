import type { RetryConfig, S2RequestOptions } from "./common.js";
import {
	ClientClosedError,
	type FailureContext,
	ValidationError,
	withS2Data,
} from "./error.js";
import type { Client } from "./generated/client/types.gen.js";
import { checkTail } from "./generated/index.js";
import {
	fromAPIReadBatchBytes,
	fromAPIReadBatchString,
	fromAPITailResponse,
	toAPIReadQuery,
	toAPIStreamConfig,
} from "./internal/mappers.js";
import { snapshot } from "./internal/snapshot.js";
import {
	AppendSessionImpl,
	validateAppendSessionOptions,
} from "./lib/append-session.js";
import {
	type EncryptionKeyInput,
	resolveEncryptionKey,
	S2_ENCRYPTION_KEY_HEADER,
} from "./lib/encryption.js";
import * as Redacted from "./lib/redacted.js";
import { type UnaryAttempt, withRetries } from "./lib/retry.js";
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
import { streamConfigHeaders } from "./lib/stream-config.js";
import {
	Producer,
	type ProducerOptions,
	validateProducerOptions,
} from "./producer.js";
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
		this.name = name;
		this.client = client;
		this.transportConfig = transportConfig;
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

	private context(operation: string): FailureContext {
		return {
			operation,
			basin: this.transportConfig.basin,
			stream: this.name,
		};
	}

	private ensureOpen(): void {
		this.transportConfig.lifecycle?.ensureOpen();
		if (this.closed) {
			throw new ClientClosedError("S2Stream is closed");
		}
	}

	private withDataPlaneHeaders(
		options?: S2RequestOptions,
		streamConfig?: Types.StreamConfig,
	): RequestOptionsWithHeaders | undefined {
		const encryptionKey = this.transportConfig.encryptionKey;
		if (!encryptionKey && !streamConfig) {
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
				...streamConfigHeaders(streamConfig),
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

	/** Adds one attempt's signal and `s2-attempt` header to a call's options. */
	private forAttempt(
		options: RequestOptionsWithHeaders | undefined,
		attempt: UnaryAttempt,
	): RequestOptionsWithHeaders {
		return {
			...options,
			signal: attempt.signal,
			headers: { ...(options?.headers ?? {}), ...attempt.headers },
		};
	}

	/**
	 * Check the tail of the stream.
	 *
	 * Returns the next sequence number and timestamp to be assigned (`tail`).
	 */
	public async checkTail(
		options?: S2RequestOptions,
	): Promise<Types.TailResponse> {
		this.ensureOpen();
		return await withRetries(
			this.retryConfig,
			async (attempt) => {
				const response = await withS2Data(() =>
					checkTail({
						client: this.client,
						path: {
							stream: this.name,
						},
						...attempt,
					}),
				);
				return fromAPITailResponse(response);
			},
			{
				signal: options?.signal,
				lifecycle: this.transportConfig.lifecycle,
				context: this.context("checkTail"),
			},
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
	 * - `streamConfig` is applied only if the read auto-creates the stream.
	 */
	public async read<Format extends "string" | "bytes" = "string">(
		input?: Types.ReadInput,
		options?: S2RequestOptions & { as?: Format },
	): Promise<Types.ReadBatch<Format>> {
		input = snapshot(input);
		this.ensureOpen();
		const { as, ...requestOptions } = options ?? {};
		// Invalid input fails here, before any request is sent.
		checkRetryPolicy(input);
		const readArgs: ReadArgs<Format> = {
			...toAPIReadQuery(input),
			as,
			ignore_command_records: input?.ignoreCommandRecords,
		} as ReadArgs<Format>;
		const callOptions = this.withDataPlaneHeaders(
			requestOptions,
			input?.streamConfig,
		);
		return await withRetries(
			this.retryConfig,
			async (attempt) => {
				const genBatch = await streamRead(
					this.name,
					this.client,
					readArgs,
					this.forAttempt(callOptions, attempt),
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
			{
				signal: options?.signal,
				lifecycle: this.transportConfig.lifecycle,
				context: this.context("read"),
				unbounded: input?.retryPolicy === "unbounded",
				// The server may hold the response for `wait` seconds.
				extraTimeoutMillis: (readArgs.wait ?? 0) * 1000,
			},
		);
	}
	/**
	 * Append a batch of records to the stream.
	 *
	 * - Supports conditional appends via `fencingToken` and `matchSeqNum` in the input.
	 * - Returns the acknowledged range and the stream tail after the append.
	 * - A batch may contain both string and bytes records.
	 * - `streamConfig` in the input is applied only if the append auto-creates the stream.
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
		input = snapshot(input);
		this.ensureOpen();
		Types.validateAppendInput(input);
		const callOptions = this.withDataPlaneHeaders(options, input.streamConfig);
		return await withRetries(
			this.retryConfig,
			async (attempt) => {
				return await streamAppend(
					this.name,
					this.client,
					input,
					this.forAttempt(callOptions, attempt),
				);
			},
			{
				signal: options?.signal,
				lifecycle: this.transportConfig.lifecycle,
				context: this.context("append"),
				safeToRepeat: (config, error) =>
					(config.appendRetryPolicy ?? "all") !== "noSideEffects" ||
					error.hasNoSideEffects(),
				trackAppendUncertainty: true,
			},
		);
	}
	/**
	 * Open a streaming read session
	 *
	 * Use the returned session as an async iterable or as a readable stream.
	 * When `as: "bytes"` is provided, bodies and headers are decoded to `Uint8Array`.
	 * `streamConfig` is sent whenever the session connects and is applied only if
	 * the read auto-creates the stream.
	 *
	 * Once `options.signal` aborts, at any point, the session ends with an
	 * `AbortedError` on either transport: a pending
	 * `readSession()` rejects with it, and reading the session throws it. An
	 * abort is never retried.
	 */
	public async readSession<Format extends "string" | "bytes" = "string">(
		input?: Types.ReadInput,
		options?: S2RequestOptions & { as?: Format },
	): Promise<ReadSession<Format>> {
		input = snapshot(input);
		this.ensureOpen();
		const { as, ...requestOptions } = options ?? {};
		// Invalid input fails here, before a connection is made.
		checkRetryPolicy(input);
		if (input?.streamConfig != null) {
			toAPIStreamConfig(input.streamConfig);
		}
		const readArgs: ReadArgs<Format> = {
			...toAPIReadQuery(input),
			as,
			ignore_command_records: input?.ignoreCommandRecords,
			stream_config: input?.streamConfig,
		} as ReadArgs<Format>;
		const transport = await this.getTransport();
		this.ensureOpen(); // Re-check after async gap
		return await transport.makeReadSession(this.name, readArgs, {
			...requestOptions,
			retryPolicy: input?.retryPolicy,
		});
	}
	/**
	 * Create an append session that guarantees ordering of submissions.
	 *
	 * Use this to coordinate high-throughput, sequential appends with backpressure.
	 * Records can be either string or bytes format - the format is specified in each record.
	 * `sessionOptions.streamConfig` is sent whenever the session connects and is
	 * applied only if the append auto-creates the stream.
	 *
	 * Aborting `requestOptions.signal` fails the session with an `AbortedError`,
	 * without retrying: `appendSession()` rejects if it has already aborted, and
	 * otherwise appends that may have reached the server do. As after any
	 * failure, other appends reject with a `SessionClosedError`.
	 *
	 * @param sessionOptions Options that control append session behavior
	 * @param requestOptions Optional request options
	 */
	public async appendSession(
		sessionOptions?: Types.AppendSessionOptions,
		requestOptions?: S2RequestOptions,
	): Promise<AppendSession> {
		sessionOptions = snapshot(sessionOptions);
		this.ensureOpen();
		validateAppendSessionOptions(sessionOptions);
		const transport = await this.getTransport();
		this.ensureOpen(); // Re-check after async gap
		const openAttempt = await transport.openAppendAttempt(
			this.name,
			sessionOptions,
		);
		this.ensureOpen();
		return new AppendSessionImpl(
			openAttempt,
			sessionOptions,
			this.retryConfig,
			{
				context: this.context("appendSession"),
				signal: requestOptions?.signal,
				sessions: transport.sessions,
				lifecycle: this.transportConfig.lifecycle,
			},
		);
	}

	/**
	 * Create a producer, which appends records one at a time and groups them
	 * into batches on an append session of its own.
	 *
	 * Rejects with a `ValidationError` for an invalid option. No request is
	 * made until a batch is ready to send. Aborting `requestOptions.signal`
	 * aborts the producer.
	 *
	 * @param producerOptions Batching, capacity and stream-creation options
	 * @param requestOptions Optional request options
	 */
	public async producer(
		producerOptions?: ProducerOptions,
		requestOptions?: S2RequestOptions,
	): Promise<Producer> {
		producerOptions = snapshot(producerOptions);
		this.ensureOpen();
		validateProducerOptions(producerOptions);
		const transport = await this.getTransport();
		this.ensureOpen(); // Re-check after async gap
		const openAttempt = await transport.openAppendAttempt(
			this.name,
			producerOptions,
		);
		this.ensureOpen();
		return new Producer(openAttempt, producerOptions, this.retryConfig, {
			context: this.context("producer"),
			signal: requestOptions?.signal,
			sessions: transport.sessions,
			lifecycle: this.transportConfig.lifecycle,
		});
	}
	/**
	 * Close the stream handle and every session opened from it.
	 *
	 * Read sessions end with an `AbortedError`, as when their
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

function checkRetryPolicy(input: Types.ReadInput | undefined): void {
	if (
		input?.retryPolicy !== undefined &&
		input.retryPolicy !== "budgeted" &&
		input.retryPolicy !== "unbounded"
	) {
		throw new ValidationError('retryPolicy must be "budgeted" or "unbounded"');
	}
}
