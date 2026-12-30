import { Batcher } from "./batching.js";
import type { RetryConfig, S2RequestOptions } from "./common.js";
import {
	attachErrorContext,
	ClientClosedError,
	type OpScope,
	ValidationError,
	withOpScope,
	withS2Data,
} from "./error.js";
import type { Client } from "./generated/client/types.gen.js";
import { checkTail } from "./generated/index.js";
import { validateAppendAck } from "./internal/ack.js";
import {
	fromAPIReadBatchBytes,
	fromAPIReadBatchString,
	fromAPITailResponse,
	toAPIReadQuery,
} from "./internal/mappers.js";
import { resolveAccessToken } from "./lib/access-token.js";
import {
	cloneApiClient,
	cloneApiClientWithAuth,
	createApiClient,
} from "./lib/client.js";
import {
	type EncryptionKeyInput,
	resolveEncryptionKey,
	S2_ENCRYPTION_KEY_HEADER,
} from "./lib/encryption.js";
import * as Redacted from "./lib/redacted.js";
import {
	type ResponseCallback,
	resolveOnResponse,
	resolveUserAgentSuffix,
} from "./lib/response.js";
import { withRetries } from "./lib/retry.js";
import { copyAck } from "./lib/stream/append-state.js";
import { createSessionTransport } from "./lib/stream/factory.js";
import {
	streamAppend,
	streamRead,
} from "./lib/stream/transport/fetch/shared.js";
import type {
	AppendSession,
	ReadArgs,
	ReadBatchSession,
	ReadSession,
	SessionTransport,
	TransportConfig,
} from "./lib/stream/types.js";
import {
	resolveStreamConfig,
	streamConfigHeaders,
} from "./lib/stream-config.js";
import {
	AppendTimer,
	notifyTiming,
	resolveTimingConfig,
	seqNumRanges,
	type TimingConfig,
} from "./lib/timing.js";
import {
	type Producer,
	ProducerImpl,
	type ProducerOptions,
} from "./producer.js";
import * as Types from "./types.js";
import { isCommandRecord, meteredBytes } from "./utils.js";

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

	private constructor(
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

	/** @internal */
	static _create(
		name: string,
		client: Client,
		transportConfig: TransportConfig,
		retryConfig?: RetryConfig,
	): S2Stream {
		return new S2Stream(name, client, transportConfig, retryConfig);
	}

	private get basinName(): string | undefined {
		return this.transportConfig.basin ?? this.transportConfig.basinName;
	}

	private opScope(operation: string, readOnly: boolean): OpScope {
		return {
			operation,
			basin: this.basinName,
			stream: this.name,
			readOnly,
		};
	}

	/**
	 * Get or create the transport instance
	 */
	private async getTransport(op?: OpScope): Promise<SessionTransport> {
		this.ensureOpen(op);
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

	private ensureOpen(op?: OpScope): void {
		try {
			this.transportConfig.lifecycle?.ensureOpen();
			if (this.closed) {
				throw new ClientClosedError("S2Stream is closed");
			}
		} catch (error) {
			if (error instanceof ClientClosedError) {
				throw attachErrorContext(error, op, 1);
			}
			throw error;
		}
	}

	private withDataPlaneHeaders(
		options?: S2RequestOptions,
	): RequestOptionsWithHeaders | undefined {
		const encryptionKey = this.transportConfig.encryptionKey;
		const configHeaders = streamConfigHeaders(
			this.transportConfig.streamConfig,
		);
		if (!encryptionKey && !configHeaders) {
			return options && { ...options };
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
	): RequestOptionsWithHeaders | undefined {
		const configHeaders = streamConfigHeaders(
			this.transportConfig.streamConfig,
		);
		if (!configHeaders) {
			return options && { ...options };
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
	 * Return a new stream handle authenticating with `accessToken` while sharing
	 * the parent client's connection pool and `close()` lifecycle.
	 *
	 * Preserves all other settings on this handle, including `encryptionKey` and
	 * `streamConfig`. Parent handles, sibling handles, and already-opened
	 * sessions keep their own access tokens.
	 *
	 * @throws {ValidationError} If `accessToken` is empty or invalid in an HTTP header.
	 * @throws {ClientClosedError} If the stream or client is closed.
	 */
	public withAccessToken(accessToken: string): S2Stream {
		const token = resolveAccessToken(accessToken);
		this.ensureOpen(this.opScope("withAccessToken", true));
		const nextTransportConfig: TransportConfig = {
			...this.transportConfig,
			accessToken: token,
		};
		const headers: Record<string, string> = {};
		if (nextTransportConfig.basinName) {
			headers["s2-basin"] = nextTransportConfig.basinName;
		}
		const client =
			cloneApiClientWithAuth(this.client, () => Redacted.value(token)) ??
			createApiClient(
				nextTransportConfig.baseUrl,
				() => Redacted.value(token),
				headers,
				nextTransportConfig,
			);
		return new S2Stream(
			this.name,
			client,
			nextTransportConfig,
			this.retryConfig,
		);
	}

	/**
	 * Return a new stream handle configured with an encryption key for record
	 * data-plane calls (`append()`, `read()`, and sessions opened from this handle).
	 *
	 * Preserves any `streamConfig` set on this handle. Sibling handles and
	 * already-opened sessions are unaffected. `checkTail()` never sends an
	 * encryption key header.
	 *
	 * Key length validation beyond non-emptiness is left to the server, since the
	 * required length depends on the stream's cipher.
	 *
	 * @throws {EncryptionKeyLengthError} If the key is empty.
	 * @throws {EncryptionKeyFormatError} If a string key is not valid standard padded base64.
	 * @throws {ClientClosedError} If the stream or client is closed.
	 */
	public withEncryptionKey(encryptionKey: EncryptionKeyInput): S2Stream {
		this.ensureOpen(this.opScope("withEncryptionKey", true));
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
	 * Return a new stream handle configured with a create-on-first-use
	 * {@link StreamConfig} sent on every `append()`, `read()`, `checkTail()`, and
	 * session opened from this handle.
	 *
	 * Applied only if a request auto-creates the stream. Unset fields inherit the
	 * basin's default stream configuration, and the configuration is ignored by the
	 * server if the stream already exists. Preserves any `encryptionKey` set on
	 * this handle. Sibling handles and already-opened sessions are unaffected.
	 *
	 * @throws {ValidationError} If `streamConfig` is invalid (for example, contains an
	 * unrecognized property, an unrecognized `retentionPolicy` variant, or an invalid
	 * whole-second duration).
	 * @throws {ClientClosedError} If the stream or client is closed.
	 */
	public withStreamConfig(streamConfig: Types.StreamConfig): S2Stream {
		this.ensureOpen(this.opScope("withStreamConfig", true));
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
	 * Return a new stream handle configured with opt-in monotonic timing
	 * callbacks (`onAppend`, `onRead`) while sharing the parent client's
	 * connection pool and `close()` lifecycle.
	 *
	 * Callbacks omitted (`undefined`) inherit from this handle; functions replace
	 * any inherited callback (never chained); `null` explicitly suppresses
	 * inheritance without reading timing clocks. Preserves `accessToken`,
	 * `encryptionKey`, and `streamConfig`. Sibling handles and already-opened
	 * sessions are unaffected.
	 *
	 * @throws {ValidationError} If `timing` or either callback is invalid.
	 * @throws {ClientClosedError} If the stream or client is closed.
	 */
	public withTiming(timing: TimingConfig): S2Stream {
		const op = this.opScope("withTiming", true);
		const resolvedTiming = withOpScope(op, () =>
			resolveTimingConfig(timing, this.transportConfig.timing, true),
		);
		this.ensureOpen(op);
		return new S2Stream(
			this.name,
			this.client,
			{
				...this.transportConfig,
				timing: resolvedTiming,
			},
			this.retryConfig,
		);
	}

	/**
	 * Return a new stream handle appending `suffix` to the default `User-Agent`
	 * header while sharing the parent client's connection pool and `close()`
	 * lifecycle.
	 *
	 * Pass `null` to suppress an inherited suffix and restore the default
	 * `User-Agent`. Preserves `accessToken`, `encryptionKey`, `streamConfig`,
	 * `timing`, and `onResponse`. Sibling handles and already-opened sessions
	 * are unaffected.
	 *
	 * @throws {ValidationError} If `suffix` is not a non-empty printable ASCII string or `null`.
	 * @throws {ClientClosedError} If the stream or client is closed.
	 */
	public withUserAgentSuffix(suffix: string | null): S2Stream {
		const op = this.opScope("withUserAgentSuffix", true);
		const resolved = withOpScope(op, () =>
			resolveUserAgentSuffix(suffix, true),
		);
		this.ensureOpen(op);
		const nextTransportConfig: TransportConfig = {
			...this.transportConfig,
			userAgentSuffix: resolved,
		};
		const headers: Record<string, string> = {};
		if (nextTransportConfig.basinName) {
			headers["s2-basin"] = nextTransportConfig.basinName;
		}
		const client =
			cloneApiClient(this.client, { userAgentSuffix: resolved }) ??
			createApiClient(
				nextTransportConfig.baseUrl,
				() => Redacted.value(nextTransportConfig.accessToken),
				headers,
				nextTransportConfig,
			);
		return new S2Stream(
			this.name,
			client,
			nextTransportConfig,
			this.retryConfig,
		);
	}

	/**
	 * Return a new stream handle configured with a synchronous HTTP response
	 * observer while sharing the parent client's connection pool and `close()`
	 * lifecycle.
	 *
	 * Replaces any inherited callback (never chained). Pass `null` to suppress
	 * inheritance. Preserves `accessToken`, `encryptionKey`, `streamConfig`,
	 * `timing`, and `userAgentSuffix`. Sibling handles and already-opened
	 * sessions are unaffected.
	 *
	 * @throws {ValidationError} If `onResponse` is not a function or `null`.
	 * @throws {ClientClosedError} If the stream or client is closed.
	 */
	public withOnResponse(onResponse: ResponseCallback | null): S2Stream {
		const op = this.opScope("withOnResponse", true);
		const resolved = withOpScope(op, () => resolveOnResponse(onResponse, true));
		this.ensureOpen(op);
		const nextTransportConfig: TransportConfig = {
			...this.transportConfig,
			onResponse: resolved,
		};
		const headers: Record<string, string> = {};
		if (nextTransportConfig.basinName) {
			headers["s2-basin"] = nextTransportConfig.basinName;
		}
		const client =
			cloneApiClient(this.client, { onResponse: resolved }) ??
			createApiClient(
				nextTransportConfig.baseUrl,
				() => Redacted.value(nextTransportConfig.accessToken),
				headers,
				nextTransportConfig,
			);
		return new S2Stream(
			this.name,
			client,
			nextTransportConfig,
			this.retryConfig,
		);
	}

	/**
	 * Check the tail position of the stream.
	 *
	 * Returns the next sequence number and timestamp to be assigned (`tail`).
	 *
	 * To supply a create-on-first-use {@link StreamConfig}, configure it on the
	 * stream handle via {@link S2Basin.stream} or {@link S2Stream.withStreamConfig}
	 * (applied only if `checkTail()` auto-creates the stream; ignored if the
	 * stream already exists). `checkTail()` never sends an encryption key header.
	 */
	public async checkTail(
		options?: S2RequestOptions,
	): Promise<Types.TailResponse> {
		const op = this.opScope("checkTail", true);
		this.ensureOpen(op);
		const callOptions = this.withStreamConfigHeaders(options);
		return await withRetries(
			this.retryConfig,
			async (signal, headers) => {
				const response = await withS2Data(() =>
					checkTail({
						client: this.client,
						path: {
							stream: this.name,
						},
						...callOptions,
						headers: { ...callOptions?.headers, ...headers },
						signal,
					}),
				);
				return fromAPITailResponse(response);
			},
			{ client: this.client, signal: options?.signal, op },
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
	 * - To supply a create-on-first-use {@link StreamConfig}, configure it on the
	 *   stream handle via {@link S2Basin.stream} or {@link S2Stream.withStreamConfig}
	 *   (applied only if the read auto-creates the stream; ignored if it already exists).
	 */
	public async read<Format extends "string" | "bytes" = "string">(
		input?: Types.ReadInput,
		options?: S2RequestOptions & { as?: Format },
	): Promise<Types.ReadBatch<Format>> {
		const op = this.opScope("read", true);
		this.ensureOpen(op);
		const { as, ...requestOptions } = options ?? {};
		const callOptions = this.withDataPlaneHeaders(requestOptions);
		const { retry_policy, ...readArgs } = withOpScope(op, () =>
			this.toReadArgs(input, as),
		);
		const waitMillis = (readArgs.wait ?? 0) * 1000;
		const onRead = this.transportConfig.timing?.onRead;
		const { batch, attempt, receivedAt } = await withRetries(
			retry_policy === "unbounded"
				? { ...this.retryConfig, maxAttempts: Infinity }
				: this.retryConfig,
			async (signal, headers) => {
				const genBatch = await streamRead(this.name, this.client, readArgs, {
					...callOptions,
					headers: { ...callOptions?.headers, ...headers },
					signal,
				});
				const batch = (
					as === "bytes"
						? fromAPIReadBatchBytes(genBatch)
						: fromAPIReadBatchString(genBatch)
				) as Types.ReadBatch<Format>;
				return {
					batch,
					attempt: Number(headers["s2-attempt"]),
					receivedAt: onRead && batch.records.length ? performance.now() : 0,
				};
			},
			{ client: this.client, signal: options?.signal, op },
			undefined,
			false,
			waitMillis,
		);
		const visible = readArgs.ignore_command_records
			? ({
					...batch,
					records: batch.records.filter((r) => !isCommandRecord(r)),
				} as Types.ReadBatch<Format>)
			: batch;
		// Only the winning attempt reports, after cancellation is detached (R11).
		if (onRead && visible.records.length > 0) {
			notifyTiming(onRead, {
				operation: "read",
				basin: op.basin,
				stream: this.name,
				seqNumRanges: seqNumRanges(visible.records.map((r) => r.seqNum)),
				numRecords: visible.records.length,
				meteredBytes: meteredBytes(visible),
				attempt,
				receivedAt,
			});
		}
		return visible;
	}
	/**
	 * Append a batch of records to the stream.
	 *
	 * - Supports conditional appends via `fencingToken` and `matchSeqNum` in the input.
	 * - Returns the acknowledged range and the stream tail after the append.
	 * - A batch may contain both string and bytes records.
	 * - To supply a create-on-first-use {@link StreamConfig}, configure it on the
	 *   stream handle via {@link S2Basin.stream} or {@link S2Stream.withStreamConfig}
	 *   (applied only if the append auto-creates the stream; ignored if it already exists).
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
		const op = this.opScope("append", false);
		this.ensureOpen(op);
		input = withOpScope(op, () => Types.snapshotAppendInput(input));
		const callOptions = this.withDataPlaneHeaders(options);
		const onAppend = this.transportConfig.timing?.onAppend;
		const timer = onAppend ? new AppendTimer() : undefined;
		const { ack, instants } = await withRetries(
			this.retryConfig,
			async (signal, headers) => {
				const ack = await streamAppend(this.name, this.client, input, {
					...callOptions,
					headers: { ...callOptions?.headers, ...headers },
					signal,
				});
				validateAppendAck(ack, input);
				return { ack, instants: timer?.acked() };
			},
			{
				client: this.client,
				signal: options?.signal,
				op,
				onSend: timer && (() => timer.onSend()),
			},
			(config, error) => {
				if ((config.appendRetryPolicy ?? "all") === "noSideEffects") {
					return error.hasNoSideEffects();
				}
				return true;
			},
			true,
		);
		// Only the winning attempt reports, after cancellation is detached (A10).
		if (onAppend && instants) {
			notifyTiming(onAppend, {
				operation: "append",
				basin: op.basin,
				stream: this.name,
				ack: copyAck(ack),
				meteredBytes: input.meteredBytes,
				numRecords: input.records.length,
				...instants,
			});
		}
		return ack;
	}
	private toReadArgs<Format extends "string" | "bytes">(
		input?: Types.ReadInput,
		as?: Format,
	): ReadArgs<Format> {
		const retryPolicy = input?.retryPolicy;
		if (
			retryPolicy !== undefined &&
			retryPolicy !== "budgeted" &&
			retryPolicy !== "unbounded"
		)
			throw new ValidationError(
				"Expected a budgeted or unbounded read retry policy",
			);
		return {
			...toAPIReadQuery(input),
			as,
			ignore_command_records: input?.ignoreCommandRecords,
			retry_policy: retryPolicy,
		} as ReadArgs<Format>;
	}

	/**
	 * Open a streaming read session yielding individual records.
	 *
	 * The first read starts the request. Connection failures surface during iteration.
	 * When `as: "bytes"` is provided, bodies and headers are decoded to `Uint8Array`.
	 * Any `streamConfig` configured on the stream handle via {@link S2Basin.stream}
	 * or {@link S2Stream.withStreamConfig} is sent whenever the session connects
	 * (applied only if the read auto-creates the stream; ignored if it already exists).
	 *
	 * Once `options.signal` aborts, at any point, the session ends with an
	 * {@link AbortedError} on either transport: a pending `readSession()` rejects
	 * with it, and reading the session throws it. An abort is never retried.
	 */
	public async readSession<Format extends "string" | "bytes" = "string">(
		input?: Types.ReadInput,
		options?: S2RequestOptions & { as?: Format },
	): Promise<ReadSession<Format>> {
		const op = this.opScope("readSession", true);
		this.ensureOpen(op);
		const { as, ...requestOptions } = options ?? {};
		const readArgs = withOpScope(op, () => this.toReadArgs(input, as));
		const transport = await this.getTransport(op);
		this.ensureOpen(op); // Re-check after async gap
		return await transport.makeReadSession(this.name, readArgs, requestOptions);
	}
	/**
	 * Open a streaming read session yielding whole non-empty {@link Types.ReadBatch}es.
	 *
	 * The first read starts the request. Connection failures surface during iteration.
	 * Each batch contains the records delivered by the server along with any
	 * reported `tail`; empty heartbeats update session state without being yielded.
	 * When `as: "bytes"` is provided, bodies and headers are decoded to `Uint8Array`.
	 * Any `streamConfig` configured on the stream handle via {@link S2Basin.stream}
	 * or {@link S2Stream.withStreamConfig} is sent whenever the session connects
	 * (applied only if the read auto-creates the stream; ignored if it already exists).
	 *
	 * Once `options.signal` aborts, at any point, the session ends with an
	 * {@link AbortedError} on either transport: a pending `readBatchSession()`
	 * rejects with it, and reading the session throws it. An abort is never retried.
	 */
	public async readBatchSession<Format extends "string" | "bytes" = "string">(
		input?: Types.ReadInput,
		options?: S2RequestOptions & { as?: Format },
	): Promise<ReadBatchSession<Format>> {
		const op = this.opScope("readBatchSession", true);
		this.ensureOpen(op);
		const { as, ...requestOptions } = options ?? {};
		const readArgs = withOpScope(op, () => this.toReadArgs(input, as));
		const transport = await this.getTransport(op);
		this.ensureOpen(op); // Re-check after async gap
		return await transport.makeReadBatchSession(
			this.name,
			readArgs,
			requestOptions,
		);
	}
	/**
	 * Create an append session that guarantees ordering of submissions.
	 *
	 * Use this to coordinate high-throughput, sequential appends with backpressure.
	 * Records can be either string or bytes format - the format is specified in each record.
	 * Any `streamConfig` configured on the stream handle via {@link S2Basin.stream}
	 * or {@link S2Stream.withStreamConfig} is sent whenever the session connects
	 * (applied only if the append auto-creates the stream; ignored if it already exists).
	 *
	 * An already aborted signal rejects `appendSession()` with {@link AbortedError}.
	 * Aborting later closes an idle session cleanly. With pending work, appends
	 * that may have reached the server reject with {@link AbortedError}.
	 * Unsent and later appends reject with {@link SessionClosedError}.
	 *
	 * @param sessionOptions Options that control append session behavior
	 * @param requestOptions Optional request options
	 */
	public async appendSession(
		sessionOptions?: Types.AppendSessionOptions,
		requestOptions?: S2RequestOptions,
	): Promise<AppendSession> {
		return this.openAppendSession(
			this.opScope("appendSession", false),
			sessionOptions,
			requestOptions,
		);
	}

	private async openAppendSession(
		op: OpScope,
		sessionOptions?: Types.AppendSessionOptions,
		requestOptions?: S2RequestOptions,
	): Promise<AppendSession> {
		this.ensureOpen(op);
		const signal = requestOptions?.signal;
		const snapshotOptions = sessionOptions
			? { maxUnackedBytes: sessionOptions.maxUnackedBytes }
			: undefined;
		const transport = await this.getTransport(op);
		this.ensureOpen(op); // Re-check after async gap
		return await transport.makeAppendSession(
			this.name,
			snapshotOptions,
			signal ? { signal } : undefined,
			op.operation,
		);
	}

	/** Open a producer that batches records and owns its append session. */
	public async producer(
		options?: ProducerOptions,
		requestOptions?: S2RequestOptions,
	): Promise<Producer> {
		const op = this.opScope("producer", false);
		this.ensureOpen(op);
		const batcher = withOpScope(op, () => new Batcher(options));
		const session = await this.openAppendSession(
			op,
			{ maxUnackedBytes: options?.maxUnackedBytes },
			requestOptions,
		);
		try {
			this.ensureOpen(op);
			return withOpScope(op, () => new ProducerImpl(batcher, session));
		} catch (error) {
			await session.close().catch(() => {});
			throw error;
		}
	}

	/**
	 * Close the stream handle and every session opened from it.
	 *
	 * Read sessions end with {@link AbortedError}, as when their `signal` aborts.
	 * Append sessions close as {@link AppendSession.close} does, waiting for
	 * inflight appends to settle; their errors surface on the sessions, not here.
	 * The transport is then released, and `close()` resolves whether or not other
	 * handles share its connection. Later calls on the handle throw
	 * {@link ClientClosedError}.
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
