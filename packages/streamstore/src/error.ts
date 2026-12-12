import type { StreamPosition } from "./types.js";

/** How an error answers the two predicates every {@link S2Error} exposes. */
type Classification = { definite: boolean; retryable: boolean };

// Errors raised by a call that only reads, which can have no side effects.
const readOnlyErrors = new WeakSet<S2Error>();

/** Mark `error` as raised by a call that only reads. */
export function markReadOnly<E>(error: E): E {
	if (error instanceof S2Error) {
		readOnlyErrors.add(error);
	}
	return error;
}

/** Whether `error` was raised by a call that only reads. */
export function isReadOnly(error: S2Error): boolean {
	return readOnlyErrors.has(error);
}

/** What a failed call or session was doing, named in its error's message. */
export type FailureContext = {
	operation: string;
	basin?: string;
	stream?: string;
};

const described = new WeakSet<object>();

/**
 * Prefixes the error's message with the operation that failed, the basin and
 * stream it was for, and the attempts made if more than one. An error is
 * described once, by the call or session it ended.
 */
export function describeFailure<E>(
	error: E,
	context: FailureContext | undefined,
	attempts = 1,
): E {
	if (!context || !(error instanceof S2Error) || described.has(error)) {
		return error;
	}
	described.add(error);
	const resources = [
		context.basin === undefined ? undefined : `basin "${context.basin}"`,
		context.stream === undefined ? undefined : `stream "${context.stream}"`,
	].filter((part) => part !== undefined);
	error.message = [
		context.operation,
		resources.length > 0 ? ` (${resources.join(", ")})` : "",
		" failed",
		attempts > 1 ? ` after ${attempts} attempts` : "",
		`: ${error.message}`,
	].join("");
	return error;
}

/**
 * Base class of every error thrown by the SDK.
 *
 * Match a more specific subclass with `instanceof` to find out what failed.
 * Only {@link ServerError} carries an HTTP status and an error code.
 */
export class S2Error extends Error {
	readonly #classification: Classification;

	/** @internal */
	constructor(
		message: string,
		options?: { cause?: unknown },
		classification: Classification = { definite: false, retryable: false },
	) {
		super(message);
		if (options?.cause !== undefined) {
			this.cause = options.cause;
		}
		this.#classification = classification;
		this.name = "S2Error";
	}

	/**
	 * Whether the failed call certainly had no side effects.
	 *
	 * When `true`, no records were appended and no requested change took
	 * effect. Always `true` for a call that only reads.
	 */
	hasNoSideEffects(): boolean {
		return readOnlyErrors.has(this) || this.#classification.definite;
	}

	/**
	 * Whether the cause may be transient, so repeating the call might succeed.
	 *
	 * Whether repeating it is safe depends on {@link hasNoSideEffects}.
	 */
	isRetryable(): boolean {
		return this.#classification.retryable;
	}

	/**
	 * The innermost error, unwrapping {@link SessionClosedError} and
	 * {@link IndefiniteAppendError}.
	 *
	 * The predicates of the returned error describe that error, not this one.
	 */
	rootCause(): S2Error {
		return this;
	}
}

/** An input failed validation. Nothing was sent. */
export class ValidationError extends S2Error {
	constructor(message: string, options?: { cause?: unknown }) {
		super(message, options, { definite: true, retryable: false });
		this.name = "ValidationError";
	}
}

/** A connection could not be established. No request bytes were sent. */
export class ConnectError extends S2Error {
	constructor(message: string, options?: { cause?: unknown }) {
		super(message, options, { definite: true, retryable: true });
		this.name = "ConnectError";
	}
}

/** A request or connection broke, or a response ended prematurely. */
export class ConnectionLostError extends S2Error {
	/**
	 * @param options.unprocessed Set when the request was certainly not
	 *   processed: it was not sent, or the server reported it unprocessed.
	 */
	constructor(
		message: string,
		options?: { cause?: unknown; unprocessed?: boolean },
	) {
		super(message, options, {
			definite: options?.unprocessed === true,
			retryable: true,
		});
		this.name = "ConnectionLostError";
	}
}

/** A response, an ack or a read session heartbeat did not arrive in time. */
export class TimeoutError extends S2Error {
	constructor(message: string, options?: { cause?: unknown }) {
		super(message, options, { definite: false, retryable: true });
		this.name = "TimeoutError";
	}
}

/**
 * A response or session message could not be decoded, was malformed, or
 * failed an SDK check.
 */
export class ProtocolError extends S2Error {
	constructor(message: string, options?: { cause?: unknown }) {
		super(message, options, { definite: false, retryable: false });
		this.name = "ProtocolError";
	}
}

/** A call was made on a closed client. */
export class ClientClosedError extends S2Error {
	constructor(message: string = "client is closed") {
		super(message, undefined, { definite: true, retryable: false });
		this.name = "ClientClosedError";
	}
}

/**
 * A session was aborted, a call was canceled, or the client closed while a
 * call was in flight.
 *
 * `cause` is the abort reason, when one was given.
 */
export class AbortedError extends S2Error {
	constructor(message: string = "aborted", options?: { cause?: unknown }) {
		super(message, options, { definite: false, retryable: false });
		this.name = "AbortedError";
	}
}

/**
 * The session closed, or began closing, before handling the call, and never
 * will handle it: an append session will not append the record or batch, and
 * a read session will not deliver another record.
 */
export class SessionClosedError extends S2Error {
	/** The session's failure, or `undefined` if it closed cleanly. */
	public readonly failure: S2Error | undefined;

	constructor(message: string = "session is closed", failure?: S2Error) {
		super(
			failure ? `${message}: ${failure.message}` : message,
			{
				cause: failure,
			},
			{ definite: true, retryable: false },
		);
		this.name = "SessionClosedError";
		this.failure = failure;
	}

	override rootCause(): S2Error {
		return this.failure ? this.failure.rootCause() : this;
	}
}

/**
 * The final append attempt failed without side effects, but an earlier attempt
 * may have appended the batch, so the append as a whole may have taken effect.
 */
export class IndefiniteAppendError extends S2Error {
	/** The error of the final attempt. */
	public readonly finalAttemptError: S2Error;

	constructor(finalAttemptError: S2Error) {
		super(
			`append may have taken effect in an earlier attempt; final attempt failed: ${finalAttemptError.message}`,
			{ cause: finalAttemptError },
			{ definite: false, retryable: finalAttemptError.isRetryable() },
		);
		this.name = "IndefiniteAppendError";
		this.finalAttemptError = finalAttemptError;
	}

	override hasNoSideEffects(): boolean {
		return false;
	}

	override rootCause(): S2Error {
		return this.finalAttemptError.rootCause();
	}
}

type ErrorCodeInfo = {
	status: number;
	retryable: boolean;
	noSideEffects: boolean;
};

const code = (
	status: number,
	retryable: boolean,
	noSideEffects: boolean,
): ErrorCodeInfo => ({ status, retryable, noSideEffects });

/**
 * Copy of `s2-specs/s2/v1/error-codes.json`; the conformance tests check that
 * the two match.
 *
 * @internal
 */
export const ERROR_CODES: Readonly<Record<string, ErrorCodeInfo>> = {
	access_token_not_found: code(404, false, true),
	authn: code(401, false, true),
	bad_frame: code(400, false, true),
	bad_header: code(400, false, true),
	bad_json: code(400, false, true),
	bad_path: code(400, false, true),
	bad_proto: code(400, false, true),
	bad_query: code(400, false, true),
	basin_deletion_pending: code(409, false, true),
	basin_not_found: code(404, false, true),
	client_hangup: code(499, false, false),
	decryption_failed: code(400, false, true),
	hot_server: code(502, true, true),
	invalid: code(422, false, true),
	network_policy_denied: code(403, false, true),
	network_policy_in_use: code(409, false, true),
	network_policy_not_found: code(404, false, true),
	not_implemented: code(501, false, true),
	other: code(500, true, false),
	permission_denied: code(403, false, true),
	quota_exhausted: code(403, false, true),
	rate_limited: code(429, true, true),
	request_timeout: code(408, true, false),
	resource_already_exists: code(409, false, true),
	server_draining: code(503, true, true),
	storage: code(500, true, false),
	stream_deletion_pending: code(409, false, true),
	stream_not_found: code(404, false, true),
	transaction_conflict: code(409, true, true),
	unavailable: code(503, true, false),
	upstream_timeout: code(504, true, false),
};

const RETRYABLE_STATUSES = new Set([408, 429, 500, 502, 503, 504]);

function classifyServerError(
	status: number,
	errorCode: string | undefined,
): Classification {
	// A code only counts at the status documented for it.
	const known =
		errorCode !== undefined && Object.hasOwn(ERROR_CODES, errorCode)
			? ERROR_CODES[errorCode]
			: undefined;
	const info = known?.status === status ? known : undefined;
	return {
		// The server checks append conditions before changing the stream, so
		// every 412 is definite.
		definite: status === 412 || info?.noSideEffects === true,
		retryable: info ? info.retryable : RETRYABLE_STATUSES.has(status),
	};
}

/**
 * A non-2xx response from the server.
 *
 * `status` and `code` are the programmatic contract. `message` is for people
 * and must not be parsed.
 */
export class ServerError extends S2Error {
	/** HTTP status code. */
	public readonly status: number;
	/**
	 * Error code from the server, or `undefined` if the response had none.
	 *
	 * @see https://s2.dev/docs/api/error-codes
	 */
	public readonly code: string | undefined;

	constructor({
		status,
		message,
		code,
	}: {
		status: number;
		message: string;
		code?: string;
	}) {
		super(message, undefined, classifyServerError(status, code));
		this.name = "ServerError";
		this.status = status;
		this.code = code;
	}
}

/** The append's `matchSeqNum` did not match. */
export class SeqNumMismatchError extends ServerError {
	/** The sequence number the stream will assign next. */
	public readonly assignableSeqNum: number;

	constructor({
		message,
		assignableSeqNum,
	}: {
		message: string;
		assignableSeqNum: number;
	}) {
		super({ status: 412, message });
		this.name = "SeqNumMismatchError";
		this.assignableSeqNum = assignableSeqNum;
	}
}

/** The append's fencing token did not match. */
export class FencingTokenMismatchError extends ServerError {
	/** The stream's current fencing token. */
	public readonly currentFencingToken: string;

	constructor({
		message,
		currentFencingToken,
	}: {
		message: string;
		currentFencingToken: string;
	}) {
		super({ status: 412, message });
		this.name = "FencingTokenMismatchError";
		this.currentFencingToken = currentFencingToken;
	}
}

/**
 * A read started from a position that has not been written.
 *
 * @see https://s2.dev/docs/api/records/read#starting-point-out-of-range
 */
export class ReadUnwrittenError extends ServerError {
	/** The tail position of the stream. */
	public readonly tail: StreamPosition;

	constructor({ message, tail }: { message: string; tail: StreamPosition }) {
		super({ status: 416, message });
		this.name = "ReadUnwrittenError";
		this.tail = tail;
	}
}

const utf8 = new TextDecoder("utf-8", { fatal: true });

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isRepresentableInteger(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/**
 * The error for a non-2xx response, or for a session's terminal message.
 *
 * @param body The response body, or `undefined` if it could not be read.
 */
export function serverError(
	status: number,
	body: Uint8Array | string | undefined,
): ServerError {
	let text = "";
	if (typeof body === "string") {
		text = body;
	} else if (body !== undefined) {
		try {
			text = utf8.decode(body);
		} catch {
			text = "";
		}
	}
	if (text === "") {
		text = String(status);
	}

	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		parsed = undefined;
	}
	if (!isPlainObject(parsed)) {
		return new ServerError({ status, message: text });
	}

	if (status === 412) {
		const seqNum = parsed.seq_num_mismatch;
		if (isRepresentableInteger(seqNum)) {
			return new SeqNumMismatchError({
				message: text,
				assignableSeqNum: seqNum,
			});
		}
		const token = parsed.fencing_token_mismatch;
		if (typeof token === "string") {
			return new FencingTokenMismatchError({
				message: text,
				currentFencingToken: token,
			});
		}
	}
	if (status === 416 && isPlainObject(parsed.tail)) {
		const { seq_num: seqNum, timestamp } = parsed.tail;
		if (isRepresentableInteger(seqNum) && isRepresentableInteger(timestamp)) {
			return new ReadUnwrittenError({
				message: text,
				tail: { seqNum, timestamp },
			});
		}
	}

	if (typeof parsed.code === "string" && typeof parsed.message === "string") {
		return new ServerError({
			status,
			message: parsed.message,
			code: parsed.code,
		});
	}
	return new ServerError({ status, message: text });
}

// Kept off ServerError so the hint stays out of the public type and printed errors.
const retryAfterHints = new WeakMap<S2Error, number>();

const MAX_RETRY_AFTER_MILLIS = 60_000;

/**
 * The delay a `retry-after-ms` header asks for, at most 60 s, or `undefined`
 * if the header is absent, repeated or malformed.
 *
 * @param value The header as `Headers.get` returns it: repeated headers are
 *   joined with `", "`.
 */
export function parseRetryAfterMillis(
	value: string | null | undefined,
): number | undefined {
	if (value === null || value === undefined) return undefined;
	const digits = value.replace(/^[ \t]+|[ \t]+$/g, "");
	if (!/^[0-9]+$/.test(digits)) return undefined;
	const significant = digits.replace(/^0+/, "");
	// More digits than the cap has is already over it, whatever Number holds.
	if (significant.length > String(MAX_RETRY_AFTER_MILLIS).length) {
		return MAX_RETRY_AFTER_MILLIS;
	}
	return Math.min(Number(significant || "0"), MAX_RETRY_AFTER_MILLIS);
}

/** Record the `retry-after-ms` header of the response behind `error`. */
export function setRetryAfter(
	error: S2Error,
	header: string | null | undefined,
): void {
	const hint = parseRetryAfterMillis(header);
	if (hint !== undefined) {
		retryAfterHints.set(error, hint);
	}
}

/** The error for a non-2xx `Response`, consuming its body. */
export async function serverErrorFromResponse(
	response: Response,
): Promise<ServerError> {
	let body: Uint8Array | undefined;
	try {
		body = new Uint8Array(await response.arrayBuffer());
	} catch {
		body = undefined;
	}
	const error = serverError(response.status, body);
	setRetryAfter(error, response.headers.get("retry-after-ms"));
	return error;
}

/** The server's `retry-after-ms` hint for `error`, when its response carried one. */
export function retryAfterMillis(error: S2Error): number | undefined {
	return retryAfterHints.get(error);
}

function errorCodeOf(error: unknown): string | undefined {
	for (
		let current = error, depth = 0;
		typeof current === "object" && current !== null && depth < 4;
		current = (current as { cause?: unknown }).cause, depth++
	) {
		const { code } = current as { code?: unknown };
		if (typeof code === "string") return code;
	}
	return undefined;
}

// System and undici codes for a connection that was never established, so no
// request bytes were written. `ConnectionRefused` is what Bun below 1.4.0
// reports for a refused connection or a failed name lookup.
const CONNECT_FAILURE_CODES = new Set([
	"ConnectionRefused",
	"ECONNREFUSED",
	"ENOTFOUND",
	"EAI_AGAIN",
	"UND_ERR_CONNECT_TIMEOUT",
]);

function describe(error: unknown): string {
	if (error instanceof Error) {
		const code = errorCodeOf(error);
		return code ? `${error.message} (${code})` : error.message;
	}
	try {
		return String(error);
	} catch {
		return "unknown error";
	}
}

/**
 * The error for a failure of the network or runtime underneath a request:
 * a rejected `fetch`, a broken response body, or a socket or HTTP/2 error.
 *
 * Where the runtime reports that the connection was never established, this
 * is a {@link ConnectError}. Any other failure may have happened after the
 * request was sent, so it is a {@link ConnectionLostError}.
 */
export function transportError(error: unknown): S2Error {
	if (error instanceof S2Error) {
		return error;
	}
	if (error instanceof Error && error.name === "AbortError") {
		return abortedError();
	}
	const code = errorCodeOf(error);
	if (code !== undefined && CONNECT_FAILURE_CODES.has(code)) {
		return new ConnectError(`connection failed: ${describe(error)}`, {
			cause: error,
		});
	}
	return new ConnectionLostError(`connection lost: ${describe(error)}`, {
		cause: error,
	});
}

/**
 * Convert anything thrown while handling a response into an {@link S2Error}.
 *
 * A network failure is classified by {@link transportError}. Anything else,
 * such as a response body that does not parse, is neither known to be safe
 * nor worth repeating, so it is a {@link ProtocolError}.
 */
export function s2Error(error: unknown): S2Error {
	if (error instanceof S2Error) {
		return error;
	}
	if (error instanceof Error && error.name === "AbortError") {
		return abortedError();
	}
	// `fetch` and response bodies report network failures as a TypeError.
	if (errorCodeOf(error) !== undefined || error instanceof TypeError) {
		return transportError(error);
	}
	return new ProtocolError(describe(error), { cause: error });
}

export async function withS2Error<T>(fn: () => Promise<T>): Promise<T> {
	try {
		return await fn();
	} catch (error) {
		throw s2Error(error);
	}
}

/**
 * Execute a generated client call and return its `data` on success.
 *
 * A non-2xx response has already been thrown as a {@link ServerError} by the
 * client's `fetch`. A response with no `data` that is not a 204 No Content is
 * a {@link ProtocolError}.
 */
export async function withS2Data<T>(
	fn: () => Promise<{ data?: T; response?: { status?: number } } | T>,
): Promise<T> {
	try {
		const res: any = await fn();
		if (
			res &&
			typeof res === "object" &&
			(Object.hasOwn(res, "data") || Object.hasOwn(res, "response"))
		) {
			if (typeof res.data !== "undefined") return res.data as T;
			// Treat 204 as success for void endpoints
			if (res.response?.status === 204) return undefined as T;
			throw new ProtocolError("empty response");
		}
		// Not a generated client response; return as-is
		return res as T;
	} catch (error) {
		throw s2Error(error);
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
	if (
		priorUncertainty &&
		error.hasNoSideEffects() &&
		!(error instanceof SessionClosedError)
	) {
		return new IndefiniteAppendError(error);
	}
	return error;
}

/** Helper: construct the error for a failed SDK check. */
export function invariantViolation(message: string): ProtocolError {
	return new ProtocolError(`invariant violation: ${message}`);
}

/** Helper: construct the error for a canceled call or an aborted session. */
export function abortedError(
	message: string = "Request cancelled",
	cause?: unknown,
): AbortedError {
	return new AbortedError(message, { cause });
}

/**
 * Construct an {@link AbortedError} from an arbitrary abort reason without
 * throwing on values that fail string coercion (e.g. a Symbol in a template
 * literal or a null-prototype object).
 */
export function abortedFromReason(
	prefix: string,
	reason: unknown,
): AbortedError {
	if (reason instanceof AbortedError) {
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

export function isServerDraining(error: unknown): boolean {
	return (
		error instanceof ServerError &&
		error.status === 503 &&
		error.code === "server_draining"
	);
}

/** Whether the server asked to be left, so its connection takes no new request. */
export function retiresConnection(error: unknown): boolean {
	return (
		error instanceof ServerError &&
		(error.code === "server_draining" || error.code === "hot_server")
	);
}

/**
 * Runs one attempt of a delete. The resource already being gone, reported
 * with its own not-found `code`, is what the delete asked for.
 */
export async function deleted(
	code: string,
	attempt: () => Promise<unknown>,
): Promise<void> {
	try {
		await attempt();
	} catch (error) {
		if (
			error instanceof ServerError &&
			error.status === 404 &&
			error.code === code
		) {
			return;
		}
		throw error;
	}
}
