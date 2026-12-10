// Type-checks the published declarations, with `skipLibCheck` off, under each
// module resolution mode users have and the oldest and newest TypeScript.
import { execFileSync } from "node:child_process";

const compilers = ["typescript-oldest", "typescript-latest"];
const projects = ["tsconfig.node16.json", "tsconfig.bundler.json", "tsconfig.node10.json"];

let failed = false;
for (const compiler of compilers) {
	for (const project of projects) {
		try {
			execFileSync("node", [`node_modules/${compiler}/bin/tsc`, "-p", project], {
				stdio: "inherit",
			});
			console.log(`ok ${compiler} ${project}`);
		} catch {
			console.error(`FAILED ${compiler} ${project}`);
			failed = true;
		}
	}
}
process.exit(failed ? 1 : 0);
