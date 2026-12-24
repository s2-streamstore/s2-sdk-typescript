import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { build } from "esbuild";
import { describe, expect, it } from "vitest";
import { AppendInput, AppendRecord } from "../index.js";

const __dirname = fileURLToPath(new URL(".", import.meta.url));
const pkgRoot = join(__dirname, "..", "..");

describe("browser bundling", () => {
	it("runs in a Web Worker without pulling in Node-only modules", async () => {
		const dir = mkdtempSync(join(tmpdir(), "streamstore-bundle-"));
		try {
			const entry = join(dir, "entry.ts");
			// Target the source entry so we exercise tree-shaking and dynamic imports.
			writeFileSync(
				entry,
				[
					`import { S2 } from ${JSON.stringify(join(pkgRoot, "src/index.ts"))};`,
					`const client = new S2({ accessToken: "test-token", endpoints: { account: "https://example.com", basin: "https://example.com" } });`,
					`globalThis.result = client.basins.list();`,
				].join("\n"),
			);

			const result = await build({
				entryPoints: [entry],
				bundle: true,
				platform: "browser",
				target: "es2020",
				outfile: join(dir, "out.js"),
				metafile: true,
				logLevel: "silent",
				tsconfig: join(pkgRoot, "tsconfig.json"),
			});

			expect(result.errors).toHaveLength(0);
			expect(result.warnings).toHaveLength(0);

			const imports = Object.values(result.metafile?.outputs ?? {}).flatMap(
				(output) => output.imports ?? [],
			);
			const http2Imports = imports.filter((i) => i.path === "node:http2");
			const zlibImports = imports.filter((i) => i.path === "node:zlib");
			const nodeImports = imports.filter((i) => i.path.startsWith("node:"));

			expect(http2Imports).toHaveLength(0);
			expect(zlibImports).toHaveLength(0);
			expect(nodeImports).toEqual([]);

			// Worker fetch returns decoded bytes and can retain the original header.
			const worker = {
				WorkerGlobalScope: class {},
				Response,
				Request,
				Headers,
				URL,
				AbortController,
				TextEncoder,
				ReadableStream,
				WritableStream,
				TransformStream,
				setTimeout,
				clearTimeout,
				fetch: async (request: Request) => {
					expect(request.headers.has("accept-encoding")).toBe(false);
					return Response.json(
						{ basins: [], has_more: false },
						{ headers: { "content-encoding": "gzip" } },
					);
				},
				result: undefined,
			};
			runInNewContext(readFileSync(join(dir, "out.js"), "utf8"), worker);
			await expect(worker.result).resolves.toMatchObject({ basins: [] });
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("keeps protobuf out of the initial chunk", async () => {
		const dir = mkdtempSync(join(tmpdir(), "streamstore-bundle-"));
		try {
			const entry = join(dir, "entry.ts");
			writeFileSync(
				entry,
				[
					`import { S2 } from ${JSON.stringify(join(pkgRoot, "src/index.ts"))};`,
					`console.log(S2);`,
				].join("\n"),
			);

			const result = await build({
				entryPoints: [entry],
				bundle: true,
				platform: "browser",
				target: "es2020",
				format: "esm",
				splitting: true,
				outdir: join(dir, "dist"),
				metafile: true,
				logLevel: "silent",
				tsconfig: join(pkgRoot, "tsconfig.json"),
			});

			expect(result.errors).toHaveLength(0);
			expect(result.warnings).toHaveLength(0);

			const outputs = result.metafile.outputs;
			const entryOutput = Object.keys(outputs).find((path) =>
				path.endsWith("/entry.js"),
			);
			expect(entryOutput).toBeDefined();

			const initialOutputs = new Set<string>();
			const visitInitialOutput = (path: string) => {
				if (initialOutputs.has(path)) return;
				initialOutputs.add(path);
				for (const imported of outputs[path]?.imports ?? []) {
					if (imported.kind === "import-statement" && outputs[imported.path]) {
						visitInitialOutput(imported.path);
					}
				}
			};
			visitInitialOutput(entryOutput!);

			const isProtoInput = (path: string) =>
				path.includes("@protobuf-ts/runtime") ||
				path.includes("generated/proto/s2.ts") ||
				path.includes("stream/transport/proto.ts");
			const initialProtoInputs = [...initialOutputs].flatMap((path) =>
				Object.keys(outputs[path]?.inputs ?? {}).filter(isProtoInput),
			);
			const lazyProtoInputs = Object.entries(outputs)
				.filter(([path]) => !initialOutputs.has(path))
				.flatMap(([, output]) =>
					Object.keys(output.inputs).filter(isProtoInput),
				);

			expect(initialProtoInputs).toEqual([]);
			expect(lazyProtoInputs.length).toBeGreaterThan(0);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
