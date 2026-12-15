/**
 * S2S HTTP/2 transport for Node.js
 * Uses the s2s binary protocol over HTTP/2 for efficient streaming
 *
 * This file should only be imported in Node.js environments
 */

import type { OutgoingHttpHeaders } from "node:http";
import type { ClientHttp2Stream } from "node:http2";
import createDebug from "debug";

/** Type for ReadableStream with optional async iterator support. */
type ReadableStreamWithAsyncIterator<T> = ReadableStream<T> & {
	[Symbol.asyncIterator]?: () => AsyncIterableIterator<T>;
};

import type { S2RequestOptions } from "../../../../common.js";
import {
	abortedError,
	appendSessionClosedError,
	isHotServer,
	isRepresentableJsonUint,
	isServerDraining,
	makeAppendPreconditionError,
	makeServerError,
	RangeNotSatisfiableError,
	reconnectAdvisedError,
	requestTimeoutError,
	S2Error,
	s2Error,
} from "../../../../error.js";
import type * as API from "../../../../generated/index.js";
import * as Proto from "../../../../generated/proto/s2.js";
import { fromAPIStreamPosition } from "../../../../internal/mappers.js";
import type * as Types from "../../../../types.js";
import { S2_ENCRYPTION_KEY_HEADER } from "../../../encryption.js";
import { FifoQueue } from "../../../queue.js";
import { AdvisedReconnects } from "../../../reconnect.js";
import * as Redacted from "../../../redacted.js";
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
import { OpenSessions } from "../../open-sessions.js";
import { DEFAULT_USER_AGENT } from "../../runtime.js";
import type {
	AppendRecord,
	AppendSession,
	AppendSessionOptions,
	ReadArgs,
	ReadBatchSession,
	ReadRecord,
	ReadSession,
	SessionTransport,
	TransportAppendSession,
	TransportConfig,
	TransportReadEvent,
	TransportReadSession,
} from "../../types.js";
import {
	bigintToSafeNumber,
	convertProtoRecord,
	encodeProtoAppendInput,
} from "../proto.js";
import {
	acceptEncodingHeader,
	assertCompressionSupported,
	compressFrameBody,
	decompressFrameBody,
} from "./compression.js";
import {
	type CompressionType,
	frameMessage,
	S2SFrameParser,
} from "./framing.js";
import { type PooledStream, sharedConnectionPool } from "./pool.js";

const debug = createDebug("s2:s2s");

const COMPRESSION_THRESHOLD_BYTES = 1024;
const MAX_ERROR_BODY_BYTES = 64 * 1024;

// `http2.constants.NGHTTP2_*`; node:http2 is only imported for types here.
const NGHTTP2_NO_ERROR = 0x0;
const NGHTTP2_REFUSED_STREAM = 0x7;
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

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Decode an error response body according to its `content-encoding` header(s).
 * Per `C6` and RFC 9110 §8.4, accepts only `identity` and the configured
 * `compression` algorithm (never `"none"`), applying stacked codings in
 * reverse order and bounding every decompression step to `MAX_ERROR_BODY_BYTES`.
 * Returns `undefined` on any disallowed, malformed, corrupt, or oversized body.
 */
function decodeErrorBody(
	body: Uint8Array,
	headers: Record<string, unknown> | undefined,
	compression: CompressionType,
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
	const codings: string[] = [];
	for (const value of values) {
		for (const part of value.split(",")) {
			const coding = part.trim().toLowerCase();
			if (!coding) {
				return undefined;
			}
			if (
				coding !== "identity" &&
				(compression === "none" || coding !== compression)
			) {
				return undefined;
			}
			codings.push(coding);
		}
	}
	let bytes = body;
	for (let i = codings.length - 1; i >= 0; i--) {
		if (codings[i] === "identity") {
			continue;
		}
		try {
			bytes = decompressFrameBody(bytes, compression, MAX_ERROR_BODY_BYTES);
		} catch {
			return undefined;
		}
	}
	return bytes;
}

function parseHttpError(
	kind: "read" | "append",
	status: number,
	body: Uint8Array | undefined,
	headers?: Record<string, unknown>,
	compression: CompressionType = "none",
): S2Error {
	let rawText: string | undefined;
	let parsed: unknown;
	if (body && body.byteLength > 0) {
		const bytes = decodeErrorBody(body, headers, compression);
		if (bytes && bytes.byteLength > 0) {
			try {
				const decoded = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
				if (decoded.trim().length > 0) {
					rawText = decoded;
					try {
						parsed = JSON.parse(decoded);
					} catch {
						// Non-JSON body text is preserved in `rawText`.
					}
				}
			} catch {
				// Invalid UTF-8 falls back to a status-only server error (E2).
			}
		}
	}
	const retryAfter = singleHeader(headers, "retry-after-ms");
	const responseLike = {
		status,
		headers:
			typeof retryAfter === "string"
				? {
						get: (name: string) =>
							name.toLowerCase() === "retry-after-ms" ? retryAfter : null,
					}
				: undefined,
	};
	if (kind === "read" && status === 416 && isPlainObject(parsed)) {
		const tail = parsed.tail;
		if (
			isPlainObject(tail) &&
			isRepresentableJsonUint(tail.seq_num) &&
			isRepresentableJsonUint(tail.timestamp)
		) {
			return new RangeNotSatisfiableError({
				status,
				code: typeof parsed.code === "string" ? parsed.code : undefined,
				tail: fromAPIStreamPosition({
					seq_num: tail.seq_num,
					timestamp: tail.timestamp,
				}),
			});
		}
	}
	if (kind === "append" && status === 412) {
		return makeAppendPreconditionError(status, parsed, responseLike, rawText);
	}
	const fallbackPayload =
		isPlainObject(parsed) && ("message" in parsed || "code" in parsed)
			? parsed
			: rawText;
	return makeServerError(responseLike, fallbackPayload);
}

/**
 * Parse an s2s terminal frame (`s2s.md`, `E2`, `T9`).
 * Terminal frames only carry HTTP error status codes (`300`–`599`); any other
 * status code is a non-retryable protocol error.
 */
function parseTerminalFrameError(
	kind: "read" | "append",
	statusCode: number | undefined,
	body: Uint8Array,
): S2Error {
	if (typeof statusCode === "number" && statusCode >= 300 && statusCode < 600) {
		return parseHttpError(kind, statusCode, body);
	}
	return new S2Error({
		message: `Unexpected status code in terminal frame: ${statusCode}`,
		code: "INVALID_RESPONSE",
		status: 0,
		origin: "sdk",
	});
}

function createErrorBuffer(
	kind: "read" | "append",
	compression: CompressionType,
) {
	const chunks: Buffer[] = [];
	let bytes = 0;
	let overflow = false;
	return {
		push(chunk: Buffer): boolean {
			if (overflow) return false;
			if (bytes + chunk.byteLength > MAX_ERROR_BODY_BYTES) {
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
			return parseHttpError(kind, status, body, headers, compression);
		},
	};
}

/**
 * Normalize an HTTP/2 stream failure into a retryable S2Error while preserving
 * RFC 9113 definite no-side-effects guarantees (`NGHTTP2_REFUSED_STREAM` and
 * streams above a peer `GOAWAY` `lastStreamID`).
 */
function http2StreamError(
	stream: ClientHttp2Stream,
	isUnprocessedByGoaway: () => boolean,
	cause?: unknown,
): S2Error {
	if (cause instanceof S2Error) {
		return cause;
	}
	if (isUnprocessedByGoaway()) {
		return new S2Error({
			message: `HTTP/2 stream ${stream.id} was not processed by server (GOAWAY)`,
			code: "ERR_HTTP2_GOAWAY_SESSION",
			status: 502,
			origin: "sdk",
		});
	}
	if (stream.rstCode === NGHTTP2_REFUSED_STREAM) {
		return new S2Error({
			message: "HTTP/2 stream refused by server (NGHTTP2_REFUSED_STREAM)",
			code: "NGHTTP2_REFUSED_STREAM",
			status: 502,
			origin: "sdk",
		});
	}
	if (cause !== undefined) {
		const normalized = s2Error(cause);
		if (normalized.status !== 0 || stream.rstCode === NGHTTP2_NO_ERROR) {
			return normalized;
		}
	}
	return new S2Error({
		message: `HTTP/2 stream closed with error code ${stream.rstCode}`,
		code: "ERR_HTTP2_STREAM_ERROR",
		status: 502,
		origin: "sdk",
	});
}

/** S2 never redirects, so a 3xx response fails the attempt. */
function redirectError(status: number): S2Error | undefined {
	if (status >= 300 && status < 400) {
		return new S2Error({
			message: "unexpected HTTP redirect",
			status,
			origin: "server",
		});
	}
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
type OpenH2Stream = (headers: OutgoingHttpHeaders) => Promise<PooledStream>;

export class S2STransport implements SessionTransport {
	private readonly transportConfig: TransportConfig;
	private readonly compression: CompressionType;
	private readonly endpointOrigin: string;
	private readonly sessions = new OpenSessions();
	private attached = false;
	private closed = false;
	private closingPromise?: Promise<void>;

	constructor(config: TransportConfig) {
		const { streamConfig: rawStreamConfig, ...restConfig } = config;
		const streamConfig = resolveStreamConfig(rawStreamConfig);
		this.transportConfig =
			streamConfig !== undefined ? { ...restConfig, streamConfig } : restConfig;
		this.compression = config.compression ?? "none";
		this.endpointOrigin = new URL(config.baseUrl).origin;
	}

	async makeAppendSession(
		stream: string,
		sessionOptions?: AppendSessionOptions,
		requestOptions?: S2RequestOptions,
	): Promise<AppendSession> {
		const snapshotOptions = sessionOptions ? { ...sessionOptions } : undefined;
		await assertCompressionSupported(this.compression);
		const advisedReconnects = new AdvisedReconnects();
		return AppendSessionImpl.create(
			() => {
				return S2SAppendSession.create(
					this.transportConfig.baseUrl,
					this.transportConfig.accessToken,
					stream,
					(headers) => this.openH2Stream(headers),
					this.transportConfig.basinName,
					this.transportConfig.encryptionKey,
					this.transportConfig.streamConfig,
					this.compression,
					advisedReconnects,
				);
			},
			snapshotOptions,
			this.transportConfig.retry,
			stream, // Pass stream name for debug context
			{ signal: requestOptions?.signal, sessions: this.sessions },
		);
	}

	private readSessionGenerator<Format extends "string" | "bytes">(
		stream: string,
		advisedReconnects: AdvisedReconnects,
	) {
		const rawRequestTimeout =
			this.transportConfig.retry?.requestTimeoutMillis ??
			this.transportConfig.requestTimeoutMillis;
		const requestTimeoutMillis =
			typeof rawRequestTimeout === "number" && !Number.isNaN(rawRequestTimeout)
				? Math.max(0, rawRequestTimeout)
				: DEFAULT_RETRY_CONFIG.requestTimeoutMillis;
		return (myArgs: ReadArgs<Format>) =>
			S2SReadSession.create(
				this.transportConfig.baseUrl,
				this.transportConfig.accessToken,
				stream,
				myArgs,
				(headers) => this.openH2Stream(headers),
				this.transportConfig.basinName,
				this.transportConfig.encryptionKey,
				this.transportConfig.streamConfig,
				this.compression,
				advisedReconnects,
				requestTimeoutMillis,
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
			this.readSessionGenerator<Format>(stream, advisedReconnects),
			snapshotArgs,
			this.transportConfig.retry,
			{ signal: options?.signal, sessions: this.sessions },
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
			this.readSessionGenerator<Format>(stream, advisedReconnects),
			snapshotArgs,
			this.transportConfig.retry,
			{ signal: options?.signal, sessions: this.sessions },
		);
	}

	/** Open an HTTP/2 stream through the shared connection pool. */
	private openH2Stream(headers: OutgoingHttpHeaders) {
		// Retries may fire after close(); re-attaching then would leak the pool entry.
		if (this.closed) {
			throw new S2Error({
				message: "S2STransport is closed",
				status: 400,
				origin: "sdk",
			});
		}
		if (!this.attached) {
			sharedConnectionPool.attach(
				this.endpointOrigin,
				this.transportConfig.http2,
			);
			this.attached = true;
		}
		return sharedConnectionPool.request(this.endpointOrigin, headers, {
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
				await sharedConnectionPool.detach(
					this.endpointOrigin,
					this.transportConfig.http2,
				);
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
		);
	}

	private constructor(
		private streamName: string,
		private args: ReadArgs<Format> | undefined,
		private authToken: Redacted.Redacted,
		private url: URL,
		private openH2Stream: OpenH2Stream,
		private basinName?: string,
		private encryptionKey?: Redacted.Redacted<string>,
		private streamConfig?: Types.StreamConfig,
		private compression: CompressionType = "none",
		private advisedReconnects: AdvisedReconnects = new AdvisedReconnects(),
		private requestTimeoutMillis: number = DEFAULT_RETRY_CONFIG.requestTimeoutMillis,
	) {
		const parser = new S2SFrameParser();
		const textDecoder = new TextDecoder();
		let http2Stream: ClientHttp2Stream | undefined;
		let controllerClosed = false;
		// Track timeout for detecting when server stops sending data
		const TAIL_TIMEOUT_MS = 20000; // 20 seconds
		let timeoutTimer: NodeJS.Timeout | undefined;
		const markControllerClosed = (rstCode?: number) => {
			if (controllerClosed) return false;
			controllerClosed = true;
			if (timeoutTimer) {
				clearTimeout(timeoutTimer);
				timeoutTimer = undefined;
			}
			// An ended session can't be cancelled later, so release the stream
			// now: a graceful close of its connection waits for it.
			if (http2Stream && !http2Stream.closed) {
				if (rstCode !== undefined) {
					http2Stream.close(rstCode);
				} else {
					http2Stream.close();
				}
			}
			return true;
		};

		super({
			start: async (controller) => {
				let responseCode: number | undefined;
				let responseHeaders: Record<string, unknown> | undefined;
				const errorBody = createErrorBuffer("read", compression);
				let poisonConnection: (() => void) | undefined;

				const safeClose = () => {
					if (markControllerClosed()) {
						try {
							controller.close();
						} catch {
							// Controller may already be closed, ignore
						}
					}
				};
				const safeError = (err: unknown, rstCode?: number) => {
					if (markControllerClosed(rstCode)) {
						// Convert error to S2Error and enqueue as error result
						controller.enqueue({ ok: false, error: s2Error(err) });
						controller.close();
					}
				};
				const handleServerError = (error: S2Error, rstCode?: number) => {
					if (controllerClosed) {
						return;
					}
					if (isServerDraining(error)) {
						poisonConnection?.();
						this.advisedReconnects.record();
					} else if (isHotServer(error)) {
						poisonConnection?.();
					}
					safeError(error, rstCode);
				};
				const finalizeHttpError = (
					status: number,
					truncated = false,
					rstCode?: number,
				) => {
					if (controllerClosed) {
						return;
					}
					handleServerError(
						errorBody.parse(status, responseHeaders, truncated),
						rstCode,
					);
				};

				// Handshake & non-2xx error body deadline (`T7b`).
				const startRequestTimeoutTimer = () => {
					if (timeoutTimer) {
						clearTimeout(timeoutTimer);
					}
					timeoutTimer = setTimeout(() => {
						if (controllerClosed) {
							return;
						}
						if (responseCode !== undefined && responseCode >= 400) {
							poisonConnection?.();
							finalizeHttpError(responseCode, true, NGHTTP2_CANCEL);
							return;
						}
						debug("read handshake timeout detected");
						poisonConnection?.();
						safeError(
							requestTimeoutError(requestTimeoutMillis),
							NGHTTP2_CANCEL,
						);
					}, requestTimeoutMillis);
				};

				// Heartbeat/tail deadline once HTTP 200 session is established (`T7d`).
				const resetTimeoutTimer = () => {
					if (timeoutTimer) {
						clearTimeout(timeoutTimer);
					}
					timeoutTimer = setTimeout(() => {
						if (controllerClosed) {
							return;
						}
						const timeoutError = new S2Error({
							message: `No tail received for ${TAIL_TIMEOUT_MS / 1000}s`,
							status: 408, // Request Timeout
							code: "TIMEOUT",
						});
						debug("tail timeout detected");
						safeError(timeoutError, NGHTTP2_CANCEL);
					}, TAIL_TIMEOUT_MS);
				};

				try {
					startRequestTimeoutTimer();

					const { as } = args ?? {};
					const queryString = readQueryString(args);
					const path = `${recordsPath(url, streamName)}${queryString ? `?${queryString}` : ""}`;

					const acceptEncoding = await acceptEncodingHeader(compression);
					if (controllerClosed) {
						return;
					}
					const { stream, poison, isUnprocessedByGoaway } = await openH2Stream({
						":method": "GET",
						":path": path,
						":scheme": url.protocol.slice(0, -1),
						":authority": url.host,
						"user-agent": DEFAULT_USER_AGENT,
						authorization: `Bearer ${Redacted.value(authToken)}`,
						accept: "application/protobuf",
						"content-type": "s2s/proto",
						...(acceptEncoding ? { "accept-encoding": acceptEncoding } : {}),
						...(basinName ? { "s2-basin": basinName } : {}),
						...(encryptionKey
							? {
									[S2_ENCRYPTION_KEY_HEADER]: Redacted.value(encryptionKey),
								}
							: {}),
						...streamConfigHeaders(streamConfig),
					});

					http2Stream = stream;
					poisonConnection = poison;
					let declinedAdvice = false;
					if (controllerClosed) {
						stream.close();
						return;
					}
					// GET carries no request body; Node ends it implicitly, while Bun
					// leaves the writable half open and marks the stream aborted when
					// the server closes the response.
					if (!stream.writableEnded) {
						stream.end();
					}

					stream.on("response", (headers) => {
						if (controllerClosed) {
							return;
						}
						// Cache the status and headers.
						// This informs whether we should attempt to parse s2s frames in the "data" handler.
						responseCode = headers[":status"] ?? 500;
						responseHeaders = headers;
						if (responseCode === 200) {
							resetTimeoutTimer();
							return;
						}
						const redirect = redirectError(responseCode);
						if (redirect) {
							safeError(redirect, NGHTTP2_CANCEL);
							return;
						}
						if (responseCode < 400 || responseCode >= 600) {
							safeError(
								new S2Error({
									message: `Expected 200 OK for s2s read session, got ${responseCode}`,
									code: "INVALID_RESPONSE",
									status: 0,
									origin: "sdk",
								}),
								NGHTTP2_CANCEL,
							);
						}
					});

					stream.on("error", (err) => {
						if (controllerClosed) {
							return;
						}
						if (responseCode !== undefined && responseCode >= 400) {
							finalizeHttpError(responseCode, true);
							return;
						}
						safeError(http2StreamError(stream, isUnprocessedByGoaway, err));
					});

					const processChunk = (chunk: Buffer) => {
						if (controllerClosed) return;
						try {
							if (responseCode !== undefined && responseCode >= 400) {
								if (!errorBody.push(chunk)) {
									finalizeHttpError(responseCode, true, NGHTTP2_CANCEL);
								}
								return;
							}
							// Buffer already extends Uint8Array in Node.js, no need to convert
							parser.push(chunk);

							let frame = parser.parseFrame();
							while (frame) {
								if (frame.terminal) {
									handleServerError(
										parseTerminalFrameError(
											"read",
											frame.statusCode,
											frame.body,
										),
									);
									return;
								} else {
									try {
										const batchBytes =
											frame.compression === "none"
												? frame.body
												: decompressFrameBody(frame.body, frame.compression);
										const protoBatch = Proto.ReadBatch.fromBinary(batchBytes);

										resetTimeoutTimer();

										let tail: API.StreamPosition | undefined;
										if (protoBatch.tail) {
											tail = convertStreamPosition(protoBatch.tail);
											this._lastObservedTail = tail;
											debug("received tail");
										}

										const records = protoBatch.records.map((record) => {
											const converted = this.convertRecord(
												record,
												as ?? ("string" as Format),
												textDecoder,
											);

											return converted;
										});

										controller.enqueue({
											ok: true,
											batch: { records, ...(tail ? { tail } : {}) },
										});

										// Checked after delivery so the resume position already
										// accounts for this batch. Poisoning here rather than on
										// reconnect keeps the pool clean whatever the retry layer
										// goes on to do.
										if (frame.reconnectAdvised && !declinedAdvice) {
											poison();
											if (this.advisedReconnects.shouldReconnect()) {
												this.advisedReconnects.record();
												debug("reconnect advised, ending read session");
												safeError(reconnectAdvisedError());
												return;
											}
											declinedAdvice = true;
										}
									} catch (err) {
										safeError(
											new S2Error({
												message: `Failed to parse ReadBatch: ${err}`,
												status: 500,
												origin: "sdk",
											}),
										);
									}
								}

								frame = parser.parseFrame();
							}
						} catch (error) {
							safeError(
								error instanceof S2Error
									? error
									: new S2Error({
											message: `Failed to process read data: ${error}`,
											status: 500,
											origin: "sdk",
										}),
							);
						}
					};

					stream.on("data", processChunk);

					stream.on("end", () => {
						if (controllerClosed) {
							return;
						}
						if (responseCode !== undefined && responseCode >= 400) {
							const bodyTruncated =
								isUnprocessedByGoaway() ||
								stream.rstCode !== NGHTTP2_NO_ERROR ||
								stream.aborted;
							finalizeHttpError(responseCode, bodyTruncated);
							return;
						}
						if (
							isUnprocessedByGoaway() ||
							stream.rstCode !== NGHTTP2_NO_ERROR
						) {
							debug("stream reset code=%d", stream.rstCode);
							safeError(http2StreamError(stream, isUnprocessedByGoaway));
						}
					});

					stream.on("close", () => {
						if (controllerClosed) {
							return;
						}
						if (responseCode !== undefined && responseCode >= 400) {
							const bodyTruncated =
								isUnprocessedByGoaway() ||
								stream.rstCode !== NGHTTP2_NO_ERROR ||
								stream.aborted ||
								!stream.readableEnded;
							finalizeHttpError(responseCode, bodyTruncated);
							return;
						}
						if (
							isUnprocessedByGoaway() ||
							stream.rstCode !== NGHTTP2_NO_ERROR
						) {
							debug("stream closed with reset code=%d", stream.rstCode);
							safeError(http2StreamError(stream, isUnprocessedByGoaway));
						} else if (parser.hasData()) {
							safeError(
								new S2Error({
									message: "Stream closed with unparsed data remaining",
									status: 500,
									code: "STREAM_CLOSED_PREMATURELY",
									origin: "sdk",
								}),
							);
						} else if (responseCode === undefined) {
							safeError(
								new S2Error({
									message:
										"Stream closed before response headers were received",
									status: 502,
									code: "STREAM_CLOSED_PREMATURELY",
									origin: "sdk",
								}),
							);
						} else {
							safeClose();
						}
					});
				} catch (err) {
					safeError(err);
				}
			},
			cancel: async () => {
				markControllerClosed();
			},
		});
	}

	/**
	 * Convert a protobuf SequencedRecord to the requested format
	 */
	private convertRecord(
		record: {
			seqNum?: bigint;
			timestamp?: bigint;
			headers?: Array<{ name?: Uint8Array; value?: Uint8Array }>;
			body?: Uint8Array;
		},
		format: Format,
		textDecoder: TextDecoder,
	): ReadRecord<Format> {
		return convertProtoRecord(record, format, textDecoder);
	}

	async [Symbol.asyncDispose]() {
		await this.cancel("disposed");
	}

	// Polyfill for older browsers / Node.js environments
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
	private reconnectAdvised = false;
	private reconnectDeclined = false;
	private rejecting = false;
	private terminalError?: S2Error;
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
	) {
		// No stream setup
		// Initialization happens lazily on first submit
	}

	private async initializeStream(): Promise<void> {
		const url = new URL(this.baseUrl);

		const path = recordsPath(url, this.streamName);

		const acceptEncoding = await acceptEncodingHeader(this.compression);
		const { stream, poison, isUnprocessedByGoaway } = await this.openH2Stream({
			":method": "POST",
			":path": path,
			":scheme": url.protocol.slice(0, -1),
			":authority": url.host,
			"user-agent": DEFAULT_USER_AGENT,
			authorization: `Bearer ${Redacted.value(this.authToken)}`,
			"content-type": "s2s/proto",
			accept: "application/protobuf",
			...(acceptEncoding ? { "accept-encoding": acceptEncoding } : {}),
			...(this.basinName ? { "s2-basin": this.basinName } : {}),
			...(this.encryptionKey
				? {
						[S2_ENCRYPTION_KEY_HEADER]: Redacted.value(this.encryptionKey),
					}
				: {}),
			...streamConfigHeaders(this.streamConfig),
		});

		this.http2Stream = stream;
		this.isUnprocessedByGoaway = isUnprocessedByGoaway;

		let responseCode: number | undefined;
		let responseHeaders: Record<string, unknown> | undefined;
		const errorBody = createErrorBuffer("append", this.compression);

		const safeError = (error: unknown) => {
			if (this.terminalError) {
				return;
			}
			const normalized = s2Error(error);
			this.terminalError = normalized;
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
			if (isServerDraining(error)) {
				poison();
				if (!this.reconnectAdvised || this.reconnectDeclined) {
					this.advisedReconnects.record();
				}
			} else if (isHotServer(error)) {
				poison();
			}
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
			if (
				this.closed ||
				this.terminalError ||
				responseCode === undefined ||
				responseCode < 400
			) {
				return undefined;
			}
			poison();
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
			if (responseCode === 200) {
				return;
			}
			this.rejecting = true;
			const redirect = redirectError(responseCode);
			if (redirect) {
				safeError(redirect);
				stream.close(NGHTTP2_CANCEL);
				return;
			}
			if (responseCode < 400 || responseCode >= 600) {
				safeError(
					new S2Error({
						message: `Expected 200 OK for s2s append session, got ${responseCode}`,
						code: "INVALID_RESPONSE",
						status: 0,
						origin: "sdk",
					}),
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
				if (responseCode !== undefined && responseCode >= 400) {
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
							parseTerminalFrameError("append", frame.statusCode, frame.body),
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
						// Parse AppendAck
						try {
							const ackBytes =
								frame.compression === "none"
									? frame.body
									: decompressFrameBody(frame.body, frame.compression);
							const protoAck = Proto.AppendAck.fromBinary(ackBytes);
							const ack = convertAppendAck(protoAck);

							// Resolve the pending ack promise (FIFO)
							const pending = this.pendingAcks.shift();
							if (pending) {
								pending.resolve(ok(ack));
							}
							if (this.pendingAcks.length === 0) {
								// Everything submitted was acknowledged; half-close so the
								// draining server can end the response cleanly.
								if (
									this.reconnectAdvised &&
									!this.reconnectDeclined &&
									!stream.writableEnded
								) {
									stream.end();
								}
							}
						} catch (parseErr) {
							queueMicrotask(() =>
								safeError(
									new S2Error({
										message: `Failed to parse AppendAck: ${parseErr}`,
										status: 500,
									}),
								),
							);
						}
					}

					frame = this.parser.parseFrame();
				}
			} catch (error) {
				queueMicrotask(() => safeError(error));
			}
		};

		stream.on("data", processChunk);

		stream.on("end", () => {
			if (this.closed || this.terminalError) {
				return;
			}
			if (responseCode !== undefined && responseCode >= 400) {
				const bodyTruncated =
					isUnprocessedByGoaway() ||
					stream.rstCode !== NGHTTP2_NO_ERROR ||
					stream.aborted;
				finalizeHttpError(responseCode, bodyTruncated);
			}
		});

		stream.on("error", (streamErr: Error) => {
			if (this.closed || this.terminalError) {
				return;
			}
			if (responseCode !== undefined && responseCode >= 400) {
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
			if (responseCode !== undefined && responseCode >= 400) {
				const bodyTruncated =
					isUnprocessedByGoaway() ||
					stream.rstCode !== NGHTTP2_NO_ERROR ||
					stream.aborted ||
					!stream.readableEnded;
				finalizeHttpError(responseCode, bodyTruncated);
				return;
			}
			// Stream closed - resolve any remaining pending acks with error.
			// Capture reset / GOAWAY state synchronously before teardown.
			if (
				this.pendingAcks.length > 0 ||
				isUnprocessedByGoaway() ||
				stream.rstCode !== NGHTTP2_NO_ERROR
			) {
				const error =
					isUnprocessedByGoaway() || stream.rstCode !== NGHTTP2_NO_ERROR
						? http2StreamError(stream, isUnprocessedByGoaway)
						: new S2Error({
								message: "Stream closed with pending acks",
								status: 502,
								code: "BAD_GATEWAY",
							});
				queueMicrotask(() => safeError(error));
			}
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
			// being read. Do not write or mark this batch sent (`T10`/`A6a`);
			// resolve it once the buffered error finishes.
			return new Promise((resolve) => {
				this.pendingAcks.push({
					resolve,
					batchSize: input.meteredBytes,
				});
			});
		}
		if (!this.http2Stream || this.http2Stream.closed) {
			return err(
				new S2Error({ message: "HTTP/2 stream is not open", status: 502 }),
			);
		}

		const protoBytes = encodeProtoAppendInput(input);
		const shouldCompress =
			this.compression !== "none" &&
			protoBytes.byteLength >= COMPRESSION_THRESHOLD_BYTES;
		const frameCompression: CompressionType = shouldCompress
			? this.compression
			: "none";
		const bodyBytes = shouldCompress
			? compressFrameBody(protoBytes, this.compression)
			: protoBytes;

		const frame = frameMessage({
			terminal: false,
			compression: frameCompression,
			body: bodyBytes,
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
	): Promise<AppendResult> {
		// Validate closed state
		if (this.closed) {
			return err(appendSessionClosedError());
		}

		// Lazy initialize HTTP/2 stream on first submit
		if (!this.initPromise) {
			this.initPromise = this.initializeStream();
		}

		try {
			await this.initPromise;
		} catch (initErr) {
			return err(s2Error(initErr));
		}

		// Validate batch size limits (non-retryable 400-level error)
		// Note: This should already be validated by AppendInput.create(), but we check defensively
		if (input.records.length > 1000) {
			return err(
				new S2Error({
					message: `Batch of ${input.records.length} exceeds maximum batch size of 1000 records`,
					status: 400,
					code: "INVALID_ARGUMENT",
				}),
			);
		}

		if (input.meteredBytes > 1024 * 1024) {
			return err(
				new S2Error({
					message: `Batch size ${input.meteredBytes} bytes exceeds maximum of 1 MiB (1048576 bytes)`,
					status: 400,
					code: "INVALID_ARGUMENT",
				}),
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

/**
 * Convert API StreamPosition to SDK StreamPosition (public interface)
 */
function toSDKStreamPosition(pos: API.StreamPosition): Types.StreamPosition {
	return {
		seqNum: pos.seq_num,
		timestamp: new Date(pos.timestamp),
	};
}
function convertAppendAck(proto: Proto.AppendAck): Types.AppendAck {
	if (!proto.start || !proto.end || !proto.tail) {
		throw new Error(
			"Invariant violation: AppendAck is missing required fields",
		);
	}
	return {
		start: toSDKStreamPosition(convertStreamPosition(proto.start)),
		end: toSDKStreamPosition(convertStreamPosition(proto.end)),
		tail: toSDKStreamPosition(convertStreamPosition(proto.tail)),
	};
}
