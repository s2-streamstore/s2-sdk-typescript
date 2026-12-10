import type { RetryConfig, S2RequestOptions } from "./common.js";
import { deleted, withS2Data } from "./error.js";
import type { Client } from "./generated/client/types.gen.js";
import {
	createNetworkPolicy,
	deleteNetworkPolicy,
	getNetworkPolicy,
	listNetworkPolicies,
} from "./generated/index.js";
import { toCamelCase, toSnakeCase } from "./internal/case-transform.js";
import { checkKnownVariant, openUnion } from "./internal/open.js";
import { snapshot } from "./internal/snapshot.js";
import type { ClientLifecycle } from "./lib/lifecycle.js";
import { checkPage, paginate } from "./lib/paginate.js";
import { onlyAfterDefiniteError, withRetries } from "./lib/retry.js";
import type * as Types from "./types.js";

/** Transform NetworkPolicyInfo response: camelCase keys and convert createdAt to Date. */
function transformPolicyInfo(policy: unknown): Types.NetworkPolicyInfo {
	const camelCased = toCamelCase<any>(policy);
	const restriction = camelCased.policy;
	return {
		...camelCased,
		policy: restriction && {
			...restriction,
			publicNet: openUnion(restriction.publicNet, ["cidrs"]),
			privateNet: openUnion(restriction.privateNet, ["aws"]),
		},
		createdAt: new Date(camelCased.createdAt),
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
	readonly client: Client;
	private readonly retryConfig?: RetryConfig;

	constructor(
		client: Client,
		retryConfig?: RetryConfig,
		private readonly lifecycle?: ClientLifecycle,
	) {
		this.client = client;
		this.retryConfig = retryConfig;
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
		args = snapshot(args);
		const response = await withRetries(
			this.retryConfig,
			async (attempt) => {
				return await withS2Data(() =>
					listNetworkPolicies({
						client: this.client,
						query: toSnakeCase(args),
						...attempt,
					}),
				);
			},
			{
				signal: options?.signal,
				lifecycle: this.lifecycle,
				context: { operation: "networkPolicies.list" },
			},
		);
		checkPage(response.network_policies, response.has_more);
		return {
			networkPolicies: response.network_policies.map(transformPolicyInfo),
			hasMore: response.has_more,
		};
	}

	/**
	 * List all network policies with automatic pagination.
	 * Returns a lazy async iterable that fetches pages as needed.
	 *
	 * @param args - Optional filtering options: `prefix` to filter by slug prefix, `startAfter` to start after a key, `limit` for max results per page
	 */
	public listAll(
		args?: Types.ListAllNetworkPoliciesInput,
		options?: S2RequestOptions,
	): AsyncIterable<Types.NetworkPolicyInfo> {
		args = snapshot(args);
		return paginate(
			(a) =>
				this.list(a, options).then((r) => ({
					items: r.networkPolicies,
					hasMore: r.hasMore,
				})),
			args ?? {},
			(policy) => policy.slug,
		);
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
		args = snapshot(args);
		checkKnownVariant("policy.publicNet", args.policy?.publicNet);
		checkKnownVariant("policy.privateNet", args.policy?.privateNet);
		const response = await withRetries(
			this.retryConfig,
			async (attempt) => {
				return await withS2Data(() =>
					createNetworkPolicy({
						client: this.client,
						body: toSnakeCase(args),
						...attempt,
					}),
				);
			},
			{
				signal: options?.signal,
				lifecycle: this.lifecycle,
				context: { operation: "networkPolicies.create" },
				safeToRepeat: onlyAfterDefiniteError,
			},
		);
		return transformPolicyInfo(response);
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
		args = snapshot(args);
		const response = await withRetries(
			this.retryConfig,
			async (attempt) => {
				return await withS2Data(() =>
					getNetworkPolicy({
						client: this.client,
						path: args,
						...attempt,
					}),
				);
			},
			{
				signal: options?.signal,
				lifecycle: this.lifecycle,
				context: { operation: "networkPolicies.get" },
			},
		);
		return transformPolicyInfo(response);
	}

	/**
	 * Delete a network policy.
	 *
	 * @param args.id Slug, or full `<slug>.<nonce>` reference
	 */
	public async delete(
		args: Types.DeleteNetworkPolicyInput,
		options?: S2RequestOptions,
	): Promise<void> {
		args = snapshot(args);
		await withRetries(
			this.retryConfig,
			async (attempt) => {
				return await deleted("network_policy_not_found", () =>
					withS2Data(() =>
						deleteNetworkPolicy({
							client: this.client,
							path: args,
							...attempt,
						}),
					),
				);
			},
			{
				signal: options?.signal,
				lifecycle: this.lifecycle,
				context: { operation: "networkPolicies.delete" },
			},
		);
	}
}
