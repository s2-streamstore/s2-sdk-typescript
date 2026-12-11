// Runs the smoke test inside workerd, the Cloudflare Workers runtime: over
// `fetch` by name and as the SDK's own choice, without and with Node.js
// compatibility. With `nodejs_compat` the Worker looks like Node to code that
// checks `process`, and the SDK must still choose `fetch`.
import { serveAndSmoke } from "./serve.mjs";

let ok = true;
for (const config of ["wrangler.toml", "wrangler.nodejs-compat.toml"]) {
	console.log(`--- ${config}`);
	ok =
		(await serveAndSmoke({
			command: `wrangler dev --config ${config} --port 8799 --ip 127.0.0.1`,
			port: 8799,
			paths: ["/"],
			transports: { "/": ["fetch", "auto"] },
		})) && ok;
}
process.exit(ok ? 0 : 1);
