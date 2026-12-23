#!/usr/bin/env node
// Installs the packed `@s2-dev/streamstore` tarball into each fixture, the way
// a user's project gets it, and runs the fixture's `test` script.
//
//   bun run build:core && node compat/run.mjs [fixture ...]
//
// Fixtures that talk to a server read S2_ACCESS_TOKEN, S2_ACCOUNT_ENDPOINT and
// S2_BASIN_ENDPOINT, and are meant for a local s2-lite. With S2_BASIN they run
// in that basin instead of creating one.

import { spawnSync } from "node:child_process";
import {
	cpSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const pkgDir = join(here, "..", "packages", "streamstore");
const fixturesDir = join(here, "fixtures");

/** Runs a command, prints what it wrote, and returns that with whether it succeeded. */
function run(cmd, args, cwd) {
	const result = spawnSync(cmd, args, {
		cwd,
		encoding: "utf8",
		maxBuffer: 64 * 1024 * 1024,
		shell: process.platform === "win32",
	});
	const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
	process.stdout.write(output);
	return { ok: result.status === 0, output };
}

function mustRun(cmd, args, cwd) {
	if (!run(cmd, args, cwd).ok) {
		throw new Error(`${cmd} ${args.join(" ")} failed`);
	}
}

// Fixtures whose `test` script fails today, with the reason and the text the
// failure prints. A fixture listed here must fail in that way: the run fails
// when it passes (remove the entry) or fails with something else.
const KNOWN_FAILURES = {
	"bundler-esbuild": {
		reason:
			'esbuild cannot resolve the SDK\'s `import("node:http2")` when bundling for a browser',
		output: /Could not resolve "node:http2"/,
	},
};

const work = mkdtempSync(join(tmpdir(), "s2-compat-"));
let failed = [];
try {
	mustRun("bun", ["pm", "pack", "--quiet", "--destination", work], pkgDir);
	const tarball = join(
		work,
		readdirSync(work).find((file) => file.endsWith(".tgz")),
	);

	const wanted = process.argv.slice(2);
	const all = readdirSync(fixturesDir);
	const unknown = wanted.filter((name) => !all.includes(name));
	if (unknown.length > 0) {
		throw new Error(`no such fixture: ${unknown.join(", ")}`);
	}
	const fixtures = all.filter(
		(name) => wanted.length === 0 || wanted.includes(name),
	);
	for (const name of fixtures) {
		console.log(`\n=== ${name}`);
		const dir = join(work, name);
		cpSync(join(fixturesDir, name), dir, { recursive: true });
		for (const shared of ["smoke.mjs", "serve.mjs"]) {
			cpSync(join(here, shared), join(dir, shared));
		}
		const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
		manifest.dependencies = {
			...manifest.dependencies,
			"@s2-dev/streamstore": `file:${tarball}`,
		};
		writeFileSync(join(dir, "package.json"), JSON.stringify(manifest, null, 2));
		// Only the fixture's own test may fail in a known way, not its setup.
		// The temp project does not see the root bunfig.toml, so repeat its 3-day wait.
		mustRun(
			"bun",
			["install", "--no-save", "--minimum-release-age", "259200"],
			dir,
		);
		const { ok, output } = run("bun", ["run", "test"], dir);
		const known = KNOWN_FAILURES[name];
		if (!known) {
			if (!ok) failed.push(name);
		} else if (ok) {
			failed.push(`${name} (passes now; remove it from KNOWN_FAILURES)`);
		} else if (known.output.test(output)) {
			console.log(`known failure: ${known.reason}`);
		} else {
			failed.push(`${name} (failed, but not with ${known.output})`);
		}
	}
} finally {
	rmSync(work, { recursive: true, force: true });
}

if (failed.length > 0) {
	console.error(`\nfailed fixtures: ${failed.join(", ")}`);
	process.exit(1);
}
console.log("\nall fixtures passed");
