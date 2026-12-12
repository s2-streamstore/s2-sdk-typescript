// Runs the smoke test inside real browser engines, against the same server the
// other fixtures use. Browsers only have `fetch`, so the smoke test runs over
// it once by name and once as the SDK's own choice.
//
// S2_COMPAT_BROWSERS picks the engines (default: chromium,firefox,webkit).
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { extname, join, normalize } from "node:path";
import * as playwright from "playwright";
import { optionsFromEnv } from "./smoke.mjs";

const TYPES = { ".html": "text/html", ".js": "text/javascript" };
const PAGE = '<!doctype html><script type="module" src="/bundle.js"></script>';

const server = createServer((req, res) => {
	const path = normalize(new URL(req.url, "http://x").pathname);
	try {
		const body = path === "/" ? PAGE : readFileSync(join("out", path));
		res.writeHead(200, { "content-type": TYPES[extname(path)] ?? "text/html" });
		res.end(body);
	} catch {
		res.writeHead(404).end();
	}
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${server.address().port}`;

const options = { ...optionsFromEnv(process.env), transports: ["fetch", "auto"] };
const engines = (process.env.S2_COMPAT_BROWSERS ?? "chromium,firefox,webkit").split(",");
let failed = false;
for (const engine of engines) {
	const browser = await playwright[engine].launch();
	try {
		const page = await browser.newPage();
		const errors = [];
		page.on("pageerror", (error) => errors.push(String(error)));
		await page.goto(origin);
		await page.waitForFunction(() => typeof globalThis.runSmoke === "function");
		const result = await page.evaluate((opts) => globalThis.runSmoke(opts), options);
		if (result !== "ok") throw new Error(`smoke returned ${result}`);
		if (errors.length > 0) throw new Error(`page errors: ${errors.join("; ")}`);
		console.log(`ok ${engine} ${browser.version()}`);
	} catch (error) {
		console.error(`FAILED ${engine}: ${error.message}`);
		failed = true;
	} finally {
		await browser.close();
	}
}
server.close();
process.exit(failed ? 1 : 0);
