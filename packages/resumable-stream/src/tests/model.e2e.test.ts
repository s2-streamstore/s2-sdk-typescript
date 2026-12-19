import {
	AppendInput,
	AppendRecord,
	ReadUnwrittenError,
	S2,
	S2Environment,
	ServerError,
} from "@s2-dev/streamstore";
import { afterAll, describe, expect, it, vi } from "vitest";
import {
	createChatDriver,
	createGenericDriver,
	createTanStackDriver,
	type DriverConfig,
	type IntegrationDriver,
	type ReaderHandle,
	type ReaderItem,
	type WriterHandle,
} from "./model/drivers.js";
import { startTestProxy, type TestProxy } from "./model/proxy.js";

// Runs against a local plain-HTTP S2 Lite server.
const endpoint = process.env.S2_BASIN_ENDPOINT;
const lite =
	!!process.env.S2_ACCESS_TOKEN &&
	endpoint?.startsWith("http://") &&
	process.env.S2_ACCOUNT_ENDPOINT === endpoint;
const describeIf = lite ? describe : describe.skip;

const SEED = Number(
	process.env.S2_MODEL_SEED ||
		process.env.S2_FAULT_SEED ||
		Date.now() % 2 ** 31,
);
// Pinned regression seeds:
// - 1: generic resumeStream() on an expired stream (tail > 0, no records) must fail closed, not leak a later generation (I5).
// - 2: TanStack catchUp() must fail closed when records in [nextSeqNum, tail) were trimmed, not miss s2-cancel and heartbeat forever (I6, I12).
// - 110: single-generation reader reconnecting after cutReads + full record expiration must fail with expired, not hang waiting at tail (R3, I5, I6).
// - 20261218: baseline multi-generation delete/fault interleaving across all drivers.
const PINNED_SEEDS = [1, 2, 110, 20261218] as const;

const LEASE_MS = 500;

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

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const DRIVER_FACTORIES = [
	{
		name: "generic",
		create: (cfg: DriverConfig) => createGenericDriver(cfg),
	},
	{
		name: "chat:single-use",
		create: (cfg: DriverConfig) => createChatDriver("single-use", cfg),
	},
	{
		name: "chat:shared",
		create: (cfg: DriverConfig) => createChatDriver("shared", cfg),
	},
	{
		name: "chat:session",
		create: (cfg: DriverConfig) => createChatDriver("session", cfg),
	},
	{
		name: "tanstack-ai",
		create: (cfg: DriverConfig) => createTanStackDriver(cfg),
	},
] as const;

interface ModelGeneration {
	id: number;
	requestId?: string;
	emitted: string[];
	status: "active" | "ended" | "errored" | "stopped" | "crashed";
	crashedAfterFinal?: boolean;
	expired: boolean;
	lastActivityAt: number;
	writer?: WriterHandle;
}

interface TrackedReader {
	handle: ReaderHandle;
	/** Single-generation readers must only deliver chunks of this generation. */
	expectedGenId: number | undefined;
	/** Expected next chunk index for single-generation reads (0-based unless offset/skip). */
	lastIdx: number | undefined;
	/** Last generation ID seen (monotonic for cross-generation session reads). */
	lastGenId: number | undefined;
	/** True when the reader was opened with a non-zero offset/skip (so first idx may be > 0). */
	partialStart: boolean;
}

class StreamOracle {
	incarnation = 0;
	exists = false;
	nextGenId = 1;
	/** Generations in the currently active streamId. */
	generations: ModelGeneration[] = [];
	/** All generations ever created in this walk (across TanStack streamId rotations). */
	allGenerations = new Map<number, ModelGeneration>();
	readers: TrackedReader[] = [];

	addGeneration(gen: ModelGeneration): void {
		this.generations.push(gen);
		this.allGenerations.set(gen.id, gen);
	}

	current(): ModelGeneration | undefined {
		return this.generations.at(-1);
	}

	genById(id: number): ModelGeneration | undefined {
		return this.allGenerations.get(id);
	}

	/** Verify I2/I4/I5 on every item delivered to `reader`. */
	verifyItems(
		reader: TrackedReader,
		items: ReaderItem[],
		context: string,
	): void {
		for (const item of items) {
			if (item.kind !== "chunk") continue;
			const gen = this.genById(item.genId);
			expect(
				gen,
				`${context}: reader ${reader.handle.id} saw unknown generation G${item.genId}`,
			).toBeDefined();

			// I4: single-generation reader must never mix generations.
			if (reader.expectedGenId !== undefined) {
				expect(
					item.genId,
					`${context}: reader ${reader.handle.id} expected G${reader.expectedGenId}, got G${item.genId}`,
				).toBe(reader.expectedGenId);
			} else if (reader.lastGenId !== undefined) {
				expect(
					item.genId,
					`${context}: cross-gen reader ${reader.handle.id} went backward from G${reader.lastGenId} to G${item.genId}`,
				).toBeGreaterThanOrEqual(reader.lastGenId);
			}

			// I2 & I4: payload must match emitted chunk byte-for-byte, strictly ordered, no gaps/dups.
			if (item.idx >= 0) {
				expect(
					item.payload,
					`${context}: reader ${reader.handle.id} payload mismatch at G${item.genId}:C${item.idx}`,
				).toBe(gen!.emitted[item.idx]);

				if (reader.lastGenId === item.genId && reader.lastIdx !== undefined) {
					expect(
						item.idx,
						`${context}: reader ${reader.handle.id} gap/dup in G${item.genId}: prev=${reader.lastIdx}, got=${item.idx}`,
					).toBe(reader.lastIdx + 1);
				} else if (!reader.partialStart && reader.lastGenId !== item.genId) {
					expect(
						item.idx,
						`${context}: reader ${reader.handle.id} missed leading chunks of G${item.genId}: started at C${item.idx}`,
					).toBe(0);
				}
				reader.lastIdx = item.idx;
			}
			reader.lastGenId = item.genId;
		}
	}
}

describeIf(`resumable-stream protocol model (seed ${SEED})`, () => {
	const direct = lite
		? new S2(S2Environment.parse() as { accessToken: string })
		: (undefined as unknown as S2);
	const basins: string[] = [];
	const proxies: TestProxy[] = [];

	afterAll(async () => {
		for (const p of proxies) await p.close();
		for (const basin of basins) {
			await direct.basins.delete({ basin }).catch(() => {});
		}
		await direct.close();
	});

	async function setupHarness(
		factory: (typeof DRIVER_FACTORIES)[number],
		leaseDurationMs = LEASE_MS,
	) {
		const basin = `model-${Math.random().toString(36).slice(2, 10)}`;
		basins.push(basin);
		await direct.basins.create({
			basin,
			config: { createStreamOnAppend: true },
		});
		const proxy = await startTestProxy(endpoint!, process.env.S2_ACCESS_TOKEN!);
		proxies.push(proxy);
		const s2 = proxy.createClient();
		const driver = factory.create({ s2, basin, leaseDurationMs });
		return { basin, proxy, s2, driver };
	}

	async function s2Tail(basin: string, s2Name: string): Promise<number> {
		const handle = direct.basin(basin).stream(s2Name);
		try {
			const { tail } = await handle.checkTail();
			return tail.seqNum;
		} catch (err) {
			if (
				err instanceof ServerError &&
				(err.hasErrorCode("stream_not_found") || err.status === 404)
			) {
				return 0;
			}
			throw err;
		} finally {
			await handle.close();
		}
	}

	async function waitForTailAtLeast(
		basin: string,
		s2Name: string,
		minSeq: number,
	): Promise<number> {
		let seq = 0;
		await vi.waitFor(
			async () => {
				seq = await s2Tail(basin, s2Name);
				expect(seq).toBeGreaterThanOrEqual(minSeq);
			},
			{ timeout: 5_000, interval: 25 },
		);
		return seq;
	}

	async function appendTrim(
		basin: string,
		s2Name: string,
		trimPoint: number,
	): Promise<void> {
		const handle = direct.basin(basin).stream(s2Name);
		try {
			await handle.append(AppendInput.create([AppendRecord.trim(trimPoint)]));
		} finally {
			await handle.close();
		}
	}

	async function expireAllRecords(
		basin: string,
		s2Name: string,
	): Promise<void> {
		const handle = direct.basin(basin).stream(s2Name);
		try {
			const { tail } = await handle.checkTail();
			let trimmedUpTo = tail.seqNum + 1;
			await handle.append(AppendInput.create([AppendRecord.trim(trimmedUpTo)]));
			await vi.waitFor(
				async () => {
					const records = await handle
						.read({
							start: { from: { seqNum: 0 }, clamp: true },
							stop: { waitSecs: 0 },
						})
						.then(
							(b) => b.records,
							(e) => {
								if (e instanceof ReadUnwrittenError) return [];
								throw e;
							},
						);
					const nonTrims = records.filter(
						(r) =>
							!(
								r.headers.length === 1 &&
								r.headers[0]![0] === "" &&
								r.headers[0]![1] === "trim"
							),
					);
					if (nonTrims.length > 0) {
						// A concurrent reap or terminal fence can land at or after the
						// initial trim point; advance the trim past it instead of polling.
						const needed = nonTrims[nonTrims.length - 1]!.seqNum + 1;
						if (needed > trimmedUpTo) {
							trimmedUpTo = needed;
							await handle.append(
								AppendInput.create([AppendRecord.trim(trimmedUpTo)]),
							);
						}
					}
					expect(nonTrims).toEqual([]);
				},
				{ timeout: 5_000, interval: 25 },
			);
		} finally {
			await handle.close();
		}
	}

	async function deleteStream(basin: string, s2Name: string): Promise<void> {
		const requestDelete = async () => {
			await direct
				.basin(basin)
				.streams.delete({ stream: s2Name })
				.catch((err: unknown) => {
					if (
						err instanceof ServerError &&
						(err.hasErrorCode("stream_not_found") ||
							err.hasErrorCode("stream_deletion_pending") ||
							err.status === 404)
					) {
						return;
					}
					throw err;
				});
		};
		await requestDelete();
		await vi.waitFor(
			async () => {
				const handle = direct.basin(basin).stream(s2Name);
				try {
					const { tail } = await handle.checkTail();
					// On a createStreamOnAppend basin, a concurrent reader's conditional
					// reap POST can fail with 412 while still auto-creating an empty
					// stream right after deletion; delete it again if so.
					if (tail.seqNum === 0) {
						await requestDelete();
					}
					throw new Error("still exists");
				} catch (err) {
					if (
						err instanceof ServerError &&
						(err.hasErrorCode("stream_not_found") || err.status === 404)
					) {
						return;
					}
					throw err;
				} finally {
					await handle.close();
				}
			},
			{ timeout: 5_000, interval: 25 },
		);
	}

	// -------------------------------------------------------------------------
	// 1. Deterministic cross-integration protocol scenarios (every driver)
	// -------------------------------------------------------------------------
	describe.each(DRIVER_FACTORIES)("$name: protocol invariants", (factory) => {
		it("recovers from lost claim ack and bare 412 claim/data resends, including >32 KiB escaped and >1 MiB emoji payloads", async () => {
			const { basin, proxy, driver } = await setupHarness(factory);
			try {
				const oracle = new StreamOracle();
				const streamId = "fault-recovery";

				// Arm lost ack on the claim fence (A1, A3, I3).
				const lostClaim = proxy.dropNextAck({
					method: "POST",
					path: /\/records(?:\?|$)/,
					bodyIncludes: '"fence"',
				});
				const started = await driver.startWriter(streamId, 1);
				expect(started.status).toBe("claimed");
				if (started.status !== "claimed") return;
				await lostClaim.hit;

				const gen: ModelGeneration = {
					id: 1,
					emitted: [],
					status: "active",
					expired: false,
					lastActivityAt: Date.now(),
					writer: started.writer,
				};
				oracle.addGeneration(gen);

				const small = "alpha";
				const escaped32k = `\u001b`.repeat(36 * 1024);
				const multiMiB = `start-${"🚀".repeat(280_000)}-end`;

				// Emit small chunk with a bare 412 resend (A8, I2).
				const bareResend = proxy.resendNextAppend({
					method: "POST",
					path: /\/records(?:\?|$)/,
					bodyIncludes: "alpha",
				});
				gen.emitted.push(small);
				await started.writer.emit(0, small);
				await bareResend.hit;

				// Emit >32 KiB JSON-escaped payload and >1 MiB multi-byte UTF-8 payload (A7),
				// then drop the ACK on the terminal end- fence too (I2, I7).
				gen.emitted.push(escaped32k, multiMiB);
				await started.writer.emit(1, escaped32k);
				await started.writer.emit(2, multiMiB);
				const lostEnd = proxy.dropNextAck({
					method: "POST",
					path: /\/records(?:\?|$)/,
					bodyIncludes: "end-",
				});
				await started.writer.finish();
				await lostEnd.hit;
				gen.status = "ended";

				// Verify via initial reader (when present) or a fresh read.
				const readerHandle =
					started.initialReader ??
					(await driver.openReader(streamId, "join", {
						includeEnded: true,
						targetGenId: 1,
					}));
				expect(readerHandle).not.toBeNull();
				const tracked: TrackedReader = {
					handle: readerHandle!,
					expectedGenId: driver.layout === "session" ? undefined : 1,
					lastIdx: undefined,
					lastGenId: undefined,
					partialStart: false,
				};
				const items = await readerHandle!.drain(10_000);
				oracle.verifyItems(tracked, items, `${driver.name} fault-recovery`);
				const chunks = items.filter((i) => i.kind === "chunk");
				expect(chunks).toHaveLength(3);
				expect(driver.persistErrors).toEqual([]);
			} finally {
				await driver.close();
			}
		}, 20_000);

		it("handles concurrent claim races via proxy barrier without double-claiming or spinning", async () => {
			const { proxy, driver } = await setupHarness(factory);
			try {
				const streamId = "race-absent";
				// Hold Writer A's first append (seq 0 claim) so Writer B wins the absent stream.
				const held = proxy.holdNext({
					method: "POST",
					path: /\/records(?:\?|$)/,
					bodyIncludes: '"fence"',
				});
				const writerAPromise = driver.startWriter(streamId, 1, {
					delivery: "replay",
				});
				await held.arrived;

				// Writer B claims while A is paused at seq 0.
				const writerB = await driver.startWriter(streamId, 2, {
					delivery: "replay",
				});
				expect(writerB.status).toBe("claimed");
				if (writerB.status !== "claimed") return;

				if (driver.layout === "shared" || driver.layout === "session") {
					// Finish Writer B before releasing A: A must re-observe and claim G1 at new tail!
					await writerB.writer.emit(0, "from-B");
					await writerB.writer.finish();
					held.release();
					const writerA = await writerAPromise;
					expect(writerA.status).toBe("claimed");
					if (writerA.status === "claimed") {
						await writerA.writer.emit(0, "from-A");
						await writerA.writer.finish();
					}
				} else {
					// Keep Writer B active: A must observe in-use (never double-claim).
					held.release();
					const writerA = await writerAPromise;
					expect(writerA.status).toBe("in-use");
					await writerB.writer.emit(0, "from-B");
					await writerB.writer.finish();
				}
			} finally {
				await driver.close();
			}
		}, 15_000);

		it("does not double-claim when a claim commits unseen and stop() lands before retry", async () => {
			const { basin, proxy, driver } = await setupHarness(factory);
			try {
				const streamId = "lost-claim-then-stop";
				const s2Name = driver.s2StreamName(streamId);

				// 1. Let claim commit on s2-lite, then drop its 200 reply.
				const dropped = proxy.dropNextAck({
					method: "POST",
					path: /\/records(?:\?|$)/,
					bodyIncludes: '"fence"',
				});
				// 2. Hold the SDK's retry of that claim until stop() finishes!
				const retryHeld = proxy.holdNext({
					method: "POST",
					path: /\/records(?:\?|$)/,
					bodyIncludes: '"fence"',
				});

				const claimPromise = driver.startWriter(streamId, 1, {
					delivery: "replay",
				});
				await dropped.hit;
				await retryHeld.arrived;

				// Stop the stream while the claim's retry is paused in flight.
				await driver.stop(streamId);
				const tailAfterStop = await s2Tail(basin, s2Name);

				// Release the retry: appendClaim sees the terminal fence, verifies its
				// own claim fence at seq 0, and returns claimed without starting a 2nd gen.
				retryHeld.release();
				const result = await claimPromise;
				if (driver.layout === "run") {
					// TanStack appends RUN_STARTED right after claim; cancelRun wrote s2-cancel
					// so the run either claims or sees cancel cleanly without double-claiming.
					expect(["claimed", "in-use"]).toContain(result.status);
					if (result.status === "claimed") await result.writer.forceCleanup();
				} else {
					expect(result.status).toBe("claimed");
					if (result.status === "claimed") {
						await result.writer.emit(0, "should-be-fenced");
						await result.writer.finish();
					}
					// The stop must stand: no second generation claimed after the stop!
					expect(await s2Tail(basin, s2Name)).toBe(tailAfterStop);
				}
			} finally {
				await driver.close();
			}
		}, 15_000);

		it("reclaims expired streams (except TanStack runs) and fails closed on expired readers", async () => {
			const { basin, proxy, driver } = await setupHarness(factory);
			try {
				const streamId = "expiry-reclaim";
				const s2Name = driver.s2StreamName(streamId);

				const first = await driver.startWriter(streamId, 1, {
					delivery: "replay",
				});
				expect(first.status).toBe("claimed");
				if (first.status !== "claimed") return;
				await first.writer.emit(0, "old-gen");
				await first.writer.finish();

				await expireAllRecords(basin, s2Name);

				// Probes and resume/replay must fail closed on expired streams (R7, I5).
				const expiredProbe = await driver.probe(streamId);
				if (expiredProbe.kind === "generic") {
					expect(expiredProbe.value).toBeNull();
				}
				if (driver.layout !== "run") {
					const expiredReader = await driver.openReader(
						streamId,
						driver.layout === "single" ? "resume" : "replay",
						{ includeEnded: false },
					);
					expect(expiredReader).toBeNull();
				}

				// Generic lazy reader pulled after expiry must error with "expired", not hang (R2).
				if (first.initialReader && first.initialReader.kind === "lazy") {
					const item = await first.initialReader.pullOne(3_000);
					expect(item?.kind).toBe("error");
					if (item?.kind === "error") {
						expect(String(item.error)).toMatch(/expired/i);
					}
				}

				// Reclaim after expiry: single/shared/session succeed; TanStack run IDs never reuse.
				const second = await driver.startWriter(streamId, 2);
				if (driver.layout === "run") {
					expect(second.status).toBe("in-use");
				} else {
					expect(second.status).toBe("claimed");
					if (second.status === "claimed") {
						await second.writer.emit(0, "new-gen");
						await second.writer.finish();
						if (second.initialReader) {
							const items = await second.initialReader.drain(5_000);
							const chunks = items.filter((i) => i.kind === "chunk");
							expect(chunks).toHaveLength(1);
							expect(chunks[0]!.genId).toBe(2);
							expect(chunks[0]!.payload).toBe("new-gen");
						}
					}
				}

				// Delete-and-recreate while a single-generation reader's socket is cut
				// must fail closed on reconnect instead of leaking the new incarnation (A5, I5, D4).
				if (driver.layout !== "run" && driver.layout !== "session") {
					const recId = "recreate-after-cut";
					const recS2Name = driver.s2StreamName(recId);
					const g1 = await driver.startWriter(recId, 10, {
						delivery: "replay",
					});
					expect(g1.status).toBe("claimed");
					if (g1.status !== "claimed") return;
					const readerG1 = await driver.openReader(
						recId,
						driver.layout === "single" ? "resume" : "replay",
						{ targetGenId: 10 },
					);
					expect(readerG1).not.toBeNull();
					proxy.cutActiveReads();
					await g1.writer.emit(0, "incarnation-1");
					await g1.writer.finish();
					await deleteStream(basin, recS2Name);

					const g2 = await driver.startWriter(recId, 11, {
						delivery: "replay",
					});
					expect(g2.status).toBe("claimed");
					if (g2.status !== "claimed") return;
					await g2.writer.emit(0, "incarnation-2");
					await g2.writer.finish();

					const items = await readerG1!.drain(5_000);
					const leaked = items.filter(
						(i) => i.kind === "chunk" && i.genId !== 10,
					);
					expect(leaked).toEqual([]);
					await readerG1!.cancel();
				}
			} finally {
				await driver.close();
			}
		}, 15_000);

		it("keeps readers and writers healthy across foreign trims, idle heartbeats, stops, and reader reaping", async () => {
			const { basin, driver } = await setupHarness(factory, 450);
			try {
				const streamId = "liveness-and-stop";
				const s2Name = driver.s2StreamName(streamId);

				// 1. Foreign trim(0) mid-generation must not break writer or reader (I9).
				const started = await driver.startWriter(streamId, 1, {
					delivery: "replay",
				});
				expect(started.status).toBe("claimed");
				if (started.status !== "claimed") return;
				await started.writer.emit(0, "before-trim");
				await waitForTailAtLeast(basin, s2Name, 2);

				const readerKind =
					driver.layout === "run"
						? "join"
						: driver.layout === "single"
							? "resume"
							: "replay";
				const reader = await driver.openReader(streamId, readerKind, {
					targetGenId: 1,
				});
				expect(reader).not.toBeNull();
				const firstItem = await reader!.pullOne(3_000);
				expect(firstItem?.kind).toBe("chunk");
				if (firstItem?.kind === "chunk") {
					expect(firstItem.payload).toBe("before-trim");
				}

				// Foreign trim(0) while both writer and reader are active (I9).
				await appendTrim(basin, s2Name, 0);

				// Wait > 1.5x lease while writer is idle and reader is open:
				// writer heartbeats keep the lease alive so reader must NOT reap (I8).
				expect(driver.capabilities.heartbeats).toBe(true);
				await sleep(750);

				// Writer must still be alive and skip past the foreign trim cleanly (I8, I9).
				await started.writer.emit(1, "after-idle-and-trim");
				const secondItem = await reader!.pullOne(3_000);
				expect(secondItem?.kind).toBe("chunk");
				if (secondItem?.kind === "chunk") {
					expect(secondItem.payload).toBe("after-idle-and-trim");
				}

				// Stop while writer is idle: writer source aborts promptly (I12).
				const stopped = await driver.stop(streamId);
				if (driver.name !== "generic") {
					expect(stopped).toBe(true);
				}
				await vi.waitFor(() => expect(started.writer.isAborted()).toBe(true), {
					timeout: 3_000,
					interval: 30,
				});
				// Reader must terminate after stop (I6).
				const tail = await reader!.drain(5_000);
				expect(tail.at(-1)?.kind).toBe("done");
				await started.writer.waitSettled(3_000);
				await started.writer.forceCleanup();

				// Second stop when idle must be a no-op (6.4, I7).
				const tailAfterFirstStop = await s2Tail(basin, s2Name);
				const secondStop = await driver.stop(streamId);
				if (driver.name !== "generic") {
					expect(secondStop).toBe(false);
				}
				expect(await s2Tail(basin, s2Name)).toBe(tailAfterFirstStop);

				// Stopping a missing stream: no-op for generic/chat; pre-start cancel for TanStack (6.4).
				const missingId = "never-created-stream";
				const missingStop = await driver.stop(missingId);
				if (driver.layout === "run") {
					expect(missingStop).toBe(true);
					// A producer starting after pre-start cancelRun must see in-use (6.4).
					const afterCancel = await driver.startWriter(missingId, 99);
					expect(afterCancel.status).toBe("in-use");
				} else {
					if (driver.name !== "generic") {
						expect(missingStop).toBe(false);
					}
					expect(await s2Tail(basin, driver.s2StreamName(missingId))).toBe(0);
				}

				// Reader reaping of crashed writer after lease expires (6.6, I6, I7).
				expect(driver.capabilities.readerReaping).toBe(true);
				const crashModes =
					driver.layout === "run"
						? ([false, true] as const)
						: ([false] as const);
				for (const afterFinalChunk of crashModes) {
					const crashedId = `reap-${afterFinalChunk ? "final" : "mid"}`;
					const crashedS2Name = driver.s2StreamName(crashedId);
					const w = await driver.startWriter(crashedId, 10, {
						delivery: "replay",
					});
					expect(w.status).toBe("claimed");
					if (w.status !== "claimed") return;
					await w.writer.emit(0, "partial");
					await waitForTailAtLeast(basin, crashedS2Name, 2);
					await w.writer.crash({ afterFinalChunk });

					await sleep(550);
					// Two concurrent readers racing to reap must both terminate with a single reap (I7).
					const [reaper1, reaper2] = await Promise.all([
						driver.openReader(crashedId, readerKind, { targetGenId: 10 }),
						driver.openReader(crashedId, readerKind, { targetGenId: 10 }),
					]);
					expect(reaper1).not.toBeNull();
					expect(reaper2).not.toBeNull();
					let reaped1: ReaderItem[];
					let reaped2: ReaderItem[];
					try {
						[reaped1, reaped2] = await Promise.all([
							reaper1!.drain(5_000),
							reaper2!.drain(5_000),
						]);
					} finally {
						await Promise.all([
							reaper1?.cancel().catch(() => {}),
							reaper2?.cancel().catch(() => {}),
						]);
					}
					for (const reapedItems of [reaped1, reaped2]) {
						expect(reapedItems.some((i) => i.kind === "chunk")).toBe(true);
						if (driver.name === "generic") {
							// Generic streams end with an error- fence -> reader errors (R5).
							expect(reapedItems.at(-1)?.kind).toBe("error");
						} else {
							const hasError = reapedItems.some(
								(i) => i.kind === "error-chunk",
							);
							expect(hasError).toBe(!afterFinalChunk);
							expect(reapedItems.at(-1)?.kind).toBe("done");
						}
					}
					expect(driver.persistErrors).toEqual([]);
				}
			} finally {
				await driver.close();
			}
		}, 25_000);

		it("enforces demand-driven reads and aborts S2 read sessions on cancel (R10 / I11)", async () => {
			const { proxy, driver } = await setupHarness(factory);
			try {
				const streamId = "backpressure-cancel";
				const started = await driver.startWriter(streamId, 1, {
					delivery: "response",
				});
				expect(started.status).toBe("claimed");
				if (started.status !== "claimed") return;

				// Unread initial reader must not open an S2 read session until pulled (R10).
				const readsBeforeEmit = proxy.requests.filter(
					(r) =>
						r.method === "GET" && r.isSse && /\/records(?:\?|$)/.test(r.url),
				).length;
				for (let i = 0; i < 6; i += 1) {
					await started.writer.emit(i, `chunk-${i}`);
				}
				await started.writer.finish();
				if (started.initialReader) {
					const readsWhileUnread = proxy.requests.filter(
						(r) =>
							r.method === "GET" && r.isSse && /\/records(?:\?|$)/.test(r.url),
					).length;
					expect(readsWhileUnread).toBe(readsBeforeEmit);
					await started.initialReader.cancel();
				}

				// Start a second active stream, open a reader, pull 1 chunk, then cancel:
				// the underlying S2 read session must abort promptly (I11).
				const liveId = "cancel-active";
				const w2 = await driver.startWriter(liveId, 2, { delivery: "replay" });
				expect(w2.status).toBe("claimed");
				if (w2.status !== "claimed") return;
				await w2.writer.emit(0, "first");
				const reader = await driver.openReader(
					liveId,
					driver.layout === "run"
						? "join"
						: driver.layout === "single"
							? "resume"
							: "replay",
					{ targetGenId: 2 },
				);
				expect(reader).not.toBeNull();
				const first = await reader!.pullOne(3_000);
				expect(first?.kind).toBe("chunk");
				await reader!.cancel();
				await vi.waitFor(() => expect(proxy.activeReads).toBe(0), {
					timeout: 3_000,
					interval: 25,
				});
				await w2.writer.finish();
			} finally {
				await driver.close();
			}
		}, 15_000);

		it("encodes stream incarnation in chat session cursors and restarts on delete-and-recreate (D2)", async () => {
			if (factory.name !== "chat:session") return;
			const { basin, driver } = await setupHarness(factory);
			expect(driver.capabilities.incarnationCursors).toBe(true);
			try {
				const streamId = "session-incarnation";
				const s2Name = driver.s2StreamName(streamId);

				// Incarnation 1: emit 3 chunks and capture cursor after chunk 1.
				const g1 = await driver.startWriter(streamId, 1, {
					delivery: "response",
				});
				expect(g1.status).toBe("claimed");
				if (g1.status !== "claimed") return;
				await g1.writer.emit(0, "inc1-a");
				await g1.writer.emit(1, "inc1-b");
				await g1.writer.emit(2, "inc1-c");
				await g1.writer.finish();

				const inc1Items = await g1.initialReader!.drain(5_000);
				const inc1Chunks = inc1Items.filter((i) => i.kind === "chunk");
				expect(inc1Chunks).toHaveLength(3);
				const cursorAfterFirst = inc1Chunks[0]!.cursor;
				expect(cursorAfterFirst).toMatch(/^[0-9a-f]{16}:\d+$/);
				const inc1Id = cursorAfterFirst!.split(":")[0]!;

				// Replaying same incarnation from cursorAfterFirst delivers only chunks 1 & 2.
				const sameInc = await driver.openReader(streamId, "replay", {
					from: cursorAfterFirst,
				});
				expect(sameInc).not.toBeNull();
				const sameIncChunks = (await sameInc!.drain(5_000)).filter(
					(i) => i.kind === "chunk",
				);
				expect(sameIncChunks.map((c) => c.payload)).toEqual([
					"inc1-b",
					"inc1-c",
				]);

				// Delete and recreate with 5 chunks (so cursorAfterFirst's seqNum <= tail!).
				await deleteStream(basin, s2Name);
				const g2 = await driver.startWriter(streamId, 2, {
					delivery: "replay",
				});
				expect(g2.status).toBe("claimed");
				if (g2.status !== "claimed") return;
				for (let i = 0; i < 5; i += 1) {
					await g2.writer.emit(i, `inc2-${i}`);
				}
				await g2.writer.finish();

				// Reconnecting with incarnation 1's cursor MUST restart at chunk 0 of incarnation 2!
				const recreated = await driver.openReader(streamId, "replay", {
					from: cursorAfterFirst,
				});
				expect(recreated).not.toBeNull();
				const recreatedChunks = (await recreated!.drain(5_000)).filter(
					(i) => i.kind === "chunk",
				);
				expect(recreatedChunks.map((c) => c.payload)).toEqual([
					"inc2-0",
					"inc2-1",
					"inc2-2",
					"inc2-3",
					"inc2-4",
				]);
				expect(recreatedChunks[0]!.cursor).toMatch(/^[0-9a-f]{16}:\d+$/);
				expect(recreatedChunks[0]!.cursor!.split(":")[0]).not.toBe(inc1Id);

				// Live session tab must also reap a crashed writer and keep streaming the next turn (6.6).
				const liveId = "session-live-reap";
				const liveHarness = await setupHarness(factory, 400);
				try {
					const liveReader = await liveHarness.driver.openReader(
						liveId,
						"live",
					);
					expect(liveReader).not.toBeNull();
					const w1 = await liveHarness.driver.startWriter(liveId, 1, {
						delivery: "replay",
					});
					expect(w1.status).toBe("claimed");
					if (w1.status !== "claimed") return;
					await w1.writer.emit(0, "live-before-crash");
					await waitForTailAtLeast(liveHarness.basin, liveId, 2);
					const item1 = await liveReader!.pullOne(3_000);
					expect(item1?.kind).toBe("chunk");
					await w1.writer.crash();

					// Live reader reaps G1 after lease expiry and delivers its error chunk.
					const reapedItem = await liveReader!.pullOne(3_000);
					expect(reapedItem?.kind).toBe("error-chunk");

					// Next generation starts and streams right through the same live tab!
					const w2 = await liveHarness.driver.startWriter(liveId, 2, {
						delivery: "replay",
					});
					expect(w2.status).toBe("claimed");
					if (w2.status !== "claimed") return;
					await w2.writer.emit(0, "live-after-reap");
					await w2.writer.finish();
					const item2 = await liveReader!.pullOne(3_000);
					expect(item2?.kind).toBe("chunk");
					if (item2?.kind === "chunk") {
						expect(item2.genId).toBe(2);
						expect(item2.payload).toBe("live-after-reap");
					}
					await liveReader!.cancel();
				} finally {
					await liveHarness.driver.close();
				}
			} finally {
				await driver.close();
			}
		}, 20_000);
	});

	// -------------------------------------------------------------------------
	// 2. Seeded randomized state-machine walk across every driver
	// -------------------------------------------------------------------------
	const seedsToRun = [...new Set([...PINNED_SEEDS, SEED])];

	describe.each(seedsToRun)(
		"randomized state-machine walk (seed %i)",
		(runSeed) => {
			it.each(DRIVER_FACTORIES)(
				"$name upholds I1–I12 across randomized interleavings",
				async (factory) => {
					const rng = mulberry32(
						runSeed ^
							Array.from(factory.name).reduce(
								(acc, ch) => (acc * 31 + ch.charCodeAt(0)) >>> 0,
								0x9e3779b9,
							),
					);
					const pick = <T>(arr: readonly T[]): T =>
						arr[Math.floor(rng() * arr.length)]!;

					const { basin, proxy, driver } = await setupHarness(factory, 350);
					const oracle = new StreamOracle();
					const history: string[] = [];
					let streamSeq = 0;
					let streamId = `s-${streamSeq}`;
					let savedSessionCursor: string | undefined;
					const ctx = () =>
						`driver=${driver.name} seed=${runSeed} history=[${history.join(" -> ")}]`;

					const s2Name = () => driver.s2StreamName(streamId);

					try {
						const STEPS = 28;
						for (let step = 0; step < STEPS; step++) {
							proxy.clearRules();
							const cur = oracle.current();
							const hasActive = cur?.status === "active";
							const hasCrashed = cur?.status === "crashed";
							const openReaders = oracle.readers.filter(
								(r) => !r.handle.closed,
							);

							// Build weighted set of meaningful actions for the current state.
							const actions: string[] = [];
							actions.push("start_writer", "start_writer");
							if (hasActive) {
								actions.push(
									"emit_chunk",
									"emit_chunk",
									"emit_chunk",
									"finish_writer",
									"fail_writer",
									"stop",
								);
								if (
									driver.capabilities.claimTakeover ||
									driver.capabilities.readerReaping
								) {
									actions.push("crash_writer");
								}
								if (driver.capabilities.requestIdRejoin && cur.requestId) {
									actions.push("rejoin_request_id");
								}
							}
							if (hasCrashed) {
								actions.push("wait_lease", "wait_lease");
							}
							if (oracle.exists) {
								actions.push("open_reader", "open_reader", "probe");
								if (!hasActive || driver.capabilities.skipsForeignTrims) {
									actions.push("foreign_trim");
								}
								if (!hasActive) {
									actions.push("expire_records", "delete_stream");
								}
							}
							if (openReaders.length > 0) {
								actions.push("pull_reader", "pull_reader", "cancel_reader");
								if (openReaders.length > 1) actions.push("cut_reads");
							}

							const action = pick(actions);

							if (action === "start_writer") {
								// TanStack run IDs are never reused across deleted/recreated runs;
								// rotate once deleted (or occasionally after end to test fresh runs),
								// while still retrying existing run IDs to verify duplicate rejection.
								if (
									driver.layout === "run" &&
									((!oracle.exists && cur !== undefined) ||
										(cur !== undefined &&
											cur.status !== "active" &&
											rng() < 0.7))
								) {
									streamId = `s-${++streamSeq}`;
									oracle.exists = false;
									oracle.generations = [];
								}

								const genId = oracle.nextGenId;
								const requestId =
									driver.capabilities.requestIdRejoin && rng() < 0.5
										? `req-${genId}`
										: undefined;
								const delivery = rng() < 0.5 ? "response" : "replay";
								const faultRoll = rng();
								const fault =
									faultRoll < 0.2
										? "dropAck"
										: faultRoll < 0.35
											? "resend"
											: "none";

								if (fault === "dropAck") {
									proxy.dropNextAck({
										method: "POST",
										path: /\/records(?:\?|$)/,
										bodyIncludes: '"fence"',
									});
								} else if (fault === "resend") {
									proxy.resendNextAppend({
										method: "POST",
										path: /\/records(?:\?|$)/,
										bodyIncludes: '"fence"',
									});
								}

								const claimOrResume = driver.name === "generic" && rng() < 0.35;
								history.push(
									`start(G${genId},${delivery},${fault}${claimOrResume ? ",orResume" : ""})`,
								);
								const res = await driver.startWriter(streamId, genId, {
									requestId,
									delivery,
									claimOrResume,
								});

								const leaseElapsed =
									cur !== undefined && Date.now() - cur.lastActivityAt >= 350;
								const canClaim =
									!oracle.exists ||
									!cur ||
									(driver.layout !== "run" &&
										cur.expired &&
										(cur.status !== "active" && cur.status !== "crashed"
											? true
											: leaseElapsed)) ||
									((driver.layout === "shared" ||
										driver.layout === "session") &&
										(cur.status === "ended" ||
											cur.status === "errored" ||
											cur.status === "stopped" ||
											(cur.status === "crashed" && leaseElapsed)));

								if (res.status === "claimed") {
									// I1 & I3: must never claim over a live active generation within lease!
									if (hasActive && !leaseElapsed) {
										throw new Error(
											`${ctx()}: claimed G${genId} while G${cur!.id} was active within lease`,
										);
									}
									oracle.nextGenId += 1;
									oracle.exists = true;
									if (
										cur &&
										(cur.status === "active" || cur.status === "crashed")
									) {
										cur.status = "stopped";
									}
									oracle.addGeneration({
										id: genId,
										requestId,
										emitted: [],
										status: "active",
										expired: false,
										lastActivityAt: Date.now(),
										writer: res.writer,
									});
									if (res.initialReader) {
										oracle.readers.push({
											handle: res.initialReader,
											expectedGenId:
												driver.layout === "session" ? undefined : genId,
											lastIdx: undefined,
											lastGenId: undefined,
											partialStart: false,
										});
									}
								} else if (res.status === "rejoined") {
									if (res.reader) {
										oracle.readers.push({
											handle: res.reader,
											expectedGenId:
												driver.layout === "session" ? undefined : cur?.id,
											lastIdx: undefined,
											lastGenId: undefined,
											partialStart: false,
										});
									}
								} else if (res.status === "in-use") {
									// If the stream was definitely absent, a claim (even with lost ack) must not return in-use!
									if (!oracle.exists && canClaim) {
										throw new Error(
											`${ctx()}: claim on absent stream returned in-use`,
										);
									}
								}
							} else if (action === "rejoin_request_id" && cur?.requestId) {
								history.push(`rejoin(${cur.requestId})`);
								const res = await driver.startWriter(streamId, 999, {
									requestId: cur.requestId,
									delivery: rng() < 0.5 ? "response" : "replay",
								});
								expect(res.status, ctx()).toBe("rejoined");
								if (res.status === "rejoined" && res.reader) {
									oracle.readers.push({
										handle: res.reader,
										expectedGenId:
											driver.layout === "session" ? undefined : cur.id,
										lastIdx: undefined,
										lastGenId: undefined,
										partialStart: false,
									});
								}
							} else if (action === "emit_chunk" && cur?.writer) {
								const idx = cur.emitted.length;
								const large = rng() < 0.12;
								const payload = large
									? `big-${idx}-${"x".repeat(40 * 1024)}`
									: `m-${step}-${idx}`;
								const fault = rng() < 0.15 ? "resend" : "none";
								if (fault === "resend") {
									proxy.resendNextAppend({
										method: "POST",
										path: /\/records(?:\?|$)/,
									});
								}
								history.push(
									`emit(G${cur.id}:C${idx}${large ? ",40k" : ""},${fault})`,
								);
								cur.emitted.push(payload);
								await cur.writer.emit(idx, payload);
								cur.lastActivityAt = Date.now();
							} else if (action === "finish_writer" && cur?.writer) {
								history.push(`finish(G${cur.id})`);
								await cur.writer.finish();
								cur.status = "ended";
								cur.lastActivityAt = Date.now();
							} else if (action === "fail_writer" && cur?.writer) {
								history.push(`fail(G${cur.id})`);
								await cur.writer.fail(`err-${step}`);
								cur.status = "errored";
								cur.lastActivityAt = Date.now();
							} else if (action === "crash_writer" && cur?.writer) {
								const afterFinal = driver.layout === "run" && rng() < 0.4;
								history.push(`crash(G${cur.id}${afterFinal ? ",final" : ""})`);
								await cur.writer.crash({ afterFinalChunk: afterFinal });
								cur.status = "crashed";
								cur.crashedAfterFinal = afterFinal;
								cur.lastActivityAt = Date.now();
							} else if (action === "stop" && cur) {
								history.push(`stop(G${cur.id})`);
								const res = await driver.stop(streamId);
								if (
									driver.capabilities.stopConditionalOnActive &&
									hasActive &&
									driver.name !== "generic"
								) {
									expect(res, ctx()).toBe(true);
								}
								if (hasActive) {
									cur.status = "stopped";
									cur.lastActivityAt = Date.now();
									await cur.writer?.waitSettled(2_000);
								}
							} else if (action === "open_reader") {
								const kind =
									driver.layout === "run"
										? "join"
										: driver.layout === "session" && rng() < 0.35
											? "live"
											: driver.layout === "single"
												? "resume"
												: "replay";
								const includeEnded = driver.name === "generic" && rng() < 0.5;
								const from =
									driver.layout === "run" && rng() < 0.3
										? "now"
										: driver.capabilities.incarnationCursors &&
												savedSessionCursor &&
												rng() < 0.35
											? savedSessionCursor
											: undefined;
								history.push(
									`openReader(${kind}${includeEnded ? ",ended" : ""}${from ? `,from=${from}` : ""})`,
								);
								const reader = await driver.openReader(streamId, kind, {
									includeEnded,
									from,
									targetGenId: cur?.id,
								});
								if (reader) {
									oracle.readers.push({
										handle: reader,
										expectedGenId:
											driver.layout === "session" ? undefined : cur?.id,
										lastIdx: undefined,
										lastGenId: undefined,
										partialStart: from !== undefined,
									});
								}
							} else if (action === "pull_reader" && openReaders.length > 0) {
								const r = pick(openReaders);
								history.push(`pull(${r.handle.id})`);
								const item = await r.handle.pullOne(250);
								if (item) {
									if (
										driver.capabilities.incarnationCursors &&
										item.kind === "chunk" &&
										item.cursor
									) {
										savedSessionCursor = item.cursor;
									}
									oracle.verifyItems(r, [item], ctx());
								}
							} else if (action === "cancel_reader" && openReaders.length > 0) {
								const r = pick(openReaders);
								history.push(`cancel(${r.handle.id})`);
								await r.handle.cancel();
							} else if (action === "cut_reads") {
								const n = proxy.cutActiveReads();
								history.push(`cutReads(${n})`);
							} else if (action === "probe") {
								history.push("probe");
								const res = await driver.probe(streamId);
								if (res.kind === "snapshot") {
									const tmp: TrackedReader = {
										handle: {
											id: "snapshot",
											kind: "join",
											targetGenId: cur?.id,
											seen: [],
											closed: true,
											pullOne: async () => null,
											drain: async () => [],
											cancel: async () => {},
										},
										expectedGenId: cur?.id,
										lastIdx: undefined,
										lastGenId: undefined,
										partialStart: false,
									};
									oracle.verifyItems(tmp, res.items, ctx());
								}
							} else if (action === "foreign_trim") {
								history.push("trim(0)");
								await appendTrim(basin, s2Name(), 0).catch(() => {});
							} else if (action === "expire_records") {
								history.push("expire");
								await expireAllRecords(basin, s2Name());
								for (const g of oracle.generations) g.expired = true;
							} else if (action === "delete_stream") {
								history.push("delete");
								await deleteStream(basin, s2Name());
								oracle.incarnation += 1;
								oracle.exists = false;
								for (const g of oracle.generations) g.expired = true;
							} else if (action === "wait_lease") {
								history.push("waitLease");
								await sleep(420);
								if (
									cur &&
									cur.status === "crashed" &&
									driver.capabilities.readerReaping
								) {
									const reapKind =
										driver.layout === "run"
											? "join"
											: driver.layout === "single"
												? "resume"
												: "replay";
									const reaper = await driver.openReader(streamId, reapKind, {
										targetGenId: cur.id,
									});
									if (reaper) {
										const items = await reaper.drain(5_000);
										const tmp: TrackedReader = {
											handle: reaper,
											expectedGenId:
												driver.layout === "session" ? undefined : cur.id,
											lastIdx: undefined,
											lastGenId: undefined,
											partialStart: false,
										};
										oracle.verifyItems(tmp, items, ctx());
										cur.status = cur.crashedAfterFinal ? "ended" : "errored";
									}
								}
							}
						}

						// Quiescence: close any remaining active writer and verify open non-live readers terminate cleanly.
						proxy.clearRules();
						const finalGen = oracle.current();
						if (finalGen?.status === "active" && finalGen.writer) {
							await finalGen.writer.finish();
							finalGen.status = "ended";
						}
						for (const g of oracle.allGenerations.values()) {
							if (g.status === "crashed" && g.writer) {
								await g.writer.forceCleanup();
							}
						}
						for (const r of oracle.readers) {
							if (r.handle.closed) continue;
							if (r.handle.kind === "live") {
								await r.handle.cancel();
								continue;
							}
							// Readers on expired/deleted streams may fail with expired or close; must never hang (I6).
							const items = await r.handle.drain(5_000).catch((err) => {
								throw new Error(`${ctx()} [quiescence]: ${String(err)}`, {
									cause: err,
								});
							});
							oracle.verifyItems(r, items, `${ctx()} [quiescence]`);
						}
					} finally {
						for (const r of oracle.readers) {
							await r.handle.cancel().catch(() => {});
						}
						for (const g of oracle.allGenerations.values()) {
							await g.writer?.forceCleanup().catch(() => {});
						}
						await driver.close();
					}
				},
				30_000,
			);
		},
	);
});
