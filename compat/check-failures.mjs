// Reads a Vitest JSON report and fails unless every failed test is listed in
// the allowlist, so a runtime with known failures still fails on a new one.
//
//   node compat/check-failures.mjs <report.json> <allowlist.json>
//
// The allowlist is a list of `{ file, test, reason }`. `file` is the end of
// the test file's path and `test` a part of the test's full name.
import { readFileSync } from "node:fs";

const [reportPath, allowlistPath] = process.argv.slice(2);
const report = JSON.parse(readFileSync(reportPath, "utf8"));
const allowlist = JSON.parse(readFileSync(allowlistPath, "utf8"));

const unexpected = [];
let known = 0;
for (const file of report.testResults) {
	const path = file.name.replaceAll("\\", "/");
	const failures = file.assertionResults.filter(
		(result) => result.status === "failed",
	);
	// A file that fails to load reports no tests of its own.
	if (file.status === "failed" && failures.length === 0) {
		unexpected.push(`${path}: ${file.message}`);
	}
	for (const failure of failures) {
		const entry = allowlist.find(
			(allowed) =>
				path.endsWith(allowed.file) && failure.fullName.includes(allowed.test),
		);
		if (entry) {
			known += 1;
			console.log(`known failure: ${failure.fullName}\n  ${entry.reason}`);
		} else {
			unexpected.push(`${path}: ${failure.fullName}`);
		}
	}
}

if (report.numTotalTests === 0) unexpected.push("the report has no tests");
for (const line of unexpected) console.error(`FAILED ${line}`);
console.log(`${known} known failures, ${unexpected.length} unexpected`);
process.exit(unexpected.length > 0 ? 1 : 0);
