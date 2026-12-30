import type { RetryConfig, S2RequestOptions } from "../../common.js";
import { S2Error } from "../../error.js";
import type * as API from "../../generated/types.gen.js";
import type * as Types from "../../types.js";
import type { ClientLifecycle } from "../lifecycle.js";
import type * as Redacted from "../redacted.js";
import type { ResponseCallback } from "../response.js";
import type * as Result from "../result.js";
import type { TimingConfig } from "../timing.js";
import type { AppendSessionState } from "./append-state.js";
import { waitForAck } from "./append-wait.js";
import type { CompressionType } from "./transport/s2s/framing.js";

export type ReadHeaders<Format extends "string" | "bytes" = "string"> =
	Format extends "string"
		? Array<[string, string]>
		: Array<[Uint8Array, Uint8Array]>;

/**
 * Internal read batch type used by transports.
 * Records use API-level field names (snake_case).
 */
export type ReadBatch<Format extends "string" | "bytes" = "string"> = {
	records: Array<ReadRecord<Format>>;
	tail?: API.StreamPosition | null;
};

/**
 * Internal read record type used by transports.
 * Uses API-level field names (snake_case).
 */
export type ReadRecord<Format extends "string" | "bytes" = "string"> = {
	seq_num: number;
	timestamp: number;
	body?: Format extends "string" ? string : Uint8Array;
	headers?: ReadHeaders<Format>;
};

export type ReadArgs<Format extends "string" | "bytes" = "string"> =
	API.ReadData["query"] & {
		as?: Format;
		ignore_command_records?: boolean;
		retry_policy?: Types.ReadInput["retryPolicy"];
	};

export type AppendHeaders<Format extends "string" | "bytes" = "string"> =
	Format extends "string"
		? Array<[string, string]>
		: Array<[Uint8Array, Uint8Array]>;

export type AppendRecordForFormat<
	Format extends "string" | "bytes" = "string",
> = Format extends "string"
	? Types.StringAppendRecord
	: Types.BytesAppendRecord;

// Use SDK AppendRecord type for internal operations
export type AppendRecord = Types.AppendRecord;

type ReadableStreamNativeAsyncIterator<T> =
	ReadableStream<T> extends {
		[Symbol.asyncIterator](...args: any[]): infer I;
	}
		? I
		: never;

type ReadableStreamNativeValuesIterator<T> =
	ReadableStream<T> extends {
		values(...args: any[]): infer I;
	}
		? I
		: never;

/**
 * Async iterator type for `ReadableStream` subclasses and interfaces.
 * Matches the ambient `ReadableStream[Symbol.asyncIterator]()` return type when
 * present (TypeScript 7 DOM, `dom.asynciterable`, `@types/node`), falling back
 * to `AsyncIterableIterator<T>` on older DOM libs.
 */
export type StreamAsyncIterator<T> =
	typeof Symbol.asyncIterator extends keyof ReadableStream<any>
		? ReadableStreamNativeAsyncIterator<T>
		: AsyncIterableIterator<T>;

/**
 * Return type for `ReadableStream.prototype.values` overrides.
 * Matches the ambient `ReadableStream.values()` return type when present,
 * falling back to `AsyncIterableIterator<T>` on older DOM libs.
 */
export type StreamValuesIterator<T> = "values" extends keyof ReadableStream<any>
	? ReadableStreamNativeValuesIterator<T>
	: AsyncIterableIterator<T>;

/**
 * Adds `AsyncIterable<T>` only when the ambient `ReadableStream` does not
 * already declare `[Symbol.asyncIterator]` (avoiding TS2320 conflicts with
 * TypeScript 7, `dom.asynciterable`, and `@types/node`).
 */
type ReadableStreamAsyncIterable<T> =
	typeof Symbol.asyncIterator extends keyof ReadableStream<any>
		? Record<never, never>
		: AsyncIterable<T>;

/**
 * Adds `values()` only when the ambient `ReadableStream` does not already
 * declare it.
 */
type ReadableStreamValues<T> = "values" extends keyof ReadableStream<any>
	? Record<never, never>
	: {
			values(options?: { preventCancel?: boolean }): AsyncIterableIterator<T>;
		};

/**
 * Stream of append acknowledgements used by {@link AppendSession}.
 */
export interface AcksStream
	extends ReadableStream<Types.AppendAck>,
		ReadableStreamAsyncIterable<Types.AppendAck> {}

/**
 * Low-level append session implemented by transports.
 *
 * - Returns errors in the {@link AppendResult}; a rejection is treated as one.
 * - Sends nothing once a sent append has failed: the retry layer resends on
 *   a new session.
 * - Does not implement retry or backpressure; those are added by {@link AppendSession}.
 */
export interface TransportAppendSession {
	/** Wait for ack validation before starting the next request. */
	readonly singleFlight?: boolean;
	/**
	 * When true, `onTimingSend` (rather than `onSend`) records the A10 send
	 * instant right before HTTP handoff, keeping `onSend` conservative for retry safety.
	 */
	readonly separateTimingSend?: boolean;
	/** The connection pool enforces its own timeout until the request opens. */
	readonly connecting?: boolean;
	/** Start timing the request when it opens, then the first ack on HTTP 200. */
	onTimeoutReset?: () => void;
	/** With no ack pending, reopen on the next batch unless the response failed the session. */
	onIdleEnd?: (failure?: S2Error) => void;
	/**
	 * Send `input`, calling `onSend` before any of it can reach the server. A
	 * batch that fails without calling `onSend` was never sent, so is safe to
	 * retry.
	 */
	submit(
		input: Types.AppendInput,
		onSend: () => void,
		attempt: number,
		onTimingSend?: () => void,
	): Promise<Result.AppendResult>;
	/** Close the session. `cancel` ends it without letting the server finish. */
	close(options?: { cancel?: boolean }): Promise<Result.CloseResult>;
	/**
	 * If the transport has already received a non-2xx HTTP status whose error
	 * body is still unfinished when the attempt times out, retire the connection,
	 * abort the stream, and return the plain server error.
	 */
	takeStalledHttpError?(): S2Error | undefined;
}

export class BatchSubmitTicket {
	constructor(
		private readonly promise: Promise<Types.AppendAck>,
		public readonly bytes: number,
		public readonly numRecords: number,
	) {}

	/**
	 * Wait for the batch to become durable. Canceling this wait leaves the
	 * ticket usable and the append running.
	 */
	ack(options?: S2RequestOptions): Promise<Types.AppendAck> {
		return waitForAck(this, this.promise, options?.signal);
	}
}

/**
 * Public AppendSession interface with retry, backpressure, and readable/writable streams.
 *
 * Typical lifecycle:
 * 1. Call {@link S2Stream.appendSession} to create a session (optionally tuning {@link AppendSessionOptions}).
 * 2. To stream acknowledgements, access {@link AppendSession.readable} before submitting.
 * 3. Submit batches with {@link AppendSession.submit} or pipe `AppendInput` objects into {@link AppendSession.writable}.
 * 4. Call {@link AppendSession.close} to flush and surface any fatal errors.
 *
 * @example
 * ```ts
 * const session = await stream.appendSession();
 * const ackTicket = await session.submit(
 *   AppendInput.create([AppendRecord.string({ body: "event" })]),
 * );
 * await ackTicket.ack();
 * await session.close();
 * ```
 */
export interface AppendSession extends AsyncDisposable {
	/**
	 * Yields acknowledgements from first access. Canceling the reader closes
	 * the session and waits for accepted batches to settle.
	 */
	readonly readable: ReadableStream<Types.AppendAck>;
	/**
	 * Writable stream of append requests.
	 */
	readonly writable: WritableStream<Types.AppendInput>;
	/**
	 * Submit an append request.
	 * Returns a promise that resolves to a submit ticket once the batch is enqueued (has capacity).
	 * Call ticket.ack() to get a promise for the AppendAck once the batch is durable.
	 * Canceling before acceptance withdraws the batch. Once accepted, the signal has no effect.
	 * Rejects with {@link SessionClosedError} once the session has closed or failed.
	 * If the session fails, the ticket's ack() rejects with its error if the
	 * batch may have reached the server, and otherwise with {@link SessionClosedError}.
	 */
	submit(
		input: Types.AppendInput,
		options?: S2RequestOptions,
	): Promise<BatchSubmitTicket>;
	/**
	 * Wait for all accepted batches to be acknowledged. Await writer.write()
	 * first to include queued writes. The signal cancels only this wait.
	 */
	flush(options?: S2RequestOptions): Promise<void>;
	/**
	 * Close the append session, waiting for all inflight appends to settle.
	 */
	close(): Promise<void>;
	/**
	 * Returns the same stream as {@link AppendSession.readable}.
	 */
	acks(): AcksStream;
	/** Current status, counts, and last acknowledged batch. */
	state(): AppendSessionState;
}

/** Result from a transport read session. */
export type TransportReadEvent<Format extends "string" | "bytes" = "string"> =
	{ ok: true; batch: ReadBatch<Format> } | { ok: false; error: S2Error };

/**
 * Transport-level read session interface.
 * Transport implementations yield batches and never throw errors from the stream.
 * ReadSession wraps these and converts them to the public ReadSession interface.
 */
export interface TransportReadSession<
	Format extends "string" | "bytes" = "string",
> extends ReadableStream<TransportReadEvent<Format>>,
		ReadableStreamAsyncIterable<TransportReadEvent<Format>>,
		AsyncDisposable {
	lastObservedTail(): API.StreamPosition | undefined;
}

/**
 * Public-facing read session interface.
 *
 * Yields records directly (as an async iterable or `ReadableStream`) and translates transport errors into thrown exceptions.
 * Track progress using {@link ReadSession.nextReadPosition} / {@link ReadSession.lastObservedTail}.
 *
 * @example
 * ```ts
 * const session = await stream.readSession({
 *   start: { from: { tailOffset: 50 } },
 *   stop: { waitSecs: 15 },
 * });
 *
 * for await (const record of session) {
 *   console.log(record.seqNum, record.body);
 * }
 * ```
 */
export interface ReadSession<Format extends "string" | "bytes" = "string">
	extends ReadableStream<Types.ReadRecord<Format>>,
		ReadableStreamAsyncIterable<Types.ReadRecord<Format>>,
		ReadableStreamValues<Types.ReadRecord<Format>>,
		AsyncDisposable {
	/** Whether the session can still deliver records. */
	isOpen(): boolean;
	/** Next sequence number, including an explicit unclamped start. */
	nextSeqNum(): number | undefined;
	/** Read through the reported tail without closing the session. */
	untilCaughtUp(): AsyncIterable<Types.ReadRecord<Format>>;
	/**
	 * Get the next read position, when the timestamp is known.
	 *
	 * This is the position of the next record the session expects: one past the
	 * last record delivered, or the reported tail once an empty batch shows the
	 * session is caught up. A reconnect resumes from here.
	 */
	nextReadPosition(): Types.StreamPosition | undefined;
	/**
	 * Returns the latest tail reported for this session. This does not mean the
	 * session has read through that tail.
	 */
	lastObservedTail(): Types.StreamPosition | undefined;
	/**
	 * Reports whether the session has read through its latest reported tail.
	 * Returns false while records remain before the reported tail or after a batch
	 * without a tail. Reconnecting preserves the last observed state.
	 * Ignored command records count toward progress.
	 * Use {@link S2Stream.checkTail} for the current stream tail.
	 */
	isCaughtUp(): boolean;
	/**
	 * Returns a promise for the next caught-up state.
	 * Resolves immediately if the session is already caught up.
	 * Remains pending across reconnects.
	 * Call again after the session falls behind.
	 * Continue reading records while the promise is pending.
	 *
	 * Resolves with the tail captured for that state.
	 * Rejects with the read error or {@link SessionClosedError} if the session ends first.
	 */
	caughtUp(): Promise<Types.StreamPosition>;
	/**
	 * Number of times the session has opened a new underlying stream after the
	 * initial connection (for example after a dropped connection or server drain).
	 */
	reconnects?(): number;
}

/**
 * Public-facing batch read session interface.
 *
 * Yields whole non-empty {@link Types.ReadBatch}es as the server delivers them
 * (as an async iterable or `ReadableStream`), skips empty heartbeats while
 * updating session state, and translates transport errors into thrown exceptions.
 *
 * Server batch boundaries are a transport framing detail and do not necessarily
 * match how records were appended. Track progress using
 * {@link ReadBatchSession.nextReadPosition} and
 * {@link ReadBatchSession.lastObservedTail}.
 *
 * @example
 * ```ts
 * const session = await stream.readBatchSession({
 *   start: { from: { tailOffset: 50 } },
 *   stop: { waitSecs: 15 },
 * });
 *
 * for await (const batch of session) {
 *   console.log(batch.records.length, batch.tail);
 * }
 * ```
 */
export interface ReadBatchSession<Format extends "string" | "bytes" = "string">
	extends ReadableStream<Types.ReadBatch<Format>>,
		ReadableStreamAsyncIterable<Types.ReadBatch<Format>>,
		ReadableStreamValues<Types.ReadBatch<Format>>,
		AsyncDisposable {
	/** Whether the session can still deliver records. */
	isOpen(): boolean;
	/** Next sequence number, including an explicit unclamped start. */
	nextSeqNum(): number | undefined;
	/** Read through the reported tail without closing the session. */
	untilCaughtUp(): AsyncIterable<Types.ReadBatch<Format>>;
	/**
	 * Get the next read position, when the timestamp is known.
	 *
	 * This is the position of the next record the session expects: one past the
	 * last record of the last delivered batch, or the reported tail once an empty
	 * heartbeat shows the session is caught up. A reconnect resumes from here.
	 */
	nextReadPosition(): Types.StreamPosition | undefined;
	/**
	 * Returns the latest tail reported for this session. This does not mean the
	 * session has read through that tail.
	 */
	lastObservedTail(): Types.StreamPosition | undefined;
	/**
	 * Reports whether the session has read through its latest reported tail.
	 * Returns false while records remain before the reported tail or after a batch
	 * without a tail. Reconnecting preserves the last observed state.
	 * Ignored command records count toward progress.
	 * Use {@link S2Stream.checkTail} for the current stream tail.
	 */
	isCaughtUp(): boolean;
	/**
	 * Returns a promise for the next caught-up state.
	 * Resolves immediately if the session is already caught up.
	 * Remains pending across reconnects.
	 * Call again after the session falls behind.
	 * Continue reading batches while the promise is pending.
	 *
	 * Resolves with the tail captured for that state.
	 * Rejects with the read error or {@link SessionClosedError} if the session ends first.
	 */
	caughtUp(): Promise<Types.StreamPosition>;
	/**
	 * Number of times the session has opened a new underlying stream after the
	 * initial connection (for example after a dropped connection or server drain).
	 */
	reconnects?(): number;
}

export type AppendSessionOptions = Types.AppendSessionOptions;

export interface SessionTransport {
	makeAppendSession(
		stream: string,
		args?: AppendSessionOptions,
		options?: S2RequestOptions,
		operation?: string,
	): Promise<AppendSession>;
	makeReadSession<Format extends "string" | "bytes" = "string">(
		stream: string,
		args?: ReadArgs<Format>,
		options?: S2RequestOptions,
	): Promise<ReadSession<Format>>;
	makeReadBatchSession<Format extends "string" | "bytes" = "string">(
		stream: string,
		args?: ReadArgs<Format>,
		options?: S2RequestOptions,
	): Promise<ReadBatchSession<Format>>;
	close(): Promise<void>;
}

export type SessionTransports = "fetch" | "s2s";

/**
 * HTTP/2 flow-control settings for the s2s transport.
 *
 * Only applies where sessions run over `s2s` (HTTP/2); the fetch transport
 * ignores these. Each client owns a separate pool per endpoint. On Bun before
 * 1.5, each session has its own connection, and unary calls ignore these.
 */
export interface Http2Settings {
	/**
	 * Flow-control receive window for each HTTP/2 stream, in bytes.
	 *
	 * Bounds how much data the server can have in flight on a single read
	 * session before the client acknowledges it. Raise this to keep
	 * high-throughput reads saturated over high-latency links; S2 read
	 * batches can be up to 1 MiB each.
	 *
	 * Must be an integer between 65,535 and 2^31 - 1.
	 * @default 10_485_760 (10 MiB)
	 */
	initialStreamWindowSize?: number;
	/**
	 * Receive window for each HTTP/2 connection, in bytes.
	 * Defaults to 50 stream windows, capped at 2^31 - 1. Smaller windows
	 * reduce the number of sessions that share a connection.
	 *
	 * Must be an integer between 65,535 and 2^31 - 1.
	 */
	connectionWindowSize?: number;
}

export interface TransportConfig {
	lifecycle?: ClientLifecycle;
	baseUrl: string;
	accessToken: Redacted.Redacted;
	/**
	 * Optional standard padded base64 client-supplied encryption key for record
	 * data-plane calls (`append()`, `read()`, and sessions). Never sent on `checkTail()`.
	 */
	encryptionKey?: Redacted.Redacted<string>;
	/**
	 * Optional create-on-first-use stream configuration sent on `append()`, `read()`,
	 * `checkTail()`, and sessions. Ignored by the server if the stream already exists.
	 */
	streamConfig?: Types.StreamConfig;
	forceTransport?: SessionTransports;
	/**
	 * Basin name to include in s2-basin header when using account endpoint
	 */
	basinName?: string;
	/**
	 * Basin name for diagnostic context in error messages (set even when the
	 * basin is encoded in the hostname instead of the `s2-basin` header).
	 */
	basin?: string;
	/**
	 * Timeout in milliseconds for requests.
	 */
	requestTimeoutMillis?: number;
	/**
	 * Maximum time in milliseconds to wait for connection establishment.
	 */
	connectionTimeoutMillis?: number;
	/**
	 * Retry configuration inherited from the top-level client
	 */
	retry?: RetryConfig;
	/**
	 * Compression algorithm applied to s2s frame bodies and advertised via
	 * `Accept-Encoding`. Defaults to `"none"`.
	 */
	compression?: CompressionType;
	/**
	 * HTTP/2 flow-control settings for the s2s transport.
	 */
	http2?: Http2Settings;
	/**
	 * Opt-in monotonic timing callbacks inherited from the client or handle.
	 */
	timing?: TimingConfig;
	/**
	 * Optional User-Agent suffix appended to the default SDK User-Agent header.
	 */
	userAgentSuffix?: string;
	/**
	 * Opt-in synchronous HTTP response observer inherited from the client or handle.
	 */
	onResponse?: ResponseCallback;
	/**
	 * Optional maximum buffered unary response size in bytes (at most 8 MiB).
	 */
	maxResponseBytes?: number;
}
