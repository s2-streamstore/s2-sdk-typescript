import { describe, expect, it, vi } from "vitest";
import { Batcher } from "../batching.js";
import { ServerError } from "../error.js";
import { AppendRecord } from "../index.js";
import { type AppendResult, err, ok, okClose } from "../lib/result.js";
import { RetryAppendSession } from "../lib/retry.js";
import type { TransportAppendSession } from "../lib/stream/types.js";
import { ProducerImpl as Producer } from "../producer.js";

const SEEDS = 30;
const STEPS = 60;
const LINGER_MS = 5;

function mulberry32(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = Math.imul(state ^ (state >>> 15), state | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
	};
}

async function runSeed(seed: number): Promise<void> {
	const rand = mulberry32(seed);
	const randomSpy = vi
		.spyOn(Math, "random")
		.mockImplementation(mulberry32(seed ^ 99));

	try {
		const big = seed % 2 === 0;
		const padding = big ? "x".repeat(150 * 1024) : "";
		const batchOpts = big
			? { maxBatchBytes: 512 * 1024 }
			: { maxBatchRecords: 4 };
		const accepted: Array<{ time: number }> = [];
		let sentEnd = 0;
		let seq = 0;
		let acked = 0;
		let inBackoff = false;
		let flushCut = 0;
		let live:
			| { count: number; resolve: (result: AppendResult) => void }
			| undefined;
		const errors: Error[] = [];

		const fail = (message: string): never => {
			throw new Error(`seed ${seed}: ${message}`);
		};
		const guard = (fn: () => void) => {
			try {
				fn();
			} catch (error) {
				errors.push(error as Error);
			}
		};

		const sentByStart = new Map<number, number[]>();
		const makeTransport = (): TransportAppendSession => ({
			singleFlight: true,
			async close() {
				return okClose();
			},
			submit(input, onSend) {
				onSend();
				guard(() => {
					if (live) fail("two batches in flight on single-flight transport");
					const ids = input.records.map((rec) =>
						Number(String(rec.body).split(":")[0]),
					);
					const first = ids[0]!;
					const end = first + ids.length;
					if (first !== acked) fail(`sent ${first}, expected ${acked}`);
					if (!ids.every((id, i) => id === first + i)) {
						fail(`non-contiguous batch ids: ${ids.join(",")}`);
					}
					const prior = sentByStart.get(first);
					if (prior) {
						if (
							prior.length !== ids.length ||
							prior.some((id, i) => id !== ids[i])
						) {
							fail(
								`retry changed membership at ${first}: ${prior.join(",")} vs ${ids.join(",")}`,
							);
						}
					} else {
						sentByStart.set(first, ids);
					}
					if (end > sentEnd) {
						const full = !big && input.records.length === 4;
						// Each big record is ~150 KiB; 3 fit in 512 KiB and a 4th overflows.
						const overflow = big && ids.length === 3;
						const flushed = flushCut >= end;
						if (!full && !overflow && !flushed) {
							if (accepted.length > end) {
								fail(
									`left ${accepted.length - end} accepted records behind partial batch ending at ${end}`,
								);
							}
							const waited = performance.now() - accepted[first]!.time;
							if (waited < LINGER_MS) {
								fail(`partial batch cut ${waited}ms after its first record`);
							}
						}
						sentEnd = end;
					}
					inBackoff = false;
				});
				return new Promise<AppendResult>((resolve) => {
					live = { count: input.records.length, resolve };
				});
			},
		});

		const session = await RetryAppendSession.create(
			async () => makeTransport(),
			{ maxUnackedBytes: big ? 1024 * 1024 : undefined },
			{
				minBaseDelayMillis: 20,
				maxBaseDelayMillis: 20,
				maxAttempts: 1000,
				requestTimeoutMillis: 60_000,
			},
			"packing-stream",
			{ singleFlight: true },
		);
		const producer = new Producer(
			new Batcher({ lingerMillis: LINGER_MS, ...batchOpts }),
			session,
		);

		const tickets: Promise<number>[] = [];
		let submitted = 0;
		let settled = 0;
		const settle = () => vi.advanceTimersByTimeAsync(0);

		const ackLive = () => {
			if (!live) return;
			const current = live;
			live = undefined;
			const start = seq;
			seq += current.count;
			acked = seq;
			const pos = (seqNum: number) => ({ seqNum, timestamp: 1 });
			current.resolve(ok({ start: pos(start), end: pos(seq), tail: pos(seq) }));
		};

		const submitNext = () => {
			const id = submitted++;
			const promise = producer
				.submit(AppendRecord.string({ body: `${id}:${padding}` }))
				.then((ticket) => {
					accepted.push({ time: performance.now() });
					return ticket.ack();
				})
				.then((ack) => {
					settled++;
					return ack.seqNum;
				});
			promise.catch(() => {});
			tickets.push(promise);
		};

		const checkIdleProgress = () => {
			if (
				!live &&
				!inBackoff &&
				accepted.length > acked &&
				performance.now() - accepted[acked]!.time > LINGER_MS
			) {
				fail(
					`idle with record ${acked} waiting ${performance.now() - accepted[acked]!.time}ms`,
				);
			}
		};

		for (let step = 0; step < STEPS; step++) {
			const x = rand();
			if (x < 0.45) {
				submitNext();
			} else if (x < 0.7) {
				await vi.advanceTimersByTimeAsync(Math.floor(rand() * 9));
			} else if (x < 0.9) {
				ackLive();
			} else if (x < 0.96) {
				if (live) {
					const current = live;
					live = undefined;
					inBackoff = true;
					current.resolve(
						err(
							new ServerError({
								message: "rate limited",
								status: 429,
								code: "rate_limited",
							}),
						),
					);
				}
			} else {
				flushCut = accepted.length;
				producer.flush().catch(() => {});
				await settle();
			}
			await settle();
			guard(checkIdleProgress);
			if (errors.length > 0) throw errors[0];
		}

		const ending = seed % 3;
		if (ending === 1 || ending === 2) {
			flushCut = Number.POSITIVE_INFINITY;
			let completed = 0;
			for (const ticket of tickets) {
				ticket.then(
					() => completed++,
					() => completed++,
				);
			}
			let closed = false;
			let closeError: unknown;
			const closing =
				ending === 1
					? producer.close()
					: producer.writable.abort(new Error("stop"));
			closing.then(
				() => {
					closed = true;
				},
				(err) => {
					closeError = err;
					closed = true;
				},
			);
			for (let i = 0; i < 400 && !(completed === submitted && closed); i++) {
				ackLive();
				await vi.advanceTimersByTimeAsync(3);
			}
			if (completed !== submitted || !closed) {
				fail(
					`ending ${ending}: ${submitted - completed} tickets unsettled, closed=${closed}`,
				);
			}
			if (ending === 1 && closeError !== undefined) {
				fail(`close() rejected: ${String(closeError)}`);
			}
			if (ending === 1 && settled !== accepted.length) {
				fail(`close lost ${accepted.length - settled} accepted records`);
			}
			expect(producer.state().unackedBytes).toBe(0);
			if (errors.length > 0) throw errors[0];
			return;
		}

		for (let i = 0; i < 400 && settled < submitted; i++) {
			ackLive();
			await vi.advanceTimersByTimeAsync(3);
			guard(checkIdleProgress);
			if (errors.length > 0) throw errors[0];
		}
		if (settled !== submitted) {
			fail(`${submitted - settled} tickets never settled`);
		}
		expect(await Promise.all(tickets)).toEqual(tickets.map((_, i) => i));
		expect(producer.state().unackedBytes).toBe(0);
		await producer.close();
	} finally {
		randomSpy.mockRestore();
	}
}

// spec: r1 A5d
describe("Producer blocked-dispatch packing invariants", () => {
	it("holds ordering, packing, retry, and teardown invariants across seeded interleavings", async () => {
		vi.useFakeTimers();
		try {
			for (let seed = 1; seed <= SEEDS; seed++) {
				await runSeed(seed);
			}
		} finally {
			vi.useRealTimers();
		}
	});
});
