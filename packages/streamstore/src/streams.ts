import type { RetryConfig, S2RequestOptions } from "./common.js";
import { ValidationError, withOpScope, withS2Data } from "./error.js";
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
import { optionalDate, responseDate } from "./internal/dates.js";
import { toAPIStreamConfig, toSDKStreamConfig } from "./internal/mappers.js";
import { integer } from "./internal/numbers.js";
import {
	provisionResultFromResponse,
	withS2DataAndResponse,
} from "./internal/provisioning.js";
import { randomToken } from "./lib/base64.js";
import { filterAsync, paginate } from "./lib/paginate.js";
import { withRetries } from "./lib/retry.js";
import type * as Types from "./types.js";
import { utf8ByteLength } from "./utils.js";

function transformStreamInfo(stream: any): Types.StreamInfo {
	return {
		...stream,
		createdAt: responseDate(stream.createdAt),
		deletedAt: optionalDate(stream.deletedAt),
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
	private readonly basin?: string;

	constructor(client: Client, retryConfig?: RetryConfig, basin?: string) {
		this.client = client;
		this.retryConfig = retryConfig;
		this.basin = basin;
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
		const op = { operation: "listStreams", basin: this.basin, readOnly: true };
		const query = toSnakeCase<typeof args>(args);
		const limit = query?.limit;
		if (limit !== undefined)
			withOpScope(op, () => integer("limit", limit, 0, 1000));
		return await withRetries(
			this.retryConfig,
			async (signal) => {
				const response = await withS2Data(() =>
					listStreams({
						client: this.client,
						query,
						signal,
					}),
				);
				const camelCased = toCamelCase<any>(response);
				return {
					...camelCased,
					streams: camelCased.streams.map(transformStreamInfo),
				};
			},
			{ client: this.client, signal: options?.signal, op },
		);
	}

	/**
	 * List all streams in the basin with automatic pagination.
	 * Returns a lazy async iterable that fetches pages as needed.
	 *
	 * @param args - Optional options: `prefix` to filter by name prefix, `limit` for max results per page, `includeDeleted` to include streams pending deletion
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
		const signal = options?.signal;
		const { includeDeleted, ...listArgs } = args ?? {};
		const allItems = paginate(
			(a) =>
				this.list(a, { signal }).then((r) => ({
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
		const { stream, config } = args;
		const op = {
			operation: "createStream",
			basin: this.basin,
			stream,
			readOnly: false,
		};
		withOpScope(op, () => validateStreamName(stream));
		const requestToken = randomToken();
		const apiArgs = {
			stream,
			config: withOpScope(op, () => toAPIStreamConfig(config)),
		};
		const body = toSnakeCase<typeof apiArgs>(apiArgs);
		return await withRetries(
			this.retryConfig,
			async (signal) => {
				const response = await withS2Data(() =>
					createStream({
						client: this.client,
						body,
						headers: { "s2-request-token": requestToken },
						signal,
					}),
				);
				return transformStreamInfo(toCamelCase<any>(response));
			},
			{ client: this.client, signal: options?.signal, op },
		);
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
		const path = { stream: args.stream };
		return await withRetries(
			this.retryConfig,
			async (signal) => {
				const response = await withS2Data(() =>
					getStreamConfig({
						client: this.client,
						path,
						signal,
					}),
				);
				// Convert API format to SDK (age → ageSecs)
				return toSDKStreamConfig(toCamelCase(response));
			},
			{
				client: this.client,
				signal: options?.signal,
				op: {
					operation: "getStreamConfig",
					basin: this.basin,
					stream: args.stream,
					readOnly: true,
				},
			},
		);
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
		const path = { stream: args.stream };
		await withRetries(
			this.retryConfig,
			async (signal) => {
				return await withS2Data(() =>
					deleteStream({
						client: this.client,
						path,
						signal,
					}),
				);
			},
			{
				client: this.client,
				signal: options?.signal,
				op: {
					operation: "deleteStream",
					basin: this.basin,
					stream: args.stream,
					readOnly: false,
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
		const { stream: name, config } = args;
		const op = {
			operation: "ensureStream",
			basin: this.basin,
			stream: name,
			readOnly: false,
		};
		withOpScope(op, () => validateStreamName(name));
		const body = toSnakeCase<API.StreamConfig | null | undefined>(
			withOpScope(op, () => toAPIStreamConfig(config)),
		);
		const path = { stream: name };
		return await withRetries(
			this.retryConfig,
			async (signal) => {
				const response = await withS2DataAndResponse<API.StreamInfo>(() =>
					ensureStream({
						client: this.client,
						path,
						body,
						signal,
					}),
				);
				const stream = toCamelCase<any>(response.data);
				return {
					result: provisionResultFromResponse(response.response),
					stream: transformStreamInfo(stream),
				};
			},
			{ client: this.client, signal: options?.signal, op },
		);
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
		const stream = args.stream;
		const op = {
			operation: "reconfigureStream",
			basin: this.basin,
			stream,
			readOnly: false,
		};
		const apiArgs = withOpScope(op, () => toAPIStreamConfig(args));
		const body = toSnakeCase<typeof apiArgs>(apiArgs);
		return await withRetries(
			this.retryConfig,
			async (signal) => {
				const response = await withS2Data(() =>
					reconfigureStream({
						client: this.client,
						path: { stream },
						body,
						signal,
					}),
				);
				// Convert API format to SDK (age → ageSecs)
				const camelCased = toCamelCase<any>(response);
				return toSDKStreamConfig(camelCased);
			},
			{ client: this.client, signal: options?.signal, op },
		);
	}
}
