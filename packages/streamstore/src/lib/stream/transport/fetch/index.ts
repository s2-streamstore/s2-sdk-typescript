import createDebug from "debug";

/** Type for ReadableStream with optional async iterator support. */
type ReadableStreamWithAsyncIterator<T> = ReadableStream<T> & {
	[Symbol.asyncIterator]?: () => AsyncIterableIterator<T>;
};

import type { S2RequestOptions } from "../../../../common.js";
import {
	ProtocolError,
	type S2Error,
	s2Error,
	serverError,
	TimeoutError,
} from "../../../../error.js";
import type { Client } from "../../../../generated/client/index.js";
import type * as API from "../../../../generated/index.js";
import { read } from "../../../../generated/index.js";
import type * as Types from "../../../../types.js";

import type {
	AcceptedBatch,
	AppendAttempt,
	AppendAttemptEvents,
	OpenAppendAttempt,
} from "../../../append-core.js";
import { decodeFromBase64 } from "../../../base64.js";
import { createApiClient } from "../../../client.js";
import { S2_ENCRYPTION_KEY_HEADER } from "../../../encryption.js";
import { EventStream } from "../../../event-stream.js";
import { ReadSessionImpl, readAttemptsOver } from "../../../read-session.js";
import * as Redacted from "../../../redacted.js";
import { streamConfigHeaders } from "../../../stream-config.js";
import { OpenSessions } from "../../open-sessions.js";
import { canSetUserAgentHeader, DEFAULT_USER_AGENT } from "../../runtime.js";
import type {
	AppendSessionOptions,
	ReadArgs,
	ReadBatch,
	ReadSession,
	ReadSessionRequestOptions,
	SessionTransport,
	TransportConfig,
	TransportReadEvent,
	TransportReadSession,
} from "../../types.js";
import { encodeAppendInputIfReady, streamAppendBatch } from "./shared.js";

/**
 * The error for an SSE `error` event, whose data is the API's error object
 * with the HTTP status added.
 */
export function sseErrorEvent(data: string | undefined): S2Error {
	let status: unknown;
	try {
		status = JSON.parse(data ?? "")?.status;
	} catch {
		status = undefined;
	}
	if (
		typeof status !== "number" ||
		!Number.isInteger(status) ||
		status < 300 ||
		status > 599
	) {
		return new ProtocolError("SSE error event without an HTTP error status");
	}
	return serverError(status, data);
}

const debug = createDebug("s2:fetch");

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
	) {
		debug("FetchReadSession.create stream=%s args=%o", name, args);
		const { as, ignore_command_records, stream_config, ...queryParams } =
			args ?? {};

		const response = await read({
			client,
			path: {
				stream: name,
			},
			headers: {
				accept: "text/event-stream",
				...(as === "bytes" ? { "s2-format": "base64" } : {}),
				...streamConfigHeaders(stream_config),
				"s2-attempt": String(attempt),
			},
			query: queryParams,
			parseAs: "stream",
			...options,
		});
		if (!response.response.body) {
			throw new ProtocolError("no body in SSE response");
		}
		const format = (args?.as ?? "string") as Format;
		return new FetchReadSession(response.response.body, format);
	}

	/** @internal */
	static _createForTesting<Format extends "string" | "bytes" = "string">(
		stream: ReadableStream<Uint8Array>,
		format: Format,
	): FetchReadSession<Format> {
		return new FetchReadSession(stream, format);
	}

	private _lastObservedTail: API.StreamPosition | undefined = undefined;

	private constructor(stream: ReadableStream<Uint8Array>, format: Format) {
		let parserError: S2Error | null = null;

		// Restarts when a pull begins waiting on the response and on every
		// event, so a reader that is slow to pull does not time the response out.
		let lastPingTimeMs = performance.now();
		const PING_TIMEOUT_MS = 20000;

		const eventStream = new EventStream<TransportReadEvent<Format>>(
			stream,
			(msg) => {
				// Any event confirms the stream is active.
				lastPingTimeMs = performance.now();

				if (msg.event === "batch" && msg.data) {
					const rawBatch: API.ReadBatch = JSON.parse(msg.data);
					const batch = (() => {
						if (format === "bytes") {
							return {
								...rawBatch,
								records: rawBatch.records.map((record) => ({
									...record,
									body: record.body ? decodeFromBase64(record.body) : undefined,
									headers: record.headers?.map((header) =>
										header.map((h) => decodeFromBase64(h)),
									) as [Uint8Array, Uint8Array][],
								})),
							} satisfies ReadBatch<"bytes">;
						} else {
							return {
								...rawBatch,
								records: rawBatch.records.map((record) => ({
									...record,
									headers: record.headers || undefined,
								})),
							} satisfies ReadBatch<"string">;
						}
					})() as ReadBatch<Format>;
					if (batch.tail) {
						this._lastObservedTail = batch.tail;
					}
					return { done: false, value: { ok: true, batch } };
				}
				if (msg.event === "error") {
					debug("parse event error");
					parserError = sseErrorEvent(msg.data);
					return { done: true };
				}
				if (msg.event === "ping") {
					debug("ping");
					if (msg.data) {
						try {
							const ping: { tail?: API.StreamPosition } = JSON.parse(msg.data);
							if (ping.tail) {
								this._lastObservedTail = ping.tail;
								return {
									done: false,
									value: {
										ok: true,
										batch: { records: [], tail: ping.tail },
									},
								};
							}
						} catch {}
					}
				}

				// Skip ping events and other events
				return { done: false };
			},
		);

		// Normalize stream failures as transport events.
		const reader = eventStream.getReader();
		const cancelReader = async (reason?: unknown) => {
			try {
				await reader.cancel(reason);
			} catch {}
		};
		let done = false;
		// Track pending read to reuse across timeout retries
		type ReaderResult = Awaited<ReturnType<typeof reader.read>>;
		let pendingRead: Promise<ReaderResult> | null = null;

		// Result type for Promise.race
		type RaceResult =
			| { type: "data"; value: ReaderResult }
			| { type: "timeout" }
			| { type: "stale" };

		super(
			{
				pull: async (controller) => {
					if (!pendingRead) {
						lastPingTimeMs = performance.now();
					}
					// Loop to retry when stale timeouts fire
					while (true) {
						if (done) {
							controller.close();
							return;
						}

						// Capture current ping time to detect if activity happens during timeout
						const capturedLastPingTime = lastPingTimeMs;
						const remainingTimeMs =
							PING_TIMEOUT_MS - (performance.now() - lastPingTimeMs);

						// Reuse pending read if it exists (from previous stale timeout iteration)
						if (!pendingRead) {
							pendingRead = reader.read();
						}
						const currentRead = pendingRead;

						let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
						try {
							// Race reader.read() against timeout
							// If timeout fires but activity happened since scheduling, it's "stale" and we retry
							const result: RaceResult = await Promise.race([
								currentRead.then((r) => {
									pendingRead = null;
									return { type: "data" as const, value: r };
								}),
								new Promise<RaceResult>((resolve) => {
									timeoutHandle = setTimeout(() => {
										if (lastPingTimeMs === capturedLastPingTime) {
											// No activity since timeout was scheduled - actually timed out
											debug("read session ping timeout");
											resolve({ type: "timeout" });
										} else {
											// Activity happened - this timeout is stale, retry with new timeout.
											resolve({ type: "stale" });
										}
									}, remainingTimeMs);
								}),
							]);

							if (result.type === "stale") {
								// Loop to create new timeout, reusing pendingRead
								continue;
							}

							if (result.type === "timeout") {
								const elapsed = performance.now() - lastPingTimeMs;
								const timeoutError = new TimeoutError(
									`no ping received for ${Math.floor(elapsed / 1000)}s (timeout: ${PING_TIMEOUT_MS / 1000}s)`,
								);
								debug(
									"read session timeout elapsed_ms=%d timeout_ms=%d",
									Math.floor(elapsed),
									PING_TIMEOUT_MS,
								);
								controller.enqueue({ ok: false, error: timeoutError });
								done = true;
								await cancelReader(timeoutError);
								controller.close();
								return;
							}

							// Got data
							if (result.value.done) {
								done = true;
								// Check if stream ended due to error
								if (parserError) {
									controller.enqueue({ ok: false, error: parserError });
								}
								controller.close();
							} else {
								controller.enqueue(result.value.value);
							}
							return;
						} catch (error) {
							// Convert unexpected errors to S2Error and emit as error result
							const readError = s2Error(error);
							debug(
								"read session body error %s message=%s",
								readError.name,
								readError.message,
							);
							controller.enqueue({ ok: false, error: readError });
							done = true;
							await cancelReader(error);
							controller.close();
							return;
						} finally {
							if (timeoutHandle) clearTimeout(timeoutHandle);
						}
					}
				},
				cancel: async () => {
					await cancelReader("cancelled");
				},
			},
			// One event per pull, none read ahead.
			{ highWaterMark: 0 },
		);
	}

	public lastObservedTail(): API.StreamPosition | undefined {
		return this._lastObservedTail;
	}

	// Implement AsyncIterable (for await...of support)
	[Symbol.asyncIterator](): AsyncIterableIterator<TransportReadEvent<Format>> {
		const proto = ReadableStream.prototype as ReadableStreamWithAsyncIterator<
			TransportReadEvent<Format>
		>;
		const fn = proto[Symbol.asyncIterator];
		if (typeof fn === "function") {
			try {
				return fn.call(this);
			} catch {
				// Native method may throw "Illegal invocation" when called on subclass
				// Fall through to manual implementation
			}
		}
		const reader = this.getReader();
		return {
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
/** One append `POST`, as an attempt of an append session. */
class FetchAppendAttempt implements AppendAttempt {
	readonly singleBatch = true;
	private readonly abortController = new AbortController();
	private ended = false;

	constructor(
		private readonly stream: string,
		private readonly client: Client,
		private readonly attempt: number,
		private readonly events: AppendAttemptEvents,
	) {}

	send(batch: AcceptedBatch, onSent: () => void): void {
		onSent();
		streamAppendBatch(this.stream, this.client, batch, {
			signal: this.abortController.signal,
			headers: { "s2-attempt": String(this.attempt) },
		}).then(
			(ack) => {
				if (!this.ended) {
					this.ended = true;
					this.events.onAck(ack, false);
				}
			},
			(error) => {
				if (!this.ended) {
					this.ended = true;
					this.events.onEnd(s2Error(error));
				}
			},
		);
	}

	finish(): void {}

	end(): void {
		if (!this.ended) {
			this.ended = true;
			this.abortController.abort();
		}
	}
}

/**
 * Fetch-based transport using HTTP/1.1 + JSON
 * Works in all JavaScript environments (browser, Node.js, Bun, etc.)
 */
export class FetchTransport implements SessionTransport {
	private readonly client: Client;
	private readonly transportConfig: TransportConfig;
	readonly sessions = new OpenSessions();
	constructor(config: TransportConfig) {
		const headers: Record<string, string> = {};
		if (config.basinName) {
			headers["s2-basin"] = config.basinName;
		}
		if (config.encryptionKey) {
			headers[S2_ENCRYPTION_KEY_HEADER] = Redacted.value(config.encryptionKey);
		}
		if (canSetUserAgentHeader()) {
			headers["user-agent"] = DEFAULT_USER_AGENT;
		}
		this.client = createApiClient(
			config.baseUrl,
			() => Redacted.value(config.accessToken),
			headers,
		);
		this.transportConfig = config;
	}

	async openAppendAttempt(
		stream: string,
		sessionOptions?: AppendSessionOptions,
	): Promise<OpenAppendAttempt> {
		const config = this.transportConfig;
		const headers: Record<string, string> = {};
		if (config.basinName) {
			headers["s2-basin"] = config.basinName;
		}
		if (config.encryptionKey) {
			headers[S2_ENCRYPTION_KEY_HEADER] = Redacted.value(config.encryptionKey);
		}
		Object.assign(headers, streamConfigHeaders(sessionOptions?.streamConfig));
		if (canSetUserAgentHeader()) {
			headers["user-agent"] = DEFAULT_USER_AGENT;
		}
		const client = createApiClient(
			config.baseUrl,
			() => Redacted.value(config.accessToken),
			headers,
		);
		const open: OpenAppendAttempt = (attempt, events) =>
			new FetchAppendAttempt(stream, client, attempt, events);
		open.encode = encodeAppendInputIfReady;
		return open;
	}

	async makeReadSession<Format extends "string" | "bytes" = "string">(
		stream: string,
		args?: ReadArgs<Format>,
		options?: ReadSessionRequestOptions,
	): Promise<ReadSession<Format>> {
		const { retryPolicy, ...requestOptions } = options ?? {};
		return new ReadSessionImpl(
			readAttemptsOver((myArgs, signal, attempt) => {
				return FetchReadSession.create(
					this.client,
					stream,
					myArgs,
					{ ...requestOptions, signal },
					attempt,
				);
			}),
			args ?? ({} as ReadArgs<Format>),
			this.transportConfig.retry,
			{
				signal: options?.signal,
				sessions: this.sessions,
				lifecycle: this.transportConfig.lifecycle,
				context: {
					operation: "readSession",
					basin: this.transportConfig.basin,
					stream,
				},
				retryPolicy,
			},
		);
	}

	/** End the sessions opened from this transport. */
	async close(): Promise<void> {
		await this.sessions.closeAll();
	}
}
