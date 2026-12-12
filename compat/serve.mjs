// Starts a fixture's local server, posts the smoke options to it, and expects
// "ok" back. Used by fixtures whose runtime only runs inside a dev server.
import { spawn } from "node:child_process";
import { optionsFromEnv } from "./smoke.mjs";

/**
 * @param command the server's command line; it must listen on `port`
 * @param paths request paths that each run the smoke test
 * @param transports per path, the transports to run the smoke test over
 * @param knownFailures paths that fail today, as `{ reason, output }`. Such a
 *   path must answer with text matching `output`: passing means the entry
 *   should be removed, and any other answer is a new failure.
 */
export async function serveAndSmoke({
	command,
	port,
	paths,
	transports,
	knownFailures = {},
}) {
	const server = spawn(command, {
		shell: true,
		stdio: ["ignore", "inherit", "inherit"],
		detached: process.platform !== "win32",
	});
	const stop = () => {
		if (process.platform === "win32") {
			spawn("taskkill", ["/pid", String(server.pid), "/t", "/f"]);
		} else {
			try {
				process.kill(-server.pid, "SIGKILL");
			} catch {}
		}
	};
	const base = optionsFromEnv(process.env);
	let failed = false;
	try {
		for (const path of paths) {
			const url = `http://127.0.0.1:${port}${path}`;
			const text = await post(url, {
				...base,
				transports: transports[path],
			});
			const known = knownFailures[path];
			if (known && text === "ok") {
				console.error(`FAILED ${path}: passes now; remove it from knownFailures`);
				failed = true;
			} else if (known && known.output.test(text)) {
				console.log(`known failure ${path}: ${known.reason}\n  got: ${text}`);
			} else if (known) {
				console.error(`FAILED ${path}, but not with ${known.output}: ${text}`);
				failed = true;
			} else if (text === "ok") {
				console.log(`ok ${path}`);
			} else {
				console.error(`FAILED ${path}: ${text}`);
				failed = true;
			}
		}
	} finally {
		stop();
	}
	return !failed;
}

// The server may still be starting, so connection failures are retried.
async function post(url, options) {
	const deadline = Date.now() + 120_000;
	for (;;) {
		try {
			const response = await fetch(url, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(options),
				// Also ends a request the fixture accepted but never answers.
				signal: AbortSignal.timeout(Math.max(deadline - Date.now(), 1)),
			});
			return await response.text();
		} catch (error) {
			if (Date.now() > deadline) return `no response: ${error}`;
			await new Promise((resolve) => setTimeout(resolve, 500));
		}
	}
}
