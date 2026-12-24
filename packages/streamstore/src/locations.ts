import type { RetryConfig, S2RequestOptions } from "./common.js";
import { ProtocolError, withS2Data } from "./error.js";
import type { Client } from "./generated/client/types.gen.js";
import {
	getDefaultLocation,
	listLocations,
	setDefaultLocation,
} from "./generated/index.js";
import type * as API from "./generated/types.gen.js";
import { toCamelCase } from "./internal/case-transform.js";
import { decodeVariant } from "./internal/variants.js";
import { withRetries } from "./lib/retry.js";
import type * as Types from "./types.js";

function transformLocationInfo(location: API.LocationInfo): Types.LocationInfo {
	if (
		typeof location?.name !== "string" ||
		typeof location.is_private !== "boolean"
	)
		throw new ProtocolError("Invalid location in response");
	const { private_net, ...rest } = location;
	return {
		...toCamelCase<typeof rest>(rest),
		privateNet: decodeVariant(private_net, "aws"),
	};
}

/**
 * Account-scoped helper for listing locations and managing the default location.
 *
 * Retrieve this via {@link S2.locations}.
 */
export class S2Locations {
	private readonly client: Client;
	private readonly retryConfig: RetryConfig;

	private constructor(client: Client, retryConfig: RetryConfig) {
		this.client = client;
		this.retryConfig = retryConfig;
	}

	/** @internal */
	static _create(client: Client, retryConfig: RetryConfig): S2Locations {
		return new S2Locations(client, retryConfig);
	}

	/**
	 * List available locations.
	 */
	public async list(
		options?: S2RequestOptions,
	): Promise<Types.ListLocationsResponse> {
		return await withRetries(
			this.retryConfig,
			async (signal, headers) => {
				const response = await withS2Data(() =>
					listLocations({
						client: this.client,
						headers,
						signal,
					}),
				);
				if (!Array.isArray(response))
					throw new ProtocolError("Expected a list of locations");
				return response.map(transformLocationInfo);
			},
			{
				client: this.client,
				signal: options?.signal,
				op: { operation: "listLocations", readOnly: true },
			},
		);
	}

	/**
	 * Get the default location used when creating basins without an explicit location.
	 */
	public async getDefault(
		options?: S2RequestOptions,
	): Promise<Types.GetDefaultLocationResponse> {
		return await withRetries(
			this.retryConfig,
			async (signal, headers) => {
				const response = await withS2Data(() =>
					getDefaultLocation({
						client: this.client,
						headers,
						signal,
					}),
				);
				return transformLocationInfo(response);
			},
			{
				client: this.client,
				signal: options?.signal,
				op: { operation: "getDefaultLocation", readOnly: true },
			},
		);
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
		const body = args.location;
		return await withRetries(
			this.retryConfig,
			async (signal, headers) => {
				const response = await withS2Data(() =>
					setDefaultLocation({
						client: this.client,
						body,
						headers,
						signal,
					}),
				);
				return transformLocationInfo(response);
			},
			{
				client: this.client,
				signal: options?.signal,
				op: { operation: "setDefaultLocation", readOnly: false },
			},
		);
	}
}
