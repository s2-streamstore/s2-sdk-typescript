// Reports which rules of s2-specs/sdk/spec.md have a test tagged with their
// ID (`// spec: r1 <ID>`, several IDs separated by commas), as the spec's
// Conformance section requires. Fails on a tag that names an unknown rule or
// another revision, and with `--strict` also while any rule is untagged.
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const REVISION = "r1";
const root = fileURLToPath(new URL("..", import.meta.url));

// Each numbered rule in a lettered chapter and each of its lettered
// sub-rules. A numbered rule that is only a title for its sub-rules states
// nothing to test.
function parseRules(spec) {
	const rules = [];
	let chapter = "";
	let number = "";
	for (const line of spec.split("\n")) {
		const heading = /^## ([A-Z])\. /.exec(line);
		if (heading) {
			chapter = heading[1];
			number = "";
		} else if (line.startsWith("## ")) {
			chapter = "";
		} else if (chapter) {
			const numbered = /^(\d+)\. /.exec(line);
			const lettered = /^\s+- \*\*([a-z])\./.exec(line);
			if (numbered) {
				number = numbered[1];
				if (!/^\d+\. \*\*[^*]+\*\*\s*$/.test(line)) {
					rules.push(chapter + number);
				}
			} else if (lettered && number) {
				rules.push(chapter + number + lettered[1]);
			}
		}
	}
	return rules;
}

function* testFiles(dir) {
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		if (entry.name === "node_modules" || entry.name === "dist") continue;
		const path = join(dir, entry.name);
		if (entry.isDirectory()) {
			yield* testFiles(path);
		} else if (/\.test\.tsx?$/.test(entry.name)) {
			yield path;
		}
	}
}

const rules = parseRules(
	readFileSync(join(root, "s2-specs/sdk/spec.md"), "utf8"),
);
if (rules.length === 0) {
	throw new Error("found no rules in s2-specs/sdk/spec.md");
}
const known = new Set(rules);
const tagged = new Map();
const invalid = [];

for (const file of testFiles(join(root, "packages"))) {
	readFileSync(file, "utf8")
		.split("\n")
		.forEach((line, index) => {
			const tag = /^\s*\/\/ spec: (\S+) (.+)$/.exec(line);
			if (!tag) return;
			const location = `${relative(root, file)}:${index + 1}`;
			if (tag[1] !== REVISION) {
				invalid.push(`${location}: revision ${tag[1]}, expected ${REVISION}`);
				return;
			}
			for (const id of tag[2].split(",").map((part) => part.trim())) {
				if (known.has(id)) {
					tagged.set(id, [...(tagged.get(id) ?? []), location]);
				} else {
					invalid.push(`${location}: unknown rule ${JSON.stringify(id)}`);
				}
			}
		});
}

const untagged = rules.filter((rule) => !tagged.has(rule));
const report = [
	`## Spec rule coverage (${REVISION})`,
	"",
	`${rules.length - untagged.length} of ${rules.length} rules have a tagged test.`,
	"",
	`**Untagged (${untagged.length}):** ${untagged.join(", ") || "none"}`,
	"",
	...(invalid.length > 0
		? ["**Invalid tags:**", ...invalid.map((entry) => `- ${entry}`), ""]
		: []),
].join("\n");

console.log(report);
if (process.env.GITHUB_STEP_SUMMARY) {
	writeFileSync(process.env.GITHUB_STEP_SUMMARY, report);
}
const strict = process.argv.includes("--strict");
if (invalid.length > 0 || (strict && untagged.length > 0)) {
	process.exit(1);
}
