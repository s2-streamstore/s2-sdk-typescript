import { VERSION } from "../../version.js";

/**
 * Runtime environment detection for transport selection
 */
export type Runtime = "node" | "browser" | "bun" | "workerd" | "unknown";

/**
 * Detect the current JavaScript runtime
 */
export function detectRuntime(): Runtime {
	// Check for Bun
	if (typeof Bun !== "undefined") {
		return "bun";
	}

	// Check for Cloudflare Workers
	// @ts-expect-error - WebSocketPair global is not in types
	if (typeof WebSocketPair !== "undefined") {
		return "workerd";
	}

	// Check for Node.js
	if (typeof process !== "undefined" && process.versions?.node !== undefined) {
		return "node";
	}

	// Web Workers also use browser-managed fetch, without a window.
	if (
		"WorkerGlobalScope" in globalThis ||
		(typeof window !== "undefined" && typeof document !== "undefined")
	) {
		return "browser";
	}

	return "unknown";
}

/**
 * Check if the current runtime supports HTTP/2 for s2s protocol
 */
export function supportsHttp2(): boolean {
	const runtime = detectRuntime();

	switch (runtime) {
		case "node":
			return true;

		case "bun":
			// Bun < 1.3.11 never sends connection-level WINDOW_UPDATE frames, so
			// HTTP/2 reads stall at 64 KiB (issue #113, fixed by oven-sh/bun#26917).
			return Bun.semver.satisfies(Bun.version, ">=1.3.11");

		case "browser":
		case "workerd":
			// Browsers and workerd don't support raw HTTP/2
			return false;

		default:
			return false;
	}
}

/**
 * Check if sessions can use HTTP/2 by default.
 *
 * Bun < 1.5.0 can stop refilling a stream's receive window, which freezes a
 * session until it times out. Unary responses fit in the default window.
 */
export function supportsHttp2Sessions(): boolean {
	return (
		supportsHttp2() &&
		(detectRuntime() !== "bun" || Bun.semver.satisfies(Bun.version, ">=1.5.0"))
	);
}

/**
 * Check if the current runtime allows setting a custom User-Agent header.
 *
 * Only browsers enforce the Fetch spec's "forbidden header name" restriction
 * that prevents setting User-Agent. All server-side runtimes (Node, Bun,
 * Cloudflare Workers, etc.) allow it.
 */
export function canSetUserAgentHeader(runtime?: Runtime): boolean {
	const rt = runtime ?? detectRuntime();
	return rt !== "browser";
}

/**
 * Library version used in the default User-Agent header.
 *
 * The actual version string is injected at build time in the compiled
 * JavaScript output based on package.json. See src/version.ts and
 * scripts/postbuild.ts.
 */
export { VERSION };
export const DEFAULT_USER_AGENT = `s2-sdk-typescript/${VERSION}`;
