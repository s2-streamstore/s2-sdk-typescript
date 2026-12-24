#!/usr/bin/env bun

/**
 * Post-build script:
 * - Add package.json files to dist directories so Node.js interprets module formats correctly
 * - Restore native dynamic import() in CJS node-builtin loader so bundlers like webpack
 *   don't turn TypeScript's computed `require(s)` fallback into a broken context lookup
 */

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// Add package.json to CJS dist to mark it as CommonJS
const cjsPackageJson = {
	type: "commonjs",
};

writeFileSync(
	join(process.cwd(), "dist", "cjs", "package.json"),
	JSON.stringify(cjsPackageJson, null, 2),
	"utf-8",
);

console.log("✓ Created dist/cjs/package.json");

const cjsNodeBuiltinPath = join(
	process.cwd(),
	"dist",
	"cjs",
	"internal",
	"node-builtin.js",
);
const cjsNodeBuiltin = readFileSync(cjsNodeBuiltinPath, "utf-8");
const downleveledDynamicImport =
	/Promise\.resolve\(`\$\{(\s*\/\* webpackIgnore: true \*\/\s*\/\* @vite-ignore \*\/\s*specifier)\}`\)\.then\(s => (?:__importStar\(require\(s\)\)|require\(s\))\)/;
if (!downleveledDynamicImport.test(cjsNodeBuiltin)) {
	throw new Error(
		`Expected TypeScript-downleveled dynamic import in ${cjsNodeBuiltinPath}`,
	);
}
writeFileSync(
	cjsNodeBuiltinPath,
	cjsNodeBuiltin.replace(downleveledDynamicImport, "import($1)"),
	"utf-8",
);

console.log("✓ Restored native import() in dist/cjs/internal/node-builtin.js");
