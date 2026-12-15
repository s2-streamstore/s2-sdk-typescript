import type { RetryConfig, S2RequestOptions } from "./common.js";
import { ValidationError, withOpScope, withS2Data } from "./error.js";
import type { Client } from "./generated/client/types.gen.js";
import {
	issueAccessToken,
	listAccessTokens,
	revokeAccessToken,
} from "./generated/index.js";
import { toCamelCase, toSnakeCase } from "./internal/case-transform.js";
import { expiration, optionalDate } from "./internal/dates.js";
import { integer } from "./internal/numbers.js";
import { paginate } from "./lib/paginate.js";
import { withRetries } from "./lib/retry.js";
import type * as Types from "./types.js";
import { utf8ByteLength } from "./utils.js";

/** Transform AccessTokenInfo response: convert expiresAt to Date. */
function transformTokenInfo(token: any): Types.AccessTokenInfo {
	return {
		...token,
		expiresAt: optionalDate(token.expiresAt),
	};
}

/**
 * Validate an access token ID (1-96 bytes, no NUL bytes).
 *
 * @throws {ValidationError} If the access token ID is invalid.
 */
function validateAccessTokenId(id: string): void {
	const bytes = utf8ByteLength(id);
	if (bytes < 1 || bytes > 96 || id.includes("\0")) {
		throw new ValidationError(
			`Invalid access token ID: ${JSON.stringify(id)}. Access token IDs must be 1-96 bytes and must not contain NUL bytes.`,
		);
	}
}

/**
 * Account-scoped helper for listing, issuing, and revoking access tokens.
 *
 * Acquire via {@link S2.accessTokens}. Use {@link S2AccessTokens.listAll} for async iteration.
 */
export class S2AccessTokens {
	readonly client: Client;
	private readonly retryConfig?: RetryConfig;

	constructor(client: Client, retryConfig?: RetryConfig) {
		this.client = client;
		this.retryConfig = retryConfig;
	}

	/**
	 * List access tokens.
	 *
	 * @param args.prefix Filter to IDs beginning with this prefix
	 * @param args.startAfter Filter to IDs lexicographically after this value
	 * @param args.limit Max results (up to 1000)
	 */
	public async list(
		args?: Types.ListAccessTokensInput,
		options?: S2RequestOptions,
	): Promise<Types.ListAccessTokensResponse> {
		const op = { operation: "listAccessTokens", readOnly: true };
		const query = toSnakeCase<typeof args>(args);
		const limit = query?.limit;
		if (limit !== undefined)
			withOpScope(op, () => integer("limit", limit, 0, 1000));
		return await withRetries(
			this.retryConfig,
			async (signal) => {
				const response = await withS2Data(() =>
					listAccessTokens({
						client: this.client,
						query,
						signal,
					}),
				);
				const camelCased = toCamelCase<any>(response);
				return {
					...camelCased,
					accessTokens: camelCased.accessTokens.map(transformTokenInfo),
				};
			},
			{ client: this.client, signal: options?.signal, op },
		);
	}

	/**
	 * List all access tokens with automatic pagination.
	 * Returns a lazy async iterable that fetches pages as needed.
	 *
	 * @param args - Optional filtering options: `prefix` to filter by ID prefix, `limit` for max results per page
	 *
	 * @example
	 * ```ts
	 * for await (const token of s2.accessTokens.listAll({ prefix: "service-" })) {
	 *   console.log(token.id);
	 * }
	 * ```
	 */
	public listAll(
		args?: Types.ListAllAccessTokensInput,
		options?: S2RequestOptions,
	): AsyncIterable<Types.AccessTokenInfo> {
		const signal = options?.signal;
		return paginate(
			(a) =>
				this.list(a, { signal }).then((r) => ({
					items: r.accessTokens,
					hasMore: r.hasMore,
				})),
			{ ...args },
			(token) => token.id,
		);
	}

	/**
	 * Issue a new access token.
	 *
	 * @param args.id Unique token ID (1-96 bytes, no NUL bytes)
	 * @param args.scope Token scope (operations and resource sets)
	 * @param args.autoPrefixStreams Namespace stream names by configured prefix scope
	 * @param args.expiresAt Expiration time (Date); defaults to requestor's token expiry
	 * @param args.networkPolicy Slug or full reference of a network policy to restrict the token by
	 */
	public async issue(
		args: Types.IssueAccessTokenInput,
		options?: S2RequestOptions,
	): Promise<Types.IssueAccessTokenResponse> {
		const { id, expiresAt, ...rest } = args;
		const op = { operation: "issueAccessToken", readOnly: false };
		withOpScope(op, () => validateAccessTokenId(id));
		const apiArgs = {
			...rest,
			id,
			expiresAt: withOpScope(op, () => expiration(expiresAt)),
		};
		const body = toSnakeCase<typeof apiArgs>(apiArgs);
		const response = await withRetries(
			this.retryConfig,
			async (signal) => {
				return await withS2Data(() =>
					issueAccessToken({
						client: this.client,
						body,
						signal,
					}),
				);
			},
			{ client: this.client, signal: options?.signal, op },
			// Non-idempotent without a request token: only retry errors guaranteed to have no side effects.
			(_config, error) => error.hasNoSideEffects(),
		);
		return toCamelCase<Types.IssueAccessTokenResponse>(response);
	}

	/**
	 * Revoke an access token by ID.
	 *
	 * @param args.id Token ID to revoke
	 */
	public async revoke(
		args: Types.RevokeAccessTokenInput,
		options?: S2RequestOptions,
	): Promise<void> {
		const path = { id: args.id };
		await withRetries(
			this.retryConfig,
			async (signal) => {
				return await withS2Data(() =>
					revokeAccessToken({
						client: this.client,
						path,
						signal,
					}),
				);
			},
			{
				client: this.client,
				signal: options?.signal,
				op: { operation: "revokeAccessToken", readOnly: false },
			},
		);
	}
}
