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
	ProtocolError,
	retiresConnection,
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
	AcceptedBatch,
	AppendAttempt,
	AppendAttemptEvents,
	OpenAppendAttempt,
} from "../../../append-core.js";
import { S2_ENCRYPTION_KEY_HEADER } from "../../../encryption.js";
import { ReadSessionImpl, readAttemptsOver } from "../../../read-session.js";
import * as Redacted from "../../../redacted.js";
import { streamConfigHeaders } from "../../../stream-config.js";
import { OpenSessions } from "../../open-sessions.js";
import { DEFAULT_USER_AGENT } from "../../runtime.js";
import type {
	AppendSessionOptions,
	ReadArgs,
	ReadRecord,
	ReadSession,
	ReadSessionRequestOptions,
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
		const open: OpenAppendAttempt = (attempt, events) =>
			new S2SAppendAttempt(request, attempt, events);
		open.encode = encodeProtoAppendInput;
		return open;
	}

	async makeReadSession<Format extends "string" | "bytes" = "string">(
		stream: string,
		args?: ReadArgs<Format>,
		options?: ReadSessionRequestOptions,
	): Promise<ReadSession<Format>> {
		await assertCompressionSupported(this.compression);
		return new ReadSessionImpl(
			readAttemptsOver((myArgs, _signal, attempt) => {
				return S2SReadSession.create(
					this.transportConfig.baseUrl,
					this.transportConfig.accessToken,
					stream,
					myArgs,
					(headers) => this.openH2Stream(headers),
					this.transportConfig.basinName,
					this.transportConfig.encryptionKey,
					this.compression,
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
				retryPolicy: options?.retryPolicy,
			},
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
		attempt = 1,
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
			attempt,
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
		attempt = 1,
	) {
		const decoder = new S2SDecoder();
		const textDecoder = new TextDecoder();
		let http2Stream: ClientHttp2Stream | undefined;
		let closed = false;
		// How the response ended. Reported only after every message already
		// received has been read.
		let ending: { error?: S2Error } | undefined;
		// Set while a pull waits on the transport.
		let wake: (() => void) | undefined;
		let poison: (() => void) | undefined;
		let poisoned = false;
		const HEARTBEAT_TIMEOUT_MS = 20000;
		let heartbeatTimer: NodeJS.Timeout | undefined;
		const stopHeartbeatTimer = () => {
			if (heartbeatTimer) {
				clearTimeout(heartbeatTimer);
				heartbeatTimer = undefined;
			}
		};
		const releaseStream = () => {
			stopHeartbeatTimer();
			// An ended session can't be cancelled later, so release the stream
			// now: a graceful close of its connection waits for it.
			if (http2Stream && !http2Stream.closed) {
				http2Stream.close(NGHTTP2_CANCEL);
			}
			// A paused stream holds its unread data and never finishes closing.
			http2Stream?.resume();
		};
		const end = (error?: unknown) => {
			if (closed || ending) return;
			ending = error === undefined ? {} : { error: s2Error(error) };
			if (ending.error && retiresConnection(ending.error)) {
				poison?.();
			}
			releaseStream();
			wake?.();
		};
		// The timer runs only while a pull waits on the transport, so a reader
		// that is slow to pull does not time the response out.
		const startHeartbeatTimer = () => {
			heartbeatTimer ??= setTimeout(() => {
				debug("heartbeat timeout");
				end(
					new TimeoutError(
						`no message received for ${HEARTBEAT_TIMEOUT_MS / 1000}s`,
					),
				);
			}, HEARTBEAT_TIMEOUT_MS);
		};
		/** Decodes the next message already received, if there is a whole one. */
		const nextEvent = (): TransportReadEvent<Format> | undefined => {
			const message = decoder.next();
			if (!message) return undefined;
			let protoBatch: Proto.ReadBatch;
			try {
				protoBatch = Proto.ReadBatch.fromBinary(message.payload);
			} catch (cause) {
				throw new ProtocolError(`failed to parse ReadBatch: ${cause}`, {
					cause,
				});
			}
			let tail: API.StreamPosition | undefined;
			if (protoBatch.tail) {
				tail = convertStreamPosition(protoBatch.tail);
				this._lastObservedTail = tail;
			}
			const records = protoBatch.records.map((record) =>
				this.convertRecord(
					record,
					args?.as ?? ("string" as Format),
					textDecoder,
				),
			);
			// The connection takes no new requests, whether or not the session
			// acts on the advice.
			if (message.reconnectAdvised && !poisoned) {
				poisoned = true;
				poison?.();
			}
			return {
				ok: true,
				batch: {
					records,
					...(tail ? { tail } : {}),
					...(message.reconnectAdvised ? { reconnectAdvised: true } : {}),
				},
			};
		};

		super(
			{
				start: async () => {
					try {
						const queryString = readQueryString(args);
						const path = `${recordsPath(url, streamName)}${queryString ? `?${queryString}` : ""}`;

						const acceptEncoding = await acceptEncodingHeader(compression);
						if (closed) {
							return;
						}
						const opened = await openH2Stream({
							":method": "GET",
							":path": path,
							":scheme": url.protocol.slice(0, -1),
							":authority": url.host,
							"user-agent": DEFAULT_USER_AGENT,
							authorization: `Bearer ${Redacted.value(authToken)}`,
							accept: "application/protobuf",
							"content-type": "s2s/proto",
							"s2-attempt": String(attempt),
							...(acceptEncoding ? { "accept-encoding": acceptEncoding } : {}),
							...(basinName ? { "s2-basin": basinName } : {}),
							...(encryptionKey
								? {
										[S2_ENCRYPTION_KEY_HEADER]: Redacted.value(encryptionKey),
									}
								: {}),
							...streamConfigHeaders(args?.stream_config),
						});
						const stream = opened.stream;
						http2Stream = stream;
						poison = opened.poison;
						if (closed) {
							stream.close();
							return;
						}

						let httpError: HttpErrorResponse | undefined;
						const failWithHttpError = () => {
							if (httpError) {
								end(httpErrorFrom(httpError));
							}
						};

						stream.on("response", (headers) => {
							const status = headers[":status"] ?? 0;
							if (status >= 200 && status < 300) {
								return;
							}
							httpError = { status, headers, chunks: [] };
							// An error body is read in full, without waiting for pulls.
							stream.resume();
							if (status >= 300 && status < 400) {
								// S2 never redirects; don't wait for a body.
								failWithHttpError();
								stream.close(NGHTTP2_CANCEL);
							}
						});

						stream.on("error", (err) => {
							end(transportError(err));
						});

						stream.on("data", (chunk: Buffer) => {
							if (closed || ending) return;
							if (httpError) {
								httpError.chunks.push(chunk);
								if (hasWholeBody(httpError)) failWithHttpError();
								return;
							}
							decoder.push(chunk);
							// Take no more of the response until a pull asks for it, so
							// the server sees backpressure from a slow reader.
							stream.pause();
							wake?.();
						});

						stream.on("end", () => {
							if (httpError) {
								failWithHttpError();
							} else if (stream.rstCode != 0) {
								debug("stream reset code=%d", stream.rstCode);
								end(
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
							end();
						});
					} catch (err) {
						end(err);
					}
				},
				pull: (controller) =>
					new Promise<void>((resolve) => {
						const step = () => {
							wake = undefined;
							if (closed) {
								resolve();
								return;
							}
							let event: TransportReadEvent<Format> | undefined;
							try {
								event = nextEvent();
								if (!event && ending && !ending.error) {
									decoder.finish();
								}
							} catch (error) {
								ending = undefined;
								end(error);
							}
							if (event) {
								stopHeartbeatTimer();
								controller.enqueue(event);
								resolve();
								return;
							}
							if (ending) {
								closed = true;
								if (ending.error) {
									controller.enqueue({ ok: false, error: ending.error });
								}
								controller.close();
								resolve();
								return;
							}
							wake = step;
							startHeartbeatTimer();
							if (http2Stream?.isPaused()) {
								http2Stream.resume();
							}
						};
						step();
					}),
				cancel: async () => {
					closed = true;
					releaseStream();
					wake?.();
				},
			},
			// One message per pull, none read ahead.
			{ highWaterMark: 0 },
		);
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
			if (retiresConnection(error)) {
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

	send(batch: AcceptedBatch, onSent: () => void): void {
		void this.ready.then(() => {
			const stream = this.http2Stream;
			if (this.ended || this.finished || !stream) {
				return;
			}
			let frame: Uint8Array;
			try {
				const { compression } = this.request;
				const protoBytes =
					batch.body instanceof Uint8Array
						? batch.body
						: encodeProtoAppendInput(batch.body);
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
