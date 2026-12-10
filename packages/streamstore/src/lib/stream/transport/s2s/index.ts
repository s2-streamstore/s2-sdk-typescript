/**
 * S2S HTTP/2 transport for Node.js
 * Uses the s2s binary protocol over HTTP/2 for efficient streaming
 *
 * This file should only be imported in Node.js environments
 */

import type { OutgoingHttpHeaders } from "node:http";
import type { ClientHttp2Stream, IncomingHttpHeaders } from "node:http2";
import createDebug from "debug";

/** Type for ReadableStream with optional async iterator support. */
type ReadableStreamWithAsyncIterator<T> = ReadableStream<T> & {
	[Symbol.asyncIterator]?: () => AsyncIterableIterator<T>;
};

import type { S2RequestOptions } from "../../../../common.js";
import {
	abortedError,
	appendSessionClosedError,
	ClientClosedError,
	ConnectionLostError,
	isServerDraining,
	ProtocolError,
	reconnectAdvisedError,
	S2Error,
	ServerError,
	s2Error,
	serverError,
	setRetryAfter,
	TimeoutError,
	transportError,
	ValidationError,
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
	RetryReadSession as ReadSessionImpl,
} from "../../../retry.js";
import { streamConfigHeaders } from "../../../stream-config.js";
import { OpenSessions } from "../../open-sessions.js";
import { DEFAULT_USER_AGENT } from "../../runtime.js";
import type {
	AppendRecord,
	AppendSession,
	AppendSessionOptions,
	ReadArgs,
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
import { S2SDecoder } from "./decode.js";
import { type CompressionType, frameMessage } from "./framing.js";
import { type PooledStream, sharedConnectionPool } from "./pool.js";

const debug = createDebug("s2:s2s");

const COMPRESSION_THRESHOLD_BYTES = 1024;

// `http2.constants.NGHTTP2_CANCEL`; node:http2 is only imported for types here.
const NGHTTP2_CANCEL = 0x8;

/** A non-2xx response to a session request, with its body so far. */
type HttpErrorResponse = {
	status: number;
	headers: IncomingHttpHeaders;
	chunks: Uint8Array[];
};

function httpErrorFrom(response: HttpErrorResponse): S2Error {
	const { status, headers, chunks } = response;
	if (status < 300 || status > 599) {
		return new ProtocolError(`unexpected HTTP status ${status}`);
	}
	const error = serverError(status, Buffer.concat(chunks));
	const retryAfter = headers["retry-after-ms"];
	// Node joins a repeated header with ", ", which the parser rejects.
	if (typeof retryAfter === "string") {
		setRetryAfter(error, retryAfter);
	}
	return error;
}

/**
 * Whether the body so far is a whole JSON value. An error is reported as soon
 * as its body is, since a stalled server may never end the response.
 */
function hasWholeBody(response: HttpErrorResponse): boolean {
	try {
		JSON.parse(Buffer.concat(response.chunks).toString("utf8"));
		return true;
	} catch {
		return false;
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
		this.transportConfig = config;
		this.compression = config.compression ?? "none";
		this.endpointOrigin = new URL(config.baseUrl).origin;
	}

	async makeAppendSession(
		stream: string,
		sessionOptions?: AppendSessionOptions,
		requestOptions?: S2RequestOptions,
	): Promise<AppendSession> {
		await assertCompressionSupported(this.compression);
		const advisedReconnects = new AdvisedReconnects();
		return AppendSessionImpl.create(
			(myOptions) => {
				return S2SAppendSession.create(
					this.transportConfig.baseUrl,
					this.transportConfig.accessToken,
					stream,
					(headers) => this.openH2Stream(headers),
					this.transportConfig.basinName,
					this.transportConfig.encryptionKey,
					this.compression,
					advisedReconnects,
					myOptions,
				);
			},
			sessionOptions,
			this.transportConfig.retry,
			stream, // Pass stream name for debug context
			{ signal: requestOptions?.signal, sessions: this.sessions },
		);
	}

	async makeReadSession<Format extends "string" | "bytes" = "string">(
		stream: string,
		args?: ReadArgs<Format>,
		options?: S2RequestOptions,
	): Promise<ReadSession<Format>> {
		await assertCompressionSupported(this.compression);
		const advisedReconnects = new AdvisedReconnects();
		return ReadSessionImpl.create(
			(myArgs) => {
				return S2SReadSession.create(
					this.transportConfig.baseUrl,
					this.transportConfig.accessToken,
					stream,
					myArgs,
					(headers) => this.openH2Stream(headers),
					this.transportConfig.basinName,
					this.transportConfig.encryptionKey,
					this.compression,
					advisedReconnects,
				);
			},
			args,
			this.transportConfig.retry,
			{ signal: options?.signal, sessions: this.sessions },
		);
	}

	/** Open an HTTP/2 stream through the shared connection pool. */
	private openH2Stream(headers: OutgoingHttpHeaders) {
		// Retries may fire after close(); re-attaching then would leak the pool entry.
		if (this.closed) {
			throw new ClientClosedError("S2STransport is closed");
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
		compression: CompressionType = "none",
		advisedReconnects: AdvisedReconnects = new AdvisedReconnects(),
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
			compression,
			advisedReconnects,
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
		private compression: CompressionType = "none",
		private advisedReconnects: AdvisedReconnects = new AdvisedReconnects(),
	) {
		const decoder = new S2SDecoder();
		const textDecoder = new TextDecoder();
		let http2Stream: ClientHttp2Stream | undefined;
		let controllerClosed = false;
		// Track timeout for detecting when server stops sending data
		const TAIL_TIMEOUT_MS = 20000; // 20 seconds
		let timeoutTimer: NodeJS.Timeout | undefined;
		const markControllerClosed = () => {
			if (controllerClosed) return false;
			controllerClosed = true;
			if (timeoutTimer) {
				clearTimeout(timeoutTimer);
				timeoutTimer = undefined;
			}
			// An ended session can't be cancelled later, so release the stream
			// now: a graceful close of its connection waits for it.
			if (http2Stream && !http2Stream.closed) {
				http2Stream.close();
			}
			return true;
		};

		super({
			start: async (controller) => {
				const safeClose = () => {
					if (markControllerClosed()) {
						try {
							controller.close();
						} catch {
							// Controller may already be closed, ignore
						}
					}
				};
				const safeError = (err: unknown) => {
					if (markControllerClosed()) {
						// Convert error to S2Error and enqueue as error result
						controller.enqueue({ ok: false, error: s2Error(err) });
						controller.close();
					}
				};

				// Helper to start/reset the timeout timer
				// Resets on every tail received, fires only if no tail for 20s
				const resetTimeoutTimer = () => {
					if (timeoutTimer) {
						clearTimeout(timeoutTimer);
					}
					timeoutTimer = setTimeout(() => {
						const timeoutError = new TimeoutError(
							`no tail received for ${TAIL_TIMEOUT_MS / 1000}s`,
						);
						debug("tail timeout detected");
						safeError(timeoutError);
					}, TAIL_TIMEOUT_MS);
				};

				try {
					// Start the timeout timer - will fire in 20s if no tail received
					resetTimeoutTimer();

					const { as } = args ?? {};
					const queryString = readQueryString(args);
					const path = `${recordsPath(url, streamName)}${queryString ? `?${queryString}` : ""}`;

					const acceptEncoding = await acceptEncodingHeader(compression);
					if (controllerClosed) {
						return;
					}
					const { stream, poison } = await openH2Stream({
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
						...streamConfigHeaders(args?.stream_config),
					});

					http2Stream = stream;
					let declinedAdvice = false;
					const handleServerError = (error: S2Error) => {
						if (isServerDraining(error)) {
							poison();
							this.advisedReconnects.record();
						}
						safeError(error);
					};
					let httpError: HttpErrorResponse | undefined;
					const failWithHttpError = () => {
						if (httpError) {
							handleServerError(httpErrorFrom(httpError));
						}
					};
					if (controllerClosed) {
						stream.close();
						return;
					}

					stream.on("response", (headers) => {
						const status = headers[":status"] ?? 0;
						if (status >= 200 && status < 300) {
							return;
						}
						httpError = { status, headers, chunks: [] };
						if (status >= 300 && status < 400) {
							// S2 never redirects; don't wait for a body.
							failWithHttpError();
							stream.close(NGHTTP2_CANCEL);
						}
					});

					stream.on("error", (err) => {
						safeError(transportError(err));
					});

					const processChunk = (chunk: Buffer) => {
						if (controllerClosed) return;
						if (httpError) {
							httpError.chunks.push(chunk);
							if (hasWholeBody(httpError)) failWithHttpError();
							return;
						}
						try {
							decoder.push(chunk);
							for (
								let message = decoder.next();
								message;
								message = decoder.next()
							) {
								let protoBatch: Proto.ReadBatch;
								try {
									protoBatch = Proto.ReadBatch.fromBinary(message.payload);
								} catch (cause) {
									throw new ProtocolError(
										`failed to parse ReadBatch: ${cause}`,
										{ cause },
									);
								}

								resetTimeoutTimer();

								let tail: API.StreamPosition | undefined;
								if (protoBatch.tail) {
									tail = convertStreamPosition(protoBatch.tail);
									this._lastObservedTail = tail;
									debug("received tail");
								}

								const records = protoBatch.records.map((record) =>
									this.convertRecord(
										record,
										as ?? ("string" as Format),
										textDecoder,
									),
								);

								controller.enqueue({
									ok: true,
									batch: { records, ...(tail ? { tail } : {}) },
								});

								// Checked after delivery so the resume position already
								// accounts for this batch. Poisoning here rather than on
								// reconnect keeps the pool clean whatever the retry layer
								// goes on to do.
								if (message.reconnectAdvised && !declinedAdvice) {
									poison();
									if (this.advisedReconnects.shouldReconnect()) {
										this.advisedReconnects.record();
										debug("reconnect advised, ending read session");
										safeError(reconnectAdvisedError());
										return;
									}
									declinedAdvice = true;
								}
							}
						} catch (error) {
							handleServerError(s2Error(error));
						}
					};

					stream.on("data", processChunk);

					stream.on("end", () => {
						if (httpError) {
							failWithHttpError();
						} else if (stream.rstCode != 0) {
							debug("stream reset code=%d", stream.rstCode);
							safeError(
								new ConnectionLostError(
									`HTTP/2 stream reset with code ${stream.rstCode}`,
								),
							);
						}
					});

					stream.on("close", () => {
						if (httpError) {
							failWithHttpError();
							return;
						}
						try {
							decoder.finish();
						} catch (error) {
							safeError(error);
							return;
						}
						safeClose();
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
	private decoder = new S2SDecoder();
	private closed = false;
	private pendingAcks = new FifoQueue<{
		resolve: (result: AppendResult) => void;
		batchSize: number;
	}>();
	private initPromise?: Promise<void>;
	private reconnectAdvised = false;
	private reconnectDeclined = false;
	private terminalError?: S2Error;

	static async create(
		baseUrl: string,
		bearerToken: Redacted.Redacted,
		streamName: string,
		openH2Stream: OpenH2Stream,
		basinName: string | undefined,
		encryptionKey: Redacted.Redacted<string> | undefined,
		compression: CompressionType,
		advisedReconnects: AdvisedReconnects,
		sessionOptions?: AppendSessionOptions,
	): Promise<S2SAppendSession> {
		return new S2SAppendSession(
			baseUrl,
			bearerToken,
			streamName,
			openH2Stream,
			basinName,
			encryptionKey,
			compression,
			advisedReconnects,
			sessionOptions,
		);
	}

	private constructor(
		private baseUrl: string,
		private authToken: Redacted.Redacted,
		private streamName: string,
		private openH2Stream: OpenH2Stream,
		private basinName: string | undefined,
		private encryptionKey: Redacted.Redacted<string> | undefined,
		private compression: CompressionType,
		private advisedReconnects: AdvisedReconnects,
		private sessionOptions?: AppendSessionOptions,
	) {
		// No stream setup
		// Initialization happens lazily on first submit
	}

	private async initializeStream(): Promise<void> {
		const url = new URL(this.baseUrl);

		const path = recordsPath(url, this.streamName);

		const acceptEncoding = await acceptEncodingHeader(this.compression);
		const { stream, poison } = await this.openH2Stream({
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
			...streamConfigHeaders(this.sessionOptions?.streamConfig),
		});

		this.http2Stream = stream;

		const safeError = (error: unknown) => {
			// Keep the first failure: what follows is fallout from it.
			const normalized = this.terminalError ?? s2Error(error);
			this.terminalError = normalized;
			// Resolve all pending acks with error result
			for (const pending of this.pendingAcks) {
				pending.resolve(err(normalized));
			}
			this.pendingAcks.clear();
		};
		const handleServerError = (error: S2Error) => {
			if (isServerDraining(error)) {
				poison();
				if (!this.reconnectAdvised || this.reconnectDeclined) {
					this.advisedReconnects.record();
				}
			}
			safeError(error);
		};

		let httpError: HttpErrorResponse | undefined;
		const failWithHttpError = () => {
			if (httpError) {
				const error = httpErrorFrom(httpError);
				queueMicrotask(() => handleServerError(error));
			}
		};

		stream.on("response", (headers) => {
			const status = headers[":status"] ?? 0;
			if (status >= 200 && status < 300) {
				return;
			}
			httpError = { status, headers, chunks: [] };
			if (status >= 300 && status < 400) {
				// S2 never redirects; don't wait for a body.
				failWithHttpError();
				stream.close(NGHTTP2_CANCEL);
			}
		});

		// Handle incoming data (acks or error response)
		const processChunk = (chunk: Buffer) => {
			if (httpError) {
				httpError.chunks.push(chunk);
				if (hasWholeBody(httpError)) failWithHttpError();
				return;
			}
			try {
				this.decoder.push(chunk);
				for (
					let message = this.decoder.next();
					message;
					message = this.decoder.next()
				) {
					// The first advice poisons the pooled connection immediately,
					// so no new stream reuses a connection pinned to the draining
					// server, whatever this session goes on to do.
					if (message.reconnectAdvised && !this.reconnectAdvised) {
						this.reconnectAdvised = true;
						poison();
						if (this.advisedReconnects.shouldReconnect()) {
							this.advisedReconnects.record();
							debug("reconnect advised, draining append session");
						} else {
							this.reconnectDeclined = true;
						}
					}
					let ack: Types.AppendAck;
					try {
						ack = convertAppendAck(Proto.AppendAck.fromBinary(message.payload));
					} catch (cause) {
						throw cause instanceof S2Error
							? cause
							: new ProtocolError(`failed to parse AppendAck: ${cause}`, {
									cause,
								});
					}

					// Resolve the pending ack promise (FIFO)
					const pending = this.pendingAcks.shift();
					if (!pending) {
						throw new ProtocolError(
							"invalid append ack: no batch is awaiting an ack",
						);
					}
					pending.resolve(ok(ack));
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
				}
			} catch (error) {
				const normalized = s2Error(error);
				queueMicrotask(() => handleServerError(normalized));
				if (normalized instanceof ServerError) {
					// A terminal message ends the session.
					stream.close();
				}
			}
		};

		stream.on("data", processChunk);

		stream.on("end", failWithHttpError);

		stream.on("error", (streamErr: Error) => {
			queueMicrotask(() => safeError(transportError(streamErr)));
		});

		stream.on("close", () => {
			failWithHttpError();
			// Stream closed - resolve any remaining pending acks with error
			// This can happen if the server closes the stream without sending all acks
			if (this.pendingAcks.length > 0) {
				queueMicrotask(() =>
					safeError(
						new ConnectionLostError("session closed with pending acks"),
					),
				);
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
		if (!this.http2Stream || this.http2Stream.closed) {
			return err(
				new ConnectionLostError("HTTP/2 stream is not open", {
					unprocessed: true,
				}),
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
					resolve(err(s2Error(writeErr)));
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
				new ValidationError(
					`Batch of ${input.records.length} exceeds maximum batch size of 1000 records`,
				),
			);
		}

		if (input.meteredBytes > 1024 * 1024) {
			return err(
				new ValidationError(
					`Batch size ${input.meteredBytes} bytes exceeds maximum of 1 MiB (1048576 bytes)`,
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

/**
 * Convert API StreamPosition to SDK StreamPosition (public interface)
 */
function toSDKStreamPosition(pos: API.StreamPosition): Types.StreamPosition {
	return {
		seqNum: pos.seq_num,
		timestamp: pos.timestamp,
	};
}
function convertAppendAck(proto: Proto.AppendAck): Types.AppendAck {
	if (!proto.start || !proto.end || !proto.tail) {
		throw new ProtocolError("append ack is missing a position");
	}
	return {
		start: toSDKStreamPosition(convertStreamPosition(proto.start)),
		end: toSDKStreamPosition(convertStreamPosition(proto.end)),
		tail: toSDKStreamPosition(convertStreamPosition(proto.tail)),
	};
}
