import { ProtocolError, ValidationError } from "../error.js";
import type * as API from "../generated/types.gen.js";
import type * as Types from "../types.js";
import type { CamelToSnake, SnakeToCamel } from "./case-transform.js";
import { integer, responseInteger } from "./numbers.js";
import { unknownVariant } from "./variants.js";

// =============================================================================
// Compile-time OpenAPI <-> SDK exhaustiveness guards
// =============================================================================

type AssertEqual<A, B> =
	(<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
		? true
		: never;

type CamelKeys<T> = SnakeToCamel<Extract<keyof T, string>>;

type FieldTable<T> = {
	readonly [K in Extract<keyof T, string>]-?: FieldCodec<CamelToSnake<K>>;
};

type TableApiKeys<T extends Record<string, { readonly apiKey: string }>> =
	T[keyof T]["apiKey"];

const _assertSdkTypesMatchOpenApi: [
	AssertEqual<
		keyof Types.DeleteOnEmptyConfig,
		CamelKeys<API.DeleteOnEmptyConfig>
	>,
	AssertEqual<
		keyof NonNullable<Types.StreamReconfiguration["deleteOnEmpty"]>,
		CamelKeys<API.DeleteOnEmptyReconfiguration>
	>,
	AssertEqual<
		keyof Types.TimestampingConfig,
		CamelKeys<API.TimestampingConfig>
	>,
	AssertEqual<
		keyof Types.TimestampingConfig,
		CamelKeys<API.TimestampingReconfiguration>
	>,
	AssertEqual<keyof Types.StreamConfig, CamelKeys<API.StreamConfig>>,
	AssertEqual<
		keyof Types.StreamReconfiguration,
		CamelKeys<API.StreamReconfiguration>
	>,
	AssertEqual<keyof Types.BasinConfig, CamelKeys<API.BasinConfig>>,
	AssertEqual<
		Exclude<keyof Types.ReconfigureBasinInput, "basin">,
		CamelKeys<API.BasinReconfiguration>
	>,
] = [true, true, true, true, true, true, true, true];
void _assertSdkTypesMatchOpenApi;

// =============================================================================
// Shared validation & codec primitives
// =============================================================================

interface ConfigEncodeOptions {
	/** Allow `null` resets on reconfiguration-only fields (e.g. `minAgeSecs`, `createStreamOnAppend`). */
	patch?: boolean;
	/** Require plain objects (rejecting class instances and `toJSON` wrappers). */
	strictPlain?: boolean;
	/** Top-level envelope key to ignore during unknown-key checks (e.g. `"stream"` or `"basin"` on reconfigure). */
	excludeKey?: string;
}

interface ObjectOptions {
	excludeKey?: string;
	allowToJson?: boolean;
}

interface FieldContext {
	readonly patch: boolean;
	readonly strictPlain: boolean;
	readonly path: string;
}

interface FieldCodec<ApiKey extends string> {
	readonly apiKey: ApiKey;
	snapshot(value: unknown, ctx: FieldContext): unknown;
	toApi?(value: unknown, ctx: FieldContext): unknown;
	decode(value: unknown): unknown;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	if (value === null || typeof value !== "object" || Array.isArray(value)) {
		return false;
	}
	const proto = Object.getPrototypeOf(value);
	return proto === null || Object.getPrototypeOf(proto) === null;
}

function isConfigObject(value: unknown): value is Record<string, unknown> {
	return (
		value !== null &&
		typeof value === "object" &&
		!Array.isArray(value) &&
		!ArrayBuffer.isView(value) &&
		Object.prototype.toString.call(value) === "[object Object]"
	);
}

function cloneJsonObject(
	value: Record<string, unknown>,
	path: string,
	ErrCtor: typeof ValidationError | typeof ProtocolError,
): Record<string, unknown> {
	if (Object.keys(value).length === 0 && !("toJSON" in value)) {
		return {};
	}
	let cloned: unknown;
	try {
		cloned = JSON.parse(JSON.stringify(value));
	} catch {
		throw new ErrCtor(`Invalid ${path}: expected a JSON-serializable object`);
	}
	if (!isPlainObject(cloned)) {
		throw new ErrCtor(`Invalid ${path}: expected a JSON-serializable object`);
	}
	return cloned;
}

function normalizeZero(value: number): number {
	return value === 0 ? 0 : value;
}

function validateNullableString(value: unknown, path: string): string | null {
	if (value !== null && typeof value !== "string") {
		throw new ValidationError(`Invalid ${path}: expected a string or null`);
	}
	return value;
}

function validateNullableBoolean(value: unknown, path: string): boolean | null {
	if (value !== null && typeof value !== "boolean") {
		throw new ValidationError(`Invalid ${path}: expected a boolean or null`);
	}
	return value;
}

function validatePatchableBoolean(
	value: unknown,
	ctx: FieldContext,
	fieldName: string,
): boolean | null {
	if (value === null) {
		if (!ctx.patch) {
			throw new ValidationError(
				`${fieldName} can only be reset during reconfiguration`,
			);
		}
		return null;
	}
	if (typeof value !== "boolean") {
		throw new ValidationError(
			`Invalid ${ctx.path}: expected a boolean${ctx.patch ? " or null" : ""}`,
		);
	}
	return value;
}

function responseBoolean(field: string, value: unknown): boolean {
	if (typeof value !== "boolean") {
		throw new ProtocolError(`Invalid ${field} in response`);
	}
	return value;
}

function responseNullableBoolean(
	field: string,
	value: unknown,
): boolean | null {
	if (value !== null && typeof value !== "boolean") {
		throw new ProtocolError(`Invalid ${field} in response`);
	}
	return value;
}

function responseNullableString(field: string, value: unknown): string | null {
	if (value !== null && typeof value !== "string") {
		throw new ProtocolError(`Invalid ${field} in response`);
	}
	return value;
}

function unwrapInputObject(
	value: unknown,
	ctx: FieldContext,
	options?: ObjectOptions,
):
	| { kind: "empty"; value: null | undefined }
	| { kind: "object"; obj: Record<string, unknown>; skipToJsonKey: boolean } {
	if (value === undefined || value === null) {
		return { kind: "empty", value };
	}
	if (ctx.strictPlain) {
		if (!isPlainObject(value)) {
			throw new ValidationError(`Invalid ${ctx.path}: expected an object`);
		}
		return { kind: "object", obj: value, skipToJsonKey: false };
	}
	if (!isConfigObject(value)) {
		throw new ValidationError(`Invalid ${ctx.path}: expected an object`);
	}
	if (options?.allowToJson) {
		const toJson = value.toJSON;
		if (typeof toJson === "function") {
			const unwrapped = toJson.call(value);
			if (unwrapped === undefined || unwrapped === null) {
				return { kind: "empty", value: unwrapped };
			}
			if (!isConfigObject(unwrapped)) {
				throw new ValidationError(`Invalid ${ctx.path}: expected an object`);
			}
			return {
				kind: "object",
				obj: unwrapped,
				skipToJsonKey: unwrapped === value,
			};
		}
		if (
			toJson !== undefined &&
			Object.prototype.propertyIsEnumerable.call(value, "toJSON")
		) {
			throw new ValidationError(
				`Invalid ${ctx.path}: unrecognized property "toJSON"`,
			);
		}
		return {
			kind: "object",
			obj: value,
			skipToJsonKey: true,
		};
	}
	return {
		kind: "object",
		obj: value,
		skipToJsonKey: false,
	};
}

function rejectUnknownKeys(
	obj: Record<string, unknown>,
	fields: Record<string, FieldCodec<string>>,
	path: string,
	options?: { excludeKey?: string; skipToJsonKey?: boolean },
): void {
	for (const key of Object.keys(obj)) {
		if (Object.prototype.hasOwnProperty.call(fields, key)) continue;
		if (options?.excludeKey !== undefined && key === options.excludeKey) {
			continue;
		}
		if (options?.skipToJsonKey && key === "toJSON") {
			continue;
		}
		if (obj[key] !== undefined) {
			throw new ValidationError(
				`Invalid ${path}: unrecognized property ${JSON.stringify(key)}`,
			);
		}
	}
}

function snapshotObject<T>(
	value: unknown,
	fields: Record<string, FieldCodec<string>>,
	ctx: FieldContext,
	options?: ObjectOptions,
): T | null | undefined {
	const unwrapped = unwrapInputObject(value, ctx, options);
	if (unwrapped.kind === "empty") return unwrapped.value;
	const { obj, skipToJsonKey } = unwrapped;
	rejectUnknownKeys(obj, fields, ctx.path, {
		excludeKey: options?.excludeKey,
		skipToJsonKey,
	});

	const out: Record<string, unknown> = {};
	for (const key of Object.keys(fields)) {
		const field = obj[key];
		if (field === undefined) continue;
		out[key] = fields[key]!.snapshot(field, {
			...ctx,
			path: `${ctx.path}.${key}`,
		});
	}
	return out as T;
}

function encodeObject<T>(
	value: unknown,
	fields: Record<string, FieldCodec<string>>,
	ctx: FieldContext,
	options?: ObjectOptions,
): T | null | undefined {
	const unwrapped = unwrapInputObject(value, ctx, options);
	if (unwrapped.kind === "empty") return unwrapped.value;
	const { obj, skipToJsonKey } = unwrapped;
	rejectUnknownKeys(obj, fields, ctx.path, {
		excludeKey: options?.excludeKey,
		skipToJsonKey,
	});

	const out: Record<string, unknown> = {};
	for (const key of Object.keys(fields)) {
		const field = obj[key];
		if (field === undefined) continue;
		const codec = fields[key]!;
		const fieldCtx: FieldContext = { ...ctx, path: `${ctx.path}.${key}` };
		out[codec.apiKey] = codec.toApi
			? codec.toApi(field, fieldCtx)
			: codec.snapshot(field, fieldCtx);
	}
	return out as T;
}

function decodeObject<T>(
	value: unknown,
	fields: Record<string, FieldCodec<string>>,
	path: string,
): T {
	if (!isPlainObject(value)) {
		throw new ProtocolError(`Invalid ${path} in response`);
	}
	const out: Record<string, unknown> = {};
	for (const [sdkKey, codec] of Object.entries(fields)) {
		const raw = value[codec.apiKey];
		if (raw === undefined) continue;
		out[sdkKey] = codec.decode(raw);
	}
	return out as T;
}

// =============================================================================
// Retention policy (open tagged union; unrecognized server variants decode to `{ unknown }` per spec F2)
// =============================================================================

function snapshotRetentionPolicy(
	policy: unknown,
): Exclude<Types.RetentionPolicy, { unknown: string }> | null | undefined {
	if (policy == null) return policy;
	if (isConfigObject(policy) && !("unknown" in policy)) {
		const age = "ageSecs" in policy ? policy.ageSecs : undefined;
		const infinite = "infinite" in policy ? policy.infinite : undefined;
		const extra = Object.keys(policy).some(
			(key) =>
				key !== "ageSecs" &&
				key !== "infinite" &&
				Reflect.get(policy, key) !== undefined,
		);
		if (!extra && typeof age === "number" && infinite === undefined)
			return { ageSecs: normalizeZero(integer("ageSecs", age)) };
		if (!extra && age === undefined && isPlainObject(infinite)) {
			return {
				infinite: cloneJsonObject(
					infinite,
					"retentionPolicy.infinite",
					ValidationError,
				),
			};
		}
	}
	throw new ValidationError(
		"Invalid retentionPolicy: expected either ageSecs or infinite",
	);
}

function toAPIRetentionPolicy(
	policy: Types.RetentionPolicy | null | undefined,
): API.RetentionPolicy | null | undefined {
	const value = snapshotRetentionPolicy(policy);
	return value && "ageSecs" in value ? { age: value.ageSecs } : value;
}

function toSDKRetentionPolicy(
	policy: unknown,
): Types.RetentionPolicy | null | undefined {
	if (policy === null) return null;
	if (policy === undefined) return undefined;
	if (typeof policy === "string") return unknownVariant(policy);
	if (!isPlainObject(policy)) {
		throw new ProtocolError("Invalid retention_policy in response");
	}
	const hasAge = Object.hasOwn(policy, "age");
	const hasInfinite = Object.hasOwn(policy, "infinite");
	if (hasAge && hasInfinite) {
		throw new ProtocolError("Invalid retention_policy in response");
	}
	if (hasAge) {
		return { ageSecs: responseInteger("retention_policy.age", policy.age) };
	}
	if (hasInfinite) {
		if (!isPlainObject(policy.infinite)) {
			throw new ProtocolError("Invalid retention_policy.infinite in response");
		}
		return {
			infinite: cloneJsonObject(
				policy.infinite,
				"retention_policy.infinite",
				ProtocolError,
			),
		};
	}
	return unknownVariant(policy);
}

// =============================================================================
// Exhaustive declarative field tables
// =============================================================================

const DELETE_ON_EMPTY_FIELDS = {
	minAgeSecs: {
		apiKey: "min_age_secs",
		snapshot(value, ctx) {
			if (value === null) {
				if (!ctx.patch) {
					throw new ValidationError(
						"minAgeSecs can only be reset during reconfiguration",
					);
				}
				return null;
			}
			if (typeof value !== "number") {
				throw new ValidationError(
					`Invalid ${ctx.path}: expected a non-negative safe integer number of seconds`,
				);
			}
			return normalizeZero(integer("minAgeSecs", value));
		},
		decode(value) {
			return responseInteger("delete_on_empty.min_age_secs", value);
		},
	},
} as const satisfies FieldTable<Types.DeleteOnEmptyConfig>;

const TIMESTAMPING_FIELDS = {
	mode: {
		apiKey: "mode",
		snapshot: (value, ctx) => validateNullableString(value, ctx.path),
		decode: (value) =>
			responseNullableString(
				"timestamping.mode",
				value,
			) as Types.TimestampingConfig["mode"],
	},
	uncapped: {
		apiKey: "uncapped",
		snapshot: (value, ctx) => validateNullableBoolean(value, ctx.path),
		decode: (value) => responseNullableBoolean("timestamping.uncapped", value),
	},
} as const satisfies FieldTable<Types.TimestampingConfig>;

const STREAM_CONFIG_FIELDS = {
	retentionPolicy: {
		apiKey: "retention_policy",
		snapshot: (value) => snapshotRetentionPolicy(value),
		toApi: (value) =>
			toAPIRetentionPolicy(value as Types.RetentionPolicy | null | undefined),
		decode: (value) => toSDKRetentionPolicy(value),
	},
	deleteOnEmpty: {
		apiKey: "delete_on_empty",
		snapshot: (value, ctx) =>
			snapshotObject<Types.DeleteOnEmptyConfig>(
				value,
				DELETE_ON_EMPTY_FIELDS,
				ctx,
			),
		toApi: (value, ctx) =>
			encodeObject<API.DeleteOnEmptyReconfiguration>(
				value,
				DELETE_ON_EMPTY_FIELDS,
				ctx,
			),
		decode: (value) =>
			value === null
				? null
				: decodeObject<Types.DeleteOnEmptyConfig>(
						value,
						DELETE_ON_EMPTY_FIELDS,
						"delete_on_empty",
					),
	},
	storageClass: {
		apiKey: "storage_class",
		snapshot: (value, ctx) => validateNullableString(value, ctx.path),
		decode: (value) =>
			responseNullableString(
				"storage_class",
				value,
			) as Types.StreamConfig["storageClass"],
	},
	timestamping: {
		apiKey: "timestamping",
		snapshot: (value, ctx) =>
			snapshotObject<Types.TimestampingConfig>(
				value,
				TIMESTAMPING_FIELDS,
				ctx,
				{ allowToJson: true },
			),
		toApi: (value, ctx) =>
			encodeObject<API.TimestampingReconfiguration>(
				value,
				TIMESTAMPING_FIELDS,
				ctx,
				{ allowToJson: true },
			),
		decode: (value) =>
			value === null
				? null
				: decodeObject<Types.TimestampingConfig>(
						value,
						TIMESTAMPING_FIELDS,
						"timestamping",
					),
	},
} as const satisfies FieldTable<Types.StreamConfig>;

const BASIN_CONFIG_FIELDS = {
	createStreamOnAppend: {
		apiKey: "create_stream_on_append",
		snapshot: (value, ctx) =>
			validatePatchableBoolean(value, ctx, "createStreamOnAppend"),
		decode: (value) => responseBoolean("create_stream_on_append", value),
	},
	createStreamOnRead: {
		apiKey: "create_stream_on_read",
		snapshot: (value, ctx) =>
			validatePatchableBoolean(value, ctx, "createStreamOnRead"),
		decode: (value) => responseBoolean("create_stream_on_read", value),
	},
	defaultStreamConfig: {
		apiKey: "default_stream_config",
		snapshot: (value, ctx) =>
			snapshotObject<Types.StreamConfig>(value, STREAM_CONFIG_FIELDS, ctx),
		toApi: (value, ctx) =>
			encodeObject<API.StreamReconfiguration>(value, STREAM_CONFIG_FIELDS, ctx),
		decode: (value) =>
			value === null
				? null
				: decodeObject<Types.StreamConfig>(
						value,
						STREAM_CONFIG_FIELDS,
						"default_stream_config",
					),
	},
	streamCipher: {
		apiKey: "stream_cipher",
		snapshot: (value, ctx) => validateNullableString(value, ctx.path),
		decode: (value) =>
			responseNullableString(
				"stream_cipher",
				value,
			) as Types.BasinConfig["streamCipher"],
	},
} as const satisfies FieldTable<Types.BasinConfig>;

const _assertCodecApiKeysMatchOpenApi: [
	AssertEqual<
		TableApiKeys<typeof DELETE_ON_EMPTY_FIELDS>,
		keyof API.DeleteOnEmptyConfig
	>,
	AssertEqual<
		TableApiKeys<typeof DELETE_ON_EMPTY_FIELDS>,
		keyof API.DeleteOnEmptyReconfiguration
	>,
	AssertEqual<
		TableApiKeys<typeof TIMESTAMPING_FIELDS>,
		keyof API.TimestampingConfig
	>,
	AssertEqual<
		TableApiKeys<typeof TIMESTAMPING_FIELDS>,
		keyof API.TimestampingReconfiguration
	>,
	AssertEqual<
		TableApiKeys<typeof STREAM_CONFIG_FIELDS>,
		keyof API.StreamConfig
	>,
	AssertEqual<
		TableApiKeys<typeof STREAM_CONFIG_FIELDS>,
		keyof API.StreamReconfiguration
	>,
	AssertEqual<TableApiKeys<typeof BASIN_CONFIG_FIELDS>, keyof API.BasinConfig>,
	AssertEqual<
		TableApiKeys<typeof BASIN_CONFIG_FIELDS>,
		keyof API.BasinReconfiguration
	>,
] = [true, true, true, true, true, true, true, true];
void _assertCodecApiKeysMatchOpenApi;

// =============================================================================
// Public internal API
// =============================================================================

/** Validate and deep-snapshot a `StreamConfig` in SDK camelCase shape. */
export function snapshotStreamConfig(
	config: Types.StreamConfig | null | undefined,
	options?: ConfigEncodeOptions,
): Types.StreamConfig | null | undefined {
	return snapshotObject<Types.StreamConfig>(
		config,
		STREAM_CONFIG_FIELDS,
		{
			patch: options?.patch ?? false,
			strictPlain: options?.strictPlain ?? false,
			path: "streamConfig",
		},
		options?.excludeKey !== undefined
			? { excludeKey: options.excludeKey }
			: undefined,
	);
}

/** Validate and encode a `StreamConfig` / `StreamReconfiguration` to API wire format. */
export function toAPIStreamConfig(
	config: Types.StreamConfig | null | undefined,
	options?: ConfigEncodeOptions & { patch?: false },
): API.StreamConfig | null | undefined;
export function toAPIStreamConfig(
	config: Types.StreamReconfiguration | null | undefined,
	options: ConfigEncodeOptions & { patch: true },
): API.StreamReconfiguration | null | undefined;
export function toAPIStreamConfig(
	config: Types.StreamReconfiguration | null | undefined,
	options?: ConfigEncodeOptions,
): API.StreamReconfiguration | null | undefined {
	return encodeObject<API.StreamReconfiguration>(
		config,
		STREAM_CONFIG_FIELDS,
		{
			patch: options?.patch ?? false,
			strictPlain: options?.strictPlain ?? false,
			path: "streamConfig",
		},
		options?.excludeKey !== undefined
			? { excludeKey: options.excludeKey }
			: undefined,
	);
}

/** Decode an API `StreamConfig` response, omitting unknown server fields for forward compatibility. */
export function toSDKStreamConfig(
	config: API.StreamConfig,
): Types.StreamConfig {
	return decodeObject<Types.StreamConfig>(
		config,
		STREAM_CONFIG_FIELDS,
		"streamConfig",
	);
}

/** Validate and encode a `BasinConfig` / `ReconfigureBasinInput` to API wire format. */
export function toAPIBasinConfig(
	config: Types.BasinConfig | null | undefined,
	options?: ConfigEncodeOptions & { patch?: false },
): API.BasinConfig | null | undefined;
export function toAPIBasinConfig(
	config: Types.ReconfigureBasinInput | null | undefined,
	options: ConfigEncodeOptions & { patch: true },
): API.BasinReconfiguration | null | undefined;
export function toAPIBasinConfig(
	config: Types.BasinConfig | Types.ReconfigureBasinInput | null | undefined,
	options?: ConfigEncodeOptions,
): API.BasinReconfiguration | null | undefined {
	return encodeObject<API.BasinReconfiguration>(
		config,
		BASIN_CONFIG_FIELDS,
		{
			patch: options?.patch ?? false,
			strictPlain: options?.strictPlain ?? false,
			path: "basinConfig",
		},
		options?.excludeKey !== undefined
			? { excludeKey: options.excludeKey }
			: undefined,
	);
}

/** Decode an API `BasinConfig` response, omitting unknown server fields for forward compatibility. */
export function toSDKBasinConfig(config: API.BasinConfig): Types.BasinConfig {
	return decodeObject<Types.BasinConfig>(
		config,
		BASIN_CONFIG_FIELDS,
		"basinConfig",
	);
}
