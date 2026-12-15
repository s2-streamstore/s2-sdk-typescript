import { describe, expect, it } from "vitest";
import {
	ConnectError,
	ConnectionLostError,
	ProtocolError,
	s2Error,
	TimeoutError,
	transportError,
} from "../error.js";
import { withRetries } from "../lib/retry.js";

/**
 * Regression tests for issue #117 and network error classification:
 * Opaque browser/Node fetch errors classify as retryable indefinite
 * ConnectionLostError; known pre-connect codes classify as definite ConnectError;
 * undici headers/body timeouts classify as TimeoutError.
 */
describe("browser network error classification (#117)", () => {
	it.each([
		["Chrome", "Failed to fetch"],
		["Firefox", "NetworkError when attempting to fetch resource"],
		["browser body stream", "network error"],
		["Safari", "Load failed"],
		["Node.js", "fetch failed"],
		["undici terminated", "terminated"],
	])(
		"classifies %s '%s' as retryable indefinite ConnectionLostError",
		(_label, msg) => {
			const err = transportError(new TypeError(msg));

			expect(err).toBeInstanceOf(ConnectionLostError);
			expect(err.isRetryable()).toBe(true);
			expect(err.hasNoSideEffects()).toBe(false);
		},
	);

	it("does NOT classify unrelated TypeError or non-TypeError 'terminated' as a connection error", () => {
		const unrelated = s2Error(
			new TypeError("Cannot read properties of undefined"),
		);
		expect(unrelated).toBeInstanceOf(ProtocolError);
		expect(unrelated.isRetryable()).toBe(false);
		expect(unrelated.message).toBe("Cannot read properties of undefined");

		const plainTerminated = s2Error(new Error("terminated"));
		expect(plainTerminated).toBeInstanceOf(ProtocolError);
		expect(plainTerminated.isRetryable()).toBe(false);
		expect(plainTerminated.message).toBe("terminated");
	});

	it.each([
		"ECONNREFUSED",
		"ENOTFOUND",
		"EAI_AGAIN",
		"ENETUNREACH",
		"EHOSTUNREACH",
		"UND_ERR_CONNECT_TIMEOUT",
	])("classifies %s as definite retryable ConnectError", (code) => {
		const fetchErr = new TypeError("fetch failed");
		(fetchErr as any).cause = { code };
		const err = s2Error(fetchErr);

		expect(err).toBeInstanceOf(ConnectError);
		expect(err.isRetryable()).toBe(true);
		expect(err.hasNoSideEffects()).toBe(true);
	});

	it("classifies undici SocketError and mid-stream termination as indefinite retryable ConnectionLostError", () => {
		const terminated = new TypeError("terminated");
		(terminated as any).cause = {
			name: "SocketError",
			message: "other side closed",
			code: "UND_ERR_SOCKET",
		};
		const err1 = s2Error(terminated);
		expect(err1).toBeInstanceOf(ConnectionLostError);
		expect(err1.isRetryable()).toBe(true);
		expect(err1.hasNoSideEffects()).toBe(false);

		const socketErr = new Error("other side closed");
		(socketErr as any).code = "UND_ERR_SOCKET";
		const err2 = s2Error(socketErr);
		expect(err2).toBeInstanceOf(ConnectionLostError);
		expect(err2.isRetryable()).toBe(true);
		expect(err2.hasNoSideEffects()).toBe(false);
	});

	it.each(["UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT"])(
		"classifies undici %s as retryable indefinite TimeoutError",
		(code) => {
			const fetchErr = new TypeError("request failed");
			(fetchErr as any).cause = { code };
			const err = s2Error(fetchErr);

			expect(err).toBeInstanceOf(TimeoutError);
			expect(err.isRetryable()).toBe(true);
			expect(err.hasNoSideEffects()).toBe(false);
		},
	);

	/**
	 * Detail bug_3e6109ec: Bun surfaces transient DNS resolver failures directly
	 * with `code: "EAI_AGAIN"` (without undici's "fetch failed" wrapper). It must
	 * be classified as a retryable, side-effect-free ConnectError.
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
					throw s2Error(dnsErr);
				}
				return "ok";
			},
			undefined,
			(config, error) =>
				config.appendRetryPolicy !== "noSideEffects" ||
				error.hasNoSideEffects(),
		);

		expect(result).toBe("ok");
		expect(attempts).toBe(2);
	});
});

// Regression: #141
it.each(["NetworkError when attempting to fetch resource.", "fetch failed "])(
	"recognizes a connection error with trailing punctuation or space in %s",
	(message) => {
		expect(transportError(new Error(message))).toBeInstanceOf(
			ConnectionLostError,
		);
	},
);
it.each([
	"Stream 'failed to fetch' not found",
	"Operation failed to fetch data from cache",
	"The networkerror handler triggered",
	"Image load failed for large payload",
])(
	"does not retry an unrelated message containing a fetch error (%s)",
	(message) => {
		const error = s2Error(new Error(message));
		expect(error).toBeInstanceOf(ProtocolError);
		expect(error.isRetryable()).toBe(false);
	},
);
