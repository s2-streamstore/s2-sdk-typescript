import { ValidationError } from "../../error.js";
import { detectRuntime } from "./runtime.js";
import type { Http2Settings } from "./types.js";

export const DEFAULT_CONCURRENT_STREAMS = 50;
const DEFAULT_WINDOW_SIZE = 10 * 1024 * 1024;
const MIN_WINDOW_SIZE = 65_535;
const MAX_WINDOW_SIZE = 2 ** 31 - 1;

export type ResolvedHttp2Settings = Required<Http2Settings>;

function windowSize(key: keyof Http2Settings, value: number): number {
	if (
		!Number.isInteger(value) ||
		value < MIN_WINDOW_SIZE ||
		value > MAX_WINDOW_SIZE
	) {
		throw new ValidationError(
			`http2.${key} must be an integer between ${MIN_WINDOW_SIZE} and ${MAX_WINDOW_SIZE}`,
		);
	}
	return value;
}

export function resolveHttp2Settings(
	settings: Http2Settings = {},
): ResolvedHttp2Settings {
	if (!settings || typeof settings !== "object" || Array.isArray(settings))
		throw new ValidationError("http2 must be an object");
	const {
		initialStreamWindowSize = DEFAULT_WINDOW_SIZE,
		connectionWindowSize,
	} = settings;
	const stream = windowSize("initialStreamWindowSize", initialStreamWindowSize);
	return {
		initialStreamWindowSize: stream,
		connectionWindowSize:
			connectionWindowSize === undefined
				? Math.min(MAX_WINDOW_SIZE, DEFAULT_CONCURRENT_STREAMS * stream)
				: windowSize("connectionWindowSize", connectionWindowSize),
	};
}

/**
 * Settings for the connections that sessions use.
 *
 * Bun before 1.5.0 refills a stream's window only once half of the connection
 * window has been used, so a session freezes when the connection window is
 * much larger. With equal windows, the pool gives each session a connection.
 */
export function sessionHttp2Settings(
	settings?: Http2Settings,
): ResolvedHttp2Settings {
	const resolved = resolveHttp2Settings(settings);
	if (
		detectRuntime() === "bun" &&
		Bun.semver.satisfies(Bun.version, "<1.5.0")
	) {
		resolved.connectionWindowSize = Math.min(
			resolved.connectionWindowSize,
			resolved.initialStreamWindowSize,
		);
	}
	return resolved;
}
