// Runs writers and readers through a proxy that breaks connections, round
// after round, and checks after each round that nothing was lost, repeated,
// reordered or left hanging.
//
//   node soak/run.mjs [--minutes 60] [--seed N] [--streams 4] [--sdk <dir>]
//     [--rounds N] [--transports fetch,s2s] [--fail-fast]
//
// Needs a local s2-lite at S2_ACCOUNT_ENDPOINT and Node 22.18 or newer (or
// `bun soak/run.mjs` to run on Bun). `--sdk` is a built checkout
// (`bun run build:core`), by default this one, so the same soak can run
// against two versions of the SDK.
//
// Each round has its own seed, printed when the round fails. The seed fixes
// what the writers, readers and faults do, not how they interleave, so a
// failure may need its seed more than once to repeat:
//
//   node soak/run.mjs --seed <round seed> --rounds 1
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { startFaultProxy } from "../packages/streamstore/src/tests/faultProxy.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const flag = (name) => args.includes(`--${name}`);
const option = (name, fallback) => {
	const at = args.indexOf(`--${name}`);
	return at === -1 ? fallback : args[at + 1];
};

const sdkDir = path.resolve(option("sdk", path.join(here, "..")));
const sdk = await import(
	pathToFileURL(path.join(sdkDir, "packages/streamstore/dist/esm/index.js"))
		.href
);
const { S2, AppendInput, AppendRecord } = sdk;

const minutes = Number(option("minutes", "10"));
const maxRounds = Number(option("rounds", "Infinity"));
const baseSeed = Number(option("seed", String(Date.now() % 2 ** 31)));
const streamsPerRound = Number(option("streams", "4"));
const transports = option("transports", "fetch,s2s").split(",");
const failFast = flag("fail-fast");

const endpoint = process.env.S2_ACCOUNT_ENDPOINT;
if (!endpoint?.startsWith("http://")) {
	throw new Error("set S2_ACCOUNT_ENDPOINT to a local s2-lite (http://...)");
}
const accessToken = process.env.S2_ACCESS_TOKEN ?? "test";

const FAULT_WINDOW_MS = 6_000;
// A round that takes longer than this has a task that never finished.
const ROUND_TIMEOUT_MS = 120_000;
const RECORDS_PER_WRITER = 300;
const END = "end";
const FAULTS = ["reset", "stall", "truncate", "goAway"];
const POLICIES = ["all", "noSideEffects"];
const WRITERS = ["session", "producer", "unary"];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function mulberry32(seed) {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = a;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
	};
}
const pick = (random, items) => items[Math.floor(random() * items.length)];

// The producer is built differently before and after the spec conformity
// change.
async function openProducer(stream, options, requestOptions) {
	if (typeof stream.producer === "function") {
		return stream.producer(options, requestOptions);
	}
	return new sdk.Producer(
		new sdk.BatchTransform(options),
		await stream.appendSession(undefined, requestOptions),
	);
}

/**
 * Writes records with bodies `${writer}:${index}` until it has submitted
 * RECORDS_PER_WRITER of them. A failed session is replaced, and the writer
 * moves on to records it has not submitted yet. Now and then it closes or
 * aborts its session early, with appends still unacked.
 */
async function runWriter({ stream, kind, id, random, acked, faultsOn }) {
	let next = 0;
	const pending = [];
	const body = (index) => `${id}:${index}`;
	const recordAck = (first, count, ack) => {
		for (let k = 0; k < count; k++) {
			acked.set(body(first + k), ack.start.seqNum + k);
		}
	};
	const pace = () => sleep(faultsOn() ? 5 + random() * 30 : 0);

	while (next < RECORDS_PER_WRITER) {
		// How this session ends, if it does not fail first.
		const leave = pick(random, ["finish", "finish", "close", "abort"]);
		const leaveAt =
			leave === "finish"
				? RECORDS_PER_WRITER
				: next + 1 + Math.floor(random() * 80);
		const abort = new AbortController();
		let failed = false;
		const onReject = () => {
			failed = true;
		};

		if (kind === "unary") {
			while (next < Math.min(leaveAt, RECORDS_PER_WRITER)) {
				const first = next;
				const count = Math.min(
					1 + Math.floor(random() * 5),
					RECORDS_PER_WRITER - next,
				);
				next += count;
				const input = AppendInput.create(
					Array.from({ length: count }, (_, k) =>
						AppendRecord.string({ body: body(first + k) }),
					),
				);
				await stream.append(input).then(
					(ack) => recordAck(first, count, ack),
					() => {},
				);
				await pace();
			}
			continue;
		}

		const options = { signal: abort.signal };
		const session = await (
			kind === "producer"
				? openProducer(
						stream,
						{ lingerDurationMillis: 5, maxBatchRecords: 20 },
						options,
					)
				: stream.appendSession(undefined, options)
		).catch(() => undefined);
		if (!session) {
			await sleep(50);
			continue;
		}
		try {
			while (next < Math.min(leaveAt, RECORDS_PER_WRITER) && !failed) {
				const first = next;
				const count =
					kind === "producer"
						? 1
						: Math.min(1 + Math.floor(random() * 5), RECORDS_PER_WRITER - next);
				next += count;
				const ticket = await session.submit(
					kind === "producer"
						? AppendRecord.string({ body: body(first) })
						: AppendInput.create(
								Array.from({ length: count }, (_, k) =>
									AppendRecord.string({ body: body(first + k) }),
								),
							),
				);
				pending.push(
					ticket.ack().then(
						(ack) =>
							kind === "producer"
								? acked.set(
										body(first),
										// A method before the spec conformity change.
										typeof ack.seqNum === "function"
											? ack.seqNum()
											: ack.seqNum,
									)
								: recordAck(first, count, ack),
						onReject,
					),
				);
				await pace();
			}
		} catch {
			// The session failed; a new one takes over.
		}
		if (leave === "abort" && !failed) abort.abort();
		await session.close().catch(() => {});
	}
	// Every ack settles, whether its session finished, closed, aborted or
	// failed.
	await Promise.all(pending);
}

/**
 * Follows the stream until the end marker. A failed session is replaced by
 * one that starts after the last record seen. Now and then the reader leaves
 * a healthy session and opens another from where it stopped.
 */
async function runReader({ stream, random, seen, stopped }) {
	while (!stopped() && seen.at(-1)?.body !== END) {
		const leaveAfter = random() < 0.5 ? Infinity : 1 + Math.floor(random() * 200);
		let taken = 0;
		try {
			const session = await stream.readSession({
				start: { from: { seqNum: (seen.at(-1)?.seqNum ?? -1) + 1 } },
			});
			for await (const record of session) {
				seen.push({ seqNum: record.seqNum, body: record.body });
				taken++;
				if (stopped() || record.body === END || taken >= leaveAfter) break;
			}
		} catch {
			await sleep(50);
		}
	}
}

async function runStream({ direct, faulty, basin, seed, index, faultsOn }) {
	const random = mulberry32(seed ^ Math.imul(index + 1, 0x9e3779b9));
	const transport = pick(random, transports);
	const writerKinds = Array.from(
		{ length: 1 + Math.floor(random() * 2) },
		() => pick(random, WRITERS),
	);
	const readers = 1 + Math.floor(random() * 2);
	const name = `soak-${seed}-${index}`;
	const scenario = { stream: name, transport, writers: writerKinds, readers };

	await direct.basin(basin).streams.create({ stream: name });
	const stream = faulty.basin(basin).stream(name, { forceTransport: transport });
	const directStream = direct.basin(basin).stream(name);

	const acked = new Map();
	const seen = Array.from({ length: readers }, () => []);
	let stopped = false;
	const writers = writerKinds.map((kind, id) =>
		runWriter({
			stream,
			kind,
			id,
			random: mulberry32(seed ^ Math.imul(index * 16 + id + 1, 0x85ebca6b)),
			acked,
			faultsOn,
		}),
	);
	const reading = seen.map((records, id) =>
		runReader({
			stream,
			random: mulberry32(seed ^ Math.imul(index * 16 + id + 1, 0xc2b2ae35)),
			seen: records,
			stopped: () => stopped,
		}),
	);

	const problems = [];
	const within = async (what, promise, ms) => {
		let timer;
		const timedOut = await Promise.race([
			promise.then(() => false),
			new Promise((resolve) => {
				timer = setTimeout(() => resolve(true), ms);
			}),
		]);
		clearTimeout(timer);
		if (timedOut) problems.push(`${what} did not finish within ${ms / 1000}s`);
		return !timedOut;
	};

	await within("writers", Promise.all(writers), ROUND_TIMEOUT_MS);
	return {
		scenario,
		problems,
		async finish() {
			await directStream.append(
				AppendInput.create([AppendRecord.string({ body: END })]),
			);
			await within("readers", Promise.all(reading), 30_000);
			stopped = true;
			// Closing the stream ends a reader that never saw the marker.
			await within("stream.close()", stream.close(), 30_000);
			await within("readers after close", Promise.all(reading), 10_000);
		},
		async check() {
			// The truth, read without the proxy.
			const all = [];
			const { tail } = await directStream.checkTail();
			while (all.length < tail.seqNum) {
				const batch = await directStream.read({
					start: { from: { seqNum: all.length } },
				});
				for (const record of batch.records) all.push(record.body);
			}
			await directStream.close();

			const misplaced = [...acked].filter(
				([body, seqNum]) => all[seqNum] !== body,
			);
			if (misplaced.length > 0) {
				problems.push(
					`${misplaced.length} acked records are not stored where their ack said, first: ${JSON.stringify(
						misplaced[0],
					)} but that position holds ${JSON.stringify(all[misplaced[0][1]])}`,
				);
			}

			// Each writer's acked records are stored in the order it submitted
			// them.
			for (let id = 0; id < writerKinds.length; id++) {
				const positions = [...acked]
					.filter(([body]) => body.startsWith(`${id}:`))
					.sort(([a], [b]) => Number(a.split(":")[1]) - Number(b.split(":")[1]))
					.map(([, seqNum]) => seqNum);
				const outOfOrder = positions.findIndex(
					(seqNum, i) => i > 0 && seqNum <= positions[i - 1],
				);
				if (outOfOrder !== -1) {
					problems.push(
						`writer ${id} (${writerKinds[id]}): acked records are stored out of order at position ${positions[outOfOrder]}`,
					);
				}
			}

			const stored = all.filter((body) => body !== END);
			const repeats = stored.length - new Set(stored).size;
			if (repeats > 0 && this.policy === "noSideEffects") {
				const counts = new Map();
				for (const body of stored) counts.set(body, (counts.get(body) ?? 0) + 1);
				const example = [...counts].find(([, count]) => count > 1);
				problems.push(
					`${repeats} records are stored more than once under noSideEffects, first: ${example[0]}`,
				);
			}

			const expected = all
				.slice(0, all.indexOf(END) + 1)
				.map((body, seqNum) => ({ seqNum, body }));
			seen.forEach((records, id) => {
				const at = records.findIndex(
					(record, i) =>
						record.seqNum !== expected[i]?.seqNum ||
						record.body !== expected[i]?.body,
				);
				if (at !== -1) {
					problems.push(
						`reader ${id}: delivery ${at} was ${JSON.stringify(records[at])}, expected ${JSON.stringify(expected[at])} (previous: ${JSON.stringify(records[at - 1])})`,
					);
				} else if (records.length !== expected.length) {
					problems.push(
						`reader ${id}: saw ${records.length} records, ${expected.length} are stored up to the end marker`,
					);
				}
			});
			return { acked: acked.size, stored: all.length };
		},
	};
}

async function runRound({ direct, proxy, basin, seed }) {
	const random = mulberry32(seed);
	const policy = pick(random, POLICIES);
	const faulty = new S2({
		accessToken,
		endpoints: { account: proxy.origin, basin: proxy.origin },
		requestTimeoutMillis: 1_000,
		retry: {
			maxAttempts: 8,
			minBaseDelayMillis: 20,
			maxBaseDelayMillis: 100,
			appendRetryPolicy: policy,
		},
	});

	let faultsOn = true;
	const injected = [];
	const injectFaults = (async () => {
		const deadline = Date.now() + FAULT_WINDOW_MS;
		while (faultsOn && Date.now() < deadline) {
			await sleep(150 + random() * 500);
			const fault = pick(random, FAULTS);
			const duration = random();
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

	const streams = await Promise.all(
		Array.from({ length: streamsPerRound }, (_, index) =>
			runStream({
				direct,
				faulty,
				basin,
				seed,
				index,
				faultsOn: () => faultsOn,
			}),
		),
	);
	faultsOn = false;
	await injectFaults;
	await Promise.all(streams.map((stream) => stream.finish()));
	// A batch on a stalled connection can land after its writer gave up on
	// it, so the stored records are read once the proxy holds no connection.
	const leftOpen = proxy.reset();
	await sleep(200);

	const failures = [];
	let acked = 0;
	for (const stream of streams) {
		stream.policy = policy;
		acked += (await stream.check()).acked;
		if (stream.problems.length > 0) {
			failures.push({ ...stream.scenario, problems: stream.problems });
		}
	}
	return { policy, injected, failures, acked, leftOpen };
}

const url = new URL(endpoint);
const proxy = await startFaultProxy({
	host: url.hostname,
	port: Number(url.port || 80),
});
const direct = new S2({
	accessToken,
	endpoints: { account: endpoint, basin: endpoint },
});
const basin = `soak-${Date.now().toString(36)}`;
await direct.basins.create({ basin });

const runtime =
	typeof Bun !== "undefined" ? `Bun ${Bun.version}` : `Node ${process.version}`;
console.log(
	`soak: ${runtime}, SDK ${sdkDir}, seed ${baseSeed}, ${streamsPerRound} streams per round, ${
		Number.isFinite(maxRounds) ? `${maxRounds} rounds` : `${minutes} minutes`
	}`,
);

const heapMb = () => {
	globalThis.gc?.();
	return process.memoryUsage().heapUsed / 2 ** 20;
};
const resources = () => process.getActiveResourcesInfo?.().length ?? 0;
const started = Date.now();
const deadline = started + minutes * 60_000;
let rounds = 0;
let failedRounds = 0;
let acked = 0;
let faults = 0;
let baseline;
let stop = false;
process.on("SIGINT", () => {
	stop = true;
});

while (!stop && rounds < maxRounds && (Number.isFinite(maxRounds) || Date.now() < deadline)) {
	const seed = (baseSeed + rounds) % 2 ** 31;
	let result;
	try {
		result = await runRound({ direct, proxy, basin, seed });
	} catch (error) {
		result = {
			injected: [],
			acked: 0,
			failures: [{ problems: [`the round threw: ${error?.stack ?? error}`] }],
		};
	}
	rounds++;
	acked += result.acked;
	faults += result.injected.length;

	// The first rounds warm caches and pools; growth is measured from there.
	const usage = { heapMb: heapMb(), resources: resources() };
	if (rounds === 3) baseline = usage;
	if (baseline && usage.resources > baseline.resources + 50) {
		result.failures.push({
			problems: [
				`${usage.resources} timers and sockets are active, up from ${baseline.resources} after round 3`,
			],
		});
	}
	if (baseline && globalThis.gc && usage.heapMb > baseline.heapMb + 200) {
		result.failures.push({
			problems: [
				`the heap holds ${usage.heapMb.toFixed(0)} MiB after a collection, up from ${baseline.heapMb.toFixed(0)} MiB after round 3`,
			],
		});
	}

	if (result.failures.length > 0) {
		failedRounds++;
		const report = {
			seed,
			runtime,
			sdk: sdkDir,
			policy: result.policy,
			faults: result.injected,
			failures: result.failures,
		};
		mkdirSync(path.join(here, "failures"), { recursive: true });
		const file = path.join(here, "failures", `${seed}.json`);
		writeFileSync(file, `${JSON.stringify(report, null, "\t")}\n`);
		console.log(`\nFAILED round ${rounds}, seed ${seed} (${file})`);
		for (const failure of result.failures) {
			const { problems, ...scenario } = failure;
			if (scenario.stream) console.log(`  ${JSON.stringify(scenario)}`);
			for (const problem of problems) console.log(`    ${problem}`);
		}
		if (failFast) break;
	}
	if (rounds % 10 === 0 || result.failures.length > 0) {
		console.log(
			`${((Date.now() - started) / 60_000).toFixed(1)} min: ${rounds} rounds, ${failedRounds} failed, ${acked} records acked, ${faults} faults, heap ${usage.heapMb.toFixed(0)} MiB, ${usage.resources} active timers and sockets`,
		);
	}
}

await direct.basins.delete({ basin }).catch(() => {});
await proxy.close();
console.log(
	`\n${rounds} rounds in ${((Date.now() - started) / 60_000).toFixed(1)} min, ${acked} records acked, ${faults} faults injected: ${
		failedRounds === 0 ? "no failures" : `${failedRounds} rounds FAILED`
	}`,
);
process.exit(failedRounds === 0 ? 0 : 1);
