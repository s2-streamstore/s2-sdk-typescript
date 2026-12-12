import type { RetryConfig, S2RequestOptions } from "./common.js";
import { deleted, ValidationError, withS2Data } from "./error.js";
import type { Client } from "./generated/client/types.gen.js";
import {
	createStream,
	deleteStream,
	ensureStream,
	getStreamConfig,
	listStreams,
	reconfigureStream,
} from "./generated/index.js";
import type * as API from "./generated/types.gen.js";
import { toCamelCase, toSnakeCase } from "./internal/case-transform.js";
import {
	toAPIDeleteOnEmpty,
	toAPIRetentionPolicy,
	toAPIStreamConfig,
	toSDKStreamConfig,
} from "./internal/mappers.js";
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
import { utf8ByteLength } from "./utils.js";

function toDate(value: string | null | undefined): Date | null | undefined {
	if (value === null) return null;
	if (value === undefined) return undefined;
	return new Date(value);
}

function transformStreamInfo(stream: any): Types.StreamInfo {
	return {
		...stream,
		createdAt: toDate(stream.createdAt) as Date,
		deletedAt: toDate(stream.deletedAt),
	};
}

/**
 * Validate a stream name (1-512 bytes, no NUL bytes).
 *
 * @throws {ValidationError} If the stream name is invalid.
 */
export function validateStreamName(name: string): void {
	const bytes = utf8ByteLength(name);
	if (bytes < 1 || bytes > 512 || name.includes("\0")) {
		throw new ValidationError(
			`Invalid stream name: ${JSON.stringify(name)}. Stream names must be 1-512 bytes and must not contain NUL bytes.`,
		);
	}
}

/**
 * Basin-scoped helper for listing and configuring streams.
 *
 * Access via {@link S2Basin.streams}. Methods inherit the basin's retry configuration.
 */
export class S2Streams {
	private readonly client: Client;
	private readonly retryConfig?: RetryConfig;

	constructor(
		client: Client,
		retryConfig?: RetryConfig,
		private readonly lifecycle?: ClientLifecycle,
		private readonly basin?: string,
	) {
		this.client = client;
		this.retryConfig = retryConfig;
	}

	/**
	 * List streams in the basin.
	 *
	 * @param args.prefix Return streams whose names start with the given prefix
	 * @param args.startAfter Name to start after (for pagination)
	 * @param args.limit Max results (up to 1000)
	 */
	public async list(
		args?: Types.ListStreamsInput,
		options?: S2RequestOptions,
	): Promise<Types.ListStreamsResponse> {
		args = snapshot(args);
		const response = await withRetries(
			this.retryConfig,
			async (attempt) => {
				return await withS2Data(() =>
					listStreams({
						client: this.client,
						query: toSnakeCase(args),
						...attempt,
					}),
				);
			},
			{
				signal: options?.signal,
				lifecycle: this.lifecycle,
				context: { operation: "streams.list", basin: this.basin },
			},
		);
		const camelCased = toCamelCase<any>(response);
		checkPage(camelCased.streams, camelCased.hasMore);
		return {
			...camelCased,
			streams: camelCased.streams.map(transformStreamInfo),
		};
	}

	/**
	 * List all streams in the basin with automatic pagination.
	 * Returns a lazy async iterable that fetches pages as needed.
	 *
	 * @param args - Optional options: `prefix` to filter by name prefix, `startAfter` to start after a key, `limit` for max results per page, `includeDeleted` to include streams pending deletion
	 *
	 * @example
	 * ```ts
	 * for await (const stream of basin.streams.listAll({ prefix: "events-" })) {
	 *   console.log(stream.name);
	 * }
	 * ```
	 */
	public listAll(
		args?: Types.ListAllStreamsInput,
		options?: S2RequestOptions,
	): AsyncIterable<Types.StreamInfo> {
		args = snapshot(args);
		const { includeDeleted, ...listArgs } = args ?? {};
		const allItems = paginate(
			(a) =>
				this.list(a, options).then((r) => ({
					items: r.streams,
					hasMore: r.hasMore,
				})),
			listArgs,
			(stream) => stream.name,
		);
		if (includeDeleted) {
			return allItems;
		}
		return filterAsync(allItems, (s) => !s.deletedAt);
	}

	/**
	 * Create a stream.
	 *
	 * @param args.stream Stream name (1-512 bytes, no NUL bytes, unique within the basin)
	 * @param args.config Stream configuration (retentionPolicy, storageClass, timestamping, deleteOnEmpty)
	 */
	public async create(
		args: Types.CreateStreamInput,
		options?: S2RequestOptions,
	): Promise<Types.CreateStreamResponse> {
		args = snapshot(args);
		validateStreamName(args.stream);
		const requestToken = randomToken();
		// Convert SDK config to API format (ageSecs → age)
		const apiArgs = {
			...args,
			config: toAPIStreamConfig(args.config),
		};
		const response = await withRetries(
			this.retryConfig,
			async (attempt) => {
				return await withS2Data(() =>
					createStream({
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
				context: {
					operation: "streams.create",
					basin: this.basin,
					stream: args.stream,
				},
			},
		);
		return transformStreamInfo(toCamelCase<any>(response));
	}

	/**
	 * Get stream configuration.
	 *
	 * @param args.stream Stream name
	 */
	public async getConfig(
		args: Types.GetStreamConfigInput,
		options?: S2RequestOptions,
	): Promise<Types.StreamConfig> {
		args = snapshot(args);
		const response = await withRetries(
			this.retryConfig,
			async (attempt) => {
				return await withS2Data(() =>
					getStreamConfig({
						client: this.client,
						path: args,
						...attempt,
					}),
				);
			},
			{
				signal: options?.signal,
				lifecycle: this.lifecycle,
				context: {
					operation: "streams.getConfig",
					basin: this.basin,
					stream: args.stream,
				},
			},
		);
		// Convert API format to SDK (age → ageSecs)
		return toSDKStreamConfig(toCamelCase(response));
	}

	/**
	 * Delete a stream.
	 *
	 * @param args.stream Stream name
	 */
	public async delete(
		args: Types.DeleteStreamInput,
		options?: S2RequestOptions,
	): Promise<void> {
		args = snapshot(args);
		await withRetries(
			this.retryConfig,
			async (attempt) => {
				return await deleted("stream_not_found", () =>
					withS2Data(() =>
						deleteStream({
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
				context: {
					operation: "streams.delete",
					basin: this.basin,
					stream: args.stream,
				},
			},
		);
	}

	/**
	 * Ensure a stream.
	 *
	 * Creates the stream if it doesn't exist, or ensures its config exactly matches the provided
	 * configuration after basin defaults and global defaults are applied. Uses HTTP PUT semantics
	 * and is always idempotent.
	 *
	 * Returns `result: "created"` with the stream info if the stream was newly created,
	 * `result: "updated"` if its config changed, or `result: "noop"` if no write was needed.
	 */
	public async ensure(
		args: Types.EnsureStreamInput,
		options?: S2RequestOptions,
	): Promise<Types.EnsureStreamResponse> {
		args = snapshot(args);
		validateStreamName(args.stream);
		const body =
			args.config === undefined
				? undefined
				: (toSnakeCase(
						toAPIStreamConfig(args.config),
					) as API.StreamConfig | null);
		const response = await withRetries(
			this.retryConfig,
			async (attempt) => {
				return await withS2DataAndResponse<API.StreamInfo>(() =>
					ensureStream({
						client: this.client,
						path: { stream: args.stream },
						body,
						...attempt,
					}),
				);
			},
			{
				signal: options?.signal,
				lifecycle: this.lifecycle,
				context: {
					operation: "streams.ensure",
					basin: this.basin,
					stream: args.stream,
				},
			},
		);
		const stream = toCamelCase<any>(response.data);
		return {
			result: provisionResultFromResponse(response.response),
			stream: transformStreamInfo(stream),
		};
	}

	/**
	 * Reconfigure a stream.
	 *
	 * @param args Configuration for the stream to reconfigure (including stream name and fields to change)
	 */
	public async reconfigure(
		args: Types.ReconfigureStreamInput,
		options?: S2RequestOptions,
	): Promise<Types.ReconfigureStreamResponse> {
		args = snapshot(args);
		// Convert SDK config to API format (ageSecs → age)
		const { stream, ...reconfigArgs } = args;
		const apiArgs = {
			...reconfigArgs,
			deleteOnEmpty: toAPIDeleteOnEmpty(reconfigArgs.deleteOnEmpty),
			retentionPolicy: toAPIRetentionPolicy(args.retentionPolicy),
		};
		const response = await withRetries(
			this.retryConfig,
			async (attempt) => {
				return await withS2Data(() =>
					reconfigureStream({
						client: this.client,
						path: { stream },
						body: toSnakeCase(apiArgs),
						...attempt,
					}),
				);
			},
			{
				signal: options?.signal,
				lifecycle: this.lifecycle,
				context: {
					operation: "streams.reconfigure",
					basin: this.basin,
					stream: args.stream,
				},
			},
		);
		// Convert API format to SDK (age → ageSecs)
		const camelCased = toCamelCase<any>(response);
		return toSDKStreamConfig(camelCased);
	}
}
