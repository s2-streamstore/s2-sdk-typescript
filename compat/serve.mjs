// Starts a fixture's local server, posts the smoke options to it, and expects
// "ok" back. Used by fixtures whose runtime only runs inside a dev server.
import { spawn } from "node:child_process";
import { optionsFromEnv } from "./smoke.mjs";

/**
 * @param command the server's command line; it must listen on `port`
 * @param paths request paths that each run the smoke test
 * @param knownFailures paths that fail today, with the reason; such a path
 *   must fail, so the entry is removed once it passes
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
	const options = { ...optionsFromEnv(process.env), transports };
	let failed = false;
	try {
		for (const path of paths) {
			const url = `http://127.0.0.1:${port}${path}`;
			const text = await post(url, options);
			const known = knownFailures[path];
			if (known && text !== "ok") {
				console.log(`known failure ${path}: ${known}`);
			} else if (known) {
				console.error(`FAILED ${path}: passes now; remove it from knownFailures`);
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
	process.exit(failed ? 1 : 0);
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
			});
			return await response.text();
		} catch (error) {
			if (Date.now() > deadline) return `no response: ${error}`;
			await new Promise((resolve) => setTimeout(resolve, 500));
		}
	}
}
