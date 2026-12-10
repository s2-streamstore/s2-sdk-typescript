import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AppendRetryPolicy } from "../common.js";
import { AppendInput, AppendRecord, S2 } from "../index.js";
import type { SessionTransports } from "../lib/stream/types.js";
import { type FaultProxy, startFaultProxy } from "./faultProxy.js";
import { makeBasinName, makeStreamName, sleep } from "./helpers.js";

// The proxy forwards plain TCP, so this runs against a local s2-lite only.
const endpoint = process.env.S2_ACCOUNT_ENDPOINT;
const enabled =
	!!process.env.S2_LITE && !!endpoint && endpoint.startsWith("http://");
const describeIf = enabled ? describe : describe.skip;

const TOTAL_RECORDS = 400;
const FAULT_WINDOW_MS = 8_000;
const FAULTS = ["reset", "stall", "truncate", "goAway"] as const;

// Each run uses a new seed. To repeat a failed run, set S2_FAULT_SEED to the
// seed in the failed test's name.
const SEED = Number(process.env.S2_FAULT_SEED ?? Date.now() % 2 ** 31);

function mulberry32(seed: number): () => number {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = a;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
	};
}

describeIf(`appends and reads under network faults (seed ${SEED})`, () => {
	let direct: S2;
	let basinName: string;
	let proxy: FaultProxy;

	beforeAll(async () => {
		const url = new URL(endpoint!);
		proxy = await startFaultProxy({
			host: url.hostname,
			port: Number(url.port || 80),
		});
		direct = new S2({
			accessToken: process.env.S2_ACCESS_TOKEN ?? "test",
			endpoints: { account: endpoint!, basin: endpoint! },
		});
		basinName = makeBasinName("faults");
		await direct.basins.create({ basin: basinName });
	});

	afterAll(async () => {
		await direct?.basins.delete({ basin: basinName }).catch(() => {});
		await proxy?.close();
	});

	const cases: Array<[SessionTransports, AppendRetryPolicy]> = [
		["fetch", "all"],
		["fetch", "noSideEffects"],
		["s2s", "all"],
		["s2s", "noSideEffects"],
	];

	it.each(cases)(
		"%s, append retry policy %s: acked records are stored once at their acked position, and readers see no gap or repeat",
		async (transport, appendRetryPolicy) => {
			const random = mulberry32(SEED);
			const streamName = makeStreamName("faults");
			await direct.basin(basinName).streams.create({ stream: streamName });

			const faulty = new S2({
				accessToken: process.env.S2_ACCESS_TOKEN ?? "test",
				endpoints: { account: proxy.origin, basin: proxy.origin },
				requestTimeoutMillis: 1_000,
				retry: {
					maxAttempts: 8,
					minBaseDelayMillis: 20,
					maxBaseDelayMillis: 100,
					appendRetryPolicy,
				},
			});
			const stream = faulty
				.basin(basinName)
				.stream(streamName, { forceTransport: transport });

			let faultsOn = true;
			const injected: string[] = [];
			const injectFaults = (async () => {
				const deadline = Date.now() + FAULT_WINDOW_MS;
				while (faultsOn && Date.now() < deadline) {
					await sleep(200 + random() * 600);
					const fault = FAULTS[Math.floor(random() * FAULTS.length)]!;
					injected.push(fault);
					if (fault === "reset") proxy.reset();
					else if (fault === "stall") proxy.stall(300 + random() * 1_500);
					else if (fault === "truncate") proxy.truncate();
					else proxy.goAway(random() * 300);
				}
				faultsOn = false;
			})();

			// Writer: record i has body `${i}`. A failed session is replaced, and
			// the writer moves on to records it has not submitted yet.
			const acked = new Map<number, number>();
			const write = (async () => {
				let next = 0;
				const acks: Promise<void>[] = [];
				while (next < TOTAL_RECORDS) {
					let sessionFailed = false;
					const session = await stream.appendSession().catch(() => undefined);
					if (!session) {
						await sleep(50);
						continue;
					}
					try {
						while (next < TOTAL_RECORDS && !sessionFailed) {
							const first = next;
							const count = Math.min(
								1 + Math.floor(random() * 5),
								TOTAL_RECORDS - next,
							);
							next += count;
							const ticket = await session.submit(
								AppendInput.create(
									Array.from({ length: count }, (_, k) =>
										AppendRecord.string({ body: String(first + k) }),
									),
								),
							);
							acks.push(
								ticket.ack().then(
									(ack) => {
										for (let k = 0; k < count; k++) {
											acked.set(first + k, ack.start.seqNum + k);
										}
									},
									() => {
										sessionFailed = true;
									},
								),
							);
							// Slow enough for the writes to span the fault window.
							await sleep(faultsOn ? 40 + random() * 60 : 0);
						}
					} catch {
						// The session failed; a new one takes over.
					}
					await session.close().catch(() => {});
				}
				await Promise.all(acks);
			})();

			// Reader: follows the stream through the proxy. A failed session is
			// replaced by one that starts where the failed one stopped.
			const seen: Array<{ seqNum: number; body: string }> = [];
			let readerDone = false;
			const read = (async () => {
				while (!readerDone) {
					try {
						const session = await stream.readSession({
							start: { from: { seqNum: seen.length } },
						});
						for await (const record of session) {
							seen.push({ seqNum: record.seqNum, body: record.body });
							if (readerDone) break;
						}
					} catch {
						await sleep(50);
					}
				}
			})();

			await write;
			faultsOn = false;
			await injectFaults;

			// The truth, read without the proxy.
			const directStream = direct.basin(basinName).stream(streamName);
			const stored: string[] = [];
			const { tail } = await directStream.checkTail();
			while (stored.length < tail.seqNum) {
				const batch = await directStream.read({
					start: { from: { seqNum: stored.length } },
				});
				for (const record of batch.records) stored.push(record.body);
			}

			const deadline = Date.now() + 30_000;
			while (seen.length < stored.length && Date.now() < deadline) {
				await sleep(50);
			}
			readerDone = true;
			// One more record ends the reader's wait for data.
			await directStream.append(
				AppendInput.create([AppendRecord.string({ body: "end" })]),
			);
			await read;
			await stream.close();
			await directStream.close();

			const context = `seed ${SEED}, faults: ${injected.join(",")}`;

			// Every acked record is stored at the position its ack reported.
			const misplaced = [...acked].filter(
				([index, seqNum]) => stored[seqNum] !== String(index),
			);
			expect(misplaced, context).toEqual([]);

			// Acked records are stored in the order they were submitted. A batch
			// whose session failed may still land later, so it is left out.
			const ackedPositions = [...acked]
				.sort(([a], [b]) => a - b)
				.map(([, seqNum]) => seqNum);
			expect(ackedPositions, context).toEqual(
				[...ackedPositions].sort((a, b) => a - b),
			);

			// A retry that could repeat a record is only allowed by policy "all".
			if (appendRetryPolicy === "noSideEffects") {
				expect(stored.length, context).toBe(new Set(stored).size);
			}

			// The reader saw exactly what is stored: no gap, repeat or reorder.
			expect(
				seen.slice(0, stored.length).map((record) => record.seqNum),
				context,
			).toEqual(stored.map((_, seqNum) => seqNum));
			expect(
				seen.slice(0, stored.length).map((record) => record.body),
				context,
			).toEqual(stored);

			// The run must have made progress and met real faults.
			expect(acked.size, context).toBeGreaterThan(0);
			expect(injected.length, context).toBeGreaterThan(3);
		},
		120_000,
	);
});
