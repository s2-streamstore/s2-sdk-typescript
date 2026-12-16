import { abortedError, attachErrorContext, type OpScope } from "../../error.js";

// Many submissions and ticket waits can share a single caller signal.
const listeners = new WeakMap<AbortSignal, Set<() => void>>();

function notifyAbort(this: AbortSignal) {
	const callbacks = listeners.get(this);
	if (!callbacks) return;
	listeners.delete(this);
	for (const callback of callbacks) callback();
}

export function onAbort(signal: AbortSignal, callback: () => void): () => void {
	let callbacks = listeners.get(signal);
	if (!callbacks) {
		callbacks = new Set();
		listeners.set(signal, callbacks);
		signal.addEventListener("abort", notifyAbort, { once: true });
	}
	callbacks.add(callback);
	return () => {
		callbacks.delete(callback);
		if (!callbacks.size) {
			listeners.delete(signal);
			signal.removeEventListener("abort", notifyAbort);
		}
	};
}

// Keep the session's error context out of the public ticket constructors.
const ticketScopes = new WeakMap<object, OpScope>();

export function scopeTicket<T extends object>(ticket: T, op?: OpScope): T {
	if (op) ticketScopes.set(ticket, op);
	return ticket;
}

export function waitForAck<T>(
	ticket: object,
	work: Promise<T>,
	signal?: AbortSignal,
): Promise<T> {
	return signal
		? waitForAppend(work, signal, "Ack", ticketScopes.get(ticket))
		: work;
}

/** Cancel this wait only. A settled outcome wins over an aborted signal. */
export async function waitForAppend<T>(
	work: Promise<T>,
	signal: AbortSignal | undefined,
	operation: "Ack" | "Flush",
	op?: OpScope,
): Promise<T> {
	if (!signal) return work;

	let cancel!: (error: Error) => void;
	const canceled = new Promise<never>((_, reject) => {
		cancel = reject;
	});
	const abort = () =>
		cancel(
			attachErrorContext(
				abortedError(`${operation} canceled`, signal.reason),
				op,
			),
		);
	let detach: (() => void) | undefined;
	if (signal.aborted) abort();
	else detach = onAbort(signal, abort);
	try {
		return await Promise.race([work, canceled]);
	} finally {
		detach?.();
	}
}

export function submitAborted(signal: AbortSignal, op?: OpScope) {
	return attachErrorContext(
		abortedError("Submit canceled", signal.reason, { noSideEffects: true }),
		op,
	);
}
