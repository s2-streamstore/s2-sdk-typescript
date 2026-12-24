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
import {
	deleteResource,
	provisionResultFromResponse,
	withS2DataAndResponse,
} from "./internal/provisioning.js";
import { randomToken } from "./lib/base64.js";
import { filterAsync, listing } from "./lib/paginate.js";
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
 * Validate a stream name (1-253 bytes, no NUL bytes).
 *
 * @throws {ValidationError} If the stream name is invalid.
 */
export function validateStreamName(name: string): void {
	if (name === "." || name === "..")
		throw new ValidationError("Stream name cannot be '.' or '..'");
	const bytes = utf8ByteLength(name);
	if (bytes < 1 || bytes > 253 || name.includes("\0")) {
		throw new ValidationError(
			`Invalid stream name: ${JSON.stringify(name)}. Stream names must be 1-253 bytes and must not contain NUL bytes.`,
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

	private constructor(
		client: Client,
		retryConfig?: RetryConfig,
		basin?: string,
	) {
		this.client = client;
		this.retryConfig = retryConfig;
		this.basin = basin;
	}

	/** @internal */
	static _create(
		client: Client,
		retryConfig?: RetryConfig,
		basin?: string,
	): S2Streams {
		return new S2Streams(client, retryConfig, basin);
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
		const { items, hasMore } = await this.#listing(options?.signal).list(args);
		return { streams: items, hasMore };
	}

	#listing(signal?: AbortSignal) {
		return listing({
			resource: "Streams",
			basin: this.basin,
			client: this.client,
			retryConfig: this.retryConfig,
			signal,
			fetchPage: async (request) => {
				const response = await withS2Data(() => listStreams(request));
				return { items: response?.streams, hasMore: response?.has_more };
			},
			key: (item) => item?.name,
			transform: (item) => transformStreamInfo(toCamelCase(item)),
		});
	}

	/**
	 * List all streams in the basin with automatic pagination.
	 * Returns a lazy async iterable that fetches pages as needed.
	 *
	 * @param args.startAfter Resume after this name
	 * @param args.prefix Filter by name prefix
	 * @param args.limit Maximum items per page
	 * @param args.includeDeleted Include resources pending deletion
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
		const { includeDeleted, ...filters } = args ?? {};
		const allItems = this.#listing(options?.signal).listAll(filters);
		return includeDeleted
			? allItems
			: filterAsync(allItems, (item) => !item.deletedAt);
	}

	/**
	 * Create a stream.
	 *
	 * @param args.stream Stream name (1-253 bytes, no NUL bytes, unique within the basin)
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
			async (signal, headers) => {
				const response = await withS2Data(() =>
					createStream({
						client: this.client,
						body,
						headers: {
							"s2-request-token": requestToken,
							...headers,
						},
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
		const stream = args.stream;
		const op = {
			operation: "getStreamConfig",
			basin: this.basin,
			stream,
			readOnly: true,
		};
		withOpScope(op, () => validateStreamName(stream));
		const path = { stream };
		return await withRetries(
			this.retryConfig,
			async (signal, headers) => {
				const response = await withS2Data(() =>
					getStreamConfig({
						client: this.client,
						path,
						headers,
						signal,
					}),
				);
				return toSDKStreamConfig(response);
			},
			{
				client: this.client,
				signal: options?.signal,
				op,
			},
		);
	}

	/**
	 * Delete a stream. Succeeds if it is already gone.
	 *
	 * @param args.stream Stream name
	 */
	public async delete(
		args: Types.DeleteStreamInput,
		options?: S2RequestOptions,
	): Promise<void> {
		const stream = args.stream;
		const op = {
			operation: "deleteStream",
			basin: this.basin,
			stream,
			readOnly: false,
		};
		withOpScope(op, () => validateStreamName(stream));
		const path = { stream };
		await withRetries(
			this.retryConfig,
			(signal, headers) =>
				deleteResource("stream_not_found", () =>
					deleteStream({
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
			async (signal, headers) => {
				const response = await withS2DataAndResponse<API.StreamInfo>(() =>
					ensureStream({
						client: this.client,
						path,
						body,
						headers,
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
		const apiArgs = withOpScope(op, () => {
			validateStreamName(stream);
			return toAPIStreamConfig(args, true);
		});
		const body = toSnakeCase<typeof apiArgs>(apiArgs);
		return await withRetries(
			this.retryConfig,
			async (signal, headers) => {
				const response = await withS2Data(() =>
					reconfigureStream({
						client: this.client,
						path: { stream },
						body,
						headers,
						signal,
					}),
				);
				return toSDKStreamConfig(response);
			},
			{ client: this.client, signal: options?.signal, op },
		);
	}
}
