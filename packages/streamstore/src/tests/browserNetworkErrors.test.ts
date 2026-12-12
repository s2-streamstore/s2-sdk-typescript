import { describe, expect, it } from "vitest";
import { ConnectError, ConnectionLostError, transportError } from "../error.js";
import { withRetries } from "../lib/retry.js";

/**
 * Issue #117: fetch failures in browsers and Node carry no status, and were
 * once left unclassified and never retried. Only a failure the runtime reports
 * as "never connected" is known to have no side effects.
 */
describe("network error classification (#117)", () => {
	it.each(["ECONNREFUSED", "ENOTFOUND", "UND_ERR_CONNECT_TIMEOUT"])(
		"treats %s as a failure to connect",
		(code) => {
			const fetchErr = new TypeError("fetch failed");
			(fetchErr as any).cause = { code };
			const err = transportError(fetchErr);

			expect(err).toBeInstanceOf(ConnectError);
			expect(err.isRetryable()).toBe(true);
			expect(err.hasNoSideEffects()).toBe(true);
		},
	);

	it.each([
		new TypeError("Failed to fetch"),
		new TypeError("Load failed"),
		new TypeError("NetworkError when attempting to fetch resource"),
		new TypeError("terminated"),
		Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" }),
	])(
		"treats %s as a lost connection that may have sent the request",
		(cause) => {
			const err = transportError(cause);

			expect(err).toBeInstanceOf(ConnectionLostError);
			expect(err.isRetryable()).toBe(true);
			expect(err.hasNoSideEffects()).toBe(false);
			expect(err.cause).toBe(cause);
		},
	);

	/**
	 * Detail bug_3e6109ec: Bun surfaces transient DNS resolver failures directly
	 * with `code: "EAI_AGAIN"` (without undici's "fetch failed" wrapper). It must
	 * be classified as a retryable, side-effect-free connection error.
	 */
	it("retries Bun-style EAI_AGAIN failures including under noSideEffects", async () => {
		let attempts = 0;
		const result = await withRetries(
			{
				maxAttempts: 2,
				minBaseDelayMillis: 1,
				maxBaseDelayMillis: 5,
				appendRetryPolicy: "noSideEffects",
			},
			async () => {
				attempts++;
				if (attempts === 1) {
					const dnsErr = new TypeError("getaddrinfo EAI_AGAIN test.b.s2.dev");
					(dnsErr as any).code = "EAI_AGAIN";
					throw transportError(dnsErr);
				}
				return "ok";
			},
			{
				safeToRepeat: (config, error) =>
					config.appendRetryPolicy !== "noSideEffects" ||
					error.hasNoSideEffects(),
			},
		);

		expect(result).toBe("ok");
		expect(attempts).toBe(2);
	});
});
