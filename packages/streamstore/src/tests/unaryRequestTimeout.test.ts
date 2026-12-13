import { getEventListeners } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RetryConfig } from "../common.js";
import { AppendIndefiniteFailureError, S2Error } from "../error.js";
import { AppendInput, AppendRecord, S2 } from "../index.js";
import {
	cleanupAfterEach,
	serveHttp1,
	waitFor,
	withinDeadline,
} from "./helpers.js";

const cleanup = cleanupAfterEach();

function makeClient(
	origin: string,
	options?: {
		requestTimeoutMillis?: number;
		retry?: RetryConfig;
	},
) {
	return new S2({
		accessToken: "token",
		endpoints: { account: origin, basin: origin },
		requestTimeoutMillis: options?.requestTimeoutMillis,
		retry: {
			maxAttempts: 2,
			minBaseDelayMillis: 1,
			maxBaseDelayMillis: 5,
			...options?.retry,
		},
	});
}

describe("unary requestTimeoutMillis", () => {
	const unaryOperations: Array<[string, (s2: S2) => Promise<unknown>]> = [
		[
			"stream.checkTail",
			(s2) => s2.basin("test-basin").stream("s").checkTail(),
		],
		["stream.read", (s2) => s2.basin("test-basin").stream("s").read()],
		[
			"stream.append",
			(s2) =>
				s2
					.basin("test-basin")
					.stream("s")
					.append(AppendInput.create([AppendRecord.string({ body: "x" })])),
		],
		["basins.list", (s2) => s2.basins.list()],
		["basins.getConfig", (s2) => s2.basins.getConfig({ basin: "test-basin" })],
		["streams.list", (s2) => s2.basin("test-basin").streams.list()],
		[
			"streams.getConfig",
			(s2) => s2.basin("test-basin").streams.getConfig({ stream: "s" }),
		],
		["accessTokens.list", (s2) => s2.accessTokens.list()],
		["networkPolicies.list", (s2) => s2.networkPolicies.list()],
		["locations.list", (s2) => s2.locations.list()],
		["metrics.account", (s2) => s2.metrics.account({ set: "active-basins" })],
	];

	it.each(unaryOperations)(
		"times out stalled %s per attempt and retries per retry config",
		async (_name, call) => {
			let requests = 0;
			const server = await serveHttp1((req) => {
				requests++;
				req.resume();
			});
			cleanup(server.close);

			const timeoutMs = 80;
			const s2 = makeClient(server.origin, {
				requestTimeoutMillis: timeoutMs,
				retry: { maxAttempts: 2, minBaseDelayMillis: 1, maxBaseDelayMillis: 5 },
			});

			const start = performance.now();
			const error = await withinDeadline(call(s2), 1_000).catch(
				(e: unknown) => e,
			);
			const elapsed = performance.now() - start;

			expect(error).toBeInstanceOf(S2Error);
			expect(error).toMatchObject({
				status: 408,
				code: "REQUEST_TIMEOUT",
				origin: "sdk",
			});
			expect((error as S2Error).hasNoSideEffects()).toBe(false);
			expect(requests).toBe(2);
			// Each attempt gets its own timeout window (2 attempts * ~80ms).
			expect(elapsed).toBeGreaterThanOrEqual(timeoutMs * 2 - 20);
		},
	);

	it("gives each retry a fresh requestTimeoutMillis and recovers from stalled headers or body", async () => {
		let requests = 0;
		const server = await serveHttp1((req, res) => {
			requests++;
			req.resume();
			if (requests === 1) {
				// Send 200 headers immediately, then stall mid-body.
				res.writeHead(200, { "content-type": "application/json" });
				res.write('{"tail":');
				return;
			}
			// Respond within the second attempt's fresh timeout, though total elapsed
			// across both attempts exceeds a single requestTimeoutMillis.
			setTimeout(() => {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify({ tail: { seq_num: 42, timestamp: 1000 } }));
			}, 50);
		});
		cleanup(server.close);

		const s2 = makeClient(server.origin, {
			requestTimeoutMillis: 100,
			retry: { maxAttempts: 2, minBaseDelayMillis: 1, maxBaseDelayMillis: 5 },
		});

		const result = await withinDeadline(
			s2.basin("test-basin").stream("s").checkTail(),
			1_000,
		);
		expect(result.tail.seqNum).toBe(42);
		expect(requests).toBe(2);
	});

	it("extends unary read deadline by waitSecs so long-polls are not cut short", async () => {
		let requests = 0;
		const server = await serveHttp1((req, res) => {
			requests++;
			req.resume();
			if (requests === 1) {
				// Hold longer than requestTimeoutMillis (100ms), but within 100ms + 1000ms.
				setTimeout(() => {
					res.writeHead(200, { "content-type": "application/json" });
					res.end(
						JSON.stringify({
							records: [],
							tail: { seq_num: 7, timestamp: 1000 },
						}),
					);
				}, 300);
				return;
			}
			// Second call never responds: must time out after ~requestTimeoutMillis + waitSecs.
		});
		cleanup(server.close);

		const s2 = makeClient(server.origin, {
			requestTimeoutMillis: 100,
			retry: { maxAttempts: 1 },
		});
		const stream = s2.basin("test-basin").stream("s");

		const batch = await withinDeadline(
			stream.read({ stop: { waitSecs: 1 } }),
			2_000,
		);
		expect(batch.tail?.seqNum).toBe(7);

		const start = performance.now();
		const error = await withinDeadline(
			stream.read({ stop: { waitSecs: 1 } }),
			2_500,
		).catch((e: unknown) => e);
		const elapsed = performance.now() - start;

		expect(error).toBeInstanceOf(S2Error);
		expect(error).toMatchObject({
			status: 408,
			code: "REQUEST_TIMEOUT",
			origin: "sdk",
		});
		expect(elapsed).toBeGreaterThanOrEqual(1_050);
	});

	it("does not retry timed-out unary append under appendRetryPolicy=noSideEffects", async () => {
		let requests = 0;
		const server = await serveHttp1((req) => {
			requests++;
			req.resume();
		});
		cleanup(server.close);

		const s2 = makeClient(server.origin, {
			requestTimeoutMillis: 80,
			retry: {
				maxAttempts: 3,
				minBaseDelayMillis: 1,
				maxBaseDelayMillis: 5,
				appendRetryPolicy: "noSideEffects",
			},
		});

		const error = await withinDeadline(
			s2
				.basin("test-basin")
				.stream("s")
				.append(AppendInput.create([AppendRecord.string({ body: "x" })])),
			1_000,
		).catch((e: unknown) => e);

		expect(error).toBeInstanceOf(S2Error);
		expect(error).toMatchObject({
			status: 408,
			code: "REQUEST_TIMEOUT",
			origin: "sdk",
		});
		expect((error as S2Error).hasNoSideEffects()).toBe(false);
		expect(requests).toBe(1);
	});

	it("tracks uncertainty when a timed-out append retries under appendRetryPolicy=all", async () => {
		let requests = 0;
		const server = await serveHttp1((req, res) => {
			requests++;
			req.resume();
			if (requests === 1) {
				// Stall attempt 1 so it times out with unknown outcome.
				return;
			}
			// Attempt 2 returns a definite no-side-effects server error.
			req.on("end", () => {
				res.writeHead(429, { "content-type": "application/json" });
				res.end(JSON.stringify({ code: "rate_limited", message: "slow down" }));
			});
		});
		cleanup(server.close);

		const s2 = makeClient(server.origin, {
			requestTimeoutMillis: 80,
			retry: {
				maxAttempts: 2,
				minBaseDelayMillis: 1,
				maxBaseDelayMillis: 5,
				appendRetryPolicy: "all",
			},
		});

		const error = await withinDeadline(
			s2
				.basin("test-basin")
				.stream("s")
				.append(AppendInput.create([AppendRecord.string({ body: "x" })])),
			1_000,
		).catch((e: unknown) => e);

		expect(error).toBeInstanceOf(AppendIndefiniteFailureError);
		expect((error as AppendIndefiniteFailureError).hasNoSideEffects()).toBe(
			false,
		);
		expect((error as AppendIndefiniteFailureError).finalAttemptError.code).toBe(
			"rate_limited",
		);
		expect(requests).toBe(2);
	});

	it("honors caller AbortSignal alongside requestTimeoutMillis and cleans up listeners", async () => {
		let requests = 0;
		const server = await serveHttp1((req, res) => {
			requests++;
			req.resume();
			if (requests === 2) {
				res.writeHead(200, { "content-type": "application/json" });
				res.end("[]");
			}
		});
		cleanup(server.close);

		const s2 = makeClient(server.origin, {
			requestTimeoutMillis: 5_000,
			retry: { maxAttempts: 3, minBaseDelayMillis: 1, maxBaseDelayMillis: 5 },
		});

		// Pre-aborted signal makes no HTTP requests.
		await expect(
			withinDeadline(s2.locations.list({ signal: AbortSignal.abort() }), 500),
		).rejects.toMatchObject({ code: "ABORTED", status: 499 });
		expect(requests).toBe(0);

		// Aborting mid-request cancels without retrying and detaches the listener.
		const controller = new AbortController();
		const pending = s2.locations.list({ signal: controller.signal });
		await waitFor(() => requests === 1);
		controller.abort("caller-cancelled");

		await expect(withinDeadline(pending, 1_000)).rejects.toMatchObject({
			code: "ABORTED",
			status: 499,
		});
		expect(requests).toBe(1);
		expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);

		// A completed request also detaches its listener from a shared signal.
		const sharedController = new AbortController();
		await withinDeadline(
			s2.locations.list({ signal: sharedController.signal }),
			1_000,
		);
		expect(getEventListeners(sharedController.signal, "abort")).toHaveLength(0);
	});

	describe("non-idempotent creation calls (definite-only retries)", () => {
		afterEach(() => {
			vi.unstubAllGlobals();
		});

		const definiteCreateOps: Array<
			[string, (s2: S2) => Promise<unknown>, unknown]
		> = [
			[
				"accessTokens.issue",
				(s2) =>
					s2.accessTokens.issue({
						id: "tok-1",
						scope: { ops: ["read"] },
					}),
				{ access_token: "secret-token" },
			],
			[
				"networkPolicies.create",
				(s2) =>
					s2.networkPolicies.create({
						slug: "pol-1",
						policy: { publicNet: { cidrs: ["203.0.113.0/24"] } },
					}),
				{
					slug: "pol-1",
					nonce: "abc",
					ref: "pol-1.abc",
					policy: { public_net: { cidrs: ["203.0.113.0/24"] } },
					created_at: "2026-01-01T00:00:00Z",
				},
			],
		];

		it.each(definiteCreateOps)(
			"does not retry timed-out %s (avoids turning creation into 409 conflict)",
			async (_name, call) => {
				let requests = 0;
				const server = await serveHttp1((req, res) => {
					requests++;
					req.resume();
					if (requests === 1) {
						// Stall attempt 1 past requestTimeoutMillis.
						return;
					}
					// A second request would hit a 409 duplicate-ID conflict.
					req.on("end", () => {
						res.writeHead(409, { "content-type": "application/json" });
						res.end(
							JSON.stringify({
								code: "resource_already_exists",
								message: "already exists",
							}),
						);
					});
				});
				cleanup(server.close);

				const s2 = makeClient(server.origin, {
					requestTimeoutMillis: 80,
					retry: {
						maxAttempts: 3,
						minBaseDelayMillis: 1,
						maxBaseDelayMillis: 5,
					},
				});

				const error = await withinDeadline(call(s2), 1_000).catch(
					(e: unknown) => e,
				);
				expect(error).toBeInstanceOf(S2Error);
				expect(error).toMatchObject({
					status: 408,
					code: "REQUEST_TIMEOUT",
					origin: "sdk",
				});
				expect(requests).toBe(1);
			},
		);

		it.each(definiteCreateOps)(
			"retries %s on definite no-side-effect pre-connection failure (ECONNREFUSED)",
			async (_name, call, successBody) => {
				let attempts = 0;
				vi.stubGlobal("fetch", async () => {
					attempts++;
					if (attempts === 1) {
						const err = new TypeError("fetch failed");
						(err as { cause?: unknown }).cause = { code: "ECONNREFUSED" };
						throw err;
					}
					return new Response(JSON.stringify(successBody), {
						status: 201,
						headers: { "content-type": "application/json" },
					});
				});

				const s2 = makeClient("http://127.0.0.1:1", {
					requestTimeoutMillis: 500,
					retry: {
						maxAttempts: 3,
						minBaseDelayMillis: 1,
						maxBaseDelayMillis: 5,
					},
				});

				await expect(withinDeadline(call(s2), 1_000)).resolves.toBeDefined();
				expect(attempts).toBe(2);
			},
		);

		it.each(definiteCreateOps)(
			"retries %s on definite no-side-effect server error (429 rate_limited)",
			async (_name, call, successBody) => {
				let requests = 0;
				const server = await serveHttp1((req, res) => {
					requests++;
					req.resume();
					req.on("end", () => {
						if (requests === 1) {
							res.writeHead(429, { "content-type": "application/json" });
							res.end(
								JSON.stringify({ code: "rate_limited", message: "slow down" }),
							);
							return;
						}
						res.writeHead(201, { "content-type": "application/json" });
						res.end(JSON.stringify(successBody));
					});
				});
				cleanup(server.close);

				const s2 = makeClient(server.origin, {
					requestTimeoutMillis: 500,
					retry: {
						maxAttempts: 3,
						minBaseDelayMillis: 1,
						maxBaseDelayMillis: 5,
					},
				});

				await expect(withinDeadline(call(s2), 1_000)).resolves.toBeDefined();
				expect(requests).toBe(2);
			},
		);
	});

	it.each([
		[
			"basins.create",
			(s2: S2) => s2.basins.create({ basin: "test-basin" }),
			{
				name: "test-basin",
				location: "aws:us-east-1",
				created_at: "2026-01-01T00:00:00Z",
			},
		],
		[
			"streams.create",
			(s2: S2) => s2.basin("test-basin").streams.create({ stream: "s" }),
			{
				name: "s",
				created_at: "2026-01-01T00:00:00Z",
			},
		],
	])(
		"retries timed-out %s with the same s2-request-token",
		async (_name, call, successBody) => {
			const tokens: Array<string | string[] | undefined> = [];
			const server = await serveHttp1((req, res) => {
				tokens.push(req.headers["s2-request-token"]);
				req.resume();
				if (tokens.length === 1) {
					return;
				}
				req.on("end", () => {
					res.writeHead(201, { "content-type": "application/json" });
					res.end(JSON.stringify(successBody));
				});
			});
			cleanup(server.close);

			const s2 = makeClient(server.origin, {
				requestTimeoutMillis: 80,
				retry: { maxAttempts: 2, minBaseDelayMillis: 1, maxBaseDelayMillis: 5 },
			});

			await expect(withinDeadline(call(s2), 1_000)).resolves.toBeDefined();
			expect(tokens).toHaveLength(2);
			expect(typeof tokens[0]).toBe("string");
			expect(tokens[1]).toBe(tokens[0]);
		},
	);

	it("still enforces requestTimeoutMillis when read waitSecs is NaN", async () => {
		const server = await serveHttp1((req) => {
			req.resume();
		});
		cleanup(server.close);

		const s2 = makeClient(server.origin, {
			requestTimeoutMillis: 80,
			retry: { maxAttempts: 1 },
		});

		const error = await withinDeadline(
			s2
				.basin("test-basin")
				.stream("s")
				.read({ stop: { waitSecs: Number.NaN } }),
			1_000,
		).catch((e: unknown) => e);

		expect(error).toBeInstanceOf(S2Error);
		expect(error).toMatchObject({
			status: 408,
			code: "REQUEST_TIMEOUT",
			origin: "sdk",
		});
	});
});
