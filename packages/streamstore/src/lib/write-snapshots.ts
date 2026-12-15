import { FifoQueue } from "./queue.js";

// Web Streams call size() synchronously in writer.write(). The sink can run
// much later, after the caller has reused a buffer or changed a record.
export class WriteSnapshots<T> {
	private readonly pending = new FifoQueue<{
		chunk: T | undefined;
		read: () => T;
	}>();

	constructor(
		private readonly copy: (chunk: T) => T,
		private readonly locked: () => boolean,
	) {}

	size = (chunk?: T): number => {
		let read: () => T;
		try {
			const value = this.copy(chunk!);
			read = () => value;
		} catch (error) {
			// Report the error in the sink so earlier writes finish in order.
			read = () => {
				throw error;
			};
		}
		// A getter can release the writer during the copy, rejecting the write.
		if (!this.locked()) return 0;
		this.pending.push({ chunk, read });
		return 1;
	};

	take(chunk: T): T {
		for (
			let entry = this.pending.shift();
			entry;
			entry = this.pending.shift()
		) {
			if (Object.is(entry.chunk, chunk)) return entry.read();
		}
		return this.copy(chunk);
	}

	clear(): void {
		this.pending.clear();
	}
}
