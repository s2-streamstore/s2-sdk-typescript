import {
	AppendInput,
	AppendRecord,
	S2,
	S2Error,
	type AppendAck,
	type ReadBatch,
	type ReadRecord,
} from "@s2-dev/streamstore";

export async function usage(): Promise<ReadRecord<"bytes">[]> {
	const s2 = new S2({ accessToken: "token" });
	const stream = s2.basin("my-basin").stream("my-stream");
	await stream.append(AppendInput.create([AppendRecord.string({ body: "x" })]));

	const appendSession = await stream.appendSession();
	const appendDisposable: AsyncDisposable = appendSession;
	const acks = appendSession.acks();
	const acksStream: ReadableStream<AppendAck> = acks;
	const acksIterable: AsyncIterable<AppendAck> = acks;
	for await (const ack of acks) void ack.end.seqNum;
	for await (const ack of acks.values({ preventCancel: true }))
		void ack.end.seqNum;
	void [appendDisposable, acksStream, acksIterable];

	const session = await stream.readSession(
		{ start: { from: { seqNum: 0 } } },
		{ as: "bytes" },
	);
	const readStream: ReadableStream<ReadRecord<"bytes">> = session;
	const readIterable: AsyncIterable<ReadRecord<"bytes">> = session;
	const readDisposable: AsyncDisposable = session;
	const records: ReadRecord<"bytes">[] = [];
	try {
		for await (const record of session) records.push(record);
		for await (const record of session.values({ preventCancel: true }))
			records.push(record);
	} catch (error) {
		if (!(error instanceof S2Error)) throw error;
	}
	void [readStream, readIterable, readDisposable];

	const batchSession = await stream.readBatchSession({
		start: { from: { seqNum: 0 } },
	});
	const batchStream: ReadableStream<ReadBatch<"string">> = batchSession;
	const batchIterable: AsyncIterable<ReadBatch<"string">> = batchSession;
	const batchDisposable: AsyncDisposable = batchSession;
	for await (const batch of batchSession) void batch.records.length;
	for await (const batch of batchSession.values({ preventCancel: true }))
		void batch.records.length;
	void [batchStream, batchIterable, batchDisposable];

	return records;
}
