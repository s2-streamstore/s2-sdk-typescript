/** S2S HTTP/2 transport. */

import type { OutgoingHttpHeaders } from "node:http";
import type { ClientHttp2Stream } from "node:http2";
import { fromBinary } from "@bufbuild/protobuf";
import createDebug from "debug";
import { scheduleTimeout } from "../../../../internal/timer.js";

/** Type for ReadableStream with optional async iterator support. */
type ReadableStreamWithAsyncIterator<T> = ReadableStream<T> & {
	[Symbol.asyncIterator]?: () => AsyncIterableIterator<T>;
};

import type { S2RequestOptions } from "../../../../common.js";
import {
	AbortedError,
	abortedError,
	appendSessionClosedError,
	ConnectionLostError,
	decodeServerError,
	isHotServer,
	isServerDraining,
	ProtocolError,
	reconnectAdvisedError,
	requestTimeoutError,
	S2Error,
	s2Error,
	TimeoutError,
	ValidationError,
} from "../../../../error.js";
import * as Proto from "../../../../generated/proto/s2.js";
import type * as API from "../../../../generated/types.gen.js";
import { MAX_APPEND_BYTES, MAX_APPEND_RECORDS } from "../../../../limits.js";
import type * as Types from "../../../../types.js";
import { S2_ENCRYPTION_KEY_HEADER } from "../../../encryption.js";
import { FifoQueue } from "../../../queue.js";
import { AdvisedReconnects } from "../../../reconnect.js";
import * as Redacted from "../../../redacted.js";
import {
	formatUserAgent,
	notifyResponse,
	type ResponseCallback,
} from "../../../response.js";
import type { AppendResult, CloseResult } from "../../../result.js";
import { err, errClose, ok, okClose } from "../../../result.js";
import {
	RetryAppendSession as AppendSessionImpl,
	DEFAULT_RETRY_CONFIG,
	RetryReadBatchSession as ReadBatchSessionImpl,
	RetryReadSession as ReadSessionImpl,
} from "../../../retry.js";
import {
	resolveStreamConfig,
	streamConfigHeaders,
} from "../../../stream-config.js";
import { sessionHttp2Settings } from "../../http2-settings.js";
import { OpenSessions } from "../../open-sessions.js";
import type {
	AppendRecord,
	AppendSession,
	AppendSessionOptions,
	ReadArgs,
	ReadBatchSession,
	ReadRecord,
	ReadSession,
	SessionTransport,
	StreamAsyncIterator,
	TransportAppendSession,
	TransportConfig,
	TransportReadEvent,
	TransportReadSession,
} from "../../types.js";
import {
	bigintToSafeNumber,
	convertProtoRecord,
	encodeProtoAppendInput,
	protoAppendAckToJson,
} from "../proto.js";
import {
	acceptEncodingHeader,
	assertCompressionSupported,
	compressIfSmaller,
	decodeFrameBody,
	decodingSteps,
	decompressFrameBody,
} from "./compression.js";
import {
	type CompressionType,
	frameMessage,
	MAX_FRAME_PAYLOAD_BYTES,
	S2SFrameParser,
} from "./framing.js";
import {
	clientPool,
	type Http2ConnectionPool,
	http2StreamError,
	type PooledStream,
} from "./pool.js";

const debug = createDebug("s2:s2s");

const MAX_ERROR_BODY_BYTES = 64 * 1024;

// `http2.constants.NGHTTP2_*`; node:http2 is only imported for types here.
const NGHTTP2_NO_ERROR = 0x0;
const NGHTTP2_CANCEL = 0x8;

function singleHeader(
	headers: Record<string, unknown> | undefined,
	name: string,
): string | null | undefined {
	const value = headers?.[name];
	if (value === undefined) return undefined;
	if (typeof value === "string") return value;
	if (
		Array.isArray(value) &&
		value.length === 1 &&
		typeof value[0] === "string"
	) {
		return value[0];
	}
	return null;
}

// Successful s2s responses compress individual frames, never the HTTP body.
function validSessionEncoding(headers: Record<string, unknown>): boolean {
	const value = singleHeader(headers, "content-encoding");
	return value === undefined || value?.trim().toLowerCase() === "identity";
}

// Unreadable error bodies must not hide the HTTP status.
function decodeErrorBody(
	body: Uint8Array,
	headers: Record<string, unknown> | undefined,
	compression: CompressionType,
	maxErrorBytes: number = MAX_ERROR_BODY_BYTES,
): Uint8Array | undefined {
	const raw = headers?.["content-encoding"];
	if (raw === undefined) {
		return body;
	}
	const values =
		typeof raw === "string"
			? [raw]
			: Array.isArray(raw) &&
					raw.every((v): v is string => typeof v === "string")
				? raw
				: undefined;
	if (!values || values.length === 0) {
		return undefined;
	}
	const steps = decodingSteps(values.join(","), compression);
	if (steps === undefined) return undefined;
	let bytes = body;
	try {
		for (let i = 0; i < steps; i++) {
			bytes = decompressFrameBody(bytes, compression, maxErrorBytes);
		}
	} catch {
		return undefined;
	}
	return bytes;
}

function parseS2sRequestId(
	headers: Record<string, unknown> | undefined,
): string | undefined {
	const raw = headers?.["x-request-id"];
	if (typeof raw === "string") {
		const trimmed = raw.trim();
		return trimmed.length > 0 ? trimmed : undefined;
	}
	if (Array.isArray(raw)) {
		const joined = raw
			.filter((value): value is string => typeof value === "string")
			.join(", ")
			.trim();
		return joined.length > 0 ? joined : undefined;
	}
	return undefined;
}

function parseHttpError(
	status: number,
	body: Uint8Array | undefined,
	headers?: Record<string, unknown>,
	compression: CompressionType = "none",
	maxErrorBytes: number = MAX_ERROR_BODY_BYTES,
): S2Error {
	const decodedBytes =
		body && body.byteLength > 0
			? decodeErrorBody(body, headers, compression, maxErrorBytes)
			: undefined;
	const retryAfter = singleHeader(headers, "retry-after-ms");
	const requestId = parseS2sRequestId(headers);
	const headersLike =
		typeof retryAfter === "string" || requestId !== undefined
			? {
					get: (name: string) => {
						const lower = name.toLowerCase();
						if (lower === "retry-after-ms") {
							return typeof retryAfter === "string" ? retryAfter : null;
						}
						if (lower === "x-request-id") {
							return requestId ?? null;
						}
						return null;
					},
				}
			: undefined;
	return decodeServerError(status, decodedBytes, headersLike);
}

/**
 * Parse an s2s terminal frame.
 * Terminal frames only carry HTTP error status codes (`300`–`599`); any other
 * status code is a non-retryable protocol error.
 */
function parseTerminalFrameError(
	statusCode: number | undefined,
	body: Uint8Array,
	openingHeaders?: Record<string, unknown>,
): S2Error {
	if (typeof statusCode === "number" && statusCode >= 300 && statusCode < 600) {
		const requestId = parseS2sRequestId(openingHeaders);
		const headersLike =
			requestId !== undefined
				? {
						get: (name: string) =>
							name.toLowerCase() === "x-request-id" ? requestId : null,
					}
				: undefined;
		return decodeServerError(statusCode, body, headersLike);
	}
	return new ProtocolError(
		`Unexpected status code in terminal frame: ${statusCode}`,
	);
}

function createErrorBuffer(
	compression: CompressionType,
	maxResponseBytes?: number,
) {
	const maxErrorBytes = Math.min(
		maxResponseBytes ?? MAX_ERROR_BODY_BYTES,
		MAX_ERROR_BODY_BYTES,
	);
	const chunks: Buffer[] = [];
	let bytes = 0;
	let overflow = false;
	return {
		push(chunk: Buffer): boolean {
			if (overflow) return false;
			if (bytes + chunk.byteLength > maxErrorBytes) {
				overflow = true;
				chunks.length = 0;
				return false;
			}
			if (chunk.byteLength > 0) {
				chunks.push(chunk);
				bytes += chunk.byteLength;
			}
			return true;
		},
		parse(
			status: number,
			headers: Record<string, unknown> | undefined,
			truncated = false,
		): S2Error {
			const body =
				truncated || overflow || chunks.length === 0
					? undefined
					: chunks.length === 1
						? chunks[0]
						: Buffer.concat(chunks);
			chunks.length = 0;
			return parseHttpError(status, body, headers, compression, maxErrorBytes);
		},
	};
}

function recordsPath(baseUrl: URL, streamName: string): string {
	const prefix = baseUrl.pathname.replace(/\/+$/, "");
	return `${prefix}/streams/${encodeURIComponent(streamName)}/records`;
}

/** Query string for a read session request. */
export function readQueryString(args: ReadArgs<any> | undefined): string {
	const queryParams = new URLSearchParams();
	if (!args) return "";

	if (args.seq_num !== undefined)
		queryParams.set("seq_num", args.seq_num.toString());
	if (args.timestamp !== undefined)
		queryParams.set("timestamp", args.timestamp.toString());
	if (args.tail_offset !== undefined)
		queryParams.set("tail_offset", args.tail_offset.toString());
	if (args.clamp !== undefined) queryParams.set("clamp", String(args.clamp));
	if (args.count !== undefined) queryParams.set("count", args.count.toString());
	if (args.bytes !== undefined) queryParams.set("bytes", args.bytes.toString());
	if (args.wait !== undefined) queryParams.set("wait", args.wait.toString());
	if (typeof args.until === "number") {
		queryParams.set("until", args.until.toString());
	}
	return queryParams.toString();
}

/** Opens an HTTP/2 stream to the transport's endpoint. */
type OpenH2Stream = (
	headers: OutgoingHttpHeaders,
	signal?: AbortSignal,
) => Promise<PooledStream>;

export class S2STransport implements SessionTransport {
	private readonly transportConfig: TransportConfig;
	private readonly compression: CompressionType;
	private readonly endpointOrigin: string;
	private readonly sessions: OpenSessions;
	private readonly pool: Http2ConnectionPool;
	private attached = false;
	private closed = false;
	private closingPromise?: Promise<void>;

	constructor(config: TransportConfig) {
		this.sessions = new OpenSessions(config.lifecycle);
		this.pool = clientPool(config.lifecycle);
		const { streamConfig: rawStreamConfig, ...restConfig } = config;
		const streamConfig = resolveStreamConfig(rawStreamConfig);
		this.transportConfig = {
			...restConfig,
			...(streamConfig !== undefined && { streamConfig }),
			http2: sessionHttp2Settings(config.http2),
		};
		this.compression = config.compression ?? "none";
		this.endpointOrigin = new URL(config.baseUrl).origin;
	}

	async makeAppendSession(
		stream: string,
		sessionOptions?: AppendSessionOptions,
		requestOptions?: S2RequestOptions,
		operation = "appendSession",
	): Promise<AppendSession> {
		const snapshotOptions = sessionOptions ? { ...sessionOptions } : undefined;
		await assertCompressionSupported(this.compression);
		const advisedReconnects = new AdvisedReconnects();
		const basin = this.transportConfig.basin ?? this.transportConfig.basinName;
		return AppendSessionImpl.create(
			() => {
				return S2SAppendSession.create(
					this.transportConfig.baseUrl,
					this.transportConfig.accessToken,
					stream,
					(headers, signal) => this.openH2Stream(headers, signal),
					this.transportConfig.basinName,
					this.transportConfig.encryptionKey,
					this.transportConfig.streamConfig,
					this.compression,
					advisedReconnects,
					this.transportConfig.userAgentSuffix,
					this.transportConfig.onResponse,
					operation,
					basin,
					this.transportConfig.maxResponseBytes,
				);
			},
			snapshotOptions,
			this.transportConfig.retry,
			stream, // Pass stream name for debug context
			{
				signal: requestOptions?.signal,
				sessions: this.sessions,
				onAppend: this.transportConfig.timing?.onAppend,
				op: {
					operation,
					basin,
					stream,
					readOnly: false,
				},
			},
		);
	}

	private readSessionGenerator<Format extends "string" | "bytes">(
		stream: string,
		advisedReconnects: AdvisedReconnects,
		operation: "readSession" | "readBatchSession",
	) {
		const rawRequestTimeout =
			this.transportConfig.retry?.requestTimeoutMillis ??
			this.transportConfig.requestTimeoutMillis;
		const requestTimeoutMillis =
			typeof rawRequestTimeout === "number" && !Number.isNaN(rawRequestTimeout)
				? Math.max(0, rawRequestTimeout)
				: DEFAULT_RETRY_CONFIG.requestTimeoutMillis;
		const basin = this.transportConfig.basin ?? this.transportConfig.basinName;
		return (myArgs: ReadArgs<Format>, signal: AbortSignal, attempt: number) =>
			S2SReadSession.create(
				this.transportConfig.baseUrl,
				this.transportConfig.accessToken,
				stream,
				myArgs,
				(headers) => this.openH2Stream(headers, signal),
				this.transportConfig.basinName,
				this.transportConfig.encryptionKey,
				this.transportConfig.streamConfig,
				this.compression,
				advisedReconnects,
				requestTimeoutMillis,
				attempt,
				this.transportConfig.userAgentSuffix,
				this.transportConfig.onResponse,
				operation,
				basin,
				this.transportConfig.maxResponseBytes,
			);
	}

	async makeReadSession<Format extends "string" | "bytes" = "string">(
		stream: string,
		args?: ReadArgs<Format>,
		options?: S2RequestOptions,
	): Promise<ReadSession<Format>> {
		const snapshotArgs = args ? ({ ...args } as ReadArgs<Format>) : undefined;
		await assertCompressionSupported(this.compression);
		const advisedReconnects = new AdvisedReconnects();
		return ReadSessionImpl.create(
			this.readSessionGenerator<Format>(
				stream,
				advisedReconnects,
				"readSession",
			),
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
		await assertCompressionSupported(this.compression);
		const advisedReconnects = new AdvisedReconnects();
		return ReadBatchSessionImpl.create(
			this.readSessionGenerator<Format>(
				stream,
				advisedReconnects,
				"readBatchSession",
			),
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

	/** Open an HTTP/2 stream through the shared connection pool. */
	private openH2Stream(headers: OutgoingHttpHeaders, signal?: AbortSignal) {
		// Retries may fire after close(); re-attaching then would leak the pool entry.
		if (this.closed) {
			throw new AbortedError("S2STransport is closed");
		}
		this.transportConfig.lifecycle?.ensureOpen();
		if (!this.attached) {
			this.pool.attach(this.endpointOrigin, this.transportConfig.http2);
			this.attached = true;
		}
		return this.pool.request(this.endpointOrigin, headers, {
			signal,
			connectionTimeoutMillis: this.transportConfig.connectionTimeoutMillis,
			http2: this.transportConfig.http2,
		});
	}

	/**
	 * End the sessions opened from this transport, then release its pooled
	 * connections. Sessions end first because a graceful HTTP/2 close waits
	 * for open streams.
	 */
	close(): Promise<void> {
		this.closingPromise ??= (async () => {
			// Append sessions may still reconnect while they drain.
			await this.sessions.closeAll();
			this.closed = true;
			if (this.attached) {
				await this.pool.detach(this.endpointOrigin, this.transportConfig.http2);
			}
		})();
		return this.closingPromise;
	}
}

class S2SReadSession<Format extends "string" | "bytes" = "string">
	extends ReadableStream<TransportReadEvent<Format>>
	implements TransportReadSession<Format>
{
	private _lastObservedTail?: API.StreamPosition;

	static async create<Format extends "string" | "bytes" = "string">(
		baseUrl: string,
		bearerToken: Redacted.Redacted,
		streamName: string,
		args: ReadArgs<Format> | undefined,
		openH2Stream: OpenH2Stream,
		basinName?: string,
		encryptionKey?: Redacted.Redacted<string>,
		streamConfig?: Types.StreamConfig,
		compression: CompressionType = "none",
		advisedReconnects: AdvisedReconnects = new AdvisedReconnects(),
		requestTimeoutMillis: number = DEFAULT_RETRY_CONFIG.requestTimeoutMillis,
		attempt = 1,
		userAgentSuffix?: string,
		onResponse?: ResponseCallback,
		operation: "readSession" | "readBatchSession" = "readSession",
		basin?: string,
		maxResponseBytes?: number,
	): Promise<S2SReadSession<Format>> {
		const url = new URL(baseUrl);
		return new S2SReadSession(
			streamName,
			args,
			bearerToken,
			url,
			openH2Stream,
			basinName,
			encryptionKey,
			streamConfig,
			compression,
			advisedReconnects,
			requestTimeoutMillis,
			attempt,
			userAgentSuffix,
			onResponse,
			operation,
			basin,
			maxResponseBytes,
		);
	}

	private constructor(
		streamName: string,
		args: ReadArgs<Format> | undefined,
		authToken: Redacted.Redacted,
		url: URL,
		openH2Stream: OpenH2Stream,
		basinName?: string,
		encryptionKey?: Redacted.Redacted<string>,
		streamConfig?: Types.StreamConfig,
		compression: CompressionType = "none",
		advisedReconnects: AdvisedReconnects = new AdvisedReconnects(),
		requestTimeoutMillis: number = DEFAULT_RETRY_CONFIG.requestTimeoutMillis,
		attempt = 1,
		userAgentSuffix?: string,
		onResponse?: ResponseCallback,
		operation: "readSession" | "readBatchSession" = "readSession",
		basin?: string,
		maxResponseBytes?: number,
	) {
		const parser = new S2SFrameParser();
		const errorBody = createErrorBuffer(compression, maxResponseBytes);
		let stream: ClientHttp2Stream | undefined;
		let responseCode: number | undefined;
		let responseHeaders: Record<string, unknown> | undefined;
		let responseNotified = false;
		let poison: (() => void) | undefined;
		let ending: { error?: S2Error } | undefined;
		let cancelled = false;
		let wake: (() => void) | undefined;
		let cancelDeadline: (() => void) | undefined;

		const release = () => {
			cancelDeadline?.();
			if (stream && !stream.closed) stream.close(NGHTTP2_CANCEL);
			stream?.resume();
			wake?.();
		};
		const cancel = () => {
			cancelled = true;
			release();
		};
		const end = (error?: S2Error) => {
			if (ending || cancelled) return;
			ending = { error };
			if (error && (isServerDraining(error) || isHotServer(error))) poison?.();
			release();
		};
		const timeout = () => {
			if (responseCode === 200) {
				end(new TimeoutError("No read message received for 20 seconds"));
			} else {
				poison?.();
				end(
					responseCode !== undefined
						? errorBody.parse(responseCode, responseHeaders, true)
						: requestTimeoutError(requestTimeoutMillis),
				);
			}
		};

		const open = async () => {
			const query = readQueryString(args);
			const path = recordsPath(url, streamName) + (query ? "?" + query : "");
			const opened = await openH2Stream({
				":method": "GET",
				":path": path,
				":scheme": url.protocol.slice(0, -1),
				":authority": url.host,
				"user-agent": formatUserAgent(userAgentSuffix),
				authorization: `Bearer ${Redacted.value(authToken)}`,
				accept: "application/protobuf",
				"content-type": "s2s/proto",
				"accept-encoding": acceptEncodingHeader(compression),
				"s2-attempt": String(attempt),
				...(basinName ? { "s2-basin": basinName } : {}),
				...(encryptionKey
					? { [S2_ENCRYPTION_KEY_HEADER]: Redacted.value(encryptionKey) }
					: {}),
				...streamConfigHeaders(streamConfig),
			});
			const active = opened.stream;
			stream = active;
			poison = opened.poison;
			if (cancelled) {
				active.on("error", () => {});
				release();
				return;
			}
			// The pool bounds connection setup separately. The request starts once it has a stream.
			cancelDeadline = scheduleTimeout(timeout, requestTimeoutMillis);
			active.on("response", (headers) => {
				if (ending || cancelled) return;
				responseCode = headers[":status"] ?? 500;
				responseHeaders = headers;
				if (!responseNotified && onResponse) {
					responseNotified = true;
					const requestId = parseS2sRequestId(headers);
					notifyResponse(onResponse, {
						operation,
						...(basin !== undefined ? { basin } : {}),
						stream: streamName,
						attempt,
						status: Number(responseCode),
						...(requestId !== undefined ? { requestId } : {}),
					});
					if (ending || cancelled) return;
				}
				if (responseCode === 200) {
					if (!validSessionEncoding(headers)) {
						end(new ProtocolError("Unexpected HTTP encoding on s2s response"));
						return;
					}
					cancelDeadline?.();
					cancelDeadline = scheduleTimeout(timeout, 20_000);
				} else if (responseCode < 300 || responseCode >= 600) {
					end(
						new ProtocolError(
							`Expected 200 OK for s2s read session, got ${responseCode}`,
						),
					);
				}
			});
			active.on("data", (chunk: Buffer) => {
				if (ending || cancelled) return;
				if (responseCode !== undefined && responseCode >= 300) {
					if (!errorBody.push(chunk))
						end(errorBody.parse(responseCode, responseHeaders, true));
					return;
				}
				parser.push(chunk);
				active.pause();
				wake?.();
			});
			const finish = (cause?: unknown) => {
				if (ending || cancelled) return;
				const reset =
					opened.isUnprocessedByGoaway() || active.rstCode !== NGHTTP2_NO_ERROR;
				if (responseCode !== undefined && responseCode >= 300) {
					end(
						errorBody.parse(
							responseCode,
							responseHeaders,
							reset ||
								active.aborted ||
								!active.readableEnded ||
								cause !== undefined,
						),
					);
				} else if (reset || cause !== undefined) {
					end(http2StreamError(active, opened.isUnprocessedByGoaway, cause));
				} else if (responseCode === undefined || !active.readableEnded) {
					end(
						new ConnectionLostError(
							"Stream closed before the response finished",
						),
					);
				} else end();
			};
			active.on("error", finish);
			active.on("end", () => {
				// A lost connection can end the readable side without END_STREAM.
				if (opened.isConnectionLost()) {
					finish(
						new ConnectionLostError(
							"Connection lost before the response finished",
						),
					);
					return;
				}
				// A reset can end the readable side without a later close event.
				if (
					active.rstCode ||
					opened.isUnprocessedByGoaway() ||
					(responseCode !== undefined && responseCode >= 300)
				)
					finish();
			});
			active.on("close", () => finish());
			// Bun leaves the request open for a GET unless explicitly ended.
			if (!active.writableEnded) active.end();
		};

		super(
			{
				start: () => {
					void open().catch((error) => end(s2Error(error)));
				},
				pull: async (controller) => {
					try {
						while (!cancelled) {
							// A single chunk can hold several frames. Decode only the one requested.
							const frame = parser.parseFrame();
							if (frame) {
								if (frame.terminal) {
									const error = parseTerminalFrameError(
										frame.statusCode,
										frame.body,
										responseHeaders,
									);
									if (isHotServer(error) || isServerDraining(error)) poison?.();
									controller.enqueue({ ok: false, error });
									controller.close();
									cancel();
									return;
								}
								const proto = fromBinary(
									Proto.ReadBatchSchema,
									decodeFrameBody(frame, compression),
								);
								const tail = proto.tail
									? convertStreamPosition(proto.tail)
									: undefined;
								const records = proto.records.map((record) =>
									convertProtoRecord(record, args?.as ?? ("string" as Format)),
								);
								if (tail) this._lastObservedTail = tail;
								cancelDeadline?.();
								cancelDeadline = undefined;
								controller.enqueue({
									ok: true,
									batch: { records, ...(tail ? { tail } : {}) },
								});
								if (frame.reconnectAdvised) {
									poison?.();
									if (advisedReconnects.shouldReconnect()) {
										advisedReconnects.record();
										controller.enqueue({
											ok: false,
											error: reconnectAdvisedError(),
										});
										controller.close();
										cancel();
									}
								}
								return;
							}
							if (ending) {
								const error =
									ending.error ??
									(parser.hasData()
										? new ConnectionLostError(
												"Stream closed with unparsed data remaining",
											)
										: undefined);
								if (error) controller.enqueue({ ok: false, error });
								controller.close();
								return;
							}
							if (responseCode === 200)
								cancelDeadline ??= scheduleTimeout(timeout, 20_000);
							await new Promise<void>((resolve) => {
								wake = resolve;
								stream?.resume();
							});
							wake = undefined;
						}
					} catch (cause) {
						if (cancelled) return;
						controller.enqueue({
							ok: false,
							error:
								cause instanceof S2Error
									? cause
									: new ProtocolError("Invalid s2s read batch", { cause }),
						});
						controller.close();
						cancel();
					}
				},
				cancel,
			},
			{ highWaterMark: 0 },
		);
	}

	async [Symbol.asyncDispose]() {
		await this.cancel("disposed");
	}

	// Polyfill for older browsers / Node.js environments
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
					if (r.done) {
						reader.releaseLock();
						return { done: true, value: undefined };
					}
					return { done: false, value: r.value };
				},
				throw: async (e) => {
					try {
						await reader.cancel(e);
					} catch (err: any) {
						if (err?.code !== "ERR_INVALID_STATE") throw err;
					}
					reader.releaseLock();
					return { done: true, value: undefined };
				},
				return: async () => {
					try {
						await reader.cancel("done");
					} catch (err: any) {
						if (err?.code !== "ERR_INVALID_STATE") throw err;
					}
					reader.releaseLock();
					return { done: true, value: undefined };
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

	lastObservedTail(): API.StreamPosition | undefined {
		return this._lastObservedTail;
	}
}

/**
 * AcksStream for S2S append session
 */
// Removed S2SAcksStream - transport sessions no longer expose streams

/**
 * S2S-based transport session for appending records via HTTP/2.
 * Pipelined: multiple requests can be in-flight simultaneously.
 * No backpressure, no retry logic, no streams - just submit/close with value-encoded errors.
 */
class S2SAppendSession implements TransportAppendSession {
	private http2Stream?: ClientHttp2Stream;
	private isUnprocessedByGoaway: () => boolean = () => false;
	private parser = new S2SFrameParser();
	private closed = false;
	private pendingAcks = new FifoQueue<{
		resolve: (result: AppendResult) => void;
		batchSize: number;
	}>();
	private initPromise?: Promise<void>;
	private readonly abortController = new AbortController();
	private reconnectAdvised = false;
	private reconnectDeclined = false;
	private rejecting = false;
	private terminalError?: S2Error;
	onIdleEnd?: (failure?: S2Error) => void;
	onTimeoutReset?: () => void;
	private stalledHttpErrorFn?: () => S2Error | undefined;

	static async create(
		baseUrl: string,
		bearerToken: Redacted.Redacted,
		streamName: string,
		openH2Stream: OpenH2Stream,
		basinName: string | undefined,
		encryptionKey: Redacted.Redacted<string> | undefined,
		streamConfig: Types.StreamConfig | undefined,
		compression: CompressionType,
		advisedReconnects: AdvisedReconnects,
		userAgentSuffix?: string,
		onResponse?: ResponseCallback,
		operation = "appendSession",
		basin?: string,
		maxResponseBytes?: number,
	): Promise<S2SAppendSession> {
		return new S2SAppendSession(
			baseUrl,
			bearerToken,
			streamName,
			openH2Stream,
			basinName,
			encryptionKey,
			streamConfig,
			compression,
			advisedReconnects,
			userAgentSuffix,
			onResponse,
			operation,
			basin,
			maxResponseBytes,
		);
	}

	private constructor(
		private baseUrl: string,
		private authToken: Redacted.Redacted,
		private streamName: string,
		private openH2Stream: OpenH2Stream,
		private basinName: string | undefined,
		private encryptionKey: Redacted.Redacted<string> | undefined,
		private streamConfig: Types.StreamConfig | undefined,
		private compression: CompressionType,
		private advisedReconnects: AdvisedReconnects,
		private userAgentSuffix: string | undefined,
		private onResponse: ResponseCallback | undefined,
		private operation: string,
		private basin: string | undefined,
		private maxResponseBytes: number | undefined,
	) {
		// No stream setup
		// Initialization happens lazily on first submit
	}

	get connecting(): boolean {
		return !this.http2Stream;
	}

	private async initializeStream(attempt: number): Promise<void> {
		const url = new URL(this.baseUrl);

		const path = recordsPath(url, this.streamName);
		const headers: OutgoingHttpHeaders = {
			":method": "POST",
			":path": path,
			":scheme": url.protocol.slice(0, -1),
			":authority": url.host,
			"user-agent": formatUserAgent(this.userAgentSuffix),
			authorization: `Bearer ${Redacted.value(this.authToken)}`,
			"content-type": "s2s/proto",
			accept: "application/protobuf",
			"accept-encoding": acceptEncodingHeader(this.compression),
			"s2-attempt": String(attempt),
			...(this.basinName ? { "s2-basin": this.basinName } : {}),
			...(this.encryptionKey
				? {
						[S2_ENCRYPTION_KEY_HEADER]: Redacted.value(this.encryptionKey),
					}
				: {}),
			...streamConfigHeaders(this.streamConfig),
		};
		const { stream, poison, isUnprocessedByGoaway } = await this.openH2Stream(
			headers,
			this.abortController.signal,
		);

		this.http2Stream = stream;
		this.onTimeoutReset?.();
		this.isUnprocessedByGoaway = isUnprocessedByGoaway;

		let responseCode: number | undefined;
		let responseHeaders: Record<string, unknown> | undefined;
		let responseNotified = false;
		const errorBody = createErrorBuffer(
			this.compression,
			this.maxResponseBytes,
		);

		let receivedAck = false;
		const safeError = (error: unknown) => {
			if (this.closed || this.terminalError) {
				return;
			}
			const normalized = s2Error(error);
			this.terminalError = normalized;
			if (this.pendingAcks.length === 0) {
				if (
					normalized instanceof ProtocolError ||
					normalized instanceof TimeoutError
				) {
					this.onIdleEnd?.(normalized);
				} else if (receivedAck) {
					this.onIdleEnd?.();
				}
			}
			// Resolve all pending acks with error result
			for (const pending of this.pendingAcks) {
				pending.resolve(err(normalized));
			}
			this.pendingAcks.clear();
		};
		const handleServerError = (error: S2Error) => {
			if (this.closed || this.terminalError) {
				return;
			}
			if (isServerDraining(error) || isHotServer(error)) poison();
			safeError(error);
		};
		const finalizeHttpError = (status: number, truncated = false) => {
			if (this.closed || this.terminalError) {
				return;
			}
			handleServerError(errorBody.parse(status, responseHeaders, truncated));
			if (!stream.closed) {
				if (
					stream.readableEnded &&
					!stream.writableEnded &&
					stream.writableLength === 0
				) {
					stream.end();
				} else {
					stream.close(NGHTTP2_CANCEL);
				}
			}
		};

		this.stalledHttpErrorFn = () => {
			if (this.closed || this.terminalError) {
				return undefined;
			}
			// The connection may be dead: one that died while idle got no
			// keep-alive ping to notice. Retry on another one.
			poison();
			if (responseCode === undefined || responseCode < 300) {
				return undefined;
			}
			const error = errorBody.parse(responseCode, responseHeaders, true);
			handleServerError(error);
			if (!stream.closed) {
				stream.close(NGHTTP2_CANCEL);
			}
			return error;
		};

		// Capture HTTP response status and headers
		stream.on("response", (headers) => {
			if (this.closed || this.terminalError) {
				return;
			}
			responseCode = headers[":status"] ?? 500;
			responseHeaders = headers;
			if (!responseNotified && this.onResponse) {
				responseNotified = true;
				const requestId = parseS2sRequestId(headers);
				notifyResponse(this.onResponse, {
					operation: this.operation,
					...(this.basin !== undefined ? { basin: this.basin } : {}),
					stream: this.streamName,
					attempt,
					status: Number(responseCode),
					...(requestId !== undefined ? { requestId } : {}),
				});
				if (this.closed || this.terminalError) {
					return;
				}
			}
			if (responseCode === 200) {
				if (!validSessionEncoding(headers)) {
					safeError(
						new ProtocolError("Unexpected HTTP encoding on s2s response"),
					);
					stream.close(NGHTTP2_CANCEL);
				} else {
					this.onTimeoutReset?.();
				}
				return;
			}
			this.rejecting = true;
			if (responseCode < 300 || responseCode >= 600) {
				safeError(
					new ProtocolError(
						`Expected 200 OK for s2s append session, got ${responseCode}`,
					),
				);
				stream.close(NGHTTP2_CANCEL);
			}
		});

		// Handle incoming data (acks or error response)
		const processChunk = (chunk: Buffer) => {
			if (this.closed || this.terminalError) {
				return;
			}
			try {
				// Check for HTTP-level errors first (before s2s frame parsing)
				if (responseCode !== undefined && responseCode >= 300) {
					if (!errorBody.push(chunk)) {
						finalizeHttpError(responseCode, true);
					}
					return;
				}

				this.parser.push(chunk);

				let frame = this.parser.parseFrame();
				while (frame) {
					if (frame.terminal) {
						handleServerError(
							parseTerminalFrameError(
								frame.statusCode,
								frame.body,
								responseHeaders,
							),
						);
						stream.close();
						return;
					} else {
						// The first advice poisons the pooled connection immediately,
						// so no new stream reuses a connection pinned to the draining
						// server, whatever this session goes on to do.
						if (frame.reconnectAdvised && !this.reconnectAdvised) {
							this.reconnectAdvised = true;
							poison();
							if (this.advisedReconnects.shouldReconnect()) {
								this.advisedReconnects.record();
								debug("reconnect advised, draining append session");
							} else {
								this.reconnectDeclined = true;
							}
						}
						const ackBytes = decodeFrameBody(frame, this.compression);
						const protoAck = fromBinary(Proto.AppendAckSchema, ackBytes);
						const ack = protoAppendAckToJson(protoAck);

						// Resolve the pending ack promise (FIFO)
						const pending = this.pendingAcks.shift();
						if (!pending)
							throw new ProtocolError("Append ack with no batch in flight");
						receivedAck = true;
						pending.resolve(ok(ack));
						if (this.reconnectAdvised && !this.reconnectDeclined) {
							// The server may wait for the request to end before sending more acks.
							if (!stream.writableEnded) stream.end();
							if (this.pendingAcks.length === 0) this.onIdleEnd?.();
						}
					}
					frame = this.parser.parseFrame();
				}
			} catch (error) {
				safeError(
					error instanceof S2Error
						? error
						: new ProtocolError("Invalid s2s append acknowledgement"),
				);
				stream.close(NGHTTP2_CANCEL);
			}
		};

		stream.on("data", processChunk);

		stream.on("end", () => {
			if (this.closed || this.terminalError) {
				return;
			}
			if (responseCode !== undefined && responseCode >= 300) {
				const bodyTruncated =
					isUnprocessedByGoaway() ||
					stream.rstCode !== NGHTTP2_NO_ERROR ||
					stream.aborted;
				finalizeHttpError(responseCode, bodyTruncated);
			} else if (
				responseCode === 200 &&
				!isUnprocessedByGoaway() &&
				!stream.aborted &&
				stream.rstCode === NGHTTP2_NO_ERROR
			) {
				safeError(new ConnectionLostError("Append response ended"));
			}
		});

		stream.on("error", (streamErr: Error) => {
			if (this.closed || this.terminalError) {
				return;
			}
			if (responseCode !== undefined && responseCode >= 300) {
				finalizeHttpError(responseCode, true);
				return;
			}
			const error = http2StreamError(stream, isUnprocessedByGoaway, streamErr);
			queueMicrotask(() => safeError(error));
		});

		stream.on("close", () => {
			if (this.closed || this.terminalError) {
				return;
			}
			if (responseCode !== undefined && responseCode >= 300) {
				const bodyTruncated =
					isUnprocessedByGoaway() ||
					stream.rstCode !== NGHTTP2_NO_ERROR ||
					stream.aborted ||
					!stream.readableEnded;
				finalizeHttpError(responseCode, bodyTruncated);
				return;
			}
			// Capture reset / GOAWAY state synchronously before teardown.
			const error =
				isUnprocessedByGoaway() || stream.rstCode !== NGHTTP2_NO_ERROR
					? http2StreamError(stream, isUnprocessedByGoaway)
					: new ConnectionLostError("Append stream closed");
			queueMicrotask(() => safeError(error));
		});
	}

	/**
	 * Send a batch and wait for ack. Returns AppendResult (never throws).
	 * Pipelined: multiple sends can be in-flight; acks resolve FIFO.
	 */
	private async sendBatch(
		input: Types.AppendInput,
		onSend: () => void,
	): Promise<AppendResult> {
		if (this.closed) {
			return err(appendSessionClosedError());
		}
		if (this.reconnectAdvised && !this.reconnectDeclined) {
			// Refuse the advised stream without writing, so the retry layer can
			// resubmit on a fresh session with no risk of duplication.
			return err(reconnectAdvisedError());
		}
		if (this.terminalError) {
			return err(this.terminalError);
		}
		if (this.rejecting) {
			// A non-2xx HTTP status already arrived and its error body is still
			// being read. Do not write or mark this batch sent; resolve it once
			// the buffered error finishes.
			return new Promise((resolve) => {
				this.pendingAcks.push({
					resolve,
					batchSize: input.meteredBytes,
				});
			});
		}
		if (!this.http2Stream || this.http2Stream.closed) {
			return err(
				new ConnectionLostError("HTTP/2 stream is not open", {
					noSideEffects: true,
				}),
			);
		}

		const protoBytes = encodeProtoAppendInput(input);
		if (protoBytes.byteLength > MAX_FRAME_PAYLOAD_BYTES) {
			return err(new ProtocolError("Append exceeds the s2s frame limit"));
		}
		const body = compressIfSmaller(protoBytes, this.compression);
		const frame = frameMessage({
			terminal: false,
			compression: body === protoBytes ? "none" : this.compression,
			body,
		});

		// Track pending ack - this promise resolves when the ack is received (FIFO)
		return new Promise((resolve) => {
			this.pendingAcks.push({
				resolve,
				batchSize: input.meteredBytes,
			});

			// Send the frame (pipelined - non-blocking)
			onSend();
			this.http2Stream!.write(frame, (writeErr) => {
				if (writeErr) {
					// Remove from pending acks on write error
					this.pendingAcks.removeFirst((p) => p.resolve === resolve);
					// Resolve with error result
					resolve(
						err(
							this.terminalError ??
								http2StreamError(
									this.http2Stream!,
									this.isUnprocessedByGoaway,
									writeErr,
								),
						),
					);
				}
				// Write completed successfully - promise resolves later when ack is received
			});
		});
	}

	/**
	 * Close the append session.
	 * Fails pending appends and cancels the stream, rather than waiting for
	 * acks: the retry layer closes a session either once every append is
	 * acknowledged, or to abandon a stalled attempt. `cancel` resets the
	 * stream even with no pending acks, so the server cannot hold it open.
	 * Never throws - returns CloseResult.
	 */
	async close(options?: { cancel?: boolean }): Promise<CloseResult> {
		try {
			this.closed = true;
			this.abortController.abort();

			// Wait for any in-flight lazy initialization to finish. Otherwise a
			// concurrent initializeStream() can open and assign the HTTP/2 stream
			// after close() has already returned, orphaning it and permanently
			// holding a pool slot (activeStreams only decrements on stream close).
			// initPromise is only set by submit(), so if it's unset no stream was
			// ever opened and there is nothing to await.
			if (this.initPromise) {
				await this.initPromise.catch(() => {});
			}

			const abandoned = this.pendingAcks.length > 0;
			if (abandoned) {
				const error = abortedError("Append session closed with pending acks");
				for (const pending of this.pendingAcks) {
					pending.resolve(err(error));
				}
				this.pendingAcks.clear();
			}

			// Client doesn't send a terminal frame for a clean close; reset the
			// stream instead if acks were abandoned or the caller cancels.
			if (this.http2Stream && !this.http2Stream.closed) {
				if (abandoned || options?.cancel) {
					this.http2Stream.close(NGHTTP2_CANCEL);
				} else {
					this.http2Stream.end();
				}
			}

			return okClose();
		} catch (error) {
			return errClose(s2Error(error));
		}
	}

	takeStalledHttpError(): S2Error | undefined {
		return this.stalledHttpErrorFn?.();
	}

	/**
	 * Submit an append request to the session.
	 * Returns AppendResult (never throws).
	 * Pipelined: multiple submits can be in-flight; acks resolve FIFO.
	 */
	async submit(
		input: Types.AppendInput,
		onSend: () => void,
		attempt: number,
	): Promise<AppendResult> {
		// Validate closed state
		if (this.closed) {
			return err(appendSessionClosedError());
		}

		// Lazy initialize HTTP/2 stream on first submit
		if (!this.initPromise) {
			this.initPromise = this.initializeStream(attempt);
		}

		try {
			await this.initPromise;
		} catch (initErr) {
			return err(s2Error(initErr));
		}

		// Validate batch size limits
		// Note: This should already be validated by AppendInput.create(), but we check defensively
		if (input.records.length > MAX_APPEND_RECORDS) {
			return err(
				new ValidationError(
					`Batch of ${input.records.length} exceeds maximum batch size of ${MAX_APPEND_RECORDS} records`,
				),
			);
		}

		if (input.meteredBytes > MAX_APPEND_BYTES) {
			return err(
				new ValidationError(
					`Batch size ${input.meteredBytes} bytes exceeds maximum of 1 MiB (${MAX_APPEND_BYTES} bytes)`,
				),
			);
		}

		return this.sendBatch(input, onSend);
	}
}

/**
 * Convert protobuf StreamPosition to API StreamPosition (internal use)
 */
function convertStreamPosition(
	proto: Proto.StreamPosition,
): API.StreamPosition {
	return {
		seq_num: bigintToSafeNumber(proto.seqNum, "StreamPosition.seqNum"),
		timestamp: bigintToSafeNumber(proto.timestamp, "StreamPosition.timestamp"),
	};
}
