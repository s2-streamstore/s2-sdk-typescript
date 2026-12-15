// Runs the smoke test in a built Next.js app: once in a Node.js route and once
// in an Edge route, which is the runtime Vercel Edge Functions use. Each runs
// over every transport the runtime has and as the SDK's own choice.
import { serveAndSmoke } from "./serve.mjs";

const ok = await serveAndSmoke({
	command: "next start --port 8798 --hostname 127.0.0.1",
	port: 8798,
	paths: ["/api/node", "/api/edge"],
	transports: {
		"/api/node": ["s2s", "auto", "fetch"],
		"/api/edge": ["fetch", "auto"],
	},
});
process.exit(ok ? 0 : 1);
