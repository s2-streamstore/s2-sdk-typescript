// Runs the smoke test in a built Next.js app: once in a Node.js route and once
// in an Edge route, which is the runtime Vercel Edge Functions use. Each runs
// over every transport the runtime has and as the SDK's own choice.
import { serveAndSmoke } from "./serve.mjs";

const ok = await serveAndSmoke({
	command: "next start --port 8798 --hostname 127.0.0.1",
	port: 8798,
	paths: ["/api/node", "/api/edge"],
	transports: {
		// `fetch` runs last: it is the known failure below.
		"/api/node": ["s2s", "auto", "fetch"],
		"/api/edge": ["fetch", "auto"],
	},
	knownFailures: {
		"/api/node": {
			reason:
				"in a Next.js Node.js route, canceling a tailing `fetch` read session does not finish",
			output: /transport fetch: read session cancel timed out/,
		},
		"/api/edge": {
			reason:
				"Next.js's local Edge runtime drops a Request's method, headers and body when `fetch(request, init)` is given an `init`, as the SDK does since 0.33.1",
			output: /Missing header `s2-basin`/,
		},
	},
});
process.exit(ok ? 0 : 1);
