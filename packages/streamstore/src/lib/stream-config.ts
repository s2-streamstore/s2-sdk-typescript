import { ValidationError } from "../error.js";
import { toSnakeCase } from "../internal/case-transform.js";
import { toAPIStreamConfig } from "../internal/mappers.js";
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

function validateAndSnapshotRetentionPolicy(
	value: unknown,
): Types.RetentionPolicy | null | undefined {
	if (value === undefined || value === null) {
		return value;
	}
	if (!isPlainObject(value)) {
		throw new ValidationError(
			"Invalid streamConfig.retentionPolicy: expected an object or null",
		);
	}
	const variants = Object.entries(value).filter(([, v]) => v !== undefined);
	if (variants.length === 0) {
		throw new ValidationError(
			"Invalid streamConfig.retentionPolicy: must specify either ageSecs or infinite",
		);
	}
	if (variants.length > 1) {
		throw new ValidationError(
			"Invalid streamConfig.retentionPolicy: must specify exactly one variant (ageSecs or infinite)",
		);
	}
	const [tag, variant] = variants[0]!;
	if (tag === "ageSecs") {
		return {
			ageSecs: validateWholeSeconds(
				variant,
				"streamConfig.retentionPolicy.ageSecs",
			),
		};
	}
	if (tag === "infinite") {
		if (!isPlainObject(variant)) {
			throw new ValidationError(
				"Invalid streamConfig.retentionPolicy.infinite: expected an object",
			);
		}
		return { infinite: { ...variant } };
	}
	throw new ValidationError(
		`Invalid streamConfig.retentionPolicy: unrecognized variant ${JSON.stringify(tag)}`,
	);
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
			snapshot.mode = field as Types.TimestampingConfig["mode"];
		} else if (key === "uncapped") {
			if (field !== null && typeof field !== "boolean") {
				throw new ValidationError(
					"Invalid streamConfig.timestamping.uncapped: expected a boolean or null",
				);
			}
			snapshot.uncapped = field;
		}
	}
	return snapshot;
}

/**
 * Validate and deep-snapshot a stream configuration for `s2-stream-config`.
 *
 * Returns `undefined` when unset (`undefined` or `null`).
 *
 * @throws {ValidationError} If `config` is not a plain object, contains an invalid
 * whole-second duration, or specifies a missing, ambiguous, or unrecognized
 * `retentionPolicy` variant.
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
			snapshot.retentionPolicy = validateAndSnapshotRetentionPolicy(field);
		} else if (key === "storageClass") {
			if (field !== null && typeof field !== "string") {
				throw new ValidationError(
					"Invalid streamConfig.storageClass: expected a string or null",
				);
			}
			snapshot.storageClass = field;
		} else if (key === "timestamping") {
			snapshot.timestamping = validateAndSnapshotTimestamping(field);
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
