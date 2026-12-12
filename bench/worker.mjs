// Runs one benchmark workload against one build of the SDK and prints its
// result as a line of JSON. Started by run.mjs, once per measurement.
//
//   node bench/worker.mjs <path to dist/esm/index.js> <workload> <transport>
import { randomBytes } from "node:crypto";
import { pathToFileURL } from "node:url";

const [sdkPath, workload, transport] = process.argv.slice(2);
const sdk = await import(pathToFileURL(sdkPath).href);
const { S2, AppendInput, AppendRecord } = sdk;

const endpoint = process.env.S2_ACCOUNT_ENDPOINT;
if (!endpoint) throw new Error("set S2_ACCOUNT_ENDPOINT");
const s2 = new S2({
	accessToken: process.env.S2_ACCESS_TOKEN ?? "test",
	endpoints: {
		account: endpoint,
		basin: process.env.S2_BASIN_ENDPOINT ?? endpoint,
	},
});
const basinName = process.env.S2_BENCH_BASIN;
const basin = s2.basin(basinName);
const SCALE = Number(process.env.S2_BENCH_SCALE || 1);
const SESSIONS = Number(process.env.S2_BENCH_SESSIONS || 8);

// Random bodies do not compress, so the bytes sent are the bytes generated.
const bodies = (count, bytes) =>
	Array.from({ length: count }, () => new Uint8Array(randomBytes(bytes)));
const batchOf = (records) =>
	AppendInput.create(records.map((body) => AppendRecord.bytes({ body })));

async function newStream() {
	const name = `bench-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
	await basin.streams.create({ stream: name });
	return {
		name,
		stream: basin.stream(name, { forceTransport: transport }),
	};
}

// Fills a stream outside the timed part of a read workload.
async function fill(stream, records, bytes) {
	const session = await stream.appendSession();
	const acks = [];
	for (let sent = 0; sent < records; sent += 500) {
		const ticket = await session.submit(
			batchOf(bodies(Math.min(500, records - sent), bytes)),
		);
		acks.push(ticket.ack());
	}
	await Promise.all(acks);
	await session.close();
}

// The producer is built differently before and after the spec conformity
// change; the workload itself is the same.
async function openProducer(stream, options) {
	if (typeof stream.producer === "function") return stream.producer(options);
	return new sdk.Producer(
		new sdk.BatchTransform(options),
		await stream.appendSession(),
	);
}

const percentile = (sorted, p) =>
	sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))];

/** Times `run` and reports wall time, CPU time and the highest memory use. */
async function measure(run) {
	let peakRss = 0;
	const sampler = setInterval(() => {
		peakRss = Math.max(peakRss, process.memoryUsage.rss());
	}, 20);
	const cpuStart = process.cpuUsage();
	const start = performance.now();
	const extra = await run();
	const wallMs = performance.now() - start;
	const cpu = process.cpuUsage(cpuStart);
	clearInterval(sampler);
	peakRss = Math.max(peakRss, process.memoryUsage.rss());
	return {
		wallMs,
		cpuMs: (cpu.user + cpu.system) / 1000,
		peakRssMb: peakRss / 2 ** 20,
		...extra,
	};
}

const latencies = (samples) => {
	const sorted = [...samples].sort((a, b) => a - b);
	return { p50Ms: percentile(sorted, 0.5), p99Ms: percentile(sorted, 0.99) };
};

const workloads = {
	// One record per request, one request at a time.
	"unary-append": async () => {
		const { stream } = await newStream();
		const count = 1500 * SCALE;
		const inputs = bodies(count, 1024).map((body) => batchOf([body]));
		const result = await measure(async () => {
			const samples = [];
			for (const input of inputs) {
				const start = performance.now();
				await stream.append(input);
				samples.push(performance.now() - start);
			}
			return latencies(samples);
		});
		return { ...result, units: count, bytes: count * 1024 };
	},

	// 100 records per request, one request at a time.
	"unary-read": async () => {
		const { stream } = await newStream();
		const requests = 400 * SCALE;
		await fill(stream, 20_000, 1024);
		const result = await measure(async () => {
			const samples = [];
			for (let i = 0; i < requests; i++) {
				const start = performance.now();
				const batch = await stream.read(
					{
						start: { from: { seqNum: (i * 100) % 19_900 } },
						stop: { limits: { count: 100 } },
					},
					{ as: "bytes" },
				);
				if (batch.records.length !== 100) throw new Error("short read");
				samples.push(performance.now() - start);
			}
			return latencies(samples);
		});
		return { ...result, units: requests * 100, bytes: requests * 100 * 1024 };
	},

	// Batches of 100 records of 1 KiB through one append session, submitted
	// as fast as the session accepts them.
	"append-session": async () => {
		const { stream } = await newStream();
		const batches = 400 * SCALE;
		const inputs = Array.from({ length: batches }, () =>
			batchOf(bodies(100, 1024)),
		);
		const result = await measure(async () => {
			const session = await stream.appendSession();
			const samples = [];
			const acks = [];
			for (const input of inputs) {
				const start = performance.now();
				const ticket = await session.submit(input);
				acks.push(
					ticket.ack().then(() => samples.push(performance.now() - start)),
				);
			}
			await Promise.all(acks);
			await session.close();
			return latencies(samples);
		});
		return { ...result, units: batches * 100, bytes: batches * 100 * 1024 };
	},

	// The same batches at 50 per second (about 5 MiB/s), below what either
	// transport can carry, so the session's unacked window never fills.
	"append-session-paced": async () => {
		const { stream } = await newStream();
		const batches = 100 * SCALE;
		const inputs = Array.from({ length: batches }, () =>
			batchOf(bodies(100, 1024)),
		);
		const result = await measure(async () => {
			const session = await stream.appendSession();
			const samples = [];
			const acks = [];
			const begin = performance.now();
			for (const [index, input] of inputs.entries()) {
				const due = begin + index * 20;
				const wait = due - performance.now();
				if (wait > 0) await new Promise((r) => setTimeout(r, wait));
				// Timed from when the batch was due, so a late submit counts.
				const ticket = await session.submit(input);
				acks.push(
					ticket.ack().then(() => samples.push(performance.now() - due)),
				);
			}
			await Promise.all(acks);
			await session.close();
			return latencies(samples);
		});
		return { ...result, units: batches * 100, bytes: batches * 100 * 1024 };
	},

	// Small records submitted one at a time, so the cost per record shows.
	producer: async () => {
		const { stream } = await newStream();
		const count = 100_000 * SCALE;
		const records = bodies(count, 100).map((body) =>
			AppendRecord.bytes({ body }),
		);
		const result = await measure(async () => {
			const producer = await openProducer(stream, {
				lingerDurationMillis: 5,
				maxBatchRecords: 1000,
			});
			const acks = [];
			for (const record of records) {
				const ticket = await producer.submit(record);
				acks.push(ticket.ack());
			}
			await Promise.all(acks);
			await producer.close();
			return {};
		});
		return { ...result, units: count, bytes: count * 100 };
	},

	// One read session over records of 1 KiB that are already stored.
	"read-session": async () => {
		const { stream } = await newStream();
		const count = 100_000 * SCALE;
		await fill(stream, count, 1024);
		const result = await measure(async () => {
			const session = await stream.readSession(
				{ start: { from: { seqNum: 0 } }, stop: { limits: { count } } },
				{ as: "bytes" },
			);
			let seen = 0;
			for await (const record of session) {
				if (record.seqNum !== seen) throw new Error("out of order");
				seen++;
			}
			if (seen !== count) throw new Error(`read ${seen} of ${count}`);
			return {};
		});
		return { ...result, units: count, bytes: count * 1024 };
	},

	// 8 streams written and then read at once from one client, which is
	// what shares connections.
	"sessions-8": async () => {
		const streams = await Promise.all(
			Array.from({ length: SESSIONS }, () => newStream()),
		);
		const batches = 60 * SCALE;
		const inputs = streams.map(() =>
			Array.from({ length: batches }, () => batchOf(bodies(100, 1024))),
		);
		const count = batches * 100;
		const result = await measure(async () => {
			await Promise.all(
				streams.map(async ({ stream }, index) => {
					const session = await stream.appendSession();
					const acks = [];
					for (const input of inputs[index]) {
						const ticket = await session.submit(input);
						acks.push(ticket.ack());
					}
					await Promise.all(acks);
					await session.close();
				}),
			);
			await Promise.all(
				streams.map(async ({ stream }) => {
					const session = await stream.readSession(
						{ start: { from: { seqNum: 0 } }, stop: { limits: { count } } },
						{ as: "bytes" },
					);
					let seen = 0;
					for await (const _record of session) seen++;
					if (seen !== count) throw new Error(`read ${seen} of ${count}`);
				}),
			);
			return {};
		});
		// Each record is written once and read once.
		return { ...result, units: SESSIONS * count * 2, bytes: SESSIONS * count * 1024 * 2 };
	},
};

const run = workloads[workload];
if (!run) throw new Error(`unknown workload ${workload}`);
const result = await run();
console.log(JSON.stringify(result));
process.exit(0);
