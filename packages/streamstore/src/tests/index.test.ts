import { expect, it, vi } from "vitest";
import {
	type RetryConfig,
	S2,
	type S2ClientOptions,
	ValidationError,
} from "../index.js";

// spec: r1 C2
it("checks client settings with their defaults before sending a request", () => {
	for (const options of [
		{ retry: { maxBaseDelayMillis: 99 } },
		{ retry: { minBaseDelayMillis: 1001 } },
		{ http2: { connectionWindowSize: 1 } },
		{ retry: { appendRetryPolicy: "invalid" } },
		{ compression: "invalid" },
	] as const) {
		expect(
			() => new S2({ accessToken: "token", ...options } as S2ClientOptions),
		).toThrow(ValidationError);
	}
});

// spec: r1 C2, C10
it("uses the default attempt count even if retry options change", async () => {
	const retry: RetryConfig = {
		maxAttempts: undefined,
		minBaseDelayMillis: 0,
		maxBaseDelayMillis: 0,
		requestTimeoutMillis: 0,
	};
	const client = new S2({
		accessToken: "token",
		requestTimeoutMillis: 1000,
		retry,
	});
	retry.maxAttempts = 1;
	let attempts = 0;
	const fetch = async () => {
		if (++attempts > 3) return Response.json({ basins: [], has_more: false });
		return Response.json(
			{ code: "rate_limited", message: "retry" },
			{ status: 429 },
		);
	};
	vi.stubGlobal("fetch", fetch);
	try {
		await expect(client.basins.list()).rejects.toMatchObject({ status: 429 });
		expect(attempts).toBe(3);
	} finally {
		vi.unstubAllGlobals();
	}
});
