import { ValidationError } from "../error.js";
import { snapshotStreamConfig, toAPIStreamConfig } from "../internal/config.js";
import type * as Types from "../types.js";

/**
 * Header carrying a JSON-encoded create-on-first-use stream configuration sent
 * on `append()`, `read()`, `checkTail()`, and sessions opened from a stream
 * handle. Ignored by the server if the stream already exists.
 */
export const S2_STREAM_CONFIG_HEADER = "s2-stream-config";

/**
 * Validate and deep-snapshot a stream configuration for `s2-stream-config`.
 *
 * Returns `undefined` when unset (`undefined` or `null`).
 *
 * @throws {ValidationError} If `config` is not a plain object, contains an
 * unrecognized property, contains an invalid whole-second duration, or
 * specifies a missing, ambiguous, or unrecognized `retentionPolicy` variant.
 */
export function resolveStreamConfig(
	config: Types.StreamConfig | undefined | null,
): Types.StreamConfig | undefined {
	if (config === undefined || config === null) {
		return undefined;
	}
	return snapshotStreamConfig(config, { strictPlain: true }) ?? undefined;
}

/** Encode a stream config as the compact JSON `s2-stream-config` header value. */
export function streamConfigHeaderValue(config: Types.StreamConfig): string {
	const validated = resolveStreamConfig(config);
	if (!validated) {
		throw new ValidationError("Invalid streamConfig: expected an object");
	}
	const json = JSON.stringify(
		toAPIStreamConfig(validated, { strictPlain: true }),
	);
	return json.replace(
		/[^\x20-\x7e]/g,
		(ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`,
	);
}

/** Headers to attach for `config`, or `undefined` when there is none. */
export function streamConfigHeaders(
	config: Types.StreamConfig | undefined,
): Record<string, string> | undefined {
	if (!config) return undefined;
	return { [S2_STREAM_CONFIG_HEADER]: streamConfigHeaderValue(config) };
}
