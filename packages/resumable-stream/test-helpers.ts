import {
	type AppendSession,
	type AppendSessionState,
	Batcher,
	type ProducerOptions,
} from "@s2-dev/streamstore";
import { Producer } from "../streamstore/src/producer.js";

/** Run the SDK's batching and acknowledgment logic over the test stream's session. */
export async function openTestProducer(
	this: { appendSession(): Promise<AppendSession> },
	options?: ProducerOptions,
) {
	return new Producer(new Batcher(options), await this.appendSession());
}

export function testSessionState(): AppendSessionState {
	return { status: "open", failure: undefined, unackedBytes: 0, unackedBatches: 0, ackedBatches: 0, lastAck: undefined };
}
