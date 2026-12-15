import { ClientClosedError } from "../error.js";

/**
 * Sentinel reason passed to `AbortController.abort()` when `S2.close()` aborts
 * in-flight calls and sessions, so `AbortedError` distinguishes client close
 * (no `cause`) from caller `AbortSignal` aborts (`cause = signal.reason`).
 *
 * @internal
 */
export const CLIENT_CLOSE_ABORT = Symbol("s2.clientCloseAbort");

/** Shared by the account client and every handle derived from it. */
export class ClientLifecycle {
	private closed = false;
	private readonly active = new Set<() => void>();

	ensureOpen(): void {
		if (this.closed) throw new ClientClosedError();
	}

	register(abort: () => void): () => void {
		this.ensureOpen();
		this.active.add(abort);
		return () => this.active.delete(abort);
	}

	async run<T>(
		operation: (signal: AbortSignal) => Promise<T>,
		signal?: AbortSignal,
	): Promise<T> {
		const controller = new AbortController();
		const abort = () => controller.abort(signal?.reason);
		const detach = this.register(() => controller.abort(CLIENT_CLOSE_ABORT));
		if (signal?.aborted) abort();
		else signal?.addEventListener("abort", abort, { once: true });
		try {
			return await operation(controller.signal);
		} finally {
			detach();
			signal?.removeEventListener("abort", abort);
		}
	}

	close(): void {
		if (this.closed) return;
		this.closed = true;
		for (const abort of this.active) abort();
		this.active.clear();
	}
}
