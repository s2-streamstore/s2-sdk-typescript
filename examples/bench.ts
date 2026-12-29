import { createHash } from "node:crypto";
import { createHistogram, type RecordableHistogram } from "node:perf_hooks";
import { setImmediate, setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import {
	AppendRecord,
	type ReadRecord,
	S2,
	S2Environment,
	type S2Stream,
	type TimingConfig,
} from "@s2-dev/streamstore";

const MiB = 1024 * 1024;
const maxPending = 262_144;
const { values, positionals } = parseArgs({
	allowPositionals: true,
	options: {
		help: { type: "boolean", short: "h" },
		"storage-class": { type: "string", short: "c" },
		"record-size": { type: "string", short: "b", default: "8192" },
		"target-mibps": { type: "string", short: "t", default: "1" },
		duration: { type: "string", short: "d", default: "60s" },
		warmup: { type: "string", default: "0s" },
		"catchup-delay": { type: "string", short: "w", default: "20s" },
		linger: { type: "string" },
	},
});

if (values.help || positionals.length !== 1) {
	console.log(`Usage: bun run bench <basin> [options]
  -c, --storage-class   Temporary stream storage class (basin default)
  -b, --record-size     Metered bytes per record (8192)
  -t, --target-mibps    Target write rate in MiB/s (1)
  -d, --duration        Measurement duration (60s)
      --warmup          Additional time before latency sampling (0s)
  -w, --catchup-delay   Delay before replaying the stream (20s)
      --linger          Producer linger (0ms up to 200 records/s, else 5ms)
Durations accept ms, s, m, or h (including compounds like 1m30s). Set
S2_ACCESS_TOKEN and optionally both S2_ACCOUNT_ENDPOINT and S2_BASIN_ENDPOINT.`);
	process.exit(values.help ? 0 : 1);
}

const unitMillis: Record<string, number> = {
	ms: 1,
	s: 1000,
	m: 60_000,
	h: 3_600_000,
};

function millis(value: string): number {
	const parts = [...value.matchAll(/(\d+)(ms|s|m|h)/g)];
	if (!parts.length || parts.map((m) => m[0]).join("") !== value) {
		throw new Error(`Invalid duration: ${value}`);
	}
	let total = 0;
	for (const [, amount, unit] of parts) {
		total += Number(amount) * unitMillis[unit!]!;
	}
	if (!Number.isSafeInteger(total) || total > 2_147_483_647) {
		throw new Error(`Invalid duration: ${value}`);
	}
	return total;
}

const basinName = positionals[0]!.replace(/^s2:\/\//, "");
const recordSize = Number(values["record-size"]);
const target = Number(values["target-mibps"]);
if (!Number.isInteger(recordSize) || recordSize < 128 || recordSize >= MiB)
	throw new Error("Record size must be between 128 and 1048575 bytes");
if (!Number.isSafeInteger(target) || target < 1)
	throw new Error("Target MiB/s must be a positive integer");
const duration = millis(values.duration);
if (!duration) throw new Error("Duration must be positive");
const warmup = millis(values.warmup);
const catchupDelay = millis(values["catchup-delay"]);
// Keep sequence zero through replay. Allow 15 minutes for the two
// five-minute read timeouts and producer shutdown.
const retentionSecs = Math.max(
	3600,
	Math.ceil((warmup + duration + catchupDelay) / 1000) + 15 * 60,
);
const recordsPerSecond = (target * MiB) / recordSize;
const lingerMillis =
	values.linger === undefined
		? recordsPerSecond <= 200
			? 0
			: 5
		: millis(values.linger);

// Use Bun's native XXH3 when available (matching `s2 bench`), falling back to
// SHA-256 truncated to 64 bits so the script also runs on Node.js.
const hash64: (input: Uint8Array) => bigint =
	typeof Bun !== "undefined" && typeof Bun.hash?.xxHash3 === "function"
		? (input) => Bun.hash.xxHash3(input)
		: (input) => createHash("sha256").update(input).digest().readBigUInt64BE(0);

// Fast deterministic PRNG (xorshift32) to avoid per-record OS CSPRNG syscalls.
function fillPseudoRandom(target: Uint8Array, seed: number): number {
	let s = seed | 0 || 0x9e3779b9;
	const words = new Uint32Array(
		target.buffer,
		target.byteOffset,
		Math.floor(target.byteLength / 4),
	);
	for (let i = 0; i < words.length; i++) {
		s ^= s << 13;
		s ^= s >>> 17;
		s ^= s << 5;
		words[i] = s >>> 0;
	}
	for (let i = words.length * 4; i < target.byteLength; i++) {
		s ^= s << 13;
		s ^= s >>> 17;
		s ^= s << 5;
		target[i] = s & 0xff;
	}
	return s;
}

// Match s2 bench: hash(previous hash in big endian || body), stored in a
// "hash" header. The metered size includes 8 bytes plus 2 per header.
const hashName = Buffer.from("hash");
const bodySize = recordSize - 8 - 2 - hashName.length - 8;

class Chain {
	count = 0;
	hash = 0n;
	private prngState = 0x12345678;
	private input = Buffer.alloc(8 + bodySize);

	private advance() {
		this.input.writeBigUInt64BE(this.hash);
		this.hash = hash64(this.input);
		this.count++;
	}

	next() {
		const body = this.input.subarray(8);
		this.prngState = fillPseudoRandom(body, this.prngState);
		this.advance();
		const hash = Buffer.alloc(8);
		hash.writeBigUInt64BE(this.hash);
		return AppendRecord.bytes({ body, headers: [[hashName, hash]] });
	}

	verify({ seqNum, body, headers }: ReadRecord<"bytes">) {
		if (
			seqNum !== this.count ||
			body.length !== bodySize ||
			headers.length !== 1 ||
			!hashName.equals(headers[0][0])
		)
			throw new Error(`Unexpected record at ${seqNum}, expected ${this.count}`);
		this.input.set(body, 8);
		this.advance();
		const hash = Buffer.from(headers[0][1]);
		if (hash.length !== 8 || hash.readBigUInt64BE() !== this.hash)
			throw new Error(`Hash mismatch at ${seqNum}`);
	}

	check(expected: Chain) {
		if (this.count !== expected.count || this.hash !== expected.hash)
			throw new Error(
				`Read verification failed (${this.count} read, ${expected.count} written)`,
			);
	}
}

function nanos(ms: number) {
	// Histograms require positive integer nanoseconds.
	return Math.max(1, Math.round(ms * 1e6));
}

function stats(h: RecordableHistogram) {
	if (!h.count) {
		return { min: "-", p50: "-", p90: "-", p99: "-", max: "-" };
	}
	const ms = (ns: number) => (ns / 1e6).toFixed(3);
	return {
		min: ms(h.min),
		p50: ms(h.percentile(50)),
		p90: ms(h.percentile(90)),
		p99: ms(h.percentile(99)),
		max: ms(h.max),
	};
}

function timings(cutoff: number) {
	const toSend = createHistogram();
	const ackTotal = createHistogram();
	const ackWire = createHistogram();
	const e2eTotal = createHistogram();
	const e2eWire = createHistogram();
	const appends = new Map<number, { submittedAt: number; sentAt: number }>();
	const reads = new Map<number, number>();
	let lastWarmupSeq = -1;
	let waited = 0;
	let droppedE2e = 0;
	let duplicateSeq: number | undefined;

	// A live read can beat its ack. Join post-warmup records by sequence number
	// in either order, including across split batches and the warmup boundary.
	function match(submittedAt: number, sentAt: number, receivedAt: number) {
		e2eTotal.record(nanos(receivedAt - submittedAt));
		e2eWire.record(nanos(receivedAt - sentAt));
	}

	const timing: TimingConfig = {
		onAppend({ records, sentAt, ackedAt }) {
			for (const { seqNum, submittedAt, acceptedAt } of records ?? []) {
				if (submittedAt < cutoff) {
					lastWarmupSeq = Math.max(lastWarmupSeq, seqNum);
					reads.delete(seqNum);
					continue;
				}
				toSend.record(nanos(sentAt - submittedAt));
				ackTotal.record(nanos(ackedAt - submittedAt));
				ackWire.record(nanos(ackedAt - sentAt));
				if (acceptedAt > submittedAt) waited++;
				const receivedAt = reads.get(seqNum);
				if (receivedAt !== undefined) {
					reads.delete(seqNum);
					match(submittedAt, sentAt, receivedAt);
				} else if (appends.has(seqNum)) {
					duplicateSeq ??= seqNum;
				} else if (appends.size < maxPending) {
					appends.set(seqNum, { submittedAt, sentAt });
				} else {
					droppedE2e++;
				}
			}
		},
		onRead({ seqNumRanges, receivedAt }) {
			for (const { start, end } of seqNumRanges) {
				for (let seqNum = start; seqNum < end; seqNum++) {
					if (seqNum <= lastWarmupSeq) continue;
					const append = appends.get(seqNum);
					if (append) {
						appends.delete(seqNum);
						match(append.submittedAt, append.sentAt, receivedAt);
					} else if (reads.has(seqNum)) {
						duplicateSeq ??= seqNum;
					} else if (reads.size < maxPending) {
						reads.set(seqNum, receivedAt);
					} else {
						droppedE2e++;
					}
				}
			}
		},
	};

	return {
		timing,
		report(maxScheduleLagMs: number) {
			// The SDK isolates observer exceptions. Check completeness outside callbacks.
			if (duplicateSeq !== undefined) {
				throw new Error(`Duplicate timing event at seqNum ${duplicateSeq}`);
			}
			if (!ackTotal.count) throw new Error("No records submitted after warmup");
			if (toSend.count !== ackTotal.count || ackWire.count !== ackTotal.count) {
				throw new Error(
					`Incomplete append timings (${toSend.count}/${ackTotal.count})`,
				);
			}
			if (
				droppedE2e === 0 &&
				(e2eTotal.count !== ackTotal.count ||
					e2eWire.count !== ackTotal.count ||
					appends.size > 0 ||
					reads.size > 0)
			) {
				throw new Error(
					`Incomplete end-to-end timings: matched ${e2eTotal.count} of ${ackTotal.count} records (pending appends=${appends.size}, reads=${reads.size})`,
				);
			}
			console.log(
				`Latency in ms (ack n=${ackTotal.count}, e2e n=${e2eTotal.count}, ${waited} waited for capacity, max schedule lag ${maxScheduleLagMs.toFixed(1)}ms)`,
			);
			if (droppedE2e > 0) {
				console.warn(
					`Warning: skipped ${droppedE2e} end-to-end correlation entries after pending map hit ${maxPending}`,
				);
			}
			console.table({
				"Submit to send": stats(toSend),
				"Ack total": stats(ackTotal),
				"Ack wire": stats(ackWire),
				"End-to-end total": stats(e2eTotal),
				"End-to-end wire": stats(e2eWire),
			});
		},
	};
}

function throughput(label: string, records: number, start: number) {
	const seconds = (performance.now() - start) / 1000;
	const rate = records / seconds;
	console.log(
		`${label}: ${((rate * recordSize) / MiB).toFixed(2)} MiB/s, ${rate.toFixed(0)} records/s (${records} records in ${seconds.toFixed(2)}s)`,
	);
}

async function run(stream: S2Stream, controller: AbortController) {
	const { signal } = controller;
	const written = new Chain();
	const read = new Chain();
	let done = false;
	let maxScheduleLagMs = 0;
	let drainTimeout: ReturnType<typeof setTimeout> | undefined;

	// Placeholder cutoff updated once the live read session is open and warm.
	let timingState!: ReturnType<typeof timings>;
	const live = stream.withTiming({
		onAppend: (ev) => timingState?.timing.onAppend?.(ev),
		onRead: (ev) => timingState?.timing.onRead?.(ev),
	});

	try {
		const session = await live.readBatchSession(
			{ start: { from: { seqNum: 0 } } },
			{ as: "bytes", signal },
		);
		// Establish the live read stream before starting the benchmark clock so
		// initial e2e samples (especially with --warmup 0s) do not include setup.
		for await (const _ of session.untilCaughtUp()) {
			// Empty temporary stream catches up on the initial tail heartbeat.
		}
		const reader = session.getReader();

		const start = performance.now();
		const deadline = start + warmup + duration;
		timingState = timings(start + warmup);

		async function write() {
			const producer = await live.producer({ lingerMillis }, { signal });
			while (performance.now() < deadline) {
				const due = start + (written.count * 1000) / recordsPerSecond;
				const now = performance.now();
				const delay = Math.min(deadline, due) - now;
				if (delay > 0) {
					await sleep(Math.ceil(delay), undefined, { signal });
					continue;
				}
				const lag = now - due;
				if (now >= start + warmup && lag > maxScheduleLagMs) {
					maxScheduleLagMs = lag;
				}
				await producer.submit(written.next());
				// Let sockets and timers run even when permanently behind target.
				if (written.count % 256 === 0) await setImmediate();
			}
			await producer.close();
			signal.throwIfAborted();
			throughput("Write (incl. warmup)", written.count, start);
			done = true;
			// Wake an already caught-up reader blocked on the next batch.
			if (read.count === written.count) await reader.cancel();
			else
				drainTimeout = setTimeout(
					() => controller.abort(new Error("Live read timed out")),
					300_000,
				);
		}

		async function readLive() {
			while (!done || read.count < written.count) {
				const batch = await reader.read();
				if (batch.done) {
					if (!done) throw new Error("Live read ended before writer closed");
					break;
				}
				for (const record of batch.value.records) read.verify(record);
			}
			throughput("Read (incl. warmup)", read.count, start);
		}

		try {
			await Promise.all([write(), readLive()]);
		} catch (error) {
			controller.abort(error);
			throw error;
		} finally {
			clearTimeout(drainTimeout);
			await reader.cancel().catch(() => {});
		}
		read.check(written);
		timingState.report(maxScheduleLagMs);

		// Keep `live` open across catch-up so the HTTP/2 connection pool stays warm,
		// matching `s2 bench`.
		await sleep(catchupDelay, undefined, { signal });
		const replay = new Chain();
		const catchup = await stream.readBatchSession(
			{ start: { from: { seqNum: 0 } }, stop: { waitSecs: 0 } },
			{
				as: "bytes",
				signal: AbortSignal.any([signal, AbortSignal.timeout(300_000)]),
			},
		);
		const replayStart = performance.now();
		for await (const batch of catchup) {
			for (const record of batch.records) replay.verify(record);
		}
		replay.check(written);
		throughput("Catchup", replay.count, replayStart);
	} finally {
		await Promise.allSettled([live.close(), stream.close()]);
	}
}

const { accessToken, endpoints } = S2Environment.parse();
if (!accessToken) throw new Error("Set S2_ACCESS_TOKEN");
const s2 = new S2({
	accessToken,
	endpoints,
	retry: { appendRetryPolicy: "noSideEffects" },
});
const basin = s2.basin(basinName);
const stream = `bench/${crypto.randomUUID()}`;
const controller = new AbortController();
const interrupted = new Error("Interrupted");
process.once("SIGINT", () => controller.abort(interrupted));
try {
	console.log(`Creating temporary stream s2://${basinName}/${stream}`);
	await basin.streams.create({
		stream,
		config: {
			storageClass: values["storage-class"],
			retentionPolicy: { ageSecs: retentionSecs },
			deleteOnEmpty: { minAgeSecs: 60 },
			timestamping: { mode: "arrival" },
		},
	});
	let benchError: unknown;
	try {
		console.log(
			`Target ${target} MiB/s, ${recordSize} bytes, ${lingerMillis}ms linger, ${warmup}ms warmup + ${duration}ms`,
		);
		await run(basin.stream(stream), controller);
	} catch (error) {
		if (controller.signal.reason === interrupted) {
			console.error("Interrupted, deleting temporary stream");
			process.exitCode = 130;
		} else {
			benchError = error;
			throw error;
		}
	} finally {
		try {
			await basin.streams.delete({ stream });
		} catch (deleteError) {
			if (
				benchError === undefined &&
				controller.signal.reason !== interrupted
			) {
				throw deleteError;
			}
			console.error(
				`Failed to delete temporary stream ${stream}:`,
				deleteError,
			);
		}
	}
} finally {
	s2.close();
}
