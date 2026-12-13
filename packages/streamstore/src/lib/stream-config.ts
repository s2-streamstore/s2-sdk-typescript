import { S2Error } from "../error.js";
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
		throw new S2Error({
			message: `Invalid ${field}: expected a non-negative safe integer number of seconds`,
			origin: "sdk",
		});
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
		throw new S2Error({
			message: "Invalid streamConfig.deleteOnEmpty: expected an object or null",
			origin: "sdk",
		});
	}
	if (value.minAgeSecs === undefined) {
		return {};
	}
	return {
		minAgeSecs: validateWholeSeconds(
			value.minAgeSecs,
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
		throw new S2Error({
			message:
				"Invalid streamConfig.retentionPolicy: expected an object or null",
			origin: "sdk",
		});
	}
	const definedKeys = Object.keys(value).filter(
		(key) => value[key] !== undefined,
	);
	if (definedKeys.length === 0) {
		throw new S2Error({
			message:
				"Invalid streamConfig.retentionPolicy: must specify either ageSecs or infinite",
			origin: "sdk",
		});
	}
	if (definedKeys.length > 1) {
		throw new S2Error({
			message:
				"Invalid streamConfig.retentionPolicy: must specify exactly one variant (ageSecs or infinite)",
			origin: "sdk",
		});
	}
	const [tag] = definedKeys;
	if (tag === "ageSecs") {
		return {
			ageSecs: validateWholeSeconds(
				value.ageSecs,
				"streamConfig.retentionPolicy.ageSecs",
			),
		};
	}
	if (tag === "infinite") {
		if (!isPlainObject(value.infinite)) {
			throw new S2Error({
				message:
					"Invalid streamConfig.retentionPolicy.infinite: expected an object",
				origin: "sdk",
			});
		}
		return { infinite: { ...value.infinite } };
	}
	throw new S2Error({
		message: `Invalid streamConfig.retentionPolicy: unrecognized variant ${JSON.stringify(tag)}`,
		origin: "sdk",
	});
}

function validateAndSnapshotTimestamping(
	value: unknown,
): Types.TimestampingConfig | null | undefined {
	if (value === undefined || value === null) {
		return value;
	}
	if (!isPlainObject(value)) {
		throw new S2Error({
			message: "Invalid streamConfig.timestamping: expected an object or null",
			origin: "sdk",
		});
	}
	const snapshot: Types.TimestampingConfig = {};
	for (const key of Object.keys(value)) {
		if (key === "mode" && value.mode !== undefined) {
			if (value.mode !== null && typeof value.mode !== "string") {
				throw new S2Error({
					message:
						"Invalid streamConfig.timestamping.mode: expected a string or null",
					origin: "sdk",
				});
			}
			snapshot.mode = value.mode as Types.TimestampingConfig["mode"];
		} else if (key === "uncapped" && value.uncapped !== undefined) {
			if (value.uncapped !== null && typeof value.uncapped !== "boolean") {
				throw new S2Error({
					message:
						"Invalid streamConfig.timestamping.uncapped: expected a boolean or null",
					origin: "sdk",
				});
			}
			snapshot.uncapped = value.uncapped;
		}
	}
	return snapshot;
}

/**
 * Validate and deep-snapshot a stream configuration for `s2-stream-config`.
 *
 * Returns `undefined` when unset (`undefined` or `null`).
 *
 * @throws {S2Error} If `config` is not a plain object, contains an invalid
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
		throw new S2Error({
			message: "Invalid streamConfig: expected an object",
			origin: "sdk",
		});
	}

	const snapshot: Types.StreamConfig = {};
	for (const key of Object.keys(config)) {
		if (key === "deleteOnEmpty" && config.deleteOnEmpty !== undefined) {
			snapshot.deleteOnEmpty = validateAndSnapshotDeleteOnEmpty(
				config.deleteOnEmpty,
			);
		} else if (
			key === "retentionPolicy" &&
			config.retentionPolicy !== undefined
		) {
			snapshot.retentionPolicy = validateAndSnapshotRetentionPolicy(
				config.retentionPolicy,
			);
		} else if (key === "storageClass" && config.storageClass !== undefined) {
			if (
				config.storageClass !== null &&
				typeof config.storageClass !== "string"
			) {
				throw new S2Error({
					message:
						"Invalid streamConfig.storageClass: expected a string or null",
					origin: "sdk",
				});
			}
			snapshot.storageClass = config.storageClass;
		} else if (key === "timestamping" && config.timestamping !== undefined) {
			snapshot.timestamping = validateAndSnapshotTimestamping(
				config.timestamping,
			);
		}
	}
	return snapshot;
}

/** Encode a stream config as the compact JSON `s2-stream-config` header value. */
export function streamConfigHeaderValue(config: Types.StreamConfig): string {
	const validated = resolveStreamConfig(config);
	if (!validated) {
		throw new S2Error({
			message: "Invalid streamConfig: expected an object",
			origin: "sdk",
		});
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
