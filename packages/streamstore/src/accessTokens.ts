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
import { deleteResource } from "./internal/provisioning.js";
import { listing } from "./lib/paginate.js";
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
		const { items, hasMore } = await this.listing(options?.signal).list(args);
		return { accessTokens: items, hasMore };
	}

	private listing(signal?: AbortSignal) {
		return listing({
			resource: "AccessTokens",
			client: this.client,
			retryConfig: this.retryConfig,
			signal,
			fetchPage: async (request) => {
				const response = await withS2Data(() => listAccessTokens(request));
				return { items: response?.access_tokens, hasMore: response?.has_more };
			},
			key: (item) => item?.id,
			transform: (item) => transformTokenInfo(toCamelCase(item)),
		});
	}

	/**
	 * List all access tokens with automatic pagination.
	 * Returns a lazy async iterable that fetches pages as needed.
	 *
	 * @param args.startAfter Resume after this ID
	 * @param args.prefix Filter by ID prefix
	 * @param args.limit Maximum items per page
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
		return this.listing(options?.signal).listAll(args);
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
			async (signal, headers) => {
				return await withS2Data(() =>
					issueAccessToken({
						client: this.client,
						body,
						headers,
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
	 * Revoke an access token by ID. Succeeds if it is already gone.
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
			(signal, headers) =>
				deleteResource("access_token_not_found", () =>
					revokeAccessToken({
						client: this.client,
						path,
						headers,
						signal,
					}),
				),
			{
				client: this.client,
				signal: options?.signal,
				op: { operation: "revokeAccessToken", readOnly: false },
			},
		);
	}
}
