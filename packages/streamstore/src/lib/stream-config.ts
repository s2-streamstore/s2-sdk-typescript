import { ValidationError } from "../error.js";
import { toSnakeCase } from "../internal/case-transform.js";
import {
	snapshotRetentionPolicy,
	toAPIStreamConfig,
} from "../internal/mappers.js";
import type * as Types from "../types.js";

/**
 * Header carrying a JSON-encoded create-on-first-use stream configuration sent
 * on `append()`, `read()`, `checkTail()`, and sessions opened from a stream
 * handle. Ignored by the server if the stream already exists.
 */
export const S2_STREAM_CONFIG_HEADER = "s2-stream-config";

function isPlainObject(value: unknown): value is Record<string, unknown> {
	if (value === null || typeof value !== "object" || Array.isArray(value)) {
		return false;
	}
	const proto = Object.getPrototypeOf(value);
	return proto === null || Object.getPrototypeOf(proto) === null;
}

function validateWholeSeconds(value: unknown, field: string): number {
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
		throw new ValidationError(
			`Invalid ${field}: expected a non-negative safe integer number of seconds`,
		);
	}
	return value === 0 ? 0 : value;
}

function validateAndSnapshotDeleteOnEmpty(
	value: unknown,
): Types.DeleteOnEmptyConfig | null | undefined {
	if (value === undefined || value === null) {
		return value;
	}
	if (!isPlainObject(value)) {
		throw new ValidationError(
			"Invalid streamConfig.deleteOnEmpty: expected an object or null",
		);
	}
	for (const key of Object.keys(value)) {
		if (key !== "minAgeSecs" && value[key] !== undefined) {
			throw new ValidationError(
				`Invalid streamConfig.deleteOnEmpty: unrecognized property ${JSON.stringify(key)}`,
			);
		}
	}
	const { minAgeSecs } = value;
	if (minAgeSecs === undefined) {
		return {};
	}
	return {
		minAgeSecs: validateWholeSeconds(
			minAgeSecs,
			"streamConfig.deleteOnEmpty.minAgeSecs",
		),
	};
}

function validateAndSnapshotTimestamping(
	value: unknown,
): Types.TimestampingConfig | null | undefined {
	if (value === undefined || value === null) {
		return value;
	}
	if (!isPlainObject(value)) {
		throw new ValidationError(
			"Invalid streamConfig.timestamping: expected an object or null",
		);
	}
	const snapshot: Types.TimestampingConfig = {};
	for (const [key, field] of Object.entries(value)) {
		if (field === undefined) continue;
		if (key === "mode") {
			if (field !== null && typeof field !== "string") {
				throw new ValidationError(
					"Invalid streamConfig.timestamping.mode: expected a string or null",
				);
			}
			snapshot.mode = field;
		} else if (key === "uncapped") {
			if (field !== null && typeof field !== "boolean") {
				throw new ValidationError(
					"Invalid streamConfig.timestamping.uncapped: expected a boolean or null",
				);
			}
			snapshot.uncapped = field;
		} else {
			throw new ValidationError(
				`Invalid streamConfig.timestamping: unrecognized property ${JSON.stringify(key)}`,
			);
		}
	}
	return snapshot;
}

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
	if (!isPlainObject(config)) {
		throw new ValidationError("Invalid streamConfig: expected an object");
	}

	const snapshot: Types.StreamConfig = {};
	for (const [key, field] of Object.entries(config)) {
		if (field === undefined) continue;
		if (key === "deleteOnEmpty") {
			snapshot.deleteOnEmpty = validateAndSnapshotDeleteOnEmpty(field);
		} else if (key === "retentionPolicy") {
			snapshot.retentionPolicy = snapshotRetentionPolicy(field);
		} else if (key === "storageClass") {
			if (field !== null && typeof field !== "string") {
				throw new ValidationError(
					"Invalid streamConfig.storageClass: expected a string or null",
				);
			}
			snapshot.storageClass = field;
		} else if (key === "timestamping") {
			snapshot.timestamping = validateAndSnapshotTimestamping(field);
		} else {
			throw new ValidationError(
				`Invalid streamConfig: unrecognized property ${JSON.stringify(key)}`,
			);
		}
	}
	return snapshot;
}

/** Encode a stream config as the compact JSON `s2-stream-config` header value. */
export function streamConfigHeaderValue(config: Types.StreamConfig): string {
	const validated = resolveStreamConfig(config);
	if (!validated) {
		throw new ValidationError("Invalid streamConfig: expected an object");
	}
	const json = JSON.stringify(toSnakeCase(toAPIStreamConfig(validated)));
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
