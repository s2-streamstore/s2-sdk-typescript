import type { RetryConfig, S2RequestOptions } from "./common.js";
import {
	ProtocolError,
	ValidationError,
	withOpScope,
	withS2Data,
} from "./error.js";
import type { Client } from "./generated/client/types.gen.js";
import {
	createBasin,
	deleteBasin,
	ensureBasin,
	getBasinConfig,
	listBasins,
	reconfigureBasin,
} from "./generated/index.js";
import type * as API from "./generated/types.gen.js";
import { toCamelCase, toSnakeCase } from "./internal/case-transform.js";
import { optionalDate, responseDate } from "./internal/dates.js";
import { toAPIStreamConfig, toSDKStreamConfig } from "./internal/mappers.js";
import { integer } from "./internal/numbers.js";
import {
	provisionResultFromResponse,
	withS2DataAndResponse,
} from "./internal/provisioning.js";
import { randomToken } from "./lib/base64.js";
import { filterAsync, paginate } from "./lib/paginate.js";
import { withRetries } from "./lib/retry.js";
import type * as Types from "./types.js";

function transformBasinInfo(basin: any): Types.BasinInfo {
	return {
		name: basin.name,
		location: basin.location,
		createdAt: responseDate(basin.createdAt),
		deletedAt: optionalDate(basin.deletedAt),
	};
}

/** Convert SDK BasinConfig to API format. */
function toAPIBasinConfig(
	config: Types.BasinConfig | Types.ReconfigureBasinInput | null | undefined,
): any {
	if (config === null || config === undefined) return config;
	return {
		createStreamOnAppend: config.createStreamOnAppend,
		createStreamOnRead: config.createStreamOnRead,
		defaultStreamConfig: toAPIStreamConfig(config.defaultStreamConfig),
		streamCipher: config.streamCipher,
	};
}

/** Convert API BasinConfig to SDK format. */
function toSDKBasinConfig(config: any): Types.BasinConfig {
	return {
		...config,
		defaultStreamConfig:
			config.defaultStreamConfig == null
				? config.defaultStreamConfig
				: toSDKStreamConfig(config.defaultStreamConfig),
	};
}

/**
 * Basin names must be 8-48 characters, lowercase alphanumeric and hyphens,
 * cannot start or end with a hyphen.
 */
const BASIN_NAME_REGEX = /^[a-z0-9][a-z0-9-]{6,46}[a-z0-9]$/;

/**
 * Validate a basin name against `BasinNameStr` (8-48 lowercase alphanumeric
 * characters and hyphens, no leading or trailing hyphen).
 *
 * @throws {ValidationError} If the basin name is invalid.
 */
export function validateBasinName(name: string): void {
	if (typeof name !== "string" || !BASIN_NAME_REGEX.test(name)) {
		throw new ValidationError(
			`Invalid basin name${typeof name === "string" ? `: ${JSON.stringify(name)}` : ": expected a string"}. Basin names must be 8-48 characters, ` +
				`contain only lowercase letters, numbers, and hyphens, and cannot start or end with a hyphen.`,
		);
	}
}

/**
 * Account-scoped helper for listing, creating, ensuring, deleting, and reconfiguring basins.
 *
 * Retrieve this via {@link S2.basins}. Each method retries according to the client-level retry config.
 */
export class S2Basins {
	private readonly client: Client;
	private readonly retryConfig: RetryConfig;

	constructor(client: Client, retryConfig: RetryConfig) {
		this.client = client;
		this.retryConfig = retryConfig;
	}

	/**
	 * List basins.
	 *
	 * @param args.prefix Return basins whose names start with the given prefix
	 * @param args.startAfter Name to start after (for pagination)
	 * @param args.limit Max results (up to 1000)
	 */
	public async list(
		args?: Types.ListBasinsInput,
		options?: S2RequestOptions,
	): Promise<Types.ListBasinsResponse> {
		const op = { operation: "listBasins", readOnly: true };
		const query = toSnakeCase<typeof args>(args);
		const limit = query?.limit;
		if (limit !== undefined)
			withOpScope(op, () => integer("limit", limit, 0, 1000));
		return await withRetries(
			this.retryConfig,
			async (signal) => {
				const response = await withS2Data(() =>
					listBasins({
						client: this.client,
						query,
						signal,
					}),
				);
				if (!Array.isArray(response?.basins)) {
					throw new ProtocolError(
						"Expected an array of basins in the list response",
					);
				}
				const camelCased = toCamelCase<any>(response);
				return {
					...camelCased,
					basins: camelCased.basins.map(transformBasinInfo),
				};
			},
			{ client: this.client, signal: options?.signal, op },
		);
	}

	/**
	 * List all basins with automatic pagination.
	 * Returns a lazy async iterable that fetches pages as needed.
	 *
	 * @param args - Optional options: `prefix` to filter by name prefix, `limit` for max results per page, `includeDeleted` to include basins pending deletion
	 *
	 * @example
	 * ```ts
	 * for await (const basin of s2.basins.listAll({ prefix: "my-" })) {
	 *   console.log(basin.name);
	 * }
	 * ```
	 */
	public listAll(
		args?: Types.ListAllBasinsInput,
		options?: S2RequestOptions,
	): AsyncIterable<Types.BasinInfo> {
		const signal = options?.signal;
		const { includeDeleted, ...listArgs } = args ?? {};
		const allItems = paginate(
			(a) =>
				this.list(a, { signal }).then((r) => ({
					items: r.basins,
					hasMore: r.hasMore,
				})),
			listArgs,
			(basin) => basin.name,
		);
		if (includeDeleted) {
			return allItems;
		}
		return filterAsync(allItems, (b) => !b.deletedAt);
	}

	/**
	 * Create a basin.
	 *
	 * @param args.basin Globally unique basin name (8-48 chars, lowercase letters, numbers, hyphens; cannot begin or end with a hyphen)
	 * @param args.config Optional basin configuration (e.g. defaultStreamConfig)
	 * @param args.location Basin location
	 */
	public async create(
		args: Types.CreateBasinInput,
		options?: S2RequestOptions,
	): Promise<Types.CreateBasinResponse> {
		const basin = args?.basin;
		const op = { operation: "createBasin", basin, readOnly: false };
		withOpScope(op, () => validateBasinName(basin));
		const requestToken = randomToken();
		// Convert SDK config to API format (ageSecs → age)
		const apiArgs = {
			basin,
			location: args.location,
			config: withOpScope(op, () => toAPIBasinConfig(args.config)),
		};
		const body = toSnakeCase<typeof apiArgs>(apiArgs);
		return await withRetries(
			this.retryConfig,
			async (signal) => {
				const response = await withS2Data(() =>
					createBasin({
						client: this.client,
						body,
						headers: { "s2-request-token": requestToken },
						signal,
					}),
				);
				return transformBasinInfo(toCamelCase(response));
			},
			{ client: this.client, signal: options?.signal, op },
		);
	}

	/**
	 * Get basin configuration.
	 *
	 * @param args.basin Basin name
	 */
	public async getConfig(
		args: Types.GetBasinConfigInput,
		options?: S2RequestOptions,
	): Promise<Types.BasinConfig> {
		const basin = args?.basin;
		const op = { operation: "getBasinConfig", basin, readOnly: true };
		withOpScope(op, () => validateBasinName(basin));
		return await withRetries(
			this.retryConfig,
			async (signal) => {
				const response = await withS2Data(() =>
					getBasinConfig({
						client: this.client,
						path: { basin },
						signal,
					}),
				);
				// Convert API format to SDK (age → ageSecs)
				return toSDKBasinConfig(toCamelCase(response));
			},
			{ client: this.client, signal: options?.signal, op },
		);
	}

	/**
	 * Delete a basin.
	 *
	 * @param args.basin Basin name
	 */
	public async delete(
		args: Types.DeleteBasinInput,
		options?: S2RequestOptions,
	): Promise<void> {
		const basin = args?.basin;
		const op = { operation: "deleteBasin", basin, readOnly: false };
		withOpScope(op, () => validateBasinName(basin));
		await withRetries(
			this.retryConfig,
			async (signal) => {
				return await withS2Data(() =>
					deleteBasin({
						client: this.client,
						path: { basin },
						signal,
					}),
				);
			},
			{ client: this.client, signal: options?.signal, op },
		);
	}

	/**
	 * Ensure a basin.
	 *
	 * Creates the basin if it doesn't exist, or ensures its config exactly matches the
	 * provided configuration after defaults are applied. Uses HTTP PUT semantics and is always
	 * idempotent.
	 *
	 * Returns `result: "created"` with the basin info if the basin was newly created,
	 * `result: "updated"` if its config changed, or `result: "noop"` if no write was needed.
	 */
	public async ensure(
		args: Types.EnsureBasinInput,
		options?: S2RequestOptions,
	): Promise<Types.EnsureBasinResponse> {
		const basin = args?.basin;
		const op = { operation: "ensureBasin", basin, readOnly: false };
		withOpScope(op, () => validateBasinName(basin));
		const apiArgs = {
			location: args.location,
			config: withOpScope(op, () => toAPIBasinConfig(args.config)),
		};
		const hasBody =
			apiArgs.config !== undefined || apiArgs.location !== undefined;
		const body = hasBody ? toSnakeCase<typeof apiArgs>(apiArgs) : undefined;
		return await withRetries(
			this.retryConfig,
			async (signal) => {
				const response = await withS2DataAndResponse<API.BasinInfo>(() =>
					ensureBasin({
						client: this.client,
						path: { basin },
						body,
						signal,
					}),
				);
				return {
					result: provisionResultFromResponse(response.response),
					basin: transformBasinInfo(toCamelCase(response.data)),
				};
			},
			{ client: this.client, signal: options?.signal, op },
		);
	}

	/**
	 * Reconfigure a basin.
	 *
	 * @param args Configuration for the basin to reconfigure (including basin name and fields to change)
	 */
	public async reconfigure(
		args: Types.ReconfigureBasinInput,
		options?: S2RequestOptions,
	): Promise<Types.ReconfigureBasinResponse> {
		const basin = args?.basin;
		const op = { operation: "reconfigureBasin", basin, readOnly: false };
		withOpScope(op, () => validateBasinName(basin));
		const apiArgs = withOpScope(op, () => toAPIBasinConfig(args));
		const body = toSnakeCase<typeof apiArgs>(apiArgs);
		return await withRetries(
			this.retryConfig,
			async (signal) => {
				const response = await withS2Data(() =>
					reconfigureBasin({
						client: this.client,
						path: { basin },
						body,
						signal,
					}),
				);
				// Convert API format to SDK (age → ageSecs)
				return toSDKBasinConfig(toCamelCase(response));
			},
			{ client: this.client, signal: options?.signal, op },
		);
	}
}
