import {
	type AppendSession,
	Batcher,
	Producer,
	type ProducerOptions,
} from "@s2-dev/streamstore";

/** Run the SDK's batching and acknowledgment logic over the test stream's session. */
export async function openTestProducer(
	this: { appendSession(): Promise<AppendSession> },
	options?: ProducerOptions,
) {
	return new Producer(new Batcher(options), await this.appendSession());
}
