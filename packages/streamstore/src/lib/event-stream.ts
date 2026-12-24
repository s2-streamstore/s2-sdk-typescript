/*
 * Code from Speakeasy (https://speakeasy.com).
 */

import createDebug from "debug";
import { ConnectionLostError, transportError } from "../error.js";
import type { StreamAsyncIterator } from "./stream/types.js";

const debug = createDebug("s2:event-stream");

/** Type for ReadableStream with optional async iterator support. */
type ReadableStreamWithAsyncIterator<T> = ReadableStream<T> & {
	[Symbol.asyncIterator]?: () => AsyncIterableIterator<T>;
};

export type SseMessage<T> = {
	data?: T | undefined;
	event?: string | undefined;
	id?: string | undefined;
	retry?: number | undefined;
};

type ParseResult<T> =
	| {
			done: true;
			value?: undefined;
			batch?: undefined;
	  }
	| {
			done: false;
			batch?: false;
			value?: T;
	  }
	| {
			done: false;
			batch: true;
			value: T[];
	  };

export class EventStream<T>
	extends ReadableStream<T>
	implements AsyncDisposable
{
	constructor(
		responseBody: ReadableStream<Uint8Array>,
		parse: (x: SseMessage<string>) => ParseResult<T>,
	) {
		const upstream = responseBody.getReader();
		let buffer: Uint8Array = new Uint8Array();
		const eventStreamId = Math.random().toString(36).slice(2);
		super(
			{
				async pull(downstream) {
					try {
						while (true) {
							debug("pull loop, eventstream=%s", eventStreamId);
							const match = findBoundary(buffer);
							if (!match) {
								const chunk = await upstream.read().catch((error) => {
									throw transportError(error);
								});
								if (chunk.done) {
									if (buffer.length > 0) {
										throw new ConnectionLostError(
											"SSE stream closed with incomplete data remaining",
										);
									}
									return downstream.close();
								}
								buffer = concatBuffer(buffer, chunk.value);
								continue;
							}
							const message = buffer.slice(0, match.index);
							buffer = buffer.slice(match.index + match.length);
							const item = parseMessage(message, parse);
							if (item) {
								if (item.batch) {
									for (const chunk of item.value) {
										downstream.enqueue(chunk);
									}
									if (item.value.length) return;
								} else if (item.value !== undefined) {
									downstream.enqueue(item.value);
									return;
								} else if (item.done) {
									void upstream.cancel("done").catch(() => {});
									downstream.close();
									return;
								}
							}
						}
					} catch (e) {
						downstream.error(e);
						try {
							await upstream.cancel(e);
						} catch {}
					}
				},
				cancel: (reason) => upstream.cancel(reason),
			},
			{ highWaterMark: 0 },
		);
	}

	async [Symbol.asyncDispose]() {
		await this.cancel("disposed");
	}

	// Polyfill for older browsers
	[Symbol.asyncIterator](): StreamAsyncIterator<T> {
		let iterator:
			| (AsyncIterableIterator<T> & Partial<AsyncDisposable>)
			| undefined;
		const proto =
			ReadableStream.prototype as ReadableStreamWithAsyncIterator<T>;
		const fn = proto[Symbol.asyncIterator];
		if (typeof fn === "function") {
			try {
				iterator = fn.call(this);
			} catch {
				// Native method may throw "Illegal invocation" when called on subclass
				// Fall through to manual implementation
			}
		}
		if (!iterator) {
			const reader = this.getReader();
			iterator = {
				next: async () => {
					const r = await reader.read();
					if (r.done) {
						reader.releaseLock();
						return { done: true, value: undefined };
					}
					return { done: false, value: r.value };
				},
				throw: async (e) => {
					try {
						await reader.cancel(e);
					} catch (err: any) {
						if (err?.code !== "ERR_INVALID_STATE") throw err;
					}
					reader.releaseLock();
					return { done: true, value: undefined };
				},
				return: async () => {
					try {
						await reader.cancel("done");
					} catch (err: any) {
						if (err?.code !== "ERR_INVALID_STATE") throw err;
					}
					reader.releaseLock();
					return { done: true, value: undefined };
				},
				[Symbol.asyncIterator]() {
					return this;
				},
			};
		}
		if (
			typeof Symbol.asyncDispose === "symbol" &&
			typeof iterator[Symbol.asyncDispose] !== "function"
		) {
			const target = iterator;
			target[Symbol.asyncDispose] = async () => {
				await target.return?.();
			};
		}
		return iterator as unknown as StreamAsyncIterator<T>;
	}
}

function concatBuffer(a: Uint8Array, b: Uint8Array): Uint8Array {
	const c = new Uint8Array(a.length + b.length);
	c.set(a, 0);
	c.set(b, a.length);
	return c;
}

/**
 * Finds the first pair of consecutive newline tokens in the buffer.
 * A newline token is CRLF (\r\n), LF (\n), or CR (\r).
 * A boundary is any two consecutive newline tokens, covering all
 * combinations: \r\n\r\n, \r\n\r, \r\n\n, \r\r\n, \r\r, \n\r\n, \n\r, \n\n.
 */
function findBoundary(
	buf: Uint8Array,
): { index: number; length: number } | null {
	const len = buf.length;
	const CR = 13;
	const LF = 10;
	for (let i = 0; i < len; i++) {
		// Detect the first newline token and its length.
		let firstLen: number;
		if (buf[i] === CR && i + 1 < len && buf[i + 1] === LF) {
			firstLen = 2; // CRLF
		} else if (buf[i] === CR) {
			firstLen = 1; // CR
		} else if (buf[i] === LF) {
			firstLen = 1; // LF
		} else {
			continue;
		}
		// Check for a second newline token immediately after the first.
		const j = i + firstLen;
		if (j >= len) return null;
		let secondLen: number;
		if (buf[j] === CR && j + 1 < len && buf[j + 1] === LF) {
			secondLen = 2; // CRLF
		} else if (buf[j] === CR) {
			secondLen = 1; // CR
		} else if (buf[j] === LF) {
			secondLen = 1; // LF
		} else {
			continue;
		}
		return { index: i, length: firstLen + secondLen };
	}
	return null;
}

function parseMessage<T>(
	chunk: Uint8Array,
	parse: (x: SseMessage<string>) => ParseResult<T>,
) {
	const text = new TextDecoder().decode(chunk);
	const lines = text.split(/\r\n|\r|\n/);
	const dataLines: string[] = [];
	const ret: SseMessage<string> = {};
	let ignore = true;
	for (const line of lines) {
		if (!line || line.startsWith(":")) continue;
		ignore = false;
		const i = line.indexOf(":");
		let field: string;
		let value: string;
		if (i === -1) {
			field = line;
			value = "";
		} else {
			field = line.slice(0, i);
			value = line[i + 1] === " " ? line.slice(i + 2) : line.slice(i + 1);
		}
		if (field === "data") dataLines.push(value);
		else if (field === "event") ret.event = value;
		else if (field === "id") ret.id = value;
		else if (field === "retry") {
			const n = Number(value);
			if (!isNaN(n)) ret.retry = n;
		}
	}
	if (ignore) return;
	if (dataLines.length) ret.data = dataLines.join("\n");
	return parse(ret);
}
