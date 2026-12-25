import {
	AbortedError,
	AppendInput,
	AppendRecord,
	ConnectionLostError,
	ProtocolError,
	S2,
	S2Error,
	TimeoutError,
	type AppendAck,
	type AppendTimingEvent,
	type ReadBatch,
	type ReadRecord,
	type ReadTimingEvent,
	type TimingConfig,
} from "@s2-dev/streamstore";

export async function usage(): Promise<ReadRecord<"bytes">[]> {
	const timing: TimingConfig = {
		onAppend: (ev: AppendTimingEvent) => {
			if (ev.operation === "producer") void ev.records.length;
			else void ev.ackedAt;
		},
		onRead: (ev: ReadTimingEvent) => void ev.seqNumRanges,
	};
	const s2 = new S2({ accessToken: "token", timing });
	const stream = s2
		.basin("my-basin")
		.withTiming({ onRead: null })
		.stream("my-stream")
		.withTiming({ onAppend: null });
	await stream.append(AppendInput.create([AppendRecord.string({ body: "x" })]));

	const appendSession = await stream.appendSession();
	const appendDisposable: AsyncDisposable = appendSession;
	const acks = appendSession.acks();
	const acksStream: ReadableStream<AppendAck> = acks;
	const acksIterable: AsyncIterable<AppendAck> = acks;
	for await (const ack of acks) void ack.end.seqNum;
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
		const root = error.rootCause();
		const isExplicitTransport = (
			e: S2Error,
		): e is TimeoutError | ConnectionLostError =>
			e instanceof TimeoutError || e instanceof ConnectionLostError;
		const isInferredTransport = (e: S2Error) =>
			e instanceof TimeoutError ||
			e instanceof ConnectionLostError ||
			e instanceof ProtocolError ||
			e instanceof AbortedError;
		const isLost = (e: S2Error): e is ConnectionLostError =>
			e instanceof ConnectionLostError;
		if (!isExplicitTransport(root)) void root.message;
		if (!isInferredTransport(root)) void root.message;
		if (isExplicitTransport(root) && !isLost(root)) void root.message;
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
