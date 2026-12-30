import createDebug from "debug";

/** Type for ReadableStream with optional async iterator support. */
type ReadableStreamWithAsyncIterator<T> = ReadableStream<T> & {
	[Symbol.asyncIterator]?: () => AsyncIterableIterator<T>;
};

import type { S2RequestOptions } from "../../../../common.js";
import {
	appendSessionClosedError,
	ConnectionLostError,
	clientCallError,
	decodeServerErrorText,
	ProtocolError,
	parseRequestId,
	S2Error,
	s2Error,
	TimeoutError,
	takeStalledHttpError,
	ValidationError,
} from "../../../../error.js";
import type { Client } from "../../../../generated/client/index.js";
import { read } from "../../../../generated/index.js";
import type * as API from "../../../../generated/types.gen.js";
import { MAX_APPEND_BYTES, MAX_APPEND_RECORDS } from "../../../../limits.js";
import type * as Types from "../../../../types.js";
import { computeAppendRecordFormat } from "../../../../utils.js";
import { decodeFromBase64 } from "../../../base64.js";
import { type ApiClient, createApiClient } from "../../../client.js";
import { S2_ENCRYPTION_KEY_HEADER } from "../../../encryption.js";
import { EventStream } from "../../../event-stream.js";
import { FifoQueue } from "../../../queue.js";
import * as Redacted from "../../../redacted.js";
import type { AppendResult, CloseResult } from "../../../result.js";
import { err, errClose, ok, okClose } from "../../../result.js";
import {
	RetryAppendSession as AppendSessionImpl,
	createAttemptTimeout,
	DEFAULT_RETRY_CONFIG,
	RetryReadBatchSession as ReadBatchSessionImpl,
	RetryReadSession as ReadSessionImpl,
} from "../../../retry.js";
import {
	resolveStreamConfig,
	streamConfigHeaders,
} from "../../../stream-config.js";
import { OpenSessions } from "../../open-sessions.js";
import type {
	AppendRecord,
	AppendSession,
	AppendSessionOptions,
	ReadArgs,
	ReadBatch,
	ReadBatchSession,
	ReadSession,
	SessionTransport,
	StreamAsyncIterator,
	TransportAppendSession,
	TransportConfig,
	TransportReadEvent,
	TransportReadSession,
} from "../../types.js";
import { streamAppend } from "./shared.js";

const debug = createDebug("s2:fetch");

/**
 * Parse an SSE `error` event payload.
 *
 * A valid SSE `error` event carries a JSON object with an integer `status` in
 * `300`–`599` (producing a {@link ServerError}); any other payload or status
 * fails with {@link ProtocolError}.
 */
function parseSseErrorEvent(
	data: string | undefined,
	requestId?: string,
): S2Error {
	if (!data) {
		return new ProtocolError("SSE error event missing payload");
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(data);
	} catch {
		return new ProtocolError("Invalid JSON in SSE error event");
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		return new ProtocolError("SSE error event payload must be a JSON object");
	}
	const status = (parsed as { status?: unknown }).status;
	if (
		typeof status !== "number" ||
		!Number.isInteger(status) ||
		status < 300 ||
		status >= 600
	) {
		return new ProtocolError("Invalid status code in SSE error event");
	}
	const headers =
		requestId !== undefined
			? {
					get: (name: string) =>
						name.toLowerCase() === "x-request-id" ? requestId : null,
				}
			: undefined;
	return decodeServerErrorText(status, data, headers);
}

export class FetchReadSession<Format extends "string" | "bytes" = "string">
	extends ReadableStream<TransportReadEvent<Format>>
	implements TransportReadSession<Format>
{
	static async create<Format extends "string" | "bytes" = "string">(
		client: Client,
		name: string,
		args?: ReadArgs<Format>,
		options?: S2RequestOptions,
		attempt = 1,
		abortRequest?: () => void,
	) {
		debug("FetchReadSession.create stream=%s", name);
		const { as, ignore_command_records, retry_policy, ...queryParams } =
			args ?? {};

		const response = await read({
			client,
			path: {
				stream: name,
			},
			headers: {
				accept: "text/event-stream",
				"s2-attempt": String(attempt),
				...(as === "bytes" ? { "s2-format": "base64" } : {}),
			},
			query: queryParams,
			parseAs: "stream",
			...options,
		});
		if (response.error !== undefined || !response.response?.ok) {
			throw clientCallError(response.response, response.error);
		}
		if (response.response.status !== 200) {
			abortRequest?.();
			void response.response.body?.cancel().catch(() => {});
			throw new ProtocolError(
				`Expected 200 OK for SSE read session, got ${response.response.status}`,
			);
		}
		if (!response.response.body) {
			throw new ProtocolError("No body in SSE response");
		}
		const format = (args?.as ?? "string") as Format;
		return new FetchReadSession(
			response.response.body,
			format,
			abortRequest,
			parseRequestId(response.response.headers),
		);
	}

	/** @internal */
	static _createForTesting<Format extends "string" | "bytes" = "string">(
		stream: ReadableStream<Uint8Array>,
		format: Format,
		requestId?: string,
	): FetchReadSession<Format> {
		return new FetchReadSession(stream, format, undefined, requestId);
	}

	private _lastObservedTail: API.StreamPosition | undefined = undefined;

	private constructor(
		stream: ReadableStream<Uint8Array>,
		format: Format,
		abortRequest?: () => void,
		requestId?: string,
	) {
		let parserError: S2Error | null = null;
		let receivedDone = false;

		const eventStream = new EventStream<TransportReadEvent<Format>>(
			stream,
			(msg) => {
				if (
					(!msg.event || msg.event === "message" || msg.event === "done") &&
					msg.data === "[DONE]"
				) {
					debug("received [DONE]");
					receivedDone = true;
					return { done: true };
				}

				if (msg.event === "batch") {
					if (!msg.data) throw new ProtocolError("Missing read batch");
					const rawBatch: API.ReadBatch = JSON.parse(msg.data);
					const records = rawBatch.records.map((record) => {
						const { body, headers } = record;
						if (body !== undefined && typeof body !== "string")
							throw new ProtocolError("Invalid read record body");
						if (
							headers !== undefined &&
							(!Array.isArray(headers) ||
								headers.some(
									(pair) =>
										!Array.isArray(pair) ||
										pair.length !== 2 ||
										typeof pair[0] !== "string" ||
										typeof pair[1] !== "string",
								))
						)
							throw new ProtocolError("Invalid read record headers");
						if (format === "string") return record;
						return {
							...record,
							body: body === undefined ? undefined : decodeFromBase64(body),
							headers: headers?.map(([name, value]) => [
								decodeFromBase64(name),
								decodeFromBase64(value),
							]),
						};
					});
					const batch = { records, tail: rawBatch.tail } as ReadBatch<Format>;
					if (batch.tail) {
						this._lastObservedTail = batch.tail;
					}
					return { done: false, value: { ok: true, batch } };
				}
				if (msg.event === "error") {
					debug("parse event error");
					parserError = parseSseErrorEvent(msg.data, requestId);
					return { done: true };
				}
				if (msg.event === "ping") {
					const ping = JSON.parse(msg.data ?? "");
					if (!ping?.tail) throw new ProtocolError("Missing heartbeat tail");
					this._lastObservedTail = ping.tail;
					return {
						done: false,
						value: { ok: true, batch: { records: [], tail: ping.tail } },
					};
				}
				return { done: false };
			},
		);

		const reader = eventStream.getReader();
		let ended = false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const end = () => {
			ended = true;
			clearTimeout(timer);
			// Canceling the body alone can leave the fetch connection open.
			abortRequest?.();
		};
		super(
			{
				async pull(controller) {
					const fail = (error: S2Error) => {
						if (ended) return;
						end();
						controller.enqueue({ ok: false, error });
						controller.close();
						void reader.cancel(error).catch(() => {});
					};
					timer = setTimeout(
						() =>
							fail(new TimeoutError("No read message received for 20 seconds")),
						20_000,
					);
					try {
						const result = await reader.read();
						if (ended) return;
						if (!result.done) controller.enqueue(result.value);
						else if (parserError) fail(parserError);
						else if (!receivedDone)
							fail(
								new ConnectionLostError(
									"SSE stream closed before [DONE] event",
								),
							);
						else {
							end();
							controller.close();
						}
					} catch (error) {
						fail(s2Error(error));
					} finally {
						clearTimeout(timer);
					}
				},
				cancel(reason) {
					end();
					return reader.cancel(reason).catch(() => {});
				},
			},
			{ highWaterMark: 0 },
		);
	}

	public lastObservedTail(): API.StreamPosition | undefined {
		return this._lastObservedTail;
	}

	// Implement AsyncIterable (for await...of support)
	[Symbol.asyncIterator](): StreamAsyncIterator<TransportReadEvent<Format>> {
		let iterator:
			| (AsyncIterableIterator<TransportReadEvent<Format>> &
					Partial<AsyncDisposable>)
			| undefined;
		const proto = ReadableStream.prototype as ReadableStreamWithAsyncIterator<
			TransportReadEvent<Format>
		>;
		const fn = proto[Symbol.asyncIterator];
		if (typeof fn === "function") {
			try {
				iterator = fn.call(this);
			} catch {
				// Native method may throw "Illegal invocation" when called on subclass
				// Fall through to manual implementation
			}
		}
		if (!iterator) {
			const reader = this.getReader();
			iterator = {
				next: async () => {
					const r = await reader.read();
					if (r.done) return { done: true, value: undefined };
					return { done: false, value: r.value };
				},
				return: async (value?: any) => {
					try {
						await reader.cancel();
					} catch (err: any) {
						if (err?.code !== "ERR_INVALID_STATE") throw err;
					}
					reader.releaseLock();
					return { done: true, value };
				},
				throw: async (e?: any) => {
					try {
						await reader.cancel(e);
					} catch (err: any) {
						if (err?.code !== "ERR_INVALID_STATE") throw err;
					}
					reader.releaseLock();
					throw e;
				},
				[Symbol.asyncIterator]() {
					return this;
				},
			};
		}
		if (
			typeof Symbol.asyncDispose === "symbol" &&
			typeof iterator[Symbol.asyncDispose] !== "function"
		) {
			const target = iterator;
			target[Symbol.asyncDispose] = async () => {
				await target.return?.();
			};
		}
		return iterator as unknown as StreamAsyncIterator<
			TransportReadEvent<Format>
		>;
	}

	// Implement AsyncDisposable
	async [Symbol.asyncDispose](): Promise<void> {
		await this.cancel();
	}
}

// Removed AcksStream - transport sessions no longer expose streams

/**
 * Fetch-based transport session for appending records via HTTP/1.1.
 * Queues append requests and ensures only one is in-flight at a time (single-flight).
 * No backpressure, no retry logic, no streams - just submit/close with value-encoded errors.
 */
export class FetchAppendSession implements TransportAppendSession {
	readonly singleFlight = true;
	get separateTimingSend(): boolean {
		return !this.client.onSend;
	}
	// Unsent appends, sent one at a time.
	private readonly pending = new FifoQueue<{
		input: Types.AppendInput;
		resolve: (result: AppendResult) => void;
		onSend: () => void;
		attempt: number;
		onTimingSend?: () => void;
	}>();
	private readonly stream: string;
	private readonly operation: string;
	private readonly basin?: string;
	// Why the session sends nothing more: it closed, or an append failed.
	private endedWith?: S2Error;
	private processingPromise: Promise<void> | null = null;
	private readonly client: ApiClient;
	connecting = false;
	onTimeoutReset?: () => void;
	// Cancels in-flight appends on close().
	private readonly abortController = new AbortController();
	private currentRequestAbort?: AbortController;

	static async create(
		stream: string,
		transportConfig: TransportConfig,
		operation = "appendSession",
	): Promise<FetchAppendSession> {
		return new FetchAppendSession(stream, transportConfig, operation);
	}

	private constructor(
		stream: string,
		transportConfig: TransportConfig,
		operation: string,
	) {
		this.stream = stream;
		this.operation = operation;
		this.basin = transportConfig.basin ?? transportConfig.basinName;
		debug("[%s] FetchAppendSession created", stream);
		const headers: Record<string, string> = {};
		if (transportConfig.basinName) {
			headers["s2-basin"] = transportConfig.basinName;
		}
		if (transportConfig.encryptionKey) {
			headers[S2_ENCRYPTION_KEY_HEADER] = Redacted.value(
				transportConfig.encryptionKey,
			);
		}
		Object.assign(headers, streamConfigHeaders(transportConfig.streamConfig));
		this.client = createApiClient(
			transportConfig.baseUrl,
			() => Redacted.value(transportConfig.accessToken),
			headers,
			transportConfig,
		);
	}

	/**
	 * Close the append session.
	 * Cancels any in-flight append and fails queued ones, rather than waiting
	 * for them: the retry layer closes a session either once every append is
	 * acknowledged, or to abandon a stalled attempt.
	 * Never throws - returns CloseResult.
	 */
	async close(): Promise<CloseResult> {
		debug("[%s] FetchAppendSession close requested", this.stream);
		try {
			this.endedWith ??= appendSessionClosedError();
			// Fails the append in flight; the loop then fails the queued ones.
			this.abortController.abort();
			this.currentRequestAbort?.abort();
			await this.processingPromise;
			debug("[%s] FetchAppendSession close complete", this.stream);
			return okClose();
		} catch (error) {
			const s2Err = s2Error(error);
			debug("[%s] FetchAppendSession close error: %s", this.stream, s2Err.name);
			return errClose(s2Err);
		}
	}

	takeStalledHttpError(): S2Error | undefined {
		if (!this.currentRequestAbort) return undefined;
		const probe = new TimeoutError("Request timed out");
		this.currentRequestAbort.abort(probe);
		return takeStalledHttpError(probe);
	}

	/**
	 * Submit an append request to the session.
	 * The request will be queued and sent when no other request is in-flight.
	 * Never throws - returns AppendResult discriminated union.
	 */
	submit(
		input: Types.AppendInput,
		onSend: () => void,
		attempt: number,
		onTimingSend?: () => void,
	): Promise<AppendResult> {
		debug(
			"[%s] FetchAppendSession.submit: records=%d, match_seq_num=%s, queueLen=%d",
			this.stream,
			input.records.length,
			input.matchSeqNum ?? "none",
			this.pending.length,
		);

		if (this.endedWith) {
			debug(
				"[%s] FetchAppendSession.submit: session ended, rejecting",
				this.stream,
			);
			return Promise.resolve(err(this.endedWith));
		}

		// Validate batch size limits
		// Note: This should already be validated by AppendInput.create(), but we check defensively
		if (input.records.length > MAX_APPEND_RECORDS) {
			debug(
				"[%s] FetchAppendSession.submit: batch too large (%d records)",
				this.stream,
				input.records.length,
			);
			return Promise.resolve(
				err(
					new ValidationError(
						`Batch of ${input.records.length} exceeds maximum batch size of ${MAX_APPEND_RECORDS} records`,
					),
				),
			);
		}

		// Validate metered size (use cached value from AppendInput)
		const batchMeteredSize = input.meteredBytes;

		if (batchMeteredSize > MAX_APPEND_BYTES) {
			debug(
				"[%s] FetchAppendSession.submit: batch too large (%d bytes)",
				this.stream,
				batchMeteredSize,
			);
			return Promise.resolve(
				err(
					new ValidationError(
						`Batch size ${batchMeteredSize} bytes exceeds maximum of 1 MiB (${MAX_APPEND_BYTES} bytes)`,
					),
				),
			);
		}

		return new Promise((resolve) => {
			this.connecting = !!this.client.onSend;
			this.pending.push({ input, resolve, onSend, attempt, onTimingSend });
			debug(
				"[%s] FetchAppendSession.submit: queued, queueLen=%d",
				this.stream,
				this.pending.length,
			);

			// Start processing if not already running
			if (!this.processingPromise) {
				// Attach a catch to avoid unhandled rejection warnings on hard failures
				this.processingPromise = this.processLoop().catch(() => {});
			}
		});
	}

	/**
	 * Main processing loop that sends queued requests one at a time.
	 * Single-flight: only one request in progress at a time.
	 */
	private async processLoop(): Promise<void> {
		debug("[%s] FetchAppendSession.processLoop: starting", this.stream);
		while (this.pending.length > 0) {
			if (this.endedWith) {
				this.failPending(this.endedWith);
				break;
			}
			const { input, resolve, onSend, attempt, onTimingSend } =
				this.pending.shift()!;

			debug(
				"[%s] FetchAppendSession.processLoop: sending %d records, match_seq_num=%s",
				this.stream,
				input.records.length,
				input.matchSeqNum ?? "none",
			);

			const requestAbort = new AbortController();
			if (this.client.responseContext) {
				this.client.responseContext.set(requestAbort.signal, {
					operation: this.operation,
					basin: this.basin,
					stream: this.stream,
					attempt,
				});
			}
			if (this.client.onSend) {
				this.client.onSend.set(requestAbort.signal, () => {
					this.connecting = false;
					onSend();
					this.onTimeoutReset?.();
				});
			} else {
				// Mark sent unconditionally for retry safety; record A10 timing right before fetch().
				onSend();
				if (onTimingSend && this.client.onTimingSend) {
					this.client.onTimingSend.set(requestAbort.signal, () => {
						if (!requestAbort.signal.aborted) onTimingSend();
					});
				}
			}
			const onSessionAbort = () =>
				requestAbort.abort(this.abortController.signal.reason);
			if (this.abortController.signal.aborted) {
				onSessionAbort();
			} else {
				this.abortController.signal.addEventListener("abort", onSessionAbort, {
					once: true,
				});
			}
			this.currentRequestAbort = requestAbort;

			try {
				const preferProtobuf = input.records.some(
					(record) => computeAppendRecordFormat(record) === "bytes",
				);
				const appendOptions = {
					headers: { "s2-attempt": String(attempt) },
					signal: requestAbort.signal,
					preferProtobuf,
				};

				const ack = await streamAppend(
					this.stream,
					this.client,
					input,
					appendOptions,
				);

				debug(
					"[%s] FetchAppendSession.processLoop: success, seq_num=%d-%d",
					this.stream,
					ack.start.seqNum,
					ack.end.seqNum,
				);

				// Resolve with success result
				resolve(ok(ack));
			} catch (error) {
				// Convert error to S2Error and resolve with error result
				const s2Err = s2Error(error);

				debug(
					"[%s] FetchAppendSession.processLoop: error: %s",
					this.stream,
					s2Err.name,
				);

				// The loop then fails the queued requests with the same error.
				resolve(err(s2Err));
				this.endedWith ??= s2Err;
			} finally {
				this.abortController.signal.removeEventListener(
					"abort",
					onSessionAbort,
				);
				if (this.currentRequestAbort === requestAbort) {
					this.currentRequestAbort = undefined;
				}
			}
		}

		debug("[%s] FetchAppendSession.processLoop: done", this.stream);
		this.processingPromise = null;
	}

	private failPending(error: S2Error): void {
		debug(
			"[%s] FetchAppendSession.processLoop: failing %d queued requests",
			this.stream,
			this.pending.length,
		);
		for (const queued of this.pending) {
			queued.resolve(err(error));
		}
		this.pending.clear();
	}
}

/**
 * Fetch-based transport using HTTP/1.1 + JSON
 * Works in all JavaScript environments (browser, Node.js, Bun, etc.)
 */
export class FetchTransport implements SessionTransport {
	private readonly client: ApiClient;
	private readonly transportConfig: TransportConfig;
	private readonly sessions: OpenSessions;
	constructor(config: TransportConfig) {
		this.sessions = new OpenSessions(config.lifecycle);
		const { streamConfig: rawStreamConfig, ...restConfig } = config;
		const streamConfig = resolveStreamConfig(rawStreamConfig);
		const headers: Record<string, string> = {};
		if (config.basinName) {
			headers["s2-basin"] = config.basinName;
		}
		if (config.encryptionKey) {
			headers[S2_ENCRYPTION_KEY_HEADER] = Redacted.value(config.encryptionKey);
		}
		Object.assign(headers, streamConfigHeaders(streamConfig));
		this.client = createApiClient(
			config.baseUrl,
			() => Redacted.value(config.accessToken),
			headers,
			config,
		);
		this.transportConfig =
			streamConfig !== undefined ? { ...restConfig, streamConfig } : restConfig;
	}

	async makeAppendSession(
		stream: string,
		sessionOptions?: AppendSessionOptions,
		requestOptions?: S2RequestOptions,
		operation = "appendSession",
	): Promise<AppendSession> {
		const snapshotOptions = sessionOptions ? { ...sessionOptions } : undefined;
		return AppendSessionImpl.create(
			() => {
				return FetchAppendSession.create(
					stream,
					this.transportConfig,
					operation,
				);
			},
			snapshotOptions,
			this.transportConfig.retry,
			stream, // Pass stream name for debug context
			{
				signal: requestOptions?.signal,
				sessions: this.sessions,
				singleFlight: true,
				onAppend: this.transportConfig.timing?.onAppend,
				op: {
					operation,
					basin: this.transportConfig.basin ?? this.transportConfig.basinName,
					stream,
					readOnly: false,
				},
			},
		);
	}

	private readSessionGenerator<Format extends "string" | "bytes">(
		stream: string,
		operation: "readSession" | "readBatchSession",
		options?: S2RequestOptions,
	) {
		const timeout =
			this.transportConfig.retry?.requestTimeoutMillis ??
			this.transportConfig.requestTimeoutMillis ??
			DEFAULT_RETRY_CONFIG.requestTimeoutMillis;
		const basin = this.transportConfig.basin ?? this.transportConfig.basinName;
		return async (
			myArgs: ReadArgs<Format>,
			signal: AbortSignal,
			attempt: number,
		) => {
			const deadline = createAttemptTimeout(timeout, signal);
			if (this.client.responseContext) {
				this.client.responseContext.set(deadline.signal, {
					operation,
					basin,
					stream,
					attempt,
				});
			}
			const opening = FetchReadSession.create(
				this.client,
				stream,
				myArgs,
				{ ...options, signal: deadline.signal },
				attempt,
				deadline.abort,
			);
			try {
				return await Promise.race([opening, deadline.abortPromise]);
			} catch (error) {
				if (deadline.signal.aborted)
					void opening.then((session) => session.cancel()).catch(() => {});
				if (deadline.didTimeout())
					throw takeStalledHttpError(deadline.error) ?? deadline.error;
				throw error;
			} finally {
				deadline.cleanup();
			}
		};
	}

	async makeReadSession<Format extends "string" | "bytes" = "string">(
		stream: string,
		args?: ReadArgs<Format>,
		options?: S2RequestOptions,
	): Promise<ReadSession<Format>> {
		const snapshotArgs = args ? ({ ...args } as ReadArgs<Format>) : undefined;
		return ReadSessionImpl.create(
			this.readSessionGenerator<Format>(stream, "readSession", options),
			snapshotArgs,
			this.transportConfig.retry,
			{
				signal: options?.signal,
				sessions: this.sessions,
				onRead: this.transportConfig.timing?.onRead,
				op: {
					operation: "readSession",
					basin: this.transportConfig.basin ?? this.transportConfig.basinName,
					stream,
					readOnly: true,
				},
			},
		);
	}

	async makeReadBatchSession<Format extends "string" | "bytes" = "string">(
		stream: string,
		args?: ReadArgs<Format>,
		options?: S2RequestOptions,
	): Promise<ReadBatchSession<Format>> {
		const snapshotArgs = args ? ({ ...args } as ReadArgs<Format>) : undefined;
		return ReadBatchSessionImpl.create(
			this.readSessionGenerator<Format>(stream, "readBatchSession", options),
			snapshotArgs,
			this.transportConfig.retry,
			{
				signal: options?.signal,
				sessions: this.sessions,
				onRead: this.transportConfig.timing?.onRead,
				op: {
					operation: "readBatchSession",
					basin: this.transportConfig.basin ?? this.transportConfig.basinName,
					stream,
					readOnly: true,
				},
			},
		);
	}

	/** End the sessions opened from this transport. */
	async close(): Promise<void> {
		await this.sessions.closeAll();
	}
}
