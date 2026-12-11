import {
	AppendInput,
	AppendRecord,
	S2,
	S2Error,
	type ReadRecord,
} from "@s2-dev/streamstore";

export async function usage(): Promise<ReadRecord<"bytes">[]> {
	const s2 = new S2({ accessToken: "token" });
	const stream = s2.basin("my-basin").stream("my-stream");
	await stream.append(AppendInput.create([AppendRecord.string({ body: "x" })]));
	const session = await stream.readSession(
		{ start: { from: { seqNum: 0 } } },
		{ as: "bytes" },
	);
	const records: ReadRecord<"bytes">[] = [];
	try {
		for await (const record of session) records.push(record);
	} catch (error) {
		if (!(error instanceof S2Error)) throw error;
	}
	return records;
}
