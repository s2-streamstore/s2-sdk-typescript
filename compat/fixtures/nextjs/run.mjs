// Runs the smoke test in a built Next.js app: once in a Node.js route and once
// in an Edge route, which is the runtime Vercel Edge Functions use.
import { serveAndSmoke } from "./serve.mjs";

await serveAndSmoke({
	command: "next start --port 8798 --hostname 127.0.0.1",
	port: 8798,
	paths: ["/api/node", "/api/edge"],
	transports: ["fetch"],
	knownFailures: {
		"/api/edge":
			"Next.js's local Edge runtime drops a Request's method, headers and body when `fetch(request, init)` is given an `init`, as the SDK does since 0.33.1",
	},
});
