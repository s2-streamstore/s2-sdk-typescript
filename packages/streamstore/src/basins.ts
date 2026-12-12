import type { RetryConfig, S2RequestOptions } from "./common.js";
import { deleted, ValidationError, withS2Data } from "./error.js";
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
import { toAPIStreamConfig } from "./internal/mappers.js";
import { openUnion } from "./internal/open.js";
import {
	provisionResultFromResponse,
	withS2DataAndResponse,
} from "./internal/provisioning.js";
import { snapshot } from "./internal/snapshot.js";
import { randomToken } from "./lib/base64.js";
import type { ClientLifecycle } from "./lib/lifecycle.js";
import { checkPage, filterAsync, paginate } from "./lib/paginate.js";
import { withRetries } from "./lib/retry.js";
import type * as Types from "./types.js";

function toDate(value: string | null | undefined): Date | null | undefined {
	if (value === null) return null;
	if (value === undefined) return undefined;
	return new Date(value);
}

function transformBasinInfo(basin: any): Types.BasinInfo {
	return {
		name: basin.name,
		location: basin.location,
		createdAt: toDate(basin.createdAt) as Date,
		deletedAt: toDate(basin.deletedAt),
	};
}

/** Convert API RetentionPolicy (age) to SDK RetentionPolicy (ageSecs). */
function toSDKRetentionPolicy(
	policy: API.RetentionPolicy | null | undefined,
): Types.RetentionPolicy | null | undefined {
	if (policy === null) return null;
	if (policy === undefined) return undefined;
	if ("age" in policy) {
		return { ageSecs: policy.age };
	}
	return openUnion(policy, ["infinite"]) as Types.RetentionPolicy;
}

/** Convert API StreamConfig to SDK format (handles retentionPolicy.age → ageSecs). */
function toSDKStreamConfig(config: any): Types.StreamConfig | null | undefined {
	if (config === null || config === undefined) return config;
	return {
		...config,
		retentionPolicy: toSDKRetentionPolicy(config?.retentionPolicy),
	};
}

/** Convert SDK BasinConfig to API format. */
function toAPIBasinConfig(config: Types.BasinConfig | null | undefined): any {
	if (config === null || config === undefined) return config;
	return {
		...config,
		defaultStreamConfig: toAPIStreamConfig(config.defaultStreamConfig),
	};
}

/** Convert API BasinConfig to SDK format. */
function toSDKBasinConfig(config: any): Types.BasinConfig {
	return {
		...config,
		defaultStreamConfig: toSDKStreamConfig(config?.defaultStreamConfig),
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

	constructor(
		client: Client,
		retryConfig: RetryConfig,
		private readonly lifecycle?: ClientLifecycle,
	) {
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
		args = snapshot(args);
		const response = await withRetries(
			this.retryConfig,
			async (attempt) => {
				return await withS2Data(() =>
					listBasins({
						client: this.client,
						query: toSnakeCase(args),
						...attempt,
					}),
				);
			},
			{
				signal: options?.signal,
				lifecycle: this.lifecycle,
				context: { operation: "basins.list" },
			},
		);
		const camelCased = toCamelCase<any>(response);
		checkPage(camelCased.basins, camelCased.hasMore);
		return {
			...camelCased,
			basins: camelCased.basins.map(transformBasinInfo),
		};
	}

	/**
	 * List all basins with automatic pagination.
	 * Returns a lazy async iterable that fetches pages as needed.
	 *
	 * @param args - Optional options: `prefix` to filter by name prefix, `startAfter` to start after a key, `limit` for max results per page, `includeDeleted` to include basins pending deletion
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
		args = snapshot(args);
		const { includeDeleted, ...listArgs } = args ?? {};
		const allItems = paginate(
			(a) =>
				this.list(a, options).then((r) => ({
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
		args = snapshot(args);
		const basin = args?.basin;
		validateBasinName(basin);
		const requestToken = randomToken();
		// Convert SDK config to API format (ageSecs → age)
		const apiArgs = {
			...args,
			basin,
			config: toAPIBasinConfig(args.config),
		};
		const response = await withRetries(
			this.retryConfig,
			async (attempt) => {
				return await withS2Data(() =>
					createBasin({
						client: this.client,
						body: toSnakeCase(apiArgs),
						...attempt,
						headers: {
							...attempt.headers,
							"s2-request-token": requestToken,
						},
					}),
				);
			},
			{
				signal: options?.signal,
				lifecycle: this.lifecycle,
				context: { operation: "basins.create", basin: args.basin },
			},
		);
		return transformBasinInfo(toCamelCase(response));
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
		args = snapshot(args);
		const basin = args?.basin;
		validateBasinName(basin);
		const response = await withRetries(
			this.retryConfig,
			async (attempt) => {
				return await withS2Data(() =>
					getBasinConfig({
						client: this.client,
						path: { basin },
						...attempt,
					}),
				);
			},
			{
				signal: options?.signal,
				lifecycle: this.lifecycle,
				context: { operation: "basins.getConfig", basin: args.basin },
			},
		);
		// Convert API format to SDK (age → ageSecs)
		return toSDKBasinConfig(toCamelCase(response));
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
		args = snapshot(args);
		const basin = args?.basin;
		validateBasinName(basin);
		await withRetries(
			this.retryConfig,
			async (attempt) => {
				return await deleted("basin_not_found", () =>
					withS2Data(() =>
						deleteBasin({
							client: this.client,
							path: { basin },
							...attempt,
						}),
					),
				);
			},
			{
				signal: options?.signal,
				lifecycle: this.lifecycle,
				context: { operation: "basins.delete", basin: args.basin },
			},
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
		args = snapshot(args);
		const { basin, ...ensureArgs } = args ?? ({} as Types.EnsureBasinInput);
		validateBasinName(basin);
		const apiArgs = {
			...ensureArgs,
			config: toAPIBasinConfig(args.config),
		};
		const hasBody =
			apiArgs.config !== undefined || apiArgs.location !== undefined;
		const response = await withRetries(
			this.retryConfig,
			async (attempt) => {
				return await withS2DataAndResponse<API.BasinInfo>(() =>
					ensureBasin({
						client: this.client,
						path: { basin },
						body: hasBody ? toSnakeCase(apiArgs) : undefined,
						...attempt,
					}),
				);
			},
			{
				signal: options?.signal,
				lifecycle: this.lifecycle,
				context: { operation: "basins.ensure", basin: args.basin },
			},
		);
		return {
			result: provisionResultFromResponse(response.response),
			basin: transformBasinInfo(toCamelCase(response.data)),
		};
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
		args = snapshot(args);
		// Convert SDK config to API format (ageSecs → age)
		const { basin, ...reconfigArgs } =
			args ?? ({} as Types.ReconfigureBasinInput);
		validateBasinName(basin);
		const apiArgs = {
			...reconfigArgs,
			defaultStreamConfig: toAPIStreamConfig(args.defaultStreamConfig),
		};
		const response = await withRetries(
			this.retryConfig,
			async (attempt) => {
				return await withS2Data(() =>
					reconfigureBasin({
						client: this.client,
						path: { basin },
						body: toSnakeCase(apiArgs),
						...attempt,
					}),
				);
			},
			{
				signal: options?.signal,
				lifecycle: this.lifecycle,
				context: { operation: "basins.reconfigure", basin: args.basin },
			},
		);
		// Convert API format to SDK (age → ageSecs)
		return toSDKBasinConfig(toCamelCase(response));
	}
}
