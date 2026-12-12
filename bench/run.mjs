// Compares builds of the SDK on the same workloads against a local s2-lite.
//
//   node bench/run.mjs --sdk main=<dir> --sdk pr=<dir> [--runs 5]
//     [--runtime node|bun] [--workloads a,b] [--transports fetch,s2s]
//
// Each <dir> is a checkout that has been built (`bun run build:core`). Runs
// of the builds alternate, so drift on the machine affects them equally, and
// the table shows the median run of each. Needs S2_ACCOUNT_ENDPOINT.
import { execFile } from "node:child_process";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);
const here = path.dirname(fileURLToPath(import.meta.url));

const args = process.argv.slice(2);
const option = (name, fallback) => {
	const values = [];
	for (let i = 0; i < args.length; i++) {
		if (args[i] === `--${name}`) values.push(args[++i]);
	}
	return values.length > 0 ? values : fallback;
};
const sdks = option("sdk", []).map((entry) => {
	const [label, dir] = entry.split("=");
	return {
		label,
		path: path.resolve(dir, "packages/streamstore/dist/esm/index.js"),
	};
});
if (sdks.length === 0) throw new Error("pass --sdk <label>=<checkout dir>");
const runs = Number(option("runs", ["5"])[0]);
const runtime = option("runtime", ["node"])[0];
const transports = option("transports", ["fetch,s2s"])[0].split(",");
const WORKLOADS = [
	"unary-append",
	"unary-read",
	"append-session",
	"append-session-paced",
	"producer",
	"read-session",
	"sessions-8",
];
const workloads = option("workloads", [WORKLOADS.join(",")])[0].split(",");
// Unary calls always go over `fetch`.
const usesTransport = (workload) => !workload.startsWith("unary-");

const endpoint = process.env.S2_ACCOUNT_ENDPOINT;
if (!endpoint) throw new Error("set S2_ACCOUNT_ENDPOINT to a local s2-lite");
const { S2 } = await import(pathToFileURL(sdks[0].path).href);
const s2 = new S2({
	accessToken: process.env.S2_ACCESS_TOKEN ?? "test",
	endpoints: { account: endpoint, basin: endpoint },
});
const basin = `bench-${Date.now().toString(36)}`;
await s2.basins.create({ basin });

const median = (values) =>
	[...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];

const rows = [];
try {
	for (const workload of workloads) {
		for (const transport of usesTransport(workload) ? transports : ["fetch"]) {
			const samples = Object.fromEntries(sdks.map((sdk) => [sdk.label, []]));
			for (let run = 0; run < runs; run++) {
				for (const sdk of sdks) {
					const { stdout } = await exec(
						runtime,
						[path.join(here, "worker.mjs"), sdk.path, workload, transport],
						{
							env: { ...process.env, S2_BENCH_BASIN: basin },
							maxBuffer: 2 ** 24,
						},
					);
					samples[sdk.label].push(JSON.parse(stdout.trim().split("\n").pop()));
					process.stderr.write(".");
				}
			}
			for (const sdk of sdks) {
				const all = samples[sdk.label];
				const of = (key) =>
					all[0][key] === undefined ? undefined : median(all.map((s) => s[key]));
				const wallMs = of("wallMs");
				rows.push({
					workload: usesTransport(workload)
						? `${workload} (${transport})`
						: workload,
					sdk: sdk.label,
					recordsPerSec: all[0].units / (wallMs / 1000),
					mibPerSec: all[0].bytes / 2 ** 20 / (wallMs / 1000),
					p50Ms: of("p50Ms"),
					p99Ms: of("p99Ms"),
					cpuMs: of("cpuMs"),
					peakRssMb: of("peakRssMb"),
					// Spread of the runs, to judge whether a difference is noise.
					spreadPct:
						((Math.max(...all.map((s) => s.wallMs)) -
							Math.min(...all.map((s) => s.wallMs))) /
							wallMs) *
						100,
				});
			}
		}
	}
} finally {
	await s2.basins.delete({ basin }).catch(() => {});
}
process.stderr.write("\n");

const format = (value, digits = 0) =>
	value === undefined ? "" : value.toFixed(digits);
const change = (value, base) =>
	value === undefined || base === undefined || value === base
		? ""
		: ` (${value > base ? "+" : ""}${(((value - base) / base) * 100).toFixed(0)}%)`;
console.log(`runtime: ${runtime} ${runtime === "node" ? process.version : ""}, median of ${runs} runs\n`);
console.log(
	"| Workload | Build | Records/s | MiB/s | p50 ms | p99 ms | CPU ms | Peak RSS MiB | Run spread |",
);
console.log("|---|---|---|---|---|---|---|---|---|");
for (const row of rows) {
	const base = rows.find(
		(other) => other.workload === row.workload && other.sdk === sdks[0].label,
	);
	const cell = (key, digits) =>
		`${format(row[key], digits)}${row === base ? "" : change(row[key], base[key])}`;
	console.log(
		`| ${row.workload} | ${row.sdk} | ${cell("recordsPerSec")} | ${cell("mibPerSec", 1)} | ${cell("p50Ms", 2)} | ${cell("p99Ms", 2)} | ${cell("cpuMs")} | ${cell("peakRssMb")} | ±${format(row.spreadPct / 2)}% |`,
	);
}
