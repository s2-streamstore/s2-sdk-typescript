import { ValidationError } from "../../error.js";
import type { Http2Settings } from "./types.js";

const DEFAULT_WINDOW_SIZE = 10 * 1024 * 1024;
const MIN_WINDOW_SIZE = 65_535;
const MAX_WINDOW_SIZE = 2 ** 31 - 1;

export type ResolvedHttp2Settings = Required<Http2Settings>;

export function resolveHttp2Settings(
	settings: Http2Settings = {},
): ResolvedHttp2Settings {
	if (!settings || typeof settings !== "object" || Array.isArray(settings))
		throw new ValidationError("http2 must be an object");
	const {
		initialStreamWindowSize = DEFAULT_WINDOW_SIZE,
		connectionWindowSize = DEFAULT_WINDOW_SIZE,
	} = settings;
	const windows = { initialStreamWindowSize, connectionWindowSize };
	for (const [key, value] of Object.entries(windows)) {
		if (
			!Number.isInteger(value) ||
			value < MIN_WINDOW_SIZE ||
			value > MAX_WINDOW_SIZE
		) {
			throw new ValidationError(
				`http2.${key} must be an integer between ${MIN_WINDOW_SIZE} and ${MAX_WINDOW_SIZE}`,
			);
		}
	}
	return windows;
}
