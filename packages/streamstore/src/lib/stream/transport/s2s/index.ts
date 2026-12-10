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
} from "../../../../error.js";
import type * as API from "../../../../generated/index.js";
import * as Proto from "../../../../generated/proto/s2.js";

import type * as Types from "../../../../types.js";
import type {
	AppendAttempt,
	AppendAttemptEvents,
	OpenAppendAttempt,
} from "../../../append-core.js";
import { S2_ENCRYPTION_KEY_HEADER } from "../../../encryption.js";

import { AdvisedReconnects } from "../../../reconnect.js";
import * as Redacted from "../../../redacted.js";
import { RetryReadSession as ReadSessionImpl } from "../../../retry.js";
import { streamConfigHeaders } from "../../../stream-config.js";
import { OpenSessions } from "../../open-sessions.js";
import { DEFAULT_USER_AGENT } from "../../runtime.js";
import type {
	AppendSessionOptions,
	ReadArgs,
	ReadRecord,
	ReadSession,
	SessionTransport,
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
	readonly sessions = new OpenSessions();
	private attached = false;
	private closed = false;
	private closingPromise?: Promise<void>;

	constructor(config: TransportConfig) {
		this.transportConfig = config;
		this.compression = config.compression ?? "none";
		this.endpointOrigin = new URL(config.baseUrl).origin;
	}

	async openAppendAttempt(
		stream: string,
		sessionOptions?: AppendSessionOptions,
	): Promise<OpenAppendAttempt> {
		await assertCompressionSupported(this.compression);
		const request: S2SAppendRequest = {
			baseUrl: this.transportConfig.baseUrl,
			authToken: this.transportConfig.accessToken,
			streamName: stream,
			openH2Stream: (headers) => this.openH2Stream(headers),
			basinName: this.transportConfig.basinName,
			encryptionKey: this.transportConfig.encryptionKey,
			compression: this.compression,
			sessionOptions,
		};
		return (attempt, events) => new S2SAppendAttempt(request, attempt, events);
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
type S2SAppendRequest = {
	baseUrl: string;
	authToken: Redacted.Redacted;
	streamName: string;
	openH2Stream: OpenH2Stream;
	basinName: string | undefined;
	encryptionKey: Redacted.Redacted<string> | undefined;
	compression: CompressionType;
	sessionOptions?: AppendSessionOptions;
};

/** One `s2s` append request: batches are pipelined and acks arrive in order. */
class S2SAppendAttempt implements AppendAttempt {
	readonly singleBatch = false;
	private readonly decoder = new S2SDecoder();
	private http2Stream?: ClientHttp2Stream;
	private ended = false;
	private finished = false;
	/** Resolves once frames can be written; sends are chained on it in order. */
	private readonly ready: Promise<void>;

	constructor(
		private readonly request: S2SAppendRequest,
		private readonly attempt: number,
		private readonly events: AppendAttemptEvents,
	) {
		this.ready = this.open().catch((error) => this.fail(s2Error(error)));
	}

	/** Report the first error, and reset the stream. */
	private fail(error: S2Error): void {
		if (this.ended) {
			return;
		}
		this.end();
		this.events.onEnd(error);
	}

	private async open(): Promise<void> {
		const { request } = this;
		const url = new URL(request.baseUrl);
		const acceptEncoding = await acceptEncodingHeader(request.compression);
		if (this.ended) {
			return;
		}
		const { stream, poison } = await request.openH2Stream({
			":method": "POST",
			":path": recordsPath(url, request.streamName),
			":scheme": url.protocol.slice(0, -1),
			":authority": url.host,
			"user-agent": DEFAULT_USER_AGENT,
			authorization: `Bearer ${Redacted.value(request.authToken)}`,
			"content-type": "s2s/proto",
			accept: "application/protobuf",
			"s2-attempt": String(this.attempt),
			...(acceptEncoding ? { "accept-encoding": acceptEncoding } : {}),
			...(request.basinName ? { "s2-basin": request.basinName } : {}),
			...(request.encryptionKey
				? {
						[S2_ENCRYPTION_KEY_HEADER]: Redacted.value(request.encryptionKey),
					}
				: {}),
			...streamConfigHeaders(request.sessionOptions?.streamConfig),
		});
		if (this.ended) {
			stream.on("error", () => {});
			stream.close(NGHTTP2_CANCEL);
			return;
		}
		this.http2Stream = stream;

		const failServer = (error: S2Error) => {
			if (
				error instanceof ServerError &&
				(error.code === "server_draining" || error.code === "hot_server")
			) {
				// No new request goes to a server that asked to be left.
				poison();
			}
			this.fail(error);
		};

		let httpError: HttpErrorResponse | undefined;
		const failWithHttpError = () => {
			if (httpError) {
				failServer(httpErrorFrom(httpError));
			}
		};

		stream.on("response", (headers) => {
			if (this.ended) return;
			const status = headers[":status"] ?? 0;
			if (status === 200) {
				this.events.onOpen();
				return;
			}
			if (status >= 200 && status < 300) {
				this.fail(new ProtocolError(`unexpected HTTP status ${status}`));
				return;
			}
			httpError = { status, headers, chunks: [] };
			if (status >= 300 && status < 400) {
				// S2 never redirects; don't wait for a body.
				failWithHttpError();
			}
		});

		stream.on("data", (chunk: Buffer) => {
			if (this.ended) return;
			if (httpError) {
				httpError.chunks.push(chunk);
				if (hasWholeBody(httpError)) failWithHttpError();
				return;
			}
			try {
				this.decoder.push(chunk);
				for (
					let message = this.decoder.next();
					message && !this.ended;
					message = this.decoder.next()
				) {
					if (message.reconnectAdvised) {
						poison();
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
					this.events.onAck(ack, message.reconnectAdvised);
				}
			} catch (error) {
				failServer(s2Error(error));
			}
		});

		stream.on("end", () => {
			if (this.ended) return;
			if (httpError) {
				failWithHttpError();
				return;
			}
			try {
				this.decoder.finish();
			} catch (error) {
				this.fail(s2Error(error));
				return;
			}
			this.fail(new ConnectionLostError("append session response ended"));
		});

		stream.on("error", (streamErr: Error) => {
			this.fail(transportError(streamErr));
		});

		stream.on("close", () => {
			failWithHttpError();
			this.fail(new ConnectionLostError("append session request closed"));
		});
	}

	send(input: Types.AppendInput, onSent: () => void): void {
		void this.ready.then(() => {
			const stream = this.http2Stream;
			if (this.ended || this.finished || !stream) {
				return;
			}
			let frame: Uint8Array;
			try {
				const { compression } = this.request;
				const protoBytes = encodeProtoAppendInput(input);
				const shouldCompress =
					compression !== "none" &&
					protoBytes.byteLength >= COMPRESSION_THRESHOLD_BYTES;
				frame = frameMessage({
					terminal: false,
					compression: shouldCompress ? compression : "none",
					body: shouldCompress
						? compressFrameBody(protoBytes, compression)
						: protoBytes,
				});
			} catch (error) {
				this.fail(s2Error(error));
				return;
			}
			onSent();
			stream.write(frame, (writeErr) => {
				if (writeErr) {
					this.fail(transportError(writeErr));
				}
			});
		});
	}

	finish(): void {
		void this.ready.then(() => {
			if (this.ended || this.finished) {
				return;
			}
			this.finished = true;
			this.http2Stream?.end();
		});
	}

	end(): void {
		if (this.ended) {
			return;
		}
		this.ended = true;
		const stream = this.http2Stream;
		if (stream && !stream.closed) {
			stream.close(NGHTTP2_CANCEL);
		}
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
