// Runs the smoke test inside workerd, the Cloudflare Workers runtime.
import { serveAndSmoke } from "./serve.mjs";

await serveAndSmoke({
	command: "wrangler dev --port 8799 --ip 127.0.0.1",
	port: 8799,
	paths: ["/"],
	transports: ["fetch"],
});
