import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
	AbortedError,
	ClientClosedError,
	ConnectError,
	ConnectionLostError,
	ERROR_CODES,
	IndefiniteAppendError,
	ProtocolError,
	S2Error,
	ServerError,
	SessionClosedError,
	serverError,
	TimeoutError,
	ValidationError,
} from "../../error.js";

describe("error taxonomy", () => {
	// spec: r1 E4a
	it("error code table matches error-codes.json", () => {
		const { codes } = JSON.parse(
			readFileSync(
				new URL(
					"../../../../../s2-specs/s2/v1/error-codes.json",
					import.meta.url,
				),
				"utf8",
			),
		) as {
			codes: {
				code: string;
				status: number;
				retryable: boolean;
				side_effects: string;
			}[];
		};
		expect(ERROR_CODES).toEqual(
			Object.fromEntries(
				codes.map((c) => [
					c.code,
					{
						status: c.status,
						retryable: c.retryable,
						noSideEffects: c.side_effects === "none",
					},
				]),
			),
		);
	});

	// spec: r1 E1, E3, E4, E4d
	it("SDK errors are told apart by type and classified per the E3 table", () => {
		const table: [S2Error, string, boolean, boolean][] = [
			[new ValidationError("x"), "ValidationError", true, false],
			[new ConnectError("x"), "ConnectError", true, true],
			[new ConnectionLostError("x"), "ConnectionLostError", false, true],
			[
				new ConnectionLostError("x", { unprocessed: true }),
				"ConnectionLostError",
				true,
				true,
			],
			[new TimeoutError("x"), "TimeoutError", false, true],
			[new ProtocolError("x"), "ProtocolError", false, false],
			[new ClientClosedError(), "ClientClosedError", true, false],
			[new SessionClosedError(), "SessionClosedError", true, false],
			[new AbortedError(), "AbortedError", false, false],
		];
		for (const [error, name, definite, retryable] of table) {
			expect(error).toBeInstanceOf(S2Error);
			expect(error).not.toBeInstanceOf(ServerError);
			expect(error.name).toBe(name);
			expect(error.constructor.name).toBe(name);
			expect([name, error.hasNoSideEffects()]).toEqual([name, definite]);
			expect([name, error.isRetryable()]).toEqual([name, retryable]);
			expect(error).not.toHaveProperty("status");
			expect(error).not.toHaveProperty("code");
		}
	});

	// spec: r1 E5a, E5b, E5c, E6
	it("wrappers expose the inner error without copying its status or type", () => {
		const inner = serverError(429, '{"code":"rate_limited","message":"slow"}');
		const indefinite = new IndefiniteAppendError(inner);
		const closed = new SessionClosedError("session is closed", indefinite);

		expect(indefinite).not.toBeInstanceOf(ServerError);
		expect(indefinite).not.toHaveProperty("status");
		expect(indefinite).not.toHaveProperty("code");
		expect(indefinite.finalAttemptError).toBe(inner);
		expect(indefinite.cause).toBe(inner);
		expect(indefinite.hasNoSideEffects()).toBe(false);
		expect(indefinite.isRetryable()).toBe(true);

		expect(closed.failure).toBe(indefinite);
		expect(closed.cause).toBe(indefinite);
		expect(closed.message).toContain(indefinite.message);
		expect(closed.hasNoSideEffects()).toBe(true);
		expect(closed.isRetryable()).toBe(false);
		expect(closed.rootCause()).toBe(inner);

		const clean = new SessionClosedError();
		expect(clean.failure).toBeUndefined();
		expect(clean.rootCause()).toBe(clean);

		// An AbortedError is a root cause; its own cause is not unwrapped.
		const aborted = new AbortedError("aborted", { cause: inner });
		expect(new SessionClosedError("closed", aborted).rootCause()).toBe(aborted);
	});
});
