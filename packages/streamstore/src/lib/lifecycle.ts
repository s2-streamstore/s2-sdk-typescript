import { AbortedError, ClientClosedError } from "../error.js";

/** Whether a client is closed, shared by the client and its handles. */
export class ClientLifecycle {
	private readonly aborts = new Set<(error: AbortedError) => void>();
	private _closed = false;

	get closed(): boolean {
		return this._closed;
	}

	/** @throws {ClientClosedError} If the client is closed */
	ensureOpen(): void {
		if (this._closed) {
			throw new ClientClosedError("client is closed");
		}
	}

	/**
	 * Calls `abort` when the client closes. Returns a function that undoes
	 * the registration.
	 */
	register(abort: (error: AbortedError) => void): () => void {
		this.ensureOpen();
		this.aborts.add(abort);
		return () => {
			this.aborts.delete(abort);
		};
	}

	close(): void {
		if (this._closed) {
			return;
		}
		this._closed = true;
		const aborts = [...this.aborts];
		this.aborts.clear();
		const error = new AbortedError("client closed");
		for (const abort of aborts) {
			abort(error);
		}
	}
}
