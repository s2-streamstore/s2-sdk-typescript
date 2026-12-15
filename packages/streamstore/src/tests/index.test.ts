import { readFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
import {
	BatchSubmitTicket,
	type RetryConfig,
	S2,
	type S2ClientOptions,
	ValidationError,
} from "../index.js";

const numbers = JSON.parse(
	readFileSync(
		new URL("../../../../s2-specs/sdk/vectors/numbers.json", import.meta.url),
		"utf8",
	),
).cases as {
	field: string;
	millis?: string;
	value?: string;
	expect: string;
}[];

// spec: r1 C2, D5
it("checks client settings with their defaults before sending a request", () => {
	for (const c of numbers.filter((c) => c.field.startsWith("client."))) {
		const n = Number(c.millis ?? c.value);
		const settings: Record<string, Partial<S2ClientOptions>> = {
			"client.max_attempts": { retry: { maxAttempts: n } },
			"client.min_base_delay": { retry: { minBaseDelayMillis: n } },
			"client.max_base_delay": {
				retry: { minBaseDelayMillis: 0, maxBaseDelayMillis: n },
			},
			"client.connection_timeout": { connectionTimeoutMillis: n },
			"client.request_timeout": { requestTimeoutMillis: n },
		};
		const options = settings[c.field];
		expect(options, c.field).toBeDefined();
		const create = () => new S2({ accessToken: "token", ...options });
		if (c.expect === "valid") create();
		else expect(create, JSON.stringify(c)).toThrow(ValidationError);
	}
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

// Regression: #197
it("exports BatchSubmitTicket as a runtime constructor", async () => {
	const position = { seqNum: 0, timestamp: 0 };
	const ack = { start: position, end: position, tail: position };
	const ticket = new BatchSubmitTicket(Promise.resolve(ack), 42, 1);
	expect(await ticket.ack()).toBe(ack);
	expect(ticket).toMatchObject({ bytes: 42, numRecords: 1 });
});
