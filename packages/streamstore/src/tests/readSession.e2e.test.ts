import { beforeAll, describe, expect, it } from "vitest";
import { type S2ClientOptions, S2Environment } from "../common.js";
import { AppendInput, AppendRecord, S2 } from "../index.js";
import type { SessionTransports } from "../lib/stream/types.js";
import { hasBasinEnv, useTestBasin } from "./e2eBasin.js";

const transports: SessionTransports[] = ["fetch", "s2s"];
const describeIf = hasBasinEnv ? describe : describe.skip;

describeIf("ReadSession Integration Tests", () => {
	const testBasin = useTestBasin();
	let s2: S2;
	let basinName: string;
	let streamName: string;

	beforeAll(() => {
		const basin = testBasin();
		if (!basin) return;
		const env = S2Environment.parse();
		if (!env.accessToken) return;
		s2 = new S2(env as S2ClientOptions);
		basinName = basin;
	});

	beforeAll(async () => {
		streamName = `integration-test-read-${crypto.randomUUID()}`;

		const basin = s2.basin(basinName);
		// Create a test stream
		await basin.streams.create({
			stream: streamName,
		});

		// Pre-populate the stream with some records for testing
		const stream = basin.stream(streamName);
		await stream.append(
			AppendInput.create([AppendRecord.string({ body: "read-test-1" })]),
		);
		await stream.append(
			AppendInput.create([AppendRecord.string({ body: "read-test-2" })]),
		);
		await stream.append(
			AppendInput.create([AppendRecord.string({ body: "read-test-3" })]),
		);
	});

	it.each(transports)(
		"should read records from the beginning using readSession (%s)",
		async (transport) => {
			const basin = s2.basin(basinName);
			const stream = basin.stream(streamName, { forceTransport: transport });

			// Use tail_offset to read from a known valid position
			const session = await stream.readSession({
				start: { from: { seqNum: 0 } },
				stop: { limits: { count: 3 } },
			});

			const records: Array<{ seqNum: number; body?: string }> = [];
			for await (const record of session) {
				records.push({ seqNum: record.seqNum, body: record.body });
				// Stop after reading 3 records
				if (records.length >= 3) {
					break;
				}
			}

			expect(records.length).toBeGreaterThanOrEqual(3);
			expect(records[0]?.body).toBe("read-test-1");
			expect(records[1]?.body).toBe("read-test-2");
			expect(records[2]?.body).toBe("read-test-3");

			// Verify sequence numbers are sequential
			for (let i = 1; i < records.length; i++) {
				expect(records[i]?.seqNum).toBe((records[i - 1]?.seqNum ?? 0) + 1);
			}
		},
	);

	it.each(transports)(
		"should update streamPosition during read (%s)",
		async (transport) => {
			const basin = s2.basin(basinName);
			const stream = basin.stream(streamName, { forceTransport: transport });

			// Use tail_offset to read from a known valid position
			const session = await stream.readSession({
				start: { from: { seqNum: 0 } },
				stop: { limits: { count: 2 } },
			});

			// Initially streamPosition should be undefined
			expect(session.nextReadPosition()).toBeUndefined();

			const records: Array<{ seqNum: number }> = [];
			for await (const record of session) {
				records.push({ seqNum: record.seqNum });
				// streamPosition should be updated after reading
				if (session.nextReadPosition()) {
					expect(session.nextReadPosition()?.seqNum).toBeGreaterThanOrEqual(
						record.seqNum,
					);
				}
				if (records.length >= 2) {
					break;
				}
			}

			// After reading, streamPosition should be set
			expect(session.nextReadPosition()).toBeDefined();
			expect(session.nextReadPosition()?.seqNum).toBeGreaterThan(0);
		},
	);

	it.each(transports)(
		"should read records as bytes format (%s)",
		async (transport) => {
			const basin = s2.basin(basinName);
			const stream = basin.stream(streamName, { forceTransport: transport });

			const session = await stream.readSession(
				{
					start: { from: { seqNum: 0 } },
					stop: { limits: { count: 1 } },
				},
				{ as: "bytes" },
			);

			const records: Array<{ seqNum: number; body?: Uint8Array }> = [];
			for await (const record of session) {
				records.push({ seqNum: record.seqNum, body: record.body });
				break;
			}

			expect(records.length).toBeGreaterThanOrEqual(1);
			if (records[0]?.body) {
				const test = new TextDecoder().decode(records[0].body);
				expect(test).toEqual("read-test-1");
			}
		},
	);

	it.each(transports)(
		"should keep readSession open for at least waitSecs when starting at tail (%s)",
		async (transport) => {
			const basin = s2.basin(basinName);
			const stream = basin.stream(streamName, { forceTransport: transport });

			const waitSecs = 5;
			const session = await stream.readSession({
				start: { from: { tailOffset: 0 } },
				stop: { waitSecs },
			});

			const reader = session.getReader();
			const startMs = Date.now();
			const result = await reader.read();
			const elapsedMs = Date.now() - startMs;

			// Starting at tailOffset: 0 should yield no records; the session should end after waitSecs.
			expect(result.done).toBe(true);

			// Allow for small scheduling/transport jitter; the important property is that waitSecs is honored.
			expect(elapsedMs).toBeGreaterThanOrEqual(waitSecs * 1000 - 250);
		},
		20_000,
	);

	it.each(transports)(
		"should read whole non-empty batches using readBatchSession (%s)",
		async (transport) => {
			const basin = s2.basin(basinName);
			const stream = basin.stream(streamName, { forceTransport: transport });

			const session = await stream.readBatchSession({
				start: { from: { seqNum: 0 } },
				stop: { limits: { count: 3 } },
			});

			const records: Array<{ seqNum: number; body: string }> = [];
			for await (const batch of session) {
				expect(batch.records.length).toBeGreaterThan(0);
				for (const record of batch.records) {
					records.push({ seqNum: record.seqNum, body: record.body });
				}
			}

			expect(records.map((r) => r.body)).toEqual([
				"read-test-1",
				"read-test-2",
				"read-test-3",
			]);
			expect(records.map((r) => r.seqNum)).toEqual([0, 1, 2]);
			expect(session.nextReadPosition()?.seqNum).toBe(3);
		},
	);

	// Bun before 1.5 froze here when the connection window was larger.
	it("should read past the HTTP/2 stream window over the default transport", async () => {
		const client = new S2({
			...(S2Environment.parse() as S2ClientOptions),
			http2: { initialStreamWindowSize: 65_535 },
		});
		try {
			const name = `integration-test-window-${crypto.randomUUID()}`;
			await client.basin(basinName).streams.create({ stream: name });
			const stream = client.basin(basinName).stream(name);
			const body = "x".repeat(100_000);
			await stream.append(
				AppendInput.create(
					Array.from({ length: 8 }, () => AppendRecord.string({ body })),
				),
			);

			let received = 0;
			for await (const record of await stream.readSession({
				start: { from: { seqNum: 0 } },
				stop: { limits: { count: 8 } },
			})) {
				received += record.body.length;
			}
			expect(received).toBe(8 * body.length);
		} finally {
			client.close();
		}
	}, 15_000);
});
