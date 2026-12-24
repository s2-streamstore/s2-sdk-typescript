import type { RetryConfig, S2RequestOptions } from "./common.js";
import { ValidationError, withOpScope, withS2Data } from "./error.js";
import type { Client } from "./generated/client/types.gen.js";
import {
	createNetworkPolicy,
	deleteNetworkPolicy,
	getNetworkPolicy,
	listNetworkPolicies,
} from "./generated/index.js";
import type * as API from "./generated/types.gen.js";
import { toCamelCase, toSnakeCase } from "./internal/case-transform.js";
import { responseDate } from "./internal/dates.js";
import { deleteResource } from "./internal/provisioning.js";
import { decodeVariant, validateVariant } from "./internal/variants.js";
import { listing } from "./lib/paginate.js";
import { withRetries } from "./lib/retry.js";
import type * as Types from "./types.js";

function networkPolicyPath(id: string) {
	// A URL normalizes dot segments before sending the request.
	if (typeof id !== "string" || !id || id === "." || id === "..") {
		throw new ValidationError("Expected a network policy slug or reference");
	}
	return { id };
}

function transformPolicyInfo(
	info: API.NetworkPolicyInfo,
): Types.NetworkPolicyInfo {
	const { policy, created_at, ...rest } = info;
	return {
		...toCamelCase<typeof rest>(rest),
		createdAt: responseDate(created_at),
		policy: policy && {
			publicNet: decodeVariant(policy.public_net, "cidrs"),
			privateNet: decodeVariant(policy.private_net, "aws"),
		},
	};
}

/**
 * Account-scoped helper for listing, creating, getting, and deleting network policies.
 *
 * A network policy restricts where an access token may be used from. Bind one when
 * issuing a token with {@link S2AccessTokens.issue}.
 *
 * Acquire via {@link S2.networkPolicies}. Use {@link S2NetworkPolicies.listAll} for async iteration.
 */
export class S2NetworkPolicies {
	private readonly client: Client;
	private readonly retryConfig?: RetryConfig;

	private constructor(client: Client, retryConfig?: RetryConfig) {
		this.client = client;
		this.retryConfig = retryConfig;
	}

	/** @internal */
	static _create(client: Client, retryConfig?: RetryConfig): S2NetworkPolicies {
		return new S2NetworkPolicies(client, retryConfig);
	}

	/**
	 * List network policies.
	 *
	 * @param args.prefix Filter to slugs beginning with this prefix
	 * @param args.startAfter Filter to slugs lexicographically after this value
	 * @param args.limit Max results (up to 1000)
	 */
	public async list(
		args?: Types.ListNetworkPoliciesInput,
		options?: S2RequestOptions,
	): Promise<Types.ListNetworkPoliciesResponse> {
		const { items, hasMore } = await this.#listing(options?.signal).list(args);
		return { networkPolicies: items, hasMore };
	}

	#listing(signal?: AbortSignal) {
		return listing({
			resource: "NetworkPolicies",
			client: this.client,
			retryConfig: this.retryConfig,
			signal,
			fetchPage: async (request) => {
				const response = await withS2Data(() => listNetworkPolicies(request));
				return {
					items: response?.network_policies,
					hasMore: response?.has_more,
				};
			},
			key: (item) => item?.slug,
			transform: transformPolicyInfo,
		});
	}

	/**
	 * List all network policies with automatic pagination.
	 * Returns a lazy async iterable that fetches pages as needed.
	 *
	 * @param args.startAfter Resume after this slug
	 * @param args.prefix Filter by slug prefix
	 * @param args.limit Maximum items per page
	 */
	public listAll(
		args?: Types.ListAllNetworkPoliciesInput,
		options?: S2RequestOptions,
	): AsyncIterable<Types.NetworkPolicyInfo> {
		return this.#listing(options?.signal).listAll(args);
	}

	/**
	 * Create a network policy.
	 *
	 * @param args.slug Slug, unique to the account
	 * @param args.policy The restriction; policies are immutable
	 */
	public async create(
		args: Types.CreateNetworkPolicyInput,
		options?: S2RequestOptions,
	): Promise<Types.NetworkPolicyInfo> {
		const op = { operation: "createNetworkPolicy", readOnly: false };
		const body = withOpScope(op, () => {
			const request = toSnakeCase<API.CreateNetworkPolicyRequest>(args);
			validateVariant("publicNet", request.policy.public_net, "cidrs");
			validateVariant("privateNet", request.policy.private_net, "aws");
			return request;
		});
		return await withRetries(
			this.retryConfig,
			async (signal, headers) => {
				const response = await withS2Data(() =>
					createNetworkPolicy({
						client: this.client,
						body,
						headers,
						signal,
					}),
				);
				return transformPolicyInfo(response);
			},
			{
				client: this.client,
				signal: options?.signal,
				op,
			},
			// Non-idempotent without a request token: only retry errors guaranteed to have no side effects.
			(_config, error) => error.hasNoSideEffects(),
		);
	}

	/**
	 * Get a network policy.
	 *
	 * @param args.id Slug, or full `<slug>.<nonce>` reference
	 */
	public async get(
		args: Types.GetNetworkPolicyInput,
		options?: S2RequestOptions,
	): Promise<Types.NetworkPolicyInfo> {
		const op = { operation: "getNetworkPolicy", readOnly: true };
		const path = withOpScope(op, () => networkPolicyPath(args.id));
		return await withRetries(
			this.retryConfig,
			async (signal, headers) => {
				const response = await withS2Data(() =>
					getNetworkPolicy({
						client: this.client,
						path,
						headers,
						signal,
					}),
				);
				return transformPolicyInfo(response);
			},
			{
				client: this.client,
				signal: options?.signal,
				op,
			},
		);
	}

	/**
	 * Delete a network policy. Succeeds if it is already gone.
	 *
	 * @param args.id Slug, or full `<slug>.<nonce>` reference
	 */
	public async delete(
		args: Types.DeleteNetworkPolicyInput,
		options?: S2RequestOptions,
	): Promise<void> {
		const op = { operation: "deleteNetworkPolicy", readOnly: false };
		const path = withOpScope(op, () => networkPolicyPath(args.id));
		await withRetries(
			this.retryConfig,
			(signal, headers) =>
				deleteResource("network_policy_not_found", () =>
					deleteNetworkPolicy({
						client: this.client,
						path,
						headers,
						signal,
					}),
				),
			{
				client: this.client,
				signal: options?.signal,
				op,
			},
		);
	}
}
