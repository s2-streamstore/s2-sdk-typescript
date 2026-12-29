import { randomFillSync } from "node:crypto";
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
Durations accept ms, s or m. Set S2_ACCESS_TOKEN and optionally both
S2_ACCOUNT_ENDPOINT and S2_BASIN_ENDPOINT.`);
	process.exit(values.help ? 0 : 1);
}

function millis(value: string) {
	const match = /^(\d+)(ms|s|m)$/.exec(value);
	const ms =
		match &&
		Number(match[1]) * (match[2] === "m" ? 60000 : match[2] === "s" ? 1000 : 1);
	if (ms === null || ms > 2147483647)
		throw new Error(`Invalid duration: ${value}`);
	return ms;
}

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

// Match s2 bench: XXH3(previous hash in big endian || body), stored in a
// "hash" header. The metered size includes 8 bytes plus 2 per header.
const hashName = Buffer.from("hash");
const bodySize = recordSize - 8 - 2 - hashName.length - 8;

class Chain {
	count = 0;
	hash = 0n;
	private input = Buffer.alloc(8 + bodySize);

	private advance() {
		this.input.writeBigUInt64BE(this.hash);
		this.hash = Bun.hash.xxHash3(this.input);
		this.count++;
	}

	next() {
		const body = randomFillSync(this.input.subarray(8));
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
	let matched = 0;
	let waited = 0;
	let overflow = false;

	// A live read can beat its ack. Join by sequence number in either order,
	// including across split batches and the warmup boundary.
	function match(submittedAt: number, sentAt: number, receivedAt: number) {
		matched++;
		if (submittedAt < cutoff) return;
		e2eTotal.record(nanos(receivedAt - submittedAt));
		e2eWire.record(nanos(receivedAt - sentAt));
	}

	const timing: TimingConfig = {
		onAppend({ records, sentAt, ackedAt }) {
			for (const { seqNum, submittedAt, acceptedAt } of records ?? []) {
				if (submittedAt >= cutoff) {
					toSend.record(nanos(sentAt - submittedAt));
					ackTotal.record(nanos(ackedAt - submittedAt));
					ackWire.record(nanos(ackedAt - sentAt));
					if (acceptedAt > submittedAt) waited++;
				}
				const receivedAt = reads.get(seqNum);
				if (receivedAt !== undefined) {
					reads.delete(seqNum);
					match(submittedAt, sentAt, receivedAt);
				} else if (appends.size < maxPending)
					appends.set(seqNum, { submittedAt, sentAt });
				else overflow = true;
			}
		},
		onRead({ seqNumRanges, receivedAt }) {
			for (const { start, end } of seqNumRanges) {
				for (let seqNum = start; seqNum < end; seqNum++) {
					const append = appends.get(seqNum);
					if (append) {
						appends.delete(seqNum);
						match(append.submittedAt, append.sentAt, receivedAt);
					} else if (reads.size < maxPending) reads.set(seqNum, receivedAt);
					else overflow = true;
				}
			}
		},
	};

	return {
		timing,
		report(count: number) {
			// The SDK isolates observer exceptions. Check completeness outside callbacks.
			if (overflow)
				throw new Error(
					`Timing correlation exceeded ${maxPending} pending records`,
				);
			if (
				matched !== count ||
				appends.size ||
				reads.size ||
				[toSend, ackWire, e2eTotal, e2eWire].some(
					(h) => h.count !== ackTotal.count,
				)
			)
				throw new Error(
					`Incomplete timings: matched ${matched} of ${count} records`,
				);
			if (!ackTotal.count) throw new Error("No records submitted after warmup");
			console.log(
				`Latency in ms (n=${ackTotal.count}, ${waited} waited for capacity)`,
			);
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
	const start = performance.now();
	const deadline = start + warmup + duration;
	const { timing, report } = timings(start + warmup);
	const live = stream.withTiming(timing);
	const written = new Chain();
	const read = new Chain();
	let done = false;
	let drainTimeout: ReturnType<typeof setTimeout> | undefined;
	const session = await live.readBatchSession(
		{ start: { from: { seqNum: 0 } } },
		{ as: "bytes", signal },
	);
	const reader = session.getReader();

	async function write() {
		const producer = await live.producer({ lingerMillis }, { signal });
		while (performance.now() < deadline) {
			const due = start + (written.count * 1000) / recordsPerSecond;
			const delay = Math.min(deadline, due) - performance.now();
			if (delay > 0) {
				await sleep(Math.ceil(delay), undefined, { signal });
				continue;
			}
			await producer.submit(written.next());
			// Let sockets and timers run even when permanently behind target.
			if (written.count % 256 === 0) await setImmediate();
		}
		await producer.close();
		signal.throwIfAborted();
		throughput("Write", written.count, start);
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
		throughput("Read", read.count, start);
	}

	try {
		await Promise.all([write(), readLive()]);
	} catch (error) {
		controller.abort(error);
		throw error;
	} finally {
		clearTimeout(drainTimeout);
		await reader.cancel().catch(() => {});
		await live.close();
	}
	read.check(written);
	report(written.count);

	await sleep(catchupDelay, undefined, { signal });
	const replay = new Chain();
	const replayStart = performance.now();
	const catchup = await stream.readBatchSession(
		{ start: { from: { seqNum: 0 } }, stop: { waitSecs: 0 } },
		{
			as: "bytes",
			signal: AbortSignal.any([signal, AbortSignal.timeout(300_000)]),
		},
	);
	for await (const batch of catchup) {
		for (const record of batch.records) replay.verify(record);
	}
	replay.check(written);
	throughput("Catchup", replay.count, replayStart);
}

const { accessToken, endpoints } = S2Environment.parse();
if (!accessToken) throw new Error("Set S2_ACCESS_TOKEN");
const s2 = new S2({
	accessToken,
	endpoints,
	retry: { appendRetryPolicy: "noSideEffects" },
});
const basin = s2.basin(positionals[0]);
const stream = `bench/${crypto.randomUUID()}`;
const controller = new AbortController();
const interrupted = new Error("Interrupted");
process.once("SIGINT", () => controller.abort(interrupted));
try {
	console.log(`Creating temporary stream s2://${positionals[0]}/${stream}`);
	await basin.streams.create({
		stream,
		config: {
			storageClass: values["storage-class"],
			retentionPolicy: { ageSecs: retentionSecs },
			deleteOnEmpty: { minAgeSecs: 60 },
			timestamping: { mode: "arrival" },
		},
	});
	try {
		console.log(
			`Target ${target} MiB/s, ${recordSize} bytes, ${lingerMillis}ms linger, ${warmup}ms warmup + ${duration}ms`,
		);
		await run(basin.stream(stream), controller);
	} catch (error) {
		if (controller.signal.reason !== interrupted) throw error;
		console.error("Interrupted, deleting temporary stream");
		process.exitCode = 130;
	} finally {
		await basin.streams.delete({ stream });
	}
} finally {
	s2.close();
}
