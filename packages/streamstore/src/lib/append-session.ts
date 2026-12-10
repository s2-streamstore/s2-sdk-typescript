import type { RetryConfig } from "../common.js";
import { abortedFromReason, ValidationError } from "../error.js";
import { toAPIStreamConfig } from "../internal/mappers.js";
import { snapshot } from "../internal/snapshot.js";
import * as Types from "../types.js";
import {
	AppendCore,
	type AppendCoreConfig,
	type OpenAppendAttempt,
} from "./append-core.js";
import { attachSession, type SessionOptions } from "./retry.js";
import type {
	AcksStream,
	AppendSessionOptions,
	AppendSession as AppendSessionType,
} from "./stream/types.js";
import { BatchSubmitTicket } from "./stream/types.js";
import { checkInteger } from "./validate.js";

export const DEFAULT_MAX_UNACKED_BYTES = 5 * 1024 * 1024;
export const MIN_MAX_UNACKED_BYTES = 1024 * 1024;

/** Checks append session options, so opening a session fails before any I/O. */
export function validateAppendSessionOptions(
	options: AppendSessionOptions | undefined,
): void {
	if (options?.maxUnackedBytes !== undefined) {
		checkInteger("maxUnackedBytes", options.maxUnackedBytes, {
			min: MIN_MAX_UNACKED_BYTES,
		});
	}
	if (options?.streamConfig != null) {
		toAPIStreamConfig(options.streamConfig);
	}
}

/**
 * The `readable` and `writable` of an append session or producer, and the
 * triggers that close or abort it.
 */
export class SessionStreams<In, Out> {
	private controller?: ReadableStreamDefaultController<Out>;
	private _readable?: ReadableStream<Out>;
	private ended?: { failure: unknown } | "clean";
	readonly writable: WritableStream<In>;

	constructor(
		private readonly hooks: {
			submit: (input: In) => Promise<unknown>;
			close: () => Promise<void>;
			abort: (reason: unknown) => void;
		},
	) {
		this.writable = new WritableStream<In>({
			start: (controller) => {
				// The signal aborts at once, even while write() waits for capacity;
				// the sink's abort() would wait for that write.
				controller.signal?.addEventListener(
					"abort",
					() => hooks.abort(controller.signal.reason),
					{ once: true },
				);
			},
			write: async (input) => {
				await hooks.submit(input);
			},
			close: () => hooks.close(),
			abort: async (reason) => {
				hooks.abort(reason);
				await hooks.close().catch(() => {});
			},
		});
	}

	/** Created on first use, so acks are not buffered for a caller who never reads them. */
	get readable(): ReadableStream<Out> {
		this._readable ??= new ReadableStream<Out>(
			{
				start: (controller) => {
					if (this.ended === "clean") {
						controller.close();
					} else if (this.ended) {
						controller.error(this.ended.failure);
					} else {
						this.controller = controller;
					}
				},
				cancel: () => {
					this.controller = undefined;
					this.hooks.close().catch(() => {});
				},
			},
			// Acks are never held back: a slow reader must not delay the session.
			{ highWaterMark: Number.POSITIVE_INFINITY },
		);
		return this._readable;
	}

	push(value: Out): void {
		this.controller?.enqueue(value);
	}

	end(failure: unknown | undefined): void {
		this.ended = failure === undefined ? "clean" : { failure };
		const controller = this.controller;
		this.controller = undefined;
		if (failure === undefined) {
			controller?.close();
		} else {
			controller?.error(failure);
		}
	}
}

export class AppendSessionImpl implements AppendSessionType {
	private readonly core: AppendCore;
	private readonly streams: SessionStreams<Types.AppendInput, Types.AppendAck>;
	private readonly release: () => void;

	constructor(
		openAttempt: OpenAppendAttempt,
		sessionOptions?: AppendSessionOptions,
		retry?: RetryConfig,
		options?: SessionOptions,
	) {
		validateAppendSessionOptions(sessionOptions);
		const config: AppendCoreConfig = {
			maxUnackedBytes:
				sessionOptions?.maxUnackedBytes ?? DEFAULT_MAX_UNACKED_BYTES,
			retry,
			context: options?.context,
			onAck: (ack) => this.streams.push(ack),
			onClosed: (failure) => {
				this.release();
				this.streams.end(failure);
			},
		};
		this.core = new AppendCore(openAttempt, config);
		this.streams = new SessionStreams({
			submit: (input) => this.submit(input),
			close: () => this.close(),
			abort: (reason) => this.abort(reason),
		});
		this.release = attachSession(
			options,
			(reason) => this.abort(reason),
			() => this.close(),
		);
	}

	get readable(): ReadableStream<Types.AppendAck> {
		return this.streams.readable;
	}

	get writable(): WritableStream<Types.AppendInput> {
		return this.streams.writable;
	}

	get isOpen(): boolean {
		return this.core.isOpen;
	}

	get unackedBytes(): number {
		return this.core.unackedBytes;
	}

	get unackedBatches(): number {
		return this.core.unackedBatches;
	}

	get ackedBatches(): number {
		return this.core.ackedBatches;
	}

	get lastAck(): Types.AppendAck | undefined {
		return this.core.lastAck;
	}

	submit(
		input: Types.AppendInput,
		options?: { signal?: AbortSignal },
	): Promise<BatchSubmitTicket> {
		input = snapshot(input);
		try {
			// A NaN here would stick in unackedBytes and stall capacity for good.
			if (!Number.isSafeInteger(input.meteredBytes) || input.meteredBytes < 0) {
				throw new ValidationError(
					"AppendInput meteredBytes must be a non-negative safe integer; create inputs with AppendInput.create()",
				);
			}
			if (input.meteredBytes > Types.MAX_APPEND_BYTES) {
				throw new ValidationError(
					`AppendInput exceeds maximum of ${Types.MAX_APPEND_BYTES} bytes (got ${input.meteredBytes} bytes)`,
				);
			}
			Types.validateAppendInput(input);
		} catch (error) {
			return Promise.reject(error);
		}
		const bytes = input.meteredBytes;
		return this.core.acquire(
			bytes,
			options?.signal,
			() =>
				new BatchSubmitTicket(
					this.core.enqueue(input),
					bytes,
					input.records.length,
				),
		);
	}

	flush(): Promise<void> {
		return this.core.flush();
	}

	close(): Promise<void> {
		return this.core.close();
	}

	private abort(reason: unknown): void {
		this.core.abort(abortedFromReason("append session aborted", reason));
	}

	acks(): AcksStream {
		return this.readable as AcksStream;
	}

	async [Symbol.asyncDispose](): Promise<void> {
		await this.close();
	}
}
