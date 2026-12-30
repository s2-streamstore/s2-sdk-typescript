import type { StreamPosition } from "./types.js";

/**
 * Known server error codes returned in structured S2 API error responses.
 *
 * Newer servers may return additional codes not listed here; {@link ServerError.code}
 * preserves the raw code string verbatim, while {@link ServerError.knownCode}
 * returns a value only when recognized and paired with its defined HTTP status.
 */
export type ErrorCode = keyof typeof ERROR_CODES;

type ErrorCodeInfo = {
	readonly status: number;
	readonly retryable: boolean;
	readonly noSideEffects: boolean;
};

/**
 * Server error-code metadata mapping each recognized code to its defined HTTP
 * status, retryability, and side-effect guarantee.
 */
export const ERROR_CODES = {
	access_token_not_found: {
		status: 404,
		retryable: false,
		noSideEffects: true,
	},
	authn: { status: 401, retryable: false, noSideEffects: true },
	bad_frame: { status: 400, retryable: false, noSideEffects: true },
	bad_header: { status: 400, retryable: false, noSideEffects: true },
	bad_json: { status: 400, retryable: false, noSideEffects: true },
	bad_path: { status: 400, retryable: false, noSideEffects: true },
	bad_proto: { status: 400, retryable: false, noSideEffects: true },
	bad_query: { status: 400, retryable: false, noSideEffects: true },
	basin_deletion_pending: {
		status: 409,
		retryable: false,
		noSideEffects: true,
	},
	basin_export_conflict: {
		status: 409,
		retryable: false,
		noSideEffects: true,
	},
	basin_import_pending: {
		status: 409,
		retryable: false,
		noSideEffects: true,
	},
	basin_not_found: { status: 404, retryable: false, noSideEffects: true },
	client_hangup: { status: 499, retryable: false, noSideEffects: false },
	decryption_failed: { status: 400, retryable: false, noSideEffects: true },
	export_not_found: {
		status: 404,
		retryable: false,
		noSideEffects: true,
	},
	hot_server: { status: 502, retryable: true, noSideEffects: true },
	invalid: { status: 422, retryable: false, noSideEffects: true },
	network_policy_denied: { status: 403, retryable: false, noSideEffects: true },
	network_policy_in_use: { status: 409, retryable: false, noSideEffects: true },
	network_policy_not_found: {
		status: 404,
		retryable: false,
		noSideEffects: true,
	},
	not_implemented: { status: 501, retryable: false, noSideEffects: true },
	other: { status: 500, retryable: true, noSideEffects: false },
	permission_denied: { status: 403, retryable: false, noSideEffects: true },
	quota_exhausted: { status: 403, retryable: false, noSideEffects: true },
	rate_limited: { status: 429, retryable: true, noSideEffects: true },
	request_timeout: { status: 408, retryable: true, noSideEffects: false },
	resource_already_exists: {
		status: 409,
		retryable: false,
		noSideEffects: true,
	},
	server_draining: { status: 503, retryable: true, noSideEffects: true },
	storage: { status: 500, retryable: true, noSideEffects: false },
	stream_deletion_pending: {
		status: 409,
		retryable: false,
		noSideEffects: true,
	},
	stream_not_found: { status: 404, retryable: false, noSideEffects: true },
	transaction_conflict: { status: 409, retryable: true, noSideEffects: true },
	unavailable: { status: 503, retryable: true, noSideEffects: false },
	unprocessed: { status: 503, retryable: true, noSideEffects: true },
	upstream_timeout: { status: 504, retryable: true, noSideEffects: false },
} as const satisfies Record<string, ErrorCodeInfo>;

const ERROR_CODE_MAP = new Map<string, ErrorCodeInfo>(
	Object.entries(ERROR_CODES),
);

const RETRYABLE_HTTP_STATUSES = new Set([408, 429, 500, 502, 503, 504]);

/** Operation metadata attached to surfaced errors. */
export interface OpScope {
	readonly operation: string;
	readonly basin?: string;
	readonly stream?: string;
	readonly readOnly: boolean;
}

/** @internal Call context attached to surfaced errors. */
export interface ErrorContext {
	readonly op: OpScope;
	readonly attempts: number;
}

// BASE_MESSAGE, NO_SIDE_EFFECTS, and RECONNECT_ADVISED are tagged @hidden
// (not @internal) so stripInternal keeps them in emitted .d.ts files,
// preserving structural type-guard narrowing across subclasses and mixed
// ESM/CJS S2Error instances while hiding them from TypeDoc.
const ERROR_CONTEXT = Symbol("s2.errorContext");
const BASE_MESSAGE = Symbol("s2.baseMessage");
const FORMAT_DETAIL = Symbol("s2.formatDetail");
const WITH_CONTEXT = Symbol("s2.withContext");
const NO_SIDE_EFFECTS = Symbol("s2.noSideEffects");
const RECONNECT_ADVISED = Symbol("s2.reconnectAdvised");

// Kept off S2Error so the hint stays out of the public type and printed errors.
const retryAfterHints = new WeakMap<S2Error, number>();

/** @internal The server's `retry-after-ms` hint for `error`, when its response carried one. */
export function retryAfterMillis(error: S2Error): number | undefined {
	return retryAfterHints.get(error);
}

// Tracks a received non-2xx response whose body was still streaming when a
// per-attempt TimeoutError fired, so the attempt surfaces a plain ServerError.
const stalledHttpErrors = new WeakMap<TimeoutError, ServerError>();

/** @internal Record a plain ServerError when a TimeoutError aborts a non-2xx body read. */
export function setStalledHttpError(
	timeout: TimeoutError,
	error: ServerError,
): void {
	stalledHttpErrors.set(timeout, error);
}

/** @internal Clear and return any stalled non-2xx ServerError recorded for `timeout`. */
export function takeStalledHttpError(
	timeout: TimeoutError,
): ServerError | undefined {
	const error = stalledHttpErrors.get(timeout);
	if (error) stalledHttpErrors.delete(timeout);
	return error;
}

function copyRetryAfterHint(from: S2Error, to: S2Error): void {
	const hint = retryAfterHints.get(from);
	if (hint !== undefined) {
		retryAfterHints.set(to, hint);
	}
}

function formatContextPrefix(ctx: ErrorContext | undefined): string {
	if (!ctx || !ctx.op.operation) return "";
	const { operation, basin, stream } = ctx.op;
	let prefix = operation;
	if (basin && stream) {
		prefix += ` (basin=${basin}, stream=${stream})`;
	} else if (basin) {
		prefix += ` (basin=${basin})`;
	} else if (stream) {
		prefix += ` (stream=${stream})`;
	}
	if (ctx.attempts > 1) {
		prefix += ` after ${ctx.attempts} attempts`;
	}
	return `${prefix}: `;
}

function messageWithin(
	inner: S2Error,
	outerCtx: ErrorContext | undefined,
): string {
	const innerCtx = inner[ERROR_CONTEXT];
	if (
		!outerCtx ||
		!innerCtx ||
		innerCtx.op.operation !== outerCtx.op.operation ||
		innerCtx.op.basin !== outerCtx.op.basin ||
		innerCtx.op.stream !== outerCtx.op.stream
	) {
		return inner.message;
	}
	const hasDifferentAttempts =
		innerCtx.attempts > 1 && innerCtx.attempts !== outerCtx.attempts;
	const attemptsPrefix = hasDifferentAttempts
		? `after ${innerCtx.attempts} attempts: `
		: "";
	const nestedCtx: ErrorContext = hasDifferentAttempts
		? { ...outerCtx, attempts: innerCtx.attempts }
		: outerCtx;
	return attemptsPrefix + inner[FORMAT_DETAIL](nestedCtx);
}

function preserveStack<T extends S2Error>(from: S2Error, to: T): T {
	if (from.stack !== undefined) {
		const fromHeader = from.message
			? `${from.name}: ${from.message}`
			: from.name;
		const toHeader = to.message ? `${to.name}: ${to.message}` : to.name;
		const nextChar = from.stack[fromHeader.length];
		if (
			from.stack.startsWith(fromHeader) &&
			(nextChar === "\n" || nextChar === "\r" || nextChar === undefined)
		) {
			to.stack = toHeader + from.stack.slice(fromHeader.length);
		} else {
			const frameIndex = from.stack.indexOf("\n    at ");
			to.stack =
				frameIndex !== -1
					? toHeader + from.stack.slice(frameIndex)
					: `${toHeader}\n${from.stack}`;
		}
	}
	copyRetryAfterHint(from, to);
	return to;
}

/**
 * Base class for every error raised by the S2 SDK.
 *
 * Catch `S2Error` to handle any SDK failure, or match a specific subclass such
 * as {@link ServerError}, {@link ValidationError}, {@link ConnectError},
 * {@link ConnectionLostError}, {@link TimeoutError}, {@link ProtocolError},
 * {@link ClientClosedError}, {@link SessionClosedError}, {@link AbortedError},
 * or {@link IndefiniteAppendError}.
 */
export class S2Error extends Error {
	/** @internal */
	[ERROR_CONTEXT]?: ErrorContext;
	/** @hidden */
	[BASE_MESSAGE]: string;

	constructor(message: string, options?: ErrorOptions) {
		super(message, options);
		this.name = "S2Error";
		this[BASE_MESSAGE] = message;
	}

	/** Whether repeating the operation may succeed. */
	isRetryable(): boolean {
		return false;
	}

	/**
	 * Whether the failed attempt—and, for retried appends, the entire append—
	 * certainly had no side effects.
	 */
	hasNoSideEffects(): boolean {
		return false;
	}

	/**
	 * Recursively unwrap {@link IndefiniteAppendError} and
	 * {@link SessionClosedError} wrappers to return the underlying root error.
	 *
	 * Stops at a clean {@link SessionClosedError} (`failure === undefined`) or
	 * any non-wrapper error (including {@link AbortedError}).
	 *
	 * Always check {@link hasNoSideEffects} and {@link isRetryable} on the
	 * outer error rather than the returned root cause.
	 */
	rootCause(): S2Error {
		let err: S2Error = this;
		while (true) {
			if (err instanceof IndefiniteAppendError) {
				err = err.finalAttemptError;
			} else if (err instanceof SessionClosedError && err.failure) {
				err = err.failure;
			} else {
				return err;
			}
		}
	}

	/** @internal Format this error's detail without its leading call prefix. */
	[FORMAT_DETAIL](_ctx?: ErrorContext): string {
		return this[BASE_MESSAGE];
	}

	/** @internal Return a copy of this error with operation context attached. */
	[WITH_CONTEXT](ctx: ErrorContext): S2Error {
		const copy = new S2Error(
			this[BASE_MESSAGE],
			this.cause !== undefined ? { cause: this.cause } : undefined,
		);
		copy.name = this.name;
		copy[ERROR_CONTEXT] = ctx;
		copy.message = `${formatContextPrefix(ctx)}${this[FORMAT_DETAIL](ctx)}`;
		return preserveStack(this, copy);
	}
}

/**
 * Attach operation context (`operation`, `basin`, `stream`, `attempts`) to an
 * `S2Error` without mutating the original instance. Errors that already carry
 * operation context are returned unchanged.
 *
 * @internal
 */
export function attachErrorContext<T extends S2Error>(
	error: T,
	op: OpScope | undefined,
	attempts: number = 1,
): T {
	if (!op || !op.operation) {
		return error;
	}
	if (error[ERROR_CONTEXT]?.op.operation) {
		return error;
	}
	return error[WITH_CONTEXT]({ op, attempts }) as T;
}

/**
 * Execute `fn`, attaching `op` to any thrown `S2Error`.
 *
 * @internal
 */
export function withOpScope<T>(op: OpScope, fn: () => T): T {
	try {
		return fn();
	} catch (error) {
		if (error instanceof S2Error) {
			throw attachErrorContext(error, op, 1);
		}
		throw error;
	}
}

function formatServerErrorDetail(
	status: number,
	code: string | undefined,
	serverMessage: string,
): string {
	if (code !== undefined) {
		return `${code} (HTTP ${status}): ${serverMessage}`;
	}
	if (serverMessage === String(status)) {
		return `HTTP ${status}`;
	}
	return `HTTP ${status}: ${serverMessage}`;
}

/**
 * An unsuccessful HTTP response or session terminal error returned by S2.
 *
 * `status` and `code` are the programmatic contract; `serverMessage` and
 * `message` are for diagnostics and should not be parsed.
 */
export class ServerError extends S2Error {
	/** HTTP status code returned by the server. */
	public readonly status: number;
	/** Server error code when the response carried an API error object. */
	public readonly code?: string;
	/**
	 * Verbatim message from the server: the JSON `message` field for structured
	 * error responses, the response body text otherwise, or the decimal HTTP
	 * status when the body is empty, non-UTF-8, or unreadable.
	 */
	public readonly serverMessage: string;
	/** Server-assigned request ID from the `x-request-id` response header, when present. */
	public readonly requestId?: string;
	/** @hidden */
	[NO_SIDE_EFFECTS]: boolean;

	constructor(options: {
		status: number;
		message: string;
		code?: string;
		requestId?: string;
		noSideEffects?: boolean;
		cause?: unknown;
	}) {
		super(
			formatServerErrorDetail(options.status, options.code, options.message),
			options.cause !== undefined ? { cause: options.cause } : undefined,
		);
		this.name = "ServerError";
		this.status = options.status;
		this.code = options.code;
		this.serverMessage = options.message;
		this.requestId = options.requestId;
		this[NO_SIDE_EFFECTS] = options.noSideEffects ?? false;
	}

	/**
	 * Return the recognized {@link ErrorCode} when `code` is known to this SDK
	 * and arrived with its defined HTTP status; otherwise `undefined`.
	 */
	knownCode(): ErrorCode | undefined {
		if (this.code === undefined) return undefined;
		const info = ERROR_CODE_MAP.get(this.code);
		return info && info.status === this.status
			? (this.code as ErrorCode)
			: undefined;
	}

	/**
	 * Whether this error matches the given recognized {@link ErrorCode} paired
	 * with its defined HTTP status.
	 */
	hasErrorCode(code: ErrorCode): boolean {
		return this.knownCode() === code;
	}

	override isRetryable(): boolean {
		if (this.code !== undefined) {
			const info = ERROR_CODE_MAP.get(this.code);
			if (info && info.status === this.status) {
				return info.retryable;
			}
		}
		return RETRYABLE_HTTP_STATUSES.has(this.status);
	}

	override hasNoSideEffects(): boolean {
		if (this[NO_SIDE_EFFECTS] || this[ERROR_CONTEXT]?.op.readOnly) {
			return true;
		}
		if (this.status === 412) {
			return true;
		}
		if (this.code !== undefined) {
			const info = ERROR_CODE_MAP.get(this.code);
			if (info && info.status === this.status) {
				return info.noSideEffects;
			}
		}
		return false;
	}

	/** @internal */
	override [FORMAT_DETAIL](): string {
		return formatServerErrorDetail(this.status, this.code, this.serverMessage);
	}

	/** @internal */
	override [WITH_CONTEXT](ctx: ErrorContext): ServerError {
		const copy = new ServerError({
			status: this.status,
			message: this.serverMessage,
			code: this.code,
			requestId: this.requestId,
			noSideEffects: this[NO_SIDE_EFFECTS],
			cause: this.cause,
		});
		copy[ERROR_CONTEXT] = ctx;
		copy.message = `${formatContextPrefix(ctx)}${this[FORMAT_DETAIL]()}`;
		return preserveStack(this, copy);
	}
}

/**
 * Thrown when an append fails with HTTP 412 because `matchSeqNum` did not match
 * the stream's next assignable sequence number.
 */
export class SeqNumMismatchError extends ServerError {
	/** The sequence number the stream will assign next. */
	public readonly assignableSeqNum: number;

	constructor({
		assignableSeqNum,
		message,
		status = 412,
		requestId,
	}: {
		assignableSeqNum: number;
		message?: string;
		status?: number;
		requestId?: string;
	}) {
		const detail = `sequence number mismatch (assignableSeqNum=${assignableSeqNum})`;
		super({
			status,
			message: message ?? detail,
			requestId,
		});
		this.name = "SeqNumMismatchError";
		this.assignableSeqNum = assignableSeqNum;
		this.message = detail;
	}

	override isRetryable(): boolean {
		return false;
	}

	override hasNoSideEffects(): boolean {
		return true;
	}

	/** @internal */
	override [FORMAT_DETAIL](): string {
		return `sequence number mismatch (assignableSeqNum=${this.assignableSeqNum})`;
	}

	/** @internal */
	override [WITH_CONTEXT](ctx: ErrorContext): SeqNumMismatchError {
		const copy = new SeqNumMismatchError({
			assignableSeqNum: this.assignableSeqNum,
			message: this.serverMessage,
			status: this.status,
			requestId: this.requestId,
		});
		copy[ERROR_CONTEXT] = ctx;
		copy.message = `${formatContextPrefix(ctx)}${this[FORMAT_DETAIL]()}`;
		return preserveStack(this, copy);
	}
}

/**
 * Thrown when an append fails with HTTP 412 because `fencingToken` did not
 * match the stream's current fencing token.
 */
export class FencingTokenMismatchError extends ServerError {
	/** The stream's current fencing token. */
	public readonly currentFencingToken: string;

	constructor({
		currentFencingToken,
		message,
		status = 412,
		requestId,
	}: {
		currentFencingToken: string;
		message?: string;
		status?: number;
		requestId?: string;
	}) {
		const detail = `fencing token mismatch (currentFencingToken=${JSON.stringify(currentFencingToken)})`;
		super({
			status,
			message: message ?? detail,
			requestId,
		});
		this.name = "FencingTokenMismatchError";
		this.currentFencingToken = currentFencingToken;
		this.message = detail;
	}

	override isRetryable(): boolean {
		return false;
	}

	override hasNoSideEffects(): boolean {
		return true;
	}

	/** @internal */
	override [FORMAT_DETAIL](): string {
		return `fencing token mismatch (currentFencingToken=${JSON.stringify(this.currentFencingToken)})`;
	}

	/** @internal */
	override [WITH_CONTEXT](ctx: ErrorContext): FencingTokenMismatchError {
		const copy = new FencingTokenMismatchError({
			currentFencingToken: this.currentFencingToken,
			message: this.serverMessage,
			status: this.status,
			requestId: this.requestId,
		});
		copy[ERROR_CONTEXT] = ctx;
		copy.message = `${formatContextPrefix(ctx)}${this[FORMAT_DETAIL]()}`;
		return preserveStack(this, copy);
	}
}

/**
 * Thrown when a read fails with HTTP 416 because the requested starting
 * position has not been written.
 */
export class ReadUnwrittenError extends ServerError {
	/** The stream's current tail position. */
	public readonly tail: StreamPosition;

	constructor({
		tail,
		message,
		status = 416,
		requestId,
	}: {
		tail: StreamPosition;
		message?: string;
		status?: number;
		requestId?: string;
	}) {
		const detail = `read from unwritten position (tail seqNum=${tail.seqNum})`;
		super({
			status,
			message: message ?? detail,
			requestId,
			noSideEffects: true,
		});
		this.name = "ReadUnwrittenError";
		this.tail = tail;
		this.message = detail;
	}

	override isRetryable(): boolean {
		return false;
	}

	override hasNoSideEffects(): boolean {
		return true;
	}

	/** @internal */
	override [FORMAT_DETAIL](): string {
		return `read from unwritten position (tail seqNum=${this.tail.seqNum})`;
	}

	/** @internal */
	override [WITH_CONTEXT](ctx: ErrorContext): ReadUnwrittenError {
		const copy = new ReadUnwrittenError({
			tail: this.tail,
			message: this.serverMessage,
			status: this.status,
			requestId: this.requestId,
		});
		copy[ERROR_CONTEXT] = ctx;
		copy.message = `${formatContextPrefix(ctx)}${this[FORMAT_DETAIL]()}`;
		return preserveStack(this, copy);
	}
}

/** Invalid input or configuration rejected before sending a request. */
export class ValidationError extends S2Error {
	constructor(message: string, options?: ErrorOptions) {
		super(message, options);
		this.name = "ValidationError";
	}

	override hasNoSideEffects(): boolean {
		return true;
	}

	/** @internal */
	override [WITH_CONTEXT](ctx: ErrorContext): ValidationError {
		const copy = new ValidationError(
			this[BASE_MESSAGE],
			this.cause !== undefined ? { cause: this.cause } : undefined,
		);
		copy.name = this.name;
		copy[ERROR_CONTEXT] = ctx;
		copy.message = `${formatContextPrefix(ctx)}${this[FORMAT_DETAIL]()}`;
		return preserveStack(this, copy);
	}
}

/**
 * A connection could not be established, or the connection timeout elapsed.
 * No request bytes were sent.
 */
export class ConnectError extends S2Error {
	constructor(message: string, options?: ErrorOptions) {
		super(message, options);
		this.name = "ConnectError";
	}

	override isRetryable(): boolean {
		return true;
	}

	override hasNoSideEffects(): boolean {
		return true;
	}

	/** @internal */
	override [WITH_CONTEXT](ctx: ErrorContext): ConnectError {
		const copy = new ConnectError(
			this[BASE_MESSAGE],
			this.cause !== undefined ? { cause: this.cause } : undefined,
		);
		copy[ERROR_CONTEXT] = ctx;
		copy.message = `${formatContextPrefix(ctx)}${this[FORMAT_DETAIL]()}`;
		return preserveStack(this, copy);
	}
}

/**
 * A request or connection broke, or a response ended prematurely.
 */
export class ConnectionLostError extends S2Error {
	/** @hidden */
	[NO_SIDE_EFFECTS]: boolean;
	/** @hidden */
	[RECONNECT_ADVISED]?: boolean;

	constructor(
		message: string,
		options?: ErrorOptions & { noSideEffects?: boolean },
	) {
		super(
			message,
			options?.cause !== undefined ? { cause: options.cause } : undefined,
		);
		this.name = "ConnectionLostError";
		this[NO_SIDE_EFFECTS] = options?.noSideEffects ?? false;
	}

	override isRetryable(): boolean {
		return true;
	}

	override hasNoSideEffects(): boolean {
		return Boolean(this[NO_SIDE_EFFECTS] || this[ERROR_CONTEXT]?.op.readOnly);
	}

	/** @internal */
	override [WITH_CONTEXT](ctx: ErrorContext): ConnectionLostError {
		const copy = new ConnectionLostError(this[BASE_MESSAGE], {
			cause: this.cause,
			noSideEffects: this[NO_SIDE_EFFECTS],
		});
		copy[ERROR_CONTEXT] = ctx;
		copy.message = `${formatContextPrefix(ctx)}${this[FORMAT_DETAIL]()}`;
		if (this[RECONNECT_ADVISED]) copy[RECONNECT_ADVISED] = true;
		return preserveStack(this, copy);
	}
}

/**
 * A request, append acknowledgement, or read-session heartbeat timed out.
 */
export class TimeoutError extends S2Error {
	/** @hidden */
	[NO_SIDE_EFFECTS]: boolean;

	constructor(
		message: string,
		options?: ErrorOptions & { noSideEffects?: boolean },
	) {
		super(
			message,
			options?.cause !== undefined ? { cause: options.cause } : undefined,
		);
		this.name = "TimeoutError";
		this[NO_SIDE_EFFECTS] = options?.noSideEffects ?? false;
	}

	override isRetryable(): boolean {
		return true;
	}

	override hasNoSideEffects(): boolean {
		return Boolean(this[NO_SIDE_EFFECTS] || this[ERROR_CONTEXT]?.op.readOnly);
	}

	/** @internal */
	override [WITH_CONTEXT](ctx: ErrorContext): TimeoutError {
		const copy = new TimeoutError(this[BASE_MESSAGE], {
			cause: this.cause,
			noSideEffects: this[NO_SIDE_EFFECTS],
		});
		copy[ERROR_CONTEXT] = ctx;
		copy.message = `${formatContextPrefix(ctx)}${this[FORMAT_DETAIL]()}`;
		return preserveStack(this, copy);
	}
}

/**
 * A response or session message could not be decoded, was malformed, or
 * violated an SDK check.
 */
export class ProtocolError extends S2Error {
	/** @hidden */
	[NO_SIDE_EFFECTS]: boolean;

	constructor(
		message: string,
		options?: ErrorOptions & { noSideEffects?: boolean },
	) {
		super(
			message,
			options?.cause !== undefined ? { cause: options.cause } : undefined,
		);
		this.name = "ProtocolError";
		this[NO_SIDE_EFFECTS] = options?.noSideEffects ?? false;
	}

	override hasNoSideEffects(): boolean {
		return Boolean(this[NO_SIDE_EFFECTS] || this[ERROR_CONTEXT]?.op.readOnly);
	}

	/** @internal */
	override [WITH_CONTEXT](ctx: ErrorContext): ProtocolError {
		const copy = new ProtocolError(this[BASE_MESSAGE], {
			cause: this.cause,
			noSideEffects: this[NO_SIDE_EFFECTS],
		});
		copy[ERROR_CONTEXT] = ctx;
		copy.message = `${formatContextPrefix(ctx)}${this[FORMAT_DETAIL]()}`;
		return preserveStack(this, copy);
	}
}

/**
 * A buffered unary response exceeded the configured or maximum response byte limit.
 */
export class ResponseTooLargeError extends ProtocolError {
	/** Configured or default response byte limit that was exceeded. */
	public readonly maxResponseBytes: number;

	constructor(
		maxResponseBytes: number,
		options?: ErrorOptions & { noSideEffects?: boolean; message?: string },
	) {
		super(
			options?.message ??
				`Response body exceeds size limit of ${maxResponseBytes} bytes`,
			options,
		);
		this.maxResponseBytes = maxResponseBytes;
	}

	/** @internal */
	override [WITH_CONTEXT](ctx: ErrorContext): ResponseTooLargeError {
		const copy = new ResponseTooLargeError(this.maxResponseBytes, {
			message: this[BASE_MESSAGE],
			cause: this.cause,
			noSideEffects: this[NO_SIDE_EFFECTS],
		});
		copy[ERROR_CONTEXT] = ctx;
		copy.message = `${formatContextPrefix(ctx)}${this[FORMAT_DETAIL]()}`;
		return preserveStack(this, copy);
	}
}

/** An operation was started after the client closed. */
export class ClientClosedError extends S2Error {
	constructor(message = "Client is closed") {
		super(message);
		this.name = "ClientClosedError";
	}

	override hasNoSideEffects(): boolean {
		return true;
	}

	/** @internal */
	override [WITH_CONTEXT](ctx: ErrorContext): ClientClosedError {
		const copy = new ClientClosedError(this[BASE_MESSAGE]);
		copy[ERROR_CONTEXT] = ctx;
		copy.message = `${formatContextPrefix(ctx)}${this[FORMAT_DETAIL]()}`;
		return preserveStack(this, copy);
	}
}

/**
 * A session was aborted, a call was canceled, or a unary call was in flight
 * when the client closed.
 */
export class AbortedError extends S2Error {
	/** @hidden */
	[NO_SIDE_EFFECTS]: boolean;

	constructor(
		message = "Request cancelled",
		options?: ErrorOptions & { noSideEffects?: boolean },
	) {
		super(
			message,
			options?.cause !== undefined ? { cause: options.cause } : undefined,
		);
		this.name = "AbortedError";
		this[NO_SIDE_EFFECTS] = options?.noSideEffects ?? false;
	}

	override hasNoSideEffects(): boolean {
		return Boolean(this[NO_SIDE_EFFECTS] || this[ERROR_CONTEXT]?.op.readOnly);
	}

	/** @internal */
	override [WITH_CONTEXT](ctx: ErrorContext): AbortedError {
		const copy = new AbortedError(this[BASE_MESSAGE], {
			cause: this.cause,
			noSideEffects: this[NO_SIDE_EFFECTS],
		});
		copy[ERROR_CONTEXT] = ctx;
		copy.message = `${formatContextPrefix(ctx)}${this[FORMAT_DETAIL]()}`;
		return preserveStack(this, copy);
	}
}

/**
 * The session closed or began closing before handling the requested operation.
 *
 * `failure` exposes the underlying session failure if one existed when this
 * error was created, or `undefined` after a clean close.
 */
export class SessionClosedError extends S2Error {
	/** The session's failure when this error was created, if any. */
	public readonly failure?: S2Error;

	constructor(failure?: S2Error) {
		const inner =
			failure instanceof SessionClosedError ? failure.failure : failure;
		super(
			inner ? `session closed: ${inner.message}` : "session closed",
			inner !== undefined ? { cause: inner } : undefined,
		);
		this.name = "SessionClosedError";
		this.failure = inner;
	}

	override hasNoSideEffects(): boolean {
		return true;
	}

	/** @internal */
	override [FORMAT_DETAIL](ctx?: ErrorContext): string {
		if (this.failure) {
			return `session closed: ${messageWithin(this.failure, ctx)}`;
		}
		return "session closed";
	}

	/** @internal */
	override [WITH_CONTEXT](ctx: ErrorContext): SessionClosedError {
		const copy = new SessionClosedError(this.failure);
		copy[ERROR_CONTEXT] = ctx;
		copy.message = `${formatContextPrefix(ctx)}${copy[FORMAT_DETAIL](ctx)}`;
		return preserveStack(this, copy);
	}
}

/**
 * The final append attempt failed with a definite error, but an earlier
 * attempt may have taken effect, making the overall append indeterminate.
 *
 * This wrapper is distinct from {@link finalAttemptError} so type checks for a
 * definite error (such as {@link SeqNumMismatchError}) do not match an append
 * that may already have been written.
 */
export class IndefiniteAppendError extends S2Error {
	/** The definite error returned by the final attempt. */
	public readonly finalAttemptError: S2Error;

	constructor(finalAttemptError: S2Error) {
		super(
			`append may have taken effect in an earlier attempt; final attempt failed: ${finalAttemptError.message}`,
			{ cause: finalAttemptError },
		);
		this.name = "IndefiniteAppendError";
		this.finalAttemptError = finalAttemptError;
	}

	override isRetryable(): boolean {
		return this.finalAttemptError.isRetryable();
	}

	override hasNoSideEffects(): boolean {
		return false;
	}

	/** @internal */
	override [FORMAT_DETAIL](ctx?: ErrorContext): string {
		return `append may have taken effect in an earlier attempt; final attempt failed: ${messageWithin(this.finalAttemptError, ctx)}`;
	}

	/** @internal */
	override [WITH_CONTEXT](ctx: ErrorContext): IndefiniteAppendError {
		const inner = this.finalAttemptError[ERROR_CONTEXT]?.op.operation
			? this.finalAttemptError
			: this.finalAttemptError[WITH_CONTEXT](ctx);
		const copy = new IndefiniteAppendError(inner);
		copy[ERROR_CONTEXT] = ctx;
		copy.message = `${formatContextPrefix(ctx)}${copy[FORMAT_DETAIL](ctx)}`;
		return preserveStack(this, copy);
	}
}

/**
 * Wrap a definite final error if an earlier attempt may have taken effect.
 * Already indefinite errors and {@link SessionClosedError} are returned
 * unchanged.
 *
 * @internal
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

/** @internal Construct a request timeout error. */
export function requestTimeoutError(timeoutMillis: number): TimeoutError {
	return new TimeoutError(`Request timed out after ${timeoutMillis}ms`);
}

/** @internal Construct an aborted error. */
export function abortedError(
	message: string = "Request cancelled",
	cause?: unknown,
	options?: { noSideEffects?: boolean },
): AbortedError {
	return new AbortedError(message, {
		cause,
		noSideEffects: options?.noSideEffects,
	});
}

/**
 * Construct an {@link AbortedError} from an arbitrary abort reason without
 * throwing on values that fail string coercion (such as a Symbol or a
 * null-prototype object).
 *
 * @internal
 */
export function abortedFromReason(
	prefix: string,
	reason: unknown,
): AbortedError {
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

/** @internal Construct a {@link SessionClosedError} carrying an optional session failure. */
export function appendSessionClosedError(cause?: S2Error): SessionClosedError {
	return new SessionClosedError(cause);
}

/** @internal Construct a definite {@link ConnectionLostError} for an unprocessed HTTP/2 stream. */
export function unprocessedHttp2StreamError(
	message: string,
	cause?: unknown,
): ConnectionLostError {
	return new ConnectionLostError(message, { cause, noSideEffects: true });
}

/** @internal Construct a reconnect-advised handover error. */
export function reconnectAdvisedError(): ConnectionLostError {
	const error = new ConnectionLostError(
		"Server advised the session to reconnect",
		{ noSideEffects: true },
	);
	error[RECONNECT_ADVISED] = true;
	return error;
}

/** @internal Whether an error represents server reconnect advice. */
export function isReconnectAdvised(error: S2Error): boolean {
	return (
		error instanceof ConnectionLostError && Boolean(error[RECONNECT_ADVISED])
	);
}

/** @internal Whether `error` is a `503 server_draining` server error. */
export function isServerDraining(error: S2Error): boolean {
	return error instanceof ServerError && error.hasErrorCode("server_draining");
}

/** @internal Whether `error` is a `502 hot_server` server error. */
export function isHotServer(error: S2Error): boolean {
	return error instanceof ServerError && error.hasErrorCode("hot_server");
}

type ErrorWithCode = Error & {
	code?: unknown;
	cause?: unknown;
};

/** Whether a socket error came from reading or writing, not from connecting. */
function lostEstablishedConnection(error: unknown): boolean {
	for (let e: any = error, i = 0; e && i < 5; e = e.cause, i++) {
		if (typeof e.syscall === "string") return e.syscall !== "connect";
	}
	return false;
}

const PRE_CONNECT_CODES = new Set([
	"ECONNREFUSED",
	"ConnectionRefused", // Older Bun fetch
	"ENOTFOUND",
	"EAI_AGAIN",
	"ENETUNREACH",
	"EHOSTUNREACH",
	"UND_ERR_CONNECT_TIMEOUT",
]);

const TIMEOUT_CODES = new Set([
	"UND_ERR_HEADERS_TIMEOUT",
	"UND_ERR_BODY_TIMEOUT",
]);

const CONNECTION_LOST_CODES = new Set([
	"ETIMEDOUT",
	"ECONNRESET",
	"EPIPE",
	"UND_ERR_SOCKET",
	"ERR_HTTP2_STREAM_ERROR",
	"ERR_HTTP2_SESSION_ERROR",
]);

function getErrorCode(error: unknown): string | undefined {
	if (!(error instanceof Error)) return undefined;
	const err = error as ErrorWithCode;

	if (typeof err.code === "string") return err.code;

	if (err.cause && typeof err.cause === "object") {
		const cause = err.cause as { code?: unknown; errors?: unknown };
		if (typeof cause.code === "string") {
			return cause.code;
		}
		// Node's Happy Eyeballs (autoSelectFamily) wraps multiple dial errors in AggregateError.
		if (Array.isArray(cause.errors) && cause.errors.length > 0) {
			const subCodes = cause.errors
				.map((sub) =>
					sub &&
					typeof sub === "object" &&
					typeof (sub as { code?: unknown }).code === "string"
						? (sub as { code: string }).code
						: undefined,
				)
				.filter((c): c is string => c !== undefined);
			if (
				subCodes.length === cause.errors.length &&
				subCodes.every((c) => PRE_CONNECT_CODES.has(c))
			) {
				return subCodes[0];
			}
		}
	}

	return undefined;
}

/** @internal Normalize failures at the transport boundary, including opaque fetch errors. */
export function transportError(error: unknown): S2Error {
	return s2Error(error, "transport");
}

/** @internal Browsers can replace a body stream failure with a TypeError in Response.json() or arrayBuffer(). */
export function responseError(error: unknown): S2Error {
	return error instanceof TypeError ? transportError(error) : s2Error(error);
}

/** @internal Normalize an unknown thrown error into a typed {@link S2Error}. */
export function s2Error(error: unknown, source?: "transport"): S2Error {
	if (error instanceof S2Error) {
		return error;
	}

	const code = getErrorCode(error);
	if (
		(code === "ENETUNREACH" || code === "EHOSTUNREACH") &&
		lostEstablishedConnection(error)
	) {
		return new ConnectionLostError(`Connection lost: ${code}`, {
			cause: error,
		});
	}
	if (code && PRE_CONNECT_CODES.has(code)) {
		return new ConnectError(`Connection failed: ${code}`, { cause: error });
	}
	if (code && TIMEOUT_CODES.has(code)) {
		return new TimeoutError(`Request timed out: ${code}`, { cause: error });
	}
	if (code === "ERR_HTTP2_GOAWAY_SESSION") {
		return unprocessedHttp2StreamError(`Connection failed: ${code}`, error);
	}
	if (code && CONNECTION_LOST_CODES.has(code)) {
		return new ConnectionLostError(`Connection lost: ${code}`, {
			cause: error,
		});
	}

	// Cancelled through a signal.
	if (error instanceof Error && error.name === "AbortError") {
		return abortedError("Request cancelled", error);
	}

	// JSON parsers can include record contents in the exception message.
	if (error instanceof SyntaxError) {
		return new ProtocolError("Invalid JSON response");
	}

	if (
		source === "transport" &&
		!code?.startsWith("Z_") &&
		!code?.startsWith("ZSTD_")
	) {
		return new ConnectionLostError("Connection lost", { cause: error });
	}

	return new ProtocolError(
		error instanceof Error ? error.message : "Unknown error",
		error instanceof Error ? { cause: error } : undefined,
	);
}

/**
 * Normalize an error returned by the generated client in `{ error, response }`
 * mode into a typed {@link S2Error}.
 *
 * Uses `s2Error` when no `response` was received so pre-request `TypeError`s
 * (such as invalid headers or foreign `AbortSignal`s) fail fast as
 * non-retryable `ProtocolError`, while typed `S2Error`s from
 * `fetchReportingAborts` pass through unchanged.
 *
 * @internal
 */
export function clientCallError(
	response:
		| {
				ok?: boolean;
				status?: number;
				statusText?: string;
				headers?: HeadersLike;
		  }
		| undefined,
	error: unknown,
): S2Error {
	if (!response) {
		return s2Error(error ?? new ProtocolError("Missing HTTP response"));
	}
	return error instanceof Error && !(error instanceof ServerError)
		? responseError(error)
		: makeServerError(response, error);
}

/** @internal */
export async function withS2Error<T>(fn: () => Promise<T>): Promise<T> {
	try {
		const result: any = await fn();

		// Support response-parsing mode (throwOnError=false):
		// Generated client responses have shape { data, error?, response? }
		if (
			result &&
			typeof result === "object" &&
			Object.prototype.hasOwnProperty.call(result, "error") &&
			result.error !== undefined
		) {
			throw clientCallError(result.response, result.error);
		}

		return result as T;
	} catch (error) {
		throw responseError(error);
	}
}

/**
 * Execute a generated client call and return its `data` on success.
 * Throws a typed {@link S2Error} when the response contains `error`, or when
 * the response has no `data` and is not a 204 No Content.
 *
 * @internal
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
			if (res.error !== undefined) {
				throw clientCallError(res.response, res.error);
			}
			if (typeof res.data !== "undefined") return res.data as T;
			if (status === 204) return undefined as T;
			throw new ProtocolError(`Empty response (HTTP ${status})`);
		}
		return res as T;
	} catch (error) {
		throw responseError(error);
	}
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Verify a parsed JSON number is a representable non-negative safe integer.
 * In IEEE-754 binary64, both `2^53 - 1` (`MAX_SAFE_INTEGER`) and `2^53` are exact,
 * so any JSON integer `>= 2^53` parses to `>= 2^53` and fails `Number.isSafeInteger`.
 *
 * @internal
 */
export function isRepresentableJsonUint(value: unknown): value is number {
	return (
		typeof value === "number" &&
		Number.isSafeInteger(value) &&
		value >= 0 &&
		!Object.is(value, -0)
	);
}

type HeadersLike = { get(name: string): string | null };

/** @internal Extract a trimmed non-empty `x-request-id` header value. */
export function parseRequestId(headers?: HeadersLike): string | undefined {
	const raw = headers?.get("x-request-id");
	if (typeof raw !== "string") return undefined;
	const trimmed = raw.trim();
	return trimmed.length > 0 ? trimmed : undefined;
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

function attachRetryAfter(
	error: ServerError,
	headers?: HeadersLike,
): ServerError {
	const hint = parseRetryAfterMillis(headers?.get("retry-after-ms"));
	if (hint !== undefined) {
		retryAfterHints.set(error, hint);
	}
	return error;
}

function decodeStructuredError(
	status: number,
	parsed: Record<string, unknown>,
	rawText: string,
	requestId?: string,
): ServerError | undefined {
	if (status === 412) {
		const hasSeq =
			parsed.seq_num_mismatch !== undefined && parsed.seq_num_mismatch !== null;
		const hasFence =
			parsed.fencing_token_mismatch !== undefined &&
			parsed.fencing_token_mismatch !== null;
		if (
			hasSeq &&
			!hasFence &&
			isRepresentableJsonUint(parsed.seq_num_mismatch)
		) {
			return new SeqNumMismatchError({
				assignableSeqNum: parsed.seq_num_mismatch,
				status,
				message: rawText,
				requestId,
			});
		}
		if (
			hasFence &&
			!hasSeq &&
			typeof parsed.fencing_token_mismatch === "string"
		) {
			return new FencingTokenMismatchError({
				currentFencingToken: parsed.fencing_token_mismatch,
				status,
				message: rawText,
				requestId,
			});
		}
	}

	if (status === 416) {
		const tail = parsed.tail;
		if (
			isPlainObject(tail) &&
			isRepresentableJsonUint(tail.seq_num) &&
			isRepresentableJsonUint(tail.timestamp)
		) {
			return new ReadUnwrittenError({
				tail: {
					seqNum: tail.seq_num,
					timestamp: tail.timestamp,
				},
				status,
				message: rawText,
				requestId,
			});
		}
	}

	if (typeof parsed.code === "string" && typeof parsed.message === "string") {
		return new ServerError({
			status,
			code: parsed.code,
			message: parsed.message,
			requestId,
		});
	}

	return undefined;
}

/**
 * Decode a non-2xx HTTP response (or session terminal error) from its raw body
 * bytes into a {@link ServerError} (or typed 412/416 subclass).
 *
 * @internal
 */
export function decodeServerError(
	status: number,
	body?: Uint8Array,
	headers?: HeadersLike,
): ServerError {
	const requestId = parseRequestId(headers);
	if (!body || body.byteLength === 0) {
		return attachRetryAfter(
			new ServerError({ status, message: String(status), requestId }),
			headers,
		);
	}
	let rawText: string;
	try {
		rawText = new TextDecoder("utf-8", { fatal: true }).decode(body);
	} catch {
		return attachRetryAfter(
			new ServerError({ status, message: String(status), requestId }),
			headers,
		);
	}
	return decodeServerErrorText(status, rawText, headers);
}

/**
 * Decode a non-2xx HTTP response (or session terminal error) from a UTF-8 body
 * string into a {@link ServerError} (or typed 412/416 subclass).
 *
 * @internal
 */
export function decodeServerErrorText(
	status: number,
	rawText: string,
	headers?: HeadersLike,
): ServerError {
	const requestId = parseRequestId(headers);
	if (rawText.length === 0) {
		return attachRetryAfter(
			new ServerError({ status, message: String(status), requestId }),
			headers,
		);
	}
	try {
		const parsed: unknown = JSON.parse(rawText);
		if (isPlainObject(parsed)) {
			const structured = decodeStructuredError(
				status,
				parsed,
				rawText,
				requestId,
			);
			if (structured) {
				return attachRetryAfter(structured, headers);
			}
		}
	} catch {
		// Non-JSON body text is preserved verbatim in `rawText`.
	}
	return attachRetryAfter(
		new ServerError({ status, message: rawText, requestId }),
		headers,
	);
}

/**
 * Build a {@link ServerError} from a response-like object and optional payload.
 *
 * @internal
 */
export function makeServerError(
	response: {
		status?: number;
		statusText?: string;
		headers?: HeadersLike;
	},
	payload?: unknown,
): ServerError {
	if (payload instanceof ServerError) {
		return attachRetryAfter(payload, response.headers);
	}
	const status = typeof response.status === "number" ? response.status : 500;
	if (payload instanceof Uint8Array) {
		return decodeServerError(status, payload, response.headers);
	}
	if (typeof payload === "string") {
		return decodeServerErrorText(status, payload, response.headers);
	}
	const requestId = parseRequestId(response.headers);
	if (isPlainObject(payload)) {
		const rawText =
			Object.keys(payload).length === 0
				? String(status)
				: JSON.stringify(payload);
		const structured = decodeStructuredError(
			status,
			payload,
			rawText,
			requestId,
		);
		if (structured) {
			return attachRetryAfter(structured, response.headers);
		}
		return attachRetryAfter(
			new ServerError({ status, message: rawText, requestId }),
			response.headers,
		);
	}
	if (Array.isArray(payload)) {
		return attachRetryAfter(
			new ServerError({
				status,
				message: JSON.stringify(payload),
				requestId,
			}),
			response.headers,
		);
	}
	return attachRetryAfter(
		new ServerError({ status, message: String(status), requestId }),
		response.headers,
	);
}
