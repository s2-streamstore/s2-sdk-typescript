import { expect } from "vitest";

// S2_TEST_TRANSPORT=fetch|s2s runs every e2e test that does not pick a
// transport itself over that one, so the e2e suites cover the transport that
// browsers and edge runtimes use, not only the one Node selects.
const transport = process.env.S2_TEST_TRANSPORT;
const forced =
	transport === "fetch" || transport === "s2s" ? transport : undefined;
if (transport && !forced) {
	throw new Error(`S2_TEST_TRANSPORT must be "fetch" or "s2s"`);
}
// Unit tests mock modules the SDK loads, so the SDK is only imported for e2e files.
if (forced && expect.getState().testPath?.includes(".e2e.test.")) {
	const { S2Basin } = await import("../basin.js");
	const stream = S2Basin.prototype.stream;
	S2Basin.prototype.stream = function (name, options) {
		return stream.call(this, name, { forceTransport: forced, ...options });
	};
}

// Parallel test files share one account's rate limits (getBasinConfig is 5/s,
// burst 50), and the default 3 attempts are not always enough to get through.
// Tests that set maxAttempts themselves are unaffected.
if (expect.getState().testPath?.includes(".e2e.test.")) {
	const { DEFAULT_RETRY_CONFIG } = await import("../lib/retry.js");
	DEFAULT_RETRY_CONFIG.maxAttempts = 10;
}
