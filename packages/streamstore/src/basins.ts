import type { RetryConfig, S2RequestOptions } from "./common.js";
import { ValidationError, withOpScope, withS2Data } from "./error.js";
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
import {
	deleteResource,
	provisionResultFromResponse,
	withS2DataAndResponse,
} from "./internal/provisioning.js";
import { randomToken } from "./lib/base64.js";
import { filterAsync, listing } from "./lib/paginate.js";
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
	patch = false,
): any {
	if (config === null || config === undefined) return config;
	return {
		createStreamOnAppend: config.createStreamOnAppend,
		createStreamOnRead: config.createStreamOnRead,
		defaultStreamConfig: toAPIStreamConfig(config.defaultStreamConfig, patch),
		streamCipher: config.streamCipher,
	};
}

/** Convert API BasinConfig to SDK format. */
function toSDKBasinConfig(config: API.BasinConfig): Types.BasinConfig {
	const { default_stream_config, ...rest } = config;
	return {
		...toCamelCase<typeof rest>(rest),
		defaultStreamConfig:
			default_stream_config == null
				? default_stream_config
				: toSDKStreamConfig(default_stream_config),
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

	private constructor(client: Client, retryConfig: RetryConfig) {
		this.client = client;
		this.retryConfig = retryConfig;
	}

	/** @internal */
	static _create(client: Client, retryConfig: RetryConfig): S2Basins {
		return new S2Basins(client, retryConfig);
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
		const { items, hasMore } = await this.#listing(options?.signal).list(args);
		return { basins: items, hasMore };
	}

	#listing(signal?: AbortSignal) {
		return listing({
			resource: "Basins",
			client: this.client,
			retryConfig: this.retryConfig,
			signal,
			fetchPage: async (request) => {
				const response = await withS2Data(() => listBasins(request));
				return { items: response?.basins, hasMore: response?.has_more };
			},
			key: (item) => item?.name,
			transform: (item) => transformBasinInfo(toCamelCase(item)),
		});
	}

	/**
	 * List all basins with automatic pagination.
	 * Returns a lazy async iterable that fetches pages as needed.
	 *
	 * @param args.startAfter Resume after this name
	 * @param args.prefix Filter by name prefix
	 * @param args.limit Maximum items per page
	 * @param args.includeDeleted Include resources pending deletion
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
		const { includeDeleted, ...filters } = args ?? {};
		const allItems = this.#listing(options?.signal).listAll(filters);
		return includeDeleted
			? allItems
			: filterAsync(allItems, (item) => !item.deletedAt);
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
			async (signal, headers) => {
				const response = await withS2Data(() =>
					createBasin({
						client: this.client,
						body,
						headers: {
							"s2-request-token": requestToken,
							...headers,
						},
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
			async (signal, headers) => {
				const response = await withS2Data(() =>
					getBasinConfig({
						client: this.client,
						path: { basin },
						headers,
						signal,
					}),
				);
				// Convert API format to SDK (age → ageSecs)
				return toSDKBasinConfig(response);
			},
			{ client: this.client, signal: options?.signal, op },
		);
	}

	/**
	 * Delete a basin. Succeeds if it is already gone.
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
			(signal, headers) =>
				deleteResource("basin_not_found", () =>
					deleteBasin({
						client: this.client,
						path: { basin },
						headers,
						signal,
					}),
				),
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
			async (signal, headers) => {
				const response = await withS2DataAndResponse<API.BasinInfo>(() =>
					ensureBasin({
						client: this.client,
						path: { basin },
						body,
						headers,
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
		const apiArgs = withOpScope(op, () => toAPIBasinConfig(args, true));
		const body = toSnakeCase<typeof apiArgs>(apiArgs);
		return await withRetries(
			this.retryConfig,
			async (signal, headers) => {
				const response = await withS2Data(() =>
					reconfigureBasin({
						client: this.client,
						path: { basin },
						body,
						headers,
						signal,
					}),
				);
				// Convert API format to SDK (age → ageSecs)
				return toSDKBasinConfig(response);
			},
			{ client: this.client, signal: options?.signal, op },
		);
	}
}
