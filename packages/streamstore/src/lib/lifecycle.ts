import { ClientClosedError } from "../error.js";
import type { Http2ConnectionPool } from "./stream/transport/s2s/pool.js";

/** Shared by the account client and every handle derived from it. */
export class ClientLifecycle {
	private closed = false;
	private readonly active = new Set<() => void>();
	pool?: Http2ConnectionPool;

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
		const detach = this.register(() => controller.abort());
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
		this.pool?.destroy();
	}
}
