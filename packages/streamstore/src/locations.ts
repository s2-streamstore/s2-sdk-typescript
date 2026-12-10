import type { RetryConfig, S2RequestOptions } from "./common.js";
import { withS2Data } from "./error.js";
import type { Client } from "./generated/client/types.gen.js";
import {
	getDefaultLocation,
	listLocations,
	setDefaultLocation,
} from "./generated/index.js";
import { toCamelCase } from "./internal/case-transform.js";
import { openUnion } from "./internal/open.js";
import { snapshot } from "./internal/snapshot.js";
import type { ClientLifecycle } from "./lib/lifecycle.js";
import { withRetries } from "./lib/retry.js";
import type * as Types from "./types.js";

function transformLocationInfo(location: unknown): Types.LocationInfo {
	const info = toCamelCase<Types.LocationInfo>(location);
	return { ...info, privateNet: openUnion(info.privateNet, ["aws"]) };
}

/**
 * Account-scoped helper for listing locations and managing the default location.
 *
 * Retrieve this via {@link S2.locations}.
 */
export class S2Locations {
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
	 * List available locations.
	 */
	public async list(
		options?: S2RequestOptions,
	): Promise<Types.ListLocationsResponse> {
		const response = await withRetries(
			this.retryConfig,
			async (attempt) => {
				return await withS2Data(() =>
					listLocations({
						client: this.client,
						...attempt,
					}),
				);
			},
			{
				signal: options?.signal,
				lifecycle: this.lifecycle,
				context: { operation: "locations.list" },
			},
		);
		return response.map(transformLocationInfo);
	}

	/**
	 * Get the default location used when creating basins without an explicit location.
	 */
	public async getDefault(
		options?: S2RequestOptions,
	): Promise<Types.GetDefaultLocationResponse> {
		const response = await withRetries(
			this.retryConfig,
			async (attempt) => {
				return await withS2Data(() =>
					getDefaultLocation({
						client: this.client,
						...attempt,
					}),
				);
			},
			{
				signal: options?.signal,
				lifecycle: this.lifecycle,
				context: { operation: "locations.getDefault" },
			},
		);
		return transformLocationInfo(response);
	}

	/**
	 * Set the default location used when creating basins without an explicit location.
	 *
	 * @param args.location Location name
	 */
	public async setDefault(
		args: Types.SetDefaultLocationInput,
		options?: S2RequestOptions,
	): Promise<Types.SetDefaultLocationResponse> {
		args = snapshot(args);
		const response = await withRetries(
			this.retryConfig,
			async (attempt) => {
				return await withS2Data(() =>
					setDefaultLocation({
						client: this.client,
						body: args.location,
						...attempt,
					}),
				);
			},
			{
				signal: options?.signal,
				lifecycle: this.lifecycle,
				context: { operation: "locations.setDefault" },
			},
		);
		return transformLocationInfo(response);
	}
}
