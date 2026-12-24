/**
 * Transport factory - selects the appropriate transport based on runtime
 */

import { supportsHttp2 } from "./runtime.js";
import { FetchTransport } from "./transport/fetch/index.js";
import type { SessionTransport, TransportConfig } from "./types.js";

/**
 * Create a session transport for the current runtime: `S2STransport` (s2s over
 * HTTP/2) where HTTP/2 is supported or forced, otherwise `FetchTransport`.
 */
export async function createSessionTransport(
	config: TransportConfig,
): Promise<SessionTransport> {
	if (
		config.forceTransport === "s2s" ||
		(config.forceTransport !== "fetch" && supportsHttp2())
	) {
		const { S2STransport } = await import("./transport/s2s/index.js");
		return new S2STransport(config);
	}
	return new FetchTransport(config);
}
