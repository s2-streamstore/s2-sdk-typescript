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
const END = "end";
const FAULTS = ["reset", "stall", "truncate", "goAway"] as const;

// Without S2_FAULT_SEED each run uses a new seed. A seed fixes which faults
// are injected and how the writer batches, not when they land relative to
// each other, so a failed run may need the same seed more than once to repeat.
const SEED = Number(process.env.S2_FAULT_SEED || Date.now() % 2 ** 31);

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
			// One generator each, so the writer's pace does not change the faults.
			const faultRandom = mulberry32(SEED);
			const random = mulberry32(SEED ^ 0x9e3779b9);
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
					await sleep(200 + faultRandom() * 600);
					const fault = FAULTS[Math.floor(faultRandom() * FAULTS.length)]!;
					const duration = faultRandom();
					const hit =
						fault === "reset"
							? proxy.reset()
							: fault === "stall"
								? proxy.stall(300 + duration * 1_500)
								: fault === "truncate"
									? proxy.truncate()
									: proxy.goAway(duration * 300);
					// A fault with no connection to break did nothing.
					if (hit > 0) injected.push(fault);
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

			// Reader: follows the stream through the proxy until the end marker.
			// A failed session is replaced by one that starts after the last
			// record seen, so one repeat or gap does not shift what follows it.
			const seen: Array<{ seqNum: number; body: string }> = [];
			let giveUp = false;
			const read = (async () => {
				while (!giveUp && seen.at(-1)?.body !== END) {
					try {
						const session = await stream.readSession({
							start: { from: { seqNum: (seen.at(-1)?.seqNum ?? -1) + 1 } },
						});
						for await (const record of session) {
							seen.push({ seqNum: record.seqNum, body: record.body });
							if (giveUp || record.body === END) break;
						}
					} catch {
						await sleep(50);
					}
				}
			})();

			await write;
			faultsOn = false;
			await injectFaults;

			const directStream = direct.basin(basinName).stream(streamName);
			await directStream.append(
				AppendInput.create([AppendRecord.string({ body: END })]),
			);
			await Promise.race([read, sleep(30_000)]);
			// Closing the stream ends a reader that never saw the marker.
			giveUp = true;
			await stream.close();
			await read;

			// The truth, read without the proxy once it holds no connection. A
			// batch on a stalled connection can land after the writer gave up
			// on it, on either side of the marker. Nothing signals when the
			// server has applied the last bytes forwarded before the reset.
			proxy.reset();
			await sleep(200);
			const all: string[] = [];
			const { tail } = await directStream.checkTail();
			while (all.length < tail.seqNum) {
				const batch = await directStream.read({
					start: { from: { seqNum: all.length } },
				});
				for (const record of batch.records) all.push(record.body);
			}
			await directStream.close();
			const stored = all.filter((body) => body !== END);

			const context = `seed ${SEED}, faults: ${injected.join(",")}`;

			// Every acked record is stored at the position its ack reported.
			const misplaced = [...acked].filter(
				([index, seqNum]) => all[seqNum] !== String(index),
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

			// The reader saw exactly what is stored up to the marker, and
			// nothing else: no gap, repeat or reorder.
			expect(seen, context).toEqual(
				all
					.slice(0, all.indexOf(END) + 1)
					.map((body, seqNum) => ({ seqNum, body })),
			);

			// The run must have made progress and met real faults.
			expect(acked.size, context).toBeGreaterThan(0);
			expect(injected.length, context).toBeGreaterThan(3);
		},
		120_000,
	);

	// The test above replaces a read session that ends, so this one checks
	// that a single session retries by itself.
	it.each<SessionTransports>(["fetch", "s2s"])(
		"%s: one read session resumes after each dropped connection without a gap or repeat",
		async (transport) => {
			const streamName = makeStreamName("faults-read");
			await direct.basin(basinName).streams.create({ stream: streamName });
			const directStream = direct.basin(basinName).stream(streamName);
			const faulty = new S2({
				accessToken: process.env.S2_ACCESS_TOKEN ?? "test",
				endpoints: { account: proxy.origin, basin: proxy.origin },
				retry: {
					maxAttempts: 8,
					minBaseDelayMillis: 20,
					maxBaseDelayMillis: 100,
				},
			});
			const stream = faulty
				.basin(basinName)
				.stream(streamName, { forceTransport: transport });

			const ROUNDS = 3;
			const PER_ROUND = 20;
			const appendRound = (round: number) =>
				directStream.append(
					AppendInput.create(
						Array.from({ length: PER_ROUND }, (_, k) =>
							AppendRecord.string({ body: String(round * PER_ROUND + k) }),
						),
					),
				);

			await appendRound(0);
			const session = await stream.readSession({
				start: { from: { seqNum: 0 } },
			});
			const seen: Array<{ seqNum: number; body: string }> = [];
			let round = 0;
			for await (const record of session) {
				seen.push({ seqNum: record.seqNum, body: record.body });
				if (seen.length === ROUNDS * PER_ROUND) break;
				// The session is waiting at the tail: drop its connection, then
				// append what it can only read by reconnecting.
				if (seen.length === (round + 1) * PER_ROUND) {
					round += 1;
					expect(proxy.reset()).toBeGreaterThan(0);
					await appendRound(round);
				}
			}
			await stream.close();
			await directStream.close();

			expect(seen).toEqual(
				Array.from({ length: ROUNDS * PER_ROUND }, (_, i) => ({
					seqNum: i,
					body: String(i),
				})),
			);
		},
		30_000,
	);
});
