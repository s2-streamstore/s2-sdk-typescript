import createDebug from "debug";
import { ValidationError } from "../error.js";
import { MAX_RESPONSE_BYTES } from "../limits.js";
import { DEFAULT_USER_AGENT } from "./stream/runtime.js";

const debugResponse = createDebug("s2:response");

/**
 * Metadata observed synchronously when HTTP response headers arrive.
 */
export type ResponseEvent = {
	/** SDK operation name (for example `"read"`, `"append"`, `"listBasins"`, `"readSession"`). */
	readonly operation: string;
	/** Basin name, when known on the handle or call. */
	readonly basin?: string;
	/** Stream name, when known on the handle or call. */
	readonly stream?: string;
	/** 1-based attempt number for this request. */
	readonly attempt: number;
	/** HTTP response status code. */
	readonly status: number;
	/** Server-assigned request ID from the `x-request-id` response header, when present. */
	readonly requestId?: string;
};

/**
 * Opt-in synchronous observer invoked once per actual HTTP response when
 * response headers arrive (before reading or decoding the body).
 */
export type ResponseCallback = (event: ResponseEvent) => void;

/** @internal Operation and attempt metadata attached to an outgoing request. */
export type ResponseContext = {
	readonly operation: string;
	readonly basin?: string;
	readonly stream?: string;
	readonly attempt: number;
};

/**
 * Printable ASCII (0x21..=0x7E) plus internal ASCII spaces (0x20), with no
 * leading or trailing whitespace and no control characters.
 */
const USER_AGENT_SUFFIX_REGEX = /^[\x21-\x7e](?:[\x20-\x7e]*[\x21-\x7e])?$/;

/** @internal Validate a `userAgentSuffix` option or `withUserAgentSuffix` argument. */
export function resolveUserAgentSuffix(
	suffix: string | null | undefined,
	required = false,
): string | undefined {
	if (suffix === undefined) {
		if (required) {
			throw new ValidationError(
				"userAgentSuffix must be a non-empty printable ASCII string or null",
			);
		}
		return undefined;
	}
	if (suffix === null) {
		if (!required) {
			throw new ValidationError(
				"userAgentSuffix must be a non-empty printable ASCII string",
			);
		}
		return undefined;
	}
	if (typeof suffix !== "string" || !USER_AGENT_SUFFIX_REGEX.test(suffix)) {
		throw new ValidationError(
			"Invalid userAgentSuffix: must be a non-empty printable ASCII string with no leading or trailing whitespace or control characters",
		);
	}
	return suffix;
}

/** @internal Format the effective `User-Agent` header value. */
export function formatUserAgent(suffix?: string): string {
	return suffix ? `${DEFAULT_USER_AGENT} ${suffix}` : DEFAULT_USER_AGENT;
}

/** @internal Validate an `onResponse` option or `withOnResponse` argument. */
export function resolveOnResponse(
	onResponse: ResponseCallback | null | undefined,
	required = false,
): ResponseCallback | undefined {
	if (onResponse === undefined) {
		if (required) {
			throw new ValidationError("onResponse must be a function or null");
		}
		return undefined;
	}
	if (onResponse === null) {
		if (!required) {
			throw new ValidationError("onResponse must be a function");
		}
		return undefined;
	}
	if (typeof onResponse !== "function") {
		throw new ValidationError(
			required
				? "onResponse must be a function or null"
				: "onResponse must be a function",
		);
	}
	return onResponse;
}

/** @internal Validate a `maxResponseBytes` client option. */
export function resolveMaxResponseBytes(
	maxResponseBytes: number | undefined,
): number | undefined {
	if (maxResponseBytes === undefined) {
		return undefined;
	}
	if (
		typeof maxResponseBytes !== "number" ||
		!Number.isSafeInteger(maxResponseBytes) ||
		maxResponseBytes < 1 ||
		maxResponseBytes > MAX_RESPONSE_BYTES
	) {
		throw new ValidationError(
			`maxResponseBytes must be a positive safe integer at most ${MAX_RESPONSE_BYTES}`,
		);
	}
	return maxResponseBytes;
}

function describeObserverError(error: unknown): string {
	if (error instanceof Error) {
		try {
			return typeof error.name === "string" && error.name
				? error.name
				: "Error";
		} catch {
			return "Error";
		}
	}
	return typeof error;
}

/** @internal Invoke `onResponse`; sync and async failures never reach the SDK. */
export function notifyResponse(
	callback: ResponseCallback,
	event: ResponseEvent,
): void {
	const ignore = (error: unknown) => {
		try {
			debugResponse(
				"callback failed (%s); ignoring",
				describeObserverError(error),
			);
		} catch {
			// Debug logging must never escape observer containment.
		}
	};
	try {
		const result: unknown = callback(event);
		if (
			result !== null &&
			(typeof result === "object" || typeof result === "function")
		) {
			// Assimilate through an SDK-owned Promise so `result.then` is read once
			// and an overridden `result.catch` cannot escape.
			new Promise((resolve) => resolve(result)).then(undefined, ignore);
		}
	} catch (error) {
		ignore(error);
	}
}
