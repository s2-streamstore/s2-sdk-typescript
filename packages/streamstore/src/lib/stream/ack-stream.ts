import type { S2Error } from "../../error.js";

/** Ticket-only writers never allocate a stream or buffer acknowledgments. */
export class AckStream<T> {
	private stream?: ReadableStream<T>;
	private controller?: ReadableStreamDefaultController<T>;
	private ended = false;
	private failure?: S2Error;

	constructor(private readonly close: () => Promise<void>) {}

	get readable(): ReadableStream<T> {
		return (this.stream ??= new ReadableStream<T>({
			start: (controller) => {
				if (this.failure) controller.error(this.failure);
				else if (this.ended) controller.close();
				else this.controller = controller;
			},
			cancel: () => {
				this.controller = undefined;
				return this.close();
			},
		}));
	}

	enqueue(ack: T): void {
		this.controller?.enqueue(ack);
	}

	finish(error?: S2Error): void {
		if (this.ended) return;
		this.ended = true;
		this.failure = error;
		if (error) this.controller?.error(error);
		else this.controller?.close();
		this.controller = undefined;
	}
}
