import type { RetryConfig } from "../common.js";
import { abortedFromReason } from "../error.js";
import type * as Types from "../types.js";
import {
	type OpenReadAttempt,
	ReadCore,
	type ReadMessage,
	type ReadRetryPolicy,
} from "./read-core.js";
import { attachSession, type SessionOptions } from "./retry.js";
import type {
	ReadArgs,
	ReadRecord,
	ReadSession,
	TransportReadEvent,
	TransportReadSession,
} from "./stream/types.js";

type ReadableStreamWithAsyncIterator<T> = ReadableStream<T> & {
	[Symbol.asyncIterator]?: () => AsyncIterableIterator<T>;
};

function toSDKReadRecord<Format extends "string" | "bytes">(
	record: ReadRecord<Format>,
	format: Format,
): Types.ReadRecord<Format> {
	return {
		seqNum: record.seq_num,
		timestamp: record.timestamp,
		body: (record.body ??
			(format === "string"
				? ""
				: new Uint8Array())) as Types.ReadRecord<Format>["body"],
		headers: (record.headers ?? []) as Types.ReadRecord<Format>["headers"],
	} as Types.ReadRecord<Format>;
}

type WireStreamPosition = { seq_num: number; timestamp: number };

function toSDKStreamPosition(
	position: { seq_num: number; timestamp: number } | undefined,
): Types.StreamPosition | undefined {
	return position
		? { seqNum: position.seq_num, timestamp: position.timestamp }
		: undefined;
}

/**
 * Read attempts over a transport's response stream. `open` starts a request,
 * and its `signal` aborts when the attempt ends.
 */
export function readAttemptsOver<Format extends "string" | "bytes">(
	open: (
		args: ReadArgs<Format>,
		signal: AbortSignal,
		attempt: number,
	) => Promise<TransportReadSession<Format>>,
): OpenReadAttempt<Format> {
	return (args, attempt) => {
		const abort = new AbortController();
		const response = open(args, abort.signal, attempt);
		response.catch(() => {});
		let reader:
			| ReadableStreamDefaultReader<TransportReadEvent<Format>>
			| undefined;
		return {
			async next(): Promise<ReadMessage<Format> | undefined> {
				const stream = await response;
				if (abort.signal.aborted) {
					return undefined;
				}
				reader ??= stream.getReader();
				const result = await reader.read();
				if (result.done) {
					return undefined;
				}
				if (!result.value.ok) {
					throw result.value.error;
				}
				const { tail, ...batch } = result.value.batch;
				return tail ? { ...batch, tail } : batch;
			},
			end() {
				if (abort.signal.aborted) {
					return;
				}
				abort.abort();
				response
					.then((stream) => (reader ? reader.cancel() : stream.cancel()))
					.catch(() => {});
			},
		};
	};
}

export class ReadSessionImpl<Format extends "string" | "bytes" = "string">
	extends ReadableStream<Types.ReadRecord<Format>>
	implements ReadSession<Format>
{
	private readonly core: ReadCore<Format>;
	private readonly format: Format;
	private readonly controller: ReadableStreamDefaultController<
		Types.ReadRecord<Format>
	>;
	/** An `untilCaughtUp()` iterator is in use. */
	private catchingUp = false;
	/** A `nextEvent()` call is in flight. */
	private pullingEvent = false;
	/** The stream's own pull, while one is in flight. */
	private streamPull?: Promise<void>;
	/** Set while `nextEvent()` waits on `streamPull`. */
	private heartbeatWaiter?: (tail: WireStreamPosition) => void;

	constructor(
		openAttempt: OpenReadAttempt<Format>,
		args: ReadArgs<Format>,
		retry?: RetryConfig,
		options?: SessionOptions & { retryPolicy?: ReadRetryPolicy },
	) {
		const format = (args.as ?? "string") as Format;
		let controller!: ReadableStreamDefaultController<Types.ReadRecord<Format>>;
		let release = () => {};
		const core: ReadCore<Format> = new ReadCore(openAttempt, args, {
			retry,
			retryPolicy: options?.retryPolicy,
			context: options?.context,
			onClosed: () => release(),
		});
		super(
			{
				start: (c) => {
					controller = c;
				},
				pull: (c) => {
					const pull = (async () => {
						try {
							while (true) {
								const pulled = await core.pull("events");
								if (pulled.done) {
									c.close();
									return;
								}
								if ("heartbeat" in pulled.value) {
									// A reader that let go of this pull no longer waits on
									// it, so the heartbeat goes to nextEvent() if it waits.
									if (this.heartbeatWaiter) {
										this.heartbeatWaiter(pulled.value.heartbeat);
										return;
									}
									continue;
								}
								c.enqueue(toSDKReadRecord(pulled.value.record, format));
								// The last record of a `count` or `bytes` limit ends the
								// session.
								if (!core.isOpen && !core.error) {
									c.close();
								}
								return;
							}
						} catch (error) {
							// After cancel(), the stream is already closed.
							c.error(error);
						}
					})();
					this.streamPull = pull;
					return pull.finally(() => {
						if (this.streamPull === pull) {
							this.streamPull = undefined;
						}
					});
				},
				cancel: () => {
					core.close();
				},
			},
			{ highWaterMark: 0 },
		);
		this.core = core;
		this.format = format;
		this.controller = controller;
		release = attachSession(options, (reason) => {
			if (!core.isOpen) {
				return;
			}
			const error = abortedFromReason("read session aborted", reason);
			core.abort(error);
			controller.error(error);
		});
	}

	get isOpen(): boolean {
		return this.core.isOpen;
	}

	get nextSeqNum(): number | undefined {
		return this.core.nextSeqNum;
	}

	get lastObservedTail(): Types.StreamPosition | undefined {
		return toSDKStreamPosition(this.core.lastObservedTail);
	}

	get isCaughtUp(): boolean {
		return this.core.isCaughtUp;
	}

	untilCaughtUp(): AsyncIterableIterator<Types.ReadRecord<Format>> {
		let active = false;
		let finished = false;
		// A failed session fails every later pull; ending cleanly would look
		// like catching up.
		let failure: { error: unknown } | undefined;
		const release = () => {
			finished = true;
			if (active) {
				active = false;
				this.catchingUp = false;
			}
		};
		const done = { done: true, value: undefined } as const;
		const iterator: AsyncIterableIterator<Types.ReadRecord<Format>> = {
			next: async () => {
				if (failure) {
					throw failure.error;
				}
				if (finished) {
					return done;
				}
				if (!active) {
					if (this.locked) {
						throw new TypeError(
							"untilCaughtUp() cannot be used while the read session is locked to a reader",
						);
					}
					if (this.catchingUp) {
						throw new TypeError(
							"another untilCaughtUp() iterator is in use on this read session",
						);
					}
					active = true;
					this.catchingUp = true;
				}
				try {
					const pulled = await this.core.pull("untilCaughtUp");
					if (pulled.done || !("record" in pulled.value)) {
						release();
						return done;
					}
					return {
						done: false,
						value: toSDKReadRecord(pulled.value.record, this.format),
					};
				} catch (error) {
					release();
					failure = { error };
					throw error;
				}
			},
			return: async () => {
				release();
				return done;
			},
			throw: async (error) => {
				release();
				throw error;
			},
			[Symbol.asyncIterator]() {
				return iterator;
			},
		};
		return iterator;
	}

	async nextEvent(): Promise<Types.ReadEvent<Format> | null> {
		if (this.locked || this.catchingUp || this.pullingEvent) {
			throw new TypeError(
				"nextEvent() cannot be used while a reader, untilCaughtUp() or another nextEvent() call is reading the session",
			);
		}
		this.pullingEvent = true;
		try {
			// A reader released in the middle of a pull leaves that pull running,
			// and its record lands in the stream's queue. That record comes first.
			if (this.streamPull) {
				const heartbeat = await new Promise<WireStreamPosition | undefined>(
					(resolve) => {
						this.heartbeatWaiter = resolve;
						void this.streamPull?.then(() => resolve(undefined));
					},
				).finally(() => {
					this.heartbeatWaiter = undefined;
				});
				if (heartbeat) {
					return { type: "heartbeat", tail: toSDKStreamPosition(heartbeat)! };
				}
			}
			if ((this.controller.desiredSize ?? 0) < 0) {
				const reader = this.getReader();
				try {
					const queued = await reader.read();
					if (!queued.done) {
						return { type: "record", record: queued.value };
					}
				} finally {
					reader.releaseLock();
				}
			}
			const pulled = await this.core.pull("events");
			if (pulled.done) {
				return null;
			}
			return "heartbeat" in pulled.value
				? {
						type: "heartbeat",
						tail: toSDKStreamPosition(pulled.value.heartbeat)!,
					}
				: {
						type: "record",
						record: toSDKReadRecord(pulled.value.record, this.format),
					};
		} finally {
			this.pullingEvent = false;
		}
	}

	/** Closes the session whether or not a reader holds it. */
	private end(): void {
		if (!this.core.isOpen) {
			return;
		}
		this.core.close();
		try {
			this.controller.close();
		} catch {
			// Already closed or errored.
		}
	}

	async [Symbol.asyncDispose]() {
		this.end();
	}

	// Polyfill for older browsers / Node.js environments
	[Symbol.asyncIterator](): AsyncIterableIterator<Types.ReadRecord<Format>> {
		const proto = ReadableStream.prototype as ReadableStreamWithAsyncIterator<
			Types.ReadRecord<Format>
		>;
		const fn = proto[Symbol.asyncIterator];
		if (typeof fn === "function") {
			try {
				return fn.call(this);
			} catch {
				// Native method may throw "Illegal invocation" when called on subclass
				// Fall through to manual implementation
			}
		}
		const reader = this.getReader();
		const finish = async (reason: unknown) => {
			await reader.cancel(reason).catch(() => {});
			reader.releaseLock();
			return { done: true, value: undefined } as const;
		};
		return {
			next: async () => {
				const r = await reader.read();
				if (r.done) {
					reader.releaseLock();
					return { done: true, value: undefined };
				}
				return { done: false, value: r.value };
			},
			throw: (e) => finish(e),
			return: () => finish("done"),
			[Symbol.asyncIterator]() {
				return this;
			},
		};
	}
}
