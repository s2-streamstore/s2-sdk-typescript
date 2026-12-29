import type { S2Error } from "../../error.js";
import { FifoQueue } from "../queue.js";

/** Ticket-only writers never allocate a stream or buffer acknowledgments. */
export class AckStream<T> {
	private stream?: ReadableStream<T>;
	private controller?: ReadableStreamDefaultController<T>;
	private readonly queue = new FifoQueue<T>();
	private waiting = false;
	private ended = false;
	private failure?: S2Error;

	constructor(private readonly close: () => Promise<void>) {}

	get readable(): ReadableStream<T> {
		return (this.stream ??= new ReadableStream<T>(
			{
				start: (controller) => {
					if (this.failure) controller.error(this.failure);
					else if (this.ended) controller.close();
					else this.controller = controller;
				},
				pull: (controller) => {
					const next = this.queue.shift();
					if (next !== undefined) {
						controller.enqueue(next);
						if (
							this.ended &&
							this.queue.length === 0 &&
							(controller.desiredSize ?? 0) > 0
						) {
							this.terminate();
						}
						return;
					}
					if (this.ended) {
						this.terminate();
						return;
					}
					this.waiting = true;
				},
				cancel: () => {
					this.controller = undefined;
					this.waiting = false;
					this.queue.clear();
					return this.close();
				},
			},
			{ highWaterMark: 1 },
		));
	}

	enqueue(ack: T): void {
		if (!this.controller || this.ended) return;
		if (this.waiting) {
			this.waiting = false;
			this.controller.enqueue(ack);
			return;
		}
		this.queue.push(ack);
	}

	finish(error?: S2Error): void {
		if (this.ended) return;
		this.ended = true;
		this.failure = error;
		if (this.queue.length === 0 && (this.controller?.desiredSize ?? 0) > 0) {
			this.terminate();
		}
	}

	private terminate(): void {
		const controller = this.controller;
		if (!controller) return;
		this.controller = undefined;
		this.waiting = false;
		if (this.failure) controller.error(this.failure);
		else controller.close();
	}
}
