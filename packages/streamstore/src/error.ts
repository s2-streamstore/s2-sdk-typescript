import type { StreamPosition } from "./types.js";

type ErrorWithCode = Error & {
	code?: unknown;
	cause?: unknown;
};

function getErrorCode(error: unknown): string | undefined {
	if (!(error instanceof Error)) return undefined;
	const err = error as ErrorWithCode;

	if (typeof err.code === "string") return err.code;

	if (err.cause && typeof err.cause === "object") {
		const cause = err.cause as { code?: unknown };
		if (typeof cause.code === "string") {
			return cause.code;
		}
	}

	return undefined;
}

export function isConnectionError(error: unknown): boolean {
	if (!(error instanceof Error)) {
		return false;
	}

	// Node.js: "fetch failed"
	// Chrome: "Failed to fetch"
	// Firefox: "NetworkError when attempting to fetch resource"
	// Safari: "Load failed"
	// Some browser body-stream failures: "network error"
	// Normalize: lowercase, strip trailing punctuation/whitespace
	const msg = error.message.toLowerCase().replace(/[\s.!]+$/, "");
	const knownConnectionMessages = [
		"fetch failed",
		"failed to fetch",
		"networkerror when attempting to fetch resource",
		"network error",
		"load failed",
		// undici SocketError: peer closed the connection
		"other side closed",
	];

	if (knownConnectionMessages.includes(msg)) {
		return true;
	}

	// A decoder failure can also surface as TypeError("terminated") in Node.
	const code = getErrorCode(error);
	if (code?.startsWith("Z_") || code?.startsWith("ZSTD_")) return false;

	// undici reports a response body destroyed mid-stream as
	// TypeError("terminated"). Restrict this generic message to TypeError so an
	// unrelated application Error("terminated") is not made retryable.
	if (error instanceof TypeError && msg === "terminated") {
		return true;
	}

	// Common connection error codes from Node.js net/http2 modules and undici
	const connectionErrorCodes = [
		"ECONNREFUSED", // Connection refused
		"ENOTFOUND", // DNS lookup failed
		"EAI_AGAIN", // Temporary DNS resolution failure
		"ETIMEDOUT", // Connection timeout
		"ENETUNREACH", // Network unreachable
		"EHOSTUNREACH", // Host unreachable
		"ECONNRESET", // Connection reset by peer
		"EPIPE", // Broken pipe
		"UND_ERR_SOCKET", // undici: socket closed mid-request/response
		"UND_ERR_CONNECT_TIMEOUT", // undici: connect timeout
		"UND_ERR_HEADERS_TIMEOUT", // undici: headers timeout
		"UND_ERR_BODY_TIMEOUT", // undici: body timeout
		"ERR_HTTP2_STREAM_ERROR", // node:http2: stream closed with non-zero RST_STREAM code
		"ERR_HTTP2_SESSION_ERROR", // node:http2: session closed with non-zero HTTP/2 error code
		"ERR_HTTP2_GOAWAY_SESSION", // node:http2: new streams cannot be created after GOAWAY
	];

	return typeof code === "string" && connectionErrorCodes.includes(code);
}

function isRefusedStreamError(error: unknown): boolean {
	if (!(error instanceof Error)) return false;
	if (error.message.includes("NGHTTP2_REFUSED_STREAM")) return true;
	const cause = (error as ErrorWithCode).cause;
	return (
		cause instanceof Error && cause.message.includes("NGHTTP2_REFUSED_STREAM")
	);
}

export function s2Error(error: any): S2Error {
	if (error instanceof S2Error) {
		return error;
	}

	// Connection error?
	if (isConnectionError(error)) {
		const code = getErrorCode(error) ?? "NETWORK_ERROR";

		// DNS failures are typically not transient - don't retry
		if (code === "ENOTFOUND") {
			return new S2Error({
				message: `DNS resolution failed (ENOTFOUND)`,
				code,
				status: 400, // Client error - not retryable
				origin: "sdk",
			});
		}

		// HTTP/2 REFUSED_STREAM guarantees the server performed no application
		// processing on the stream (RFC 9113 §8.7), so preserve that distinction
		// for hasNoSideEffects().
		if (code === "ERR_HTTP2_STREAM_ERROR" && isRefusedStreamError(error)) {
			return new S2Error({
				message: "Connection failed: NGHTTP2_REFUSED_STREAM",
				code: "NGHTTP2_REFUSED_STREAM",
				status: 502,
				origin: "sdk",
			});
		}

		// Other connection errors are transient - retryable
		return new S2Error({
			message: `Connection failed: ${code}`,
			code,
			status: 502, // Bad Gateway for upstream/network issues
			origin: "sdk",
		});
	}

	// Cancelled through a signal. `createApiClient` turns any abort before the
	// response arrives into an `AbortError`, whatever reason was given.
	if (error instanceof Error && error.name === "AbortError") {
		return abortedError();
	}

	// Other unknown errors
	return new S2Error({
		message: error instanceof Error ? error.message : "Unknown error",
		status: 0, // Non-HTTP/internal error sentinel
		origin: "sdk",
	});
}

export async function withS2Error<T>(fn: () => Promise<T>): Promise<T> {
	try {
		const result: any = await fn();

		// Support response-parsing mode (throwOnError=false):
		// Generated client responses have shape { data, error?, response }
		if (
			result &&
			typeof result === "object" &&
			Object.prototype.hasOwnProperty.call(result, "error") &&
			result.error
		) {
			throw makeServerError(result.response ?? {}, result.error);
		}

		return result as T;
	} catch (error) {
		// Network and other thrown errors
		throw s2Error(error);
	}
}

/**
 * Execute a generated client call and return its `data` on success.
 * Throws S2Error when the response contains `error`, or when the
 * response has no `data` and is not a 204 No Content.
 */
export async function withS2Data<T>(
	fn: () => Promise<
		| {
				data?: T;
				error?: unknown;
				response?: Parameters<typeof makeServerError>[0];
		  }
		| T
	>,
): Promise<T> {
	try {
		const res: any = await fn();
		if (
			res &&
			typeof res === "object" &&
			(Object.prototype.hasOwnProperty.call(res, "error") ||
				Object.prototype.hasOwnProperty.call(res, "data") ||
				Object.prototype.hasOwnProperty.call(res, "response"))
		) {
			const status = (res.response?.status as number | undefined) ?? 500;
			if (res.error) {
				throw makeServerError(res.response ?? {}, res.error);
			}
			// No error
			if (typeof res.data !== "undefined") return res.data as T;
			// Treat 204 as success for void endpoints
			if (status === 204) return undefined as T;
			throw new S2Error({
				message: "Empty response",
				status,
				origin: "server",
			});
		}
		// Not a generated client response; return as-is
		return res as T;
	} catch (error) {
		throw s2Error(error);
	}
}

/**
 * Rich error type used by the SDK to surface HTTP and protocol errors.
 *
 * - `code` is the service error code when available.
 * - `status` is the HTTP status code.
 * - `data` may include structured error details (e.g. for conditional failures).
 */
export class S2Error extends Error {
	public readonly code?: string;
	/** HTTP status code. 0 for non-HTTP/internal errors. */
	public readonly status: number;
	/** Optional structured error details for diagnostics. */
	public readonly data?: unknown;
	/** Origin of the error: server (HTTP response) or sdk (local). */
	public readonly origin: "server" | "sdk";

	constructor({
		message,
		code,
		status,
		data,
		origin,
	}: {
		message: string;
		code?: string;
		status?: number;
		data?: unknown;
		origin?: "server" | "sdk";
	}) {
		super(message);
		this.code = code;
		// Ensure status is always a number (0 for non-HTTP/internal errors)
		this.status = typeof status === "number" ? status : 0;
		this.data = data;
		this.origin = origin ?? "sdk";
		this.name = "S2Error";
	}

	/** Whether another attempt might succeed. */
	isRetryable(): boolean {
		return (
			[408, 429, 500, 502, 503, 504].includes(this.status) ||
			(this.status === 409 && this.code === "transaction_conflict")
		);
	}

	/** The underlying session or append failure, if this error wraps one. */
	rootCause(): S2Error {
		if (this instanceof SessionClosedError && this.failure)
			return this.failure.rootCause();
		if (this instanceof AppendIndefiniteFailureError)
			return this.finalAttemptError.rootCause();
		return this;
	}

	/**
	 * Returns true if the error guarantees that no mutation occurred.
	 *
	 * Certain server errors (`rate_limited`, `hot_server`, `server_draining`),
	 * pre-connection client errors (`ECONNREFUSED`, `EAI_AGAIN`,
	 * `UND_ERR_CONNECT_TIMEOUT`), server-confirmed unprocessed HTTP/2 streams
	 * (`NGHTTP2_REFUSED_STREAM`, `ERR_HTTP2_GOAWAY_SESSION`), and
	 * `SESSION_CLOSED`, for an append a session never sent, are safe to retry
	 * since they guarantee no side effects.
	 *
	 * A draining server acknowledges every input it accepted before ending the
	 * session with `server_draining`, so anything still unacknowledged was never
	 * registered and can be resubmitted.
	 */
	hasNoSideEffects(): boolean {
		if (this.origin === "server") {
			return (
				this.status === 412 ||
				(this.status === 429 && this.code === "rate_limited") ||
				(this.status === 502 && this.code === "hot_server") ||
				(this.status === 503 && this.code === RECONNECT_ADVISED_CODE) ||
				isServerDraining(this)
			);
		}
		if (this.origin === "sdk") {
			// Pre-connection errors (TCP handshake never completed) and
			// server-confirmed unprocessed HTTP/2 streams guarantee no
			// mutation occurred.
			return [
				"ECONNREFUSED",
				"EAI_AGAIN",
				"UND_ERR_CONNECT_TIMEOUT",
				"SESSION_CLOSED",
				"NGHTTP2_REFUSED_STREAM",
				"ERR_HTTP2_GOAWAY_SESSION",
			].includes(this.code as string);
		}
		return false;
	}
}

/** The server sent a response the SDK cannot interpret. */
export class ProtocolError extends S2Error {
	constructor(message: string) {
		super({ message, code: "INVALID_RESPONSE" });
		this.name = "ProtocolError";
	}
}

/** An unsuccessful HTTP response or session error from S2. */
export class ServerError extends S2Error {
	constructor(options: { status: number; message: string; code?: string }) {
		super({ ...options, origin: "server" });
		this.name = "ServerError";
	}
}

/** Invalid input rejected before sending a request. */
export class ValidationError extends S2Error {
	constructor(message: string) {
		super({ message });
		this.name = "ValidationError";
	}

	override hasNoSideEffects(): boolean {
		return true;
	}
}

/**
 * The final append attempt failed definitively, but an earlier attempt may have
 * taken effect, so the entire append operation is indefinite.
 *
 * `status` and `code` mirror `finalAttemptError` so retryability checks reflect
 * why retries stopped, while {@link hasNoSideEffects} is always `false`.
 */
export class AppendIndefiniteFailureError extends S2Error {
	/** The definite error returned by the final attempt. */
	public readonly finalAttemptError: S2Error;

	constructor(finalAttemptError: S2Error) {
		super({
			message: `append may have taken effect in an earlier attempt; final attempt failed: ${finalAttemptError.message}`,
			code: finalAttemptError.code,
			status: finalAttemptError.status,
			data: finalAttemptError.data,
			origin: finalAttemptError.origin,
		});
		this.name = "AppendIndefiniteFailureError";
		this.finalAttemptError = finalAttemptError;
		this.cause = finalAttemptError;
	}

	override hasNoSideEffects(): boolean {
		return false;
	}
}

/**
 * Wrap a definite final error if an earlier attempt may have taken effect.
 * Already indefinite errors are returned unchanged.
 */
export function withPriorUncertainty(
	error: S2Error,
	priorUncertainty: boolean,
): S2Error {
	if (priorUncertainty && error.hasNoSideEffects()) {
		return new AppendIndefiniteFailureError(error);
	}
	return error;
}

/** Helper: construct a non-retryable invariant violation error (status 0). */
export function invariantViolation(
	message: string,
	details?: unknown,
): S2Error {
	return new S2Error({
		message: `Invariant violation: ${message}`,
		code: "INTERNAL_ERROR",
		status: 0,
		origin: "sdk",
		data: details,
	});
}

/** Helper: construct a client-side request timeout error (408, retryable). */
export function requestTimeoutError(timeoutMillis: number): S2Error {
	return new S2Error({
		message: `Request timed out after ${timeoutMillis}ms`,
		code: "REQUEST_TIMEOUT",
		status: 408,
		origin: "sdk",
	});
}

/** An operation was started after the client closed. */
export class ClientClosedError extends S2Error {
	constructor() {
		super({ message: "Client is closed", code: "CLIENT_CLOSED" });
		this.name = "ClientClosedError";
	}

	override hasNoSideEffects(): boolean {
		return true;
	}
}

/** An operation was cancelled before its outcome was known. */
export class AbortedError extends S2Error {
	constructor(message = "Request cancelled", cause?: unknown) {
		super({ message, code: "ABORTED", status: 499 });
		this.name = "AbortedError";
		if (cause !== undefined) this.cause = cause;
	}
}

export function abortedError(
	message: string = "Request cancelled",
	cause?: unknown,
): AbortedError {
	return new AbortedError(message, cause);
}

/**
 * Construct an `ABORTED` error from an arbitrary abort reason without throwing
 * on values that fail string coercion (e.g. a Symbol in a template literal or
 * a null-prototype object).
 */
export function abortedFromReason(prefix: string, reason: unknown): S2Error {
	if (reason instanceof S2Error && reason.code === "ABORTED") {
		return reason;
	}
	let detail: string | undefined;
	if (reason !== undefined) {
		try {
			detail = String(reason);
		} catch {
			detail = undefined;
		}
	}
	return abortedError(detail ? `${prefix}: ${detail}` : prefix, reason);
}

/** The session closed before it could send this append. */
export class SessionClosedError extends S2Error {
	constructor(readonly failure?: S2Error) {
		super({ message: "AppendSession is closed", code: "SESSION_CLOSED" });
		this.name = "SessionClosedError";
		if (failure) this.cause = failure;
	}
}

export function appendSessionClosedError(cause?: S2Error): SessionClosedError {
	return new SessionClosedError(
		cause instanceof SessionClosedError ? cause.failure : cause,
	);
}

/** Error code for a session interrupted by server reconnect advice. */
export const RECONNECT_ADVISED_CODE = "reconnect_advised";

export function isServerDraining(error: S2Error): boolean {
	return error.status === 503 && error.code === "server_draining";
}

export function isHotServer(error: S2Error): boolean {
	return error.status === 502 && error.code === "hot_server";
}

/**
 * Returns true when an HTTP/2 error guarantees that the entire stream (and
 * therefore every pipelined batch sent on it) was not processed by the server.
 */
export function isUnprocessedHttp2StreamError(error: S2Error): boolean {
	return (
		error.origin === "sdk" &&
		(error.code === "NGHTTP2_REFUSED_STREAM" ||
			error.code === "ERR_HTTP2_GOAWAY_SESSION")
	);
}

/**
 * Helper: construct a reconnect-advised error (503, retryable).
 *
 * Raised when a draining server flags session frames with reconnect advice.
 * The session ended cleanly at a frame boundary, so retrying on a fresh
 * connection cannot duplicate a mutation.
 */
export function reconnectAdvisedError(): S2Error {
	return new S2Error({
		message: "Server advised the session to reconnect",
		code: RECONNECT_ADVISED_CODE,
		status: 503,
		origin: "server",
	});
}

/**
 * Thrown when an append operation fails due to a sequence number mismatch.
 *
 * This occurs when you specify a `matchSeqNum` condition in your append request,
 * but the current tail sequence number of the stream doesn't match.
 *
 * The `expectedSeqNum` property contains the actual next sequence number
 * that should be used for a successful append.
 */
export class SeqNumMismatchError extends ServerError {
	/** The expected next sequence number for the stream. */
	public readonly expectedSeqNum: number;

	constructor({
		message,
		code,
		status = 412,
		expectedSeqNum,
	}: {
		message: string;
		code?: string;
		status?: number;
		expectedSeqNum: number;
	}) {
		super({
			message: `${message}\nExpected sequence number: ${expectedSeqNum}`,
			code,
			status,
		});
		this.name = "SeqNumMismatchError";
		this.expectedSeqNum = expectedSeqNum;
	}
}

/**
 * Thrown when an append operation fails due to a fencing token mismatch.
 *
 * This occurs when you specify a `fencingToken` condition in your append request,
 * but the current fencing token of the stream doesn't match.
 *
 * The `expectedFencingToken` property contains the actual fencing token
 * that should be used for a successful append.
 */
export class FencingTokenMismatchError extends ServerError {
	/** The expected fencing token for the stream. */
	public readonly expectedFencingToken: string;

	constructor({
		message,
		code,
		status = 412,
		expectedFencingToken,
	}: {
		message: string;
		code?: string;
		status?: number;
		expectedFencingToken: string;
	}) {
		super({
			message: `${message}\nExpected fencing token: ${expectedFencingToken}`,
			code,
			status,
		});
		this.name = "FencingTokenMismatchError";
		this.expectedFencingToken = expectedFencingToken;
	}
}

/**
 * Thrown when a read operation fails because the requested starting point is out of range
 * (HTTP 416 Range Not Satisfiable).
 *
 * The `tail` property contains the current tail position of the stream when available.
 *
 * @see https://s2.dev/docs/api/records/read#starting-point-out-of-range
 */
export class RangeNotSatisfiableError extends ServerError {
	/** The current tail position of the stream. */
	public readonly tail?: StreamPosition;

	constructor({
		code,
		status = 416,
		tail,
	}: {
		code?: string;
		status?: number;
		tail?: StreamPosition;
	} = {}) {
		const message = tail
			? `Range not satisfiable: starting point is out of range (tail seqNum=${tail.seqNum}).`
			: "Range not satisfiable: starting point is out of range.";
		super({
			message,
			code,
			status,
		});
		this.name = "RangeNotSatisfiableError";
		this.tail = tail;
	}
}

/**
 * Build a generic S2Error from HTTP status and optional payload.
 * If the payload contains a structured { message, code }, those are preferred.
 */
export function makeServerError(
	response: {
		status?: number;
		statusText?: string;
		headers?: { get(name: string): string | null };
	},
	payload?: unknown,
): S2Error {
	const error = serverError(response, payload);
	const hint = parseRetryAfterMillis(response.headers?.get("retry-after-ms"));
	if (hint !== undefined) {
		retryAfterHints.set(error, hint);
	}
	return error;
}

// Kept off S2Error so the hint stays out of the public type and printed errors.
const retryAfterHints = new WeakMap<S2Error, number>();

/** The server's `retry-after-ms` hint for `error`, when its response carried one. */
export function retryAfterMillis(error: S2Error): number | undefined {
	return retryAfterHints.get(error);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Verify a parsed JSON number is a representable non-negative safe integer.
 * In IEEE-754 binary64, both `2^53 - 1` (`MAX_SAFE_INTEGER`) and `2^53` are exact,
 * so any JSON integer `>= 2^53` parses to `>= 2^53` and fails `Number.isSafeInteger`.
 */
export function isRepresentableJsonUint(value: unknown): value is number {
	return (
		typeof value === "number" &&
		Number.isSafeInteger(value) &&
		value >= 0 &&
		!Object.is(value, -0)
	);
}

function serverError(
	response: { status?: number; statusText?: string },
	payload?: unknown,
): S2Error {
	const status = typeof response.status === "number" ? response.status : 500;
	const statusText =
		response.statusText && response.statusText.trim().length > 0
			? response.statusText
			: undefined;
	const fallbackMessage = statusText ?? `Request failed with status ${status}`;
	// Pull message/code from structured JSON object payload when present
	if (isPlainObject(payload) && ("message" in payload || "code" in payload)) {
		const structured = payload as {
			message?: unknown;
			code?: unknown;
		};
		return new ServerError({
			message:
				typeof structured.message === "string" && structured.message.length > 0
					? structured.message
					: fallbackMessage,
			code: typeof structured.code === "string" ? structured.code : undefined,
			status,
		});
	}
	// Fallbacks
	let message: string | undefined = undefined;
	if (typeof payload === "string" && payload.trim().length > 0) {
		message = payload;
	}
	return new ServerError({
		message: message ?? fallbackMessage,
		status,
	});
}

const MAX_RETRY_AFTER_MILLIS = 60_000;

/**
 * Parse a single `retry-after-ms` header value.
 * Trims leading/trailing ASCII spaces and tabs; requires one or more ASCII
 * digits; saturates at 60 s regardless of digit count. Malformed values return
 * `undefined`.
 */
function parseRetryAfterMillis(
	value: string | null | undefined,
): number | undefined {
	if (!value) return undefined;
	const match = /^[ \t]*([0-9]+)[ \t]*$/.exec(value);
	if (!match) return undefined;
	const digits = match[1]!.replace(/^0+(?=\d)/, "");
	if (digits.length > 5) return MAX_RETRY_AFTER_MILLIS;
	return Math.min(Number(digits), MAX_RETRY_AFTER_MILLIS);
}

/**
 * Map 412 Precondition Failed append errors to rich error types when the body
 * carries a valid typed mismatch payload; otherwise fall back to a plain
 * server `S2Error`.
 */
export function makeAppendPreconditionError(
	status: number,
	json: unknown,
	response?: Parameters<typeof makeServerError>[0],
	rawText?: string,
): S2Error {
	if (isPlainObject(json)) {
		const hasSeq = "seq_num_mismatch" in json;
		const hasFence = "fencing_token_mismatch" in json;
		if (hasSeq && !hasFence && isRepresentableJsonUint(json.seq_num_mismatch)) {
			return new SeqNumMismatchError({
				message: "Append condition failed: sequence number mismatch",
				code: "APPEND_CONDITION_FAILED",
				status,
				expectedSeqNum: json.seq_num_mismatch,
			});
		}
		if (
			hasFence &&
			!hasSeq &&
			typeof json.fencing_token_mismatch === "string"
		) {
			return new FencingTokenMismatchError({
				message: "Append condition failed: fencing token mismatch",
				code: "APPEND_CONDITION_FAILED",
				status,
				expectedFencingToken: json.fencing_token_mismatch,
			});
		}
	}
	const fallbackPayload =
		isPlainObject(json) && ("message" in json || "code" in json)
			? json
			: (rawText ?? json);
	return makeServerError({ ...response, status }, fallbackPayload);
}
