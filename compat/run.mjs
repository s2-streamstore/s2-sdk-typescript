#!/usr/bin/env node
// Installs the packed `@s2-dev/streamstore` tarball into each fixture, the way
// a user's project gets it, and runs the fixture's `test` script.
//
//   bun run build:core && node compat/run.mjs [fixture ...]
//
// Fixtures that talk to a server read S2_ACCESS_TOKEN, S2_ACCOUNT_ENDPOINT and
// S2_BASIN_ENDPOINT, and are meant for a local s2-lite.

import { execFileSync } from "node:child_process";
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

const run = (cmd, args, cwd) =>
	execFileSync(cmd, args, { cwd, stdio: "inherit", shell: process.platform === "win32" });

// Fixtures that fail today, with the reason. A fixture listed here must fail:
// when it starts passing, the run fails until the entry is removed.
const KNOWN_FAILURES = {
	"bundler-esbuild":
		'esbuild cannot resolve the SDK\'s `import("node:http2")` when bundling for a browser',
	deno: "every request fails: the generated client passes a `client` option that Deno's `Request` rejects",
};

const work = mkdtempSync(join(tmpdir(), "s2-compat-"));
let failed = [];
try {
	run("bun", ["pm", "pack", "--quiet", "--destination", work], pkgDir);
	const tarball = join(
		work,
		readdirSync(work).find((file) => file.endsWith(".tgz")),
	);

	const wanted = process.argv.slice(2);
	const fixtures = readdirSync(fixturesDir).filter(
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
		let passed = true;
		try {
			run("bun", ["install", "--no-save"], dir);
			run("bun", ["run", "test"], dir);
		} catch {
			passed = false;
		}
		const known = KNOWN_FAILURES[name];
		if (known && !passed) {
			console.log(`known failure: ${known}`);
		} else if (known) {
			failed.push(`${name} (passes now; remove it from KNOWN_FAILURES)`);
		} else if (!passed) {
			failed.push(name);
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
