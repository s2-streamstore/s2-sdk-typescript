// Type-checks the published declarations with `skipLibCheck` off:
// - node16: `usage.mts` resolves the ESM declarations, `usage.cts` the CommonJS ones.
// - bundler: no `@types/node`, as in a browser or Worker project, so a Node
//   type that leaked into the declarations fails here. The declarations use
//   `AsyncDisposable`, which needs the `esnext.disposable` lib that TypeScript
//   5.0 does not have, so the oldest compiler skips this one.
// - node10: the legacy resolution, which only TypeScript 5 still has.
import { spawnSync } from "node:child_process";

const checks = [
	["typescript-oldest", ["node16", "node10"]],
	["typescript-5", ["node16", "bundler", "node10"]],
	["typescript-current", ["node16", "bundler"]],
];

// Checks that fail today. Every error must be the one named here: the check
// fails when it passes (remove the entry) or reports any other error.
const TS7_STREAMS = {
	reason:
		"TypeScript 7 rejects interfaces that extend both ReadableStream and AsyncIterable",
	code: "TS2320",
};
const KNOWN_FAILURES = {
	"typescript-current node16": TS7_STREAMS,
	"typescript-current bundler": TS7_STREAMS,
};

let failed = false;
for (const [compiler, projects] of checks) {
	for (const project of projects) {
		const name = `${compiler} ${project}`;
		const result = spawnSync(
			"node",
			[`node_modules/${compiler}/bin/tsc`, "-p", `tsconfig.${project}.json`],
			{ encoding: "utf8" },
		);
		const output = `${result.stdout}${result.stderr}`;
		process.stdout.write(output);
		const codes = new Set(output.match(/error TS\d+/g) ?? []);
		const known = KNOWN_FAILURES[name];
		if (result.status === 0 && !known) {
			console.log(`ok ${name}`);
		} else if (result.status === 0) {
			console.error(`FAILED ${name}: passes now; remove it from KNOWN_FAILURES`);
			failed = true;
		} else if (known && codes.size === 1 && codes.has(`error ${known.code}`)) {
			console.log(`known failure ${name}: ${known.reason}`);
		} else {
			console.error(`FAILED ${name}`);
			failed = true;
		}
	}
}
process.exit(failed ? 1 : 0);
