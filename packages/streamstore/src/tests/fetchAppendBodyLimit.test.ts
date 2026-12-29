import { fromBinary } from "@bufbuild/protobuf";
import { describe, expect, it } from "vitest";
import * as Proto from "../generated/proto/s2.js";
import { AppendInput, AppendRecord, S2, S2Endpoints } from "../index.js";
import { cleanupAfterEach, encodeProto, serveHttp1 } from "./helpers.js";

const BODY_LIMIT_BYTES = 2 * 1024 * 1024;
const registerCleanup = cleanupAfterEach();

async function startBodyLimitedServer() {
	const requests: Array<{ contentType: string; bytes: number }> = [];
	let seqNum = 0;

	const server = await serveHttp1((req, res) => {
		const chunks: Buffer[] = [];
		let total = 0;
		req.on("data", (chunk: Buffer) => {
			total += chunk.length;
			chunks.push(chunk);
		});
		req.on("end", () => {
			const contentType = String(req.headers["content-type"] ?? "");
			requests.push({ contentType, bytes: total });
			if (total > BODY_LIMIT_BYTES) {
				res.writeHead(413, { "content-type": "application/json" });
				res.end(JSON.stringify({ message: "payload too large" }));
				return;
			}
			const body = Buffer.concat(chunks);
			let count: number;
			if (contentType.includes("application/protobuf")) {
				const decoded = fromBinary(Proto.AppendInputSchema, body);
				count = decoded.records.length;
			} else {
				const decoded = JSON.parse(body.toString("utf8")) as {
					records: unknown[];
				};
				count = decoded.records.length;
			}
			const start = seqNum;
			const end = seqNum + count;
			seqNum = end;
			if (String(req.headers.accept ?? "").includes("application/protobuf")) {
				const ack = encodeProto(Proto.AppendAckSchema, {
					start: { seqNum: BigInt(start), timestamp: 1n },
					end: { seqNum: BigInt(end), timestamp: 1n },
					tail: { seqNum: BigInt(end), timestamp: 1n },
				});
				res.writeHead(200, { "content-type": "application/protobuf" });
				res.end(Buffer.from(ack));
			} else {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(
					JSON.stringify({
						start: { seq_num: start, timestamp: 1 },
						end: { seq_num: end, timestamp: 1 },
						tail: { seq_num: end, timestamp: 1 },
					}),
				);
			}
		});
	});
	registerCleanup(() => server.close());
	return { server, requests };
}

describe("fetch append JSON body limit (bug_2d89bc21)", () => {
	it("switches string-only batches to protobuf when JSON escaping would exceed 2 MiB", async () => {
		const { server, requests } = await startBodyLimitedServer();
		const s2 = new S2({
			accessToken: "test",
			endpoints: S2Endpoints.single(server.origin),
		});
		registerCleanup(async () => s2.close());

		const stream = s2.basin("demo-basin").stream("escape-heavy", {
			forceTransport: "fetch",
		});

		// Small string batch stays JSON.
		const smallAck = await stream.append(
			AppendInput.create([AppendRecord.string({ body: "hello" })]),
		);
		expect(smallAck.start.seqNum).toBe(0);
		expect(smallAck.end.seqNum).toBe(1);
		expect(requests[0]?.contentType).toContain("application/json");

		// 12 x 32 KiB control-char string records (~384 KiB metered, ~2.3 MiB JSON)
		// must fall back to protobuf instead of hitting 413.
		const escapeChunk = "\u001b".repeat(32 * 1024);
		const records = Array.from({ length: 12 }, () =>
			AppendRecord.string({ body: escapeChunk }),
		);
		const unaryAck = await stream.append(AppendInput.create(records));
		expect(unaryAck.start.seqNum).toBe(1);
		expect(unaryAck.end.seqNum).toBe(13);
		expect(requests[1]?.contentType).toContain("application/protobuf");
		expect(requests[1]!.bytes).toBeLessThanOrEqual(BODY_LIMIT_BYTES);

		// Mixed multi-byte UTF-8 + escapes where UTF-16 length < 2 MiB but UTF-8
		// JSON byte length > 2 MiB must also switch to protobuf.
		const mixedRecords = [
			AppendRecord.string({ body: "\u20ac".repeat(85_000) }), // 255 KB UTF-8, 85K UTF-16
			...Array.from({ length: 10 }, () =>
				AppendRecord.string({ body: "\u001b".repeat(31_500) }),
			), // 1,890 KB escaped ASCII
		];
		const mixedAck = await stream.append(AppendInput.create(mixedRecords));
		expect(mixedAck.start.seqNum).toBe(13);
		expect(mixedAck.end.seqNum).toBe(24);
		expect(requests[2]?.contentType).toContain("application/protobuf");
		expect(requests[2]!.bytes).toBeLessThanOrEqual(BODY_LIMIT_BYTES);

		// FetchAppendSession / Producer batching sub-32 KiB escape-heavy records
		// also stays under the body limit.
		const producer = await stream.producer({
			maxBatchRecords: 20,
			lingerMillis: 25,
		});
		const tickets = await Promise.all(
			records.map((record) => producer.submit(record)),
		);
		await producer.close();
		const acks = await Promise.all(tickets.map((t) => t.ack()));
		expect(acks.map((a) => a.seqNum)).toEqual(
			Array.from({ length: 12 }, (_, i) => 24 + i),
		);
		expect(requests.slice(3).every((r) => r.bytes <= BODY_LIMIT_BYTES)).toBe(
			true,
		);
	});
});
