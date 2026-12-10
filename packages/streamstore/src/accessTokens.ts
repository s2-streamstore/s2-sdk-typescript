import type { RetryConfig, S2RequestOptions } from "./common.js";
import { deleted, ValidationError, withS2Data } from "./error.js";
import type { Client } from "./generated/client/types.gen.js";
import {
	issueAccessToken,
	listAccessTokens,
	revokeAccessToken,
} from "./generated/index.js";
import { toCamelCase, toSnakeCase } from "./internal/case-transform.js";
import { checkKnownVariant, openUnion } from "./internal/open.js";
import { snapshot } from "./internal/snapshot.js";
import type { ClientLifecycle } from "./lib/lifecycle.js";
import { checkPage, paginate } from "./lib/paginate.js";
import { onlyAfterDefiniteError, withRetries } from "./lib/retry.js";
import { toRfc3339 } from "./lib/validate.js";
import type * as Types from "./types.js";
import { utf8ByteLength } from "./utils.js";

function toISOString(
	value: Date | string | null | undefined,
): string | null | undefined {
	return value == null ? value : toRfc3339("expiresAt", value);
}

/** Convert expiresAt from API (ISO string) to Date. */
function toDate(value: string | null | undefined): Date | null | undefined {
	if (value === null) return null;
	if (value === undefined) return undefined;
	return new Date(value);
}

const RESOURCE_SET_KINDS = ["exact", "prefix"];

/** Transform AccessTokenInfo response: convert expiresAt to Date. */
function transformTokenInfo(token: any): Types.AccessTokenInfo {
	const scope = token.scope;
	return {
		...token,
		scope: scope && {
			...scope,
			accessTokens: openUnion(scope.accessTokens, RESOURCE_SET_KINDS),
			basins: openUnion(scope.basins, RESOURCE_SET_KINDS),
			streams: openUnion(scope.streams, RESOURCE_SET_KINDS),
		},
		expiresAt: toDate(token.expiresAt),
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

	constructor(
		client: Client,
		retryConfig?: RetryConfig,
		private readonly lifecycle?: ClientLifecycle,
	) {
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
		args = snapshot(args);
		const response = await withRetries(
			this.retryConfig,
			async (attempt) => {
				return await withS2Data(() =>
					listAccessTokens({
						client: this.client,
						query: toSnakeCase(args),
						...attempt,
					}),
				);
			},
			{
				signal: options?.signal,
				lifecycle: this.lifecycle,
				context: { operation: "accessTokens.list" },
			},
		);
		const camelCased = toCamelCase<any>(response);
		checkPage(camelCased.accessTokens, camelCased.hasMore);
		return {
			...camelCased,
			accessTokens: camelCased.accessTokens.map(transformTokenInfo),
		};
	}

	/**
	 * List all access tokens with automatic pagination.
	 * Returns a lazy async iterable that fetches pages as needed.
	 *
	 * @param args - Optional filtering options: `prefix` to filter by ID prefix, `startAfter` to start after a key, `limit` for max results per page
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
		args = snapshot(args);
		return paginate(
			(a) =>
				this.list(a, options).then((r) => ({
					items: r.accessTokens,
					hasMore: r.hasMore,
				})),
			args ?? {},
			(token) => token.id,
		);
	}

	/**
	 * Issue a new access token.
	 *
	 * @param args.id Unique token ID (1-96 bytes, no NUL bytes)
	 * @param args.scope Token scope (operations and resource sets)
	 * @param args.autoPrefixStreams Namespace stream names by configured prefix scope
	 * @param args.expiresAt Expiration time (Date or RFC 3339 string); defaults to requestor's token expiry
	 * @param args.networkPolicy Slug or full reference of a network policy to restrict the token by
	 */
	public async issue(
		args: Types.IssueAccessTokenInput,
		options?: S2RequestOptions,
	): Promise<Types.IssueAccessTokenResponse> {
		args = snapshot(args);
		validateAccessTokenId(args.id);
		for (const kind of ["accessTokens", "basins", "streams"] as const) {
			checkKnownVariant(`scope.${kind}`, args.scope?.[kind]);
		}
		// Convert Date to ISO string for API
		const apiArgs = {
			...args,
			expiresAt: toISOString(args.expiresAt),
		};
		const response = await withRetries(
			this.retryConfig,
			async (attempt) => {
				return await withS2Data(() =>
					issueAccessToken({
						client: this.client,
						body: toSnakeCase(apiArgs),
						...attempt,
					}),
				);
			},
			{
				signal: options?.signal,
				lifecycle: this.lifecycle,
				context: { operation: "accessTokens.issue" },
				safeToRepeat: onlyAfterDefiniteError,
			},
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
		args = snapshot(args);
		await withRetries(
			this.retryConfig,
			async (attempt) => {
				return await deleted("access_token_not_found", () =>
					withS2Data(() =>
						revokeAccessToken({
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
				context: { operation: "accessTokens.revoke" },
			},
		);
	}
}
