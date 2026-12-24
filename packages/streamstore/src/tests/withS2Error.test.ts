import { describe, expect, it } from "vitest";
import {
	AbortedError,
	ConnectionLostError,
	ProtocolError,
	S2Error,
	ServerError,
	withS2Data,
	withS2Error,
} from "../error.js";
import { createClient, createConfig } from "../generated/client/index.js";
import { AppendInput, AppendRecord, S2 } from "../index.js";
import { cleanupAfterEach, serveHttp1, withinDeadline } from "./helpers.js";

describe("withS2Error response parsing", () => {
	it("returns result when response has no error", async () => {
		const value = await withS2Error(async () => ({
			data: { ok: 1 },
			error: undefined,
			response: { status: 200, statusText: "OK" },
		}));

		expect(value).toMatchObject({ data: { ok: 1 }, response: { status: 200 } });
	});

	it("throws ServerError with message/code/status when response.error has code and message", async () => {
		const run = () =>
			withS2Error(async () => ({
				data: undefined,
				error: { message: "Bad things", code: "BAD_THING" },
				response: { status: 400, statusText: "Bad Request" },
			}));

		await expect(run()).rejects.toMatchObject({
			name: "ServerError",
			message: "BAD_THING (HTTP 400): Bad things",
			serverMessage: "Bad things",
			code: "BAD_THING",
			status: 400,
		});
	});

	it("preserves non-standard JSON error object without fabricating statusText", async () => {
		const run = () =>
			withS2Error(async () => ({
				data: undefined,
				error: { something: "else" },
				response: { status: 502, statusText: "Bad Gateway" },
			}));

		await expect(run()).rejects.toMatchObject({
			name: "ServerError",
			serverMessage: '{"something":"else"}',
			code: undefined,
			status: 502,
		});
	});

	it("wraps unknown thrown errors as non-retryable ProtocolError via s2Error()", async () => {
		const run = () =>
			withS2Error(async () => {
				throw new Error("boom");
			});

		const err = await run().catch((e) => e as S2Error);
		expect(err).toBeInstanceOf(S2Error);
		expect(err).toBeInstanceOf(ProtocolError);
		expect(err.message).toBe("boom");
		expect(err.isRetryable()).toBe(false);
	});

	it("preserves local/transport errors wrapped by the generated client across missing, 2xx, and non-2xx responses", async () => {
		const abortErr = new DOMException("cancelled", "AbortError");
		const missingResponseClient = createClient(
			createConfig({
				baseUrl: "http://example.test/v1",
				fetch: (async () => {
					throw abortErr;
				}) as unknown as typeof fetch,
			}),
		);
		const missingResult = await missingResponseClient.get({
			url: "/access-tokens",
		});
		expect(missingResult.error).toBe(abortErr);
		expect(missingResult.response).toBeUndefined();
		const missingResponse = await withS2Data(() =>
			Promise.resolve(missingResult),
		).catch((e) => e);
		expect(missingResponse).toBeInstanceOf(AbortedError);
		expect((missingResponse as AbortedError).isRetryable()).toBe(false);

		const failingBody = new Response(
			new ReadableStream({
				start(controller) {
					controller.error(abortErr);
				},
			}),
			{ status: 429 },
		);

		const abortOn429Client = createClient(
			createConfig({
				baseUrl: "http://example.test/v1",
				fetch: (async () => failingBody) as unknown as typeof fetch,
			}),
		);
		const abortedResult = await abortOn429Client.get({ url: "/access-tokens" });
		expect(abortedResult.error).toBe(abortErr);
		expect(abortedResult.response?.status).toBe(429);
		const aborted = await withS2Data(() =>
			Promise.resolve(abortedResult),
		).catch((e) => e);
		expect(aborted).toBeInstanceOf(AbortedError);
		expect((aborted as AbortedError).isRetryable()).toBe(false);

		const transformErrorClient = createClient(
			createConfig({
				baseUrl: "http://example.test/v1",
				fetch: (async () =>
					Response.json({ ok: true })) as unknown as typeof fetch,
			}),
		);
		const transformResult = await transformErrorClient.get({
			url: "/access-tokens",
			responseTransformer: async () => {
				throw "bad transform payload";
			},
		});
		expect(transformResult.error).toBe("bad transform payload");
		expect(transformResult.response?.status).toBe(200);
		const transformErr = await withS2Data(() =>
			Promise.resolve(transformResult),
		).catch((e) => e);
		expect(transformErr).toBeInstanceOf(ProtocolError);
		expect(transformErr).not.toBeInstanceOf(ServerError);

		const redirectClient = createClient(
			createConfig({
				baseUrl: "http://example.test/v1",
				fetch: (async () =>
					new Response("Found", {
						status: 302,
						headers: { location: "https://other.example" },
					})) as unknown as typeof fetch,
			}),
		);
		const redirectErr = await withS2Data(() =>
			redirectClient.get({ url: "/access-tokens" }),
		).catch((e) => e);
		expect(redirectErr).toBeInstanceOf(ServerError);
		expect((redirectErr as ServerError).status).toBe(302);

		const notFoundClient = createClient(
			createConfig({
				baseUrl: "http://example.test/v1",
				fetch: (async () =>
					Response.json(
						{ code: "access_token_not_found", message: "not found" },
						{ status: 404 },
					)) as unknown as typeof fetch,
			}),
		);
		const notFound = await withS2Data(() =>
			notFoundClient.get({ url: "/access-tokens" }),
		).catch((e) => e);
		expect(notFound).toBeInstanceOf(ServerError);
		expect((notFound as ServerError).status).toBe(404);
		expect((notFound as ServerError).code).toBe("access_token_not_found");
	});
});

describe("withS2Error transport error routing", () => {
	const cleanup = cleanupAfterEach();

	it("surfaces dropped sockets as ConnectionLostError on delete() and ensure()", async () => {
		const server = await serveHttp1((req) => {
			req.socket.destroy();
		});
		cleanup(server.close);

		const s2 = new S2({
			accessToken: "token",
			endpoints: { account: server.origin, basin: server.origin },
			retry: { maxAttempts: 1 },
		});
		cleanup(async () => s2.close());

		const deleteErr = await s2.basins
			.delete({ basin: "test-basin" })
			.catch((e) => e);
		expect(deleteErr).toBeInstanceOf(ConnectionLostError);

		const ensureErr = await s2.basins
			.ensure({ basin: "test-basin" })
			.catch((e) => e);
		expect(ensureErr).toBeInstanceOf(ConnectionLostError);
	});

	it("rejects a BOM-only 200 JSON body as ProtocolError instead of {}", async () => {
		const server = await serveHttp1((req, res) => {
			req.resume();
			req.on("end", () => {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(Buffer.from([0xef, 0xbb, 0xbf]));
			});
		});
		cleanup(server.close);

		const s2 = new S2({
			accessToken: "token",
			endpoints: { account: server.origin, basin: server.origin },
			retry: { maxAttempts: 1 },
		});
		cleanup(async () => s2.close());

		const issueErr = await s2.accessTokens
			.issue({ id: "tok-bom", scope: {} })
			.catch((e) => e);
		expect(issueErr).toBeInstanceOf(ProtocolError);
		expect((issueErr as ProtocolError).isRetryable()).toBe(false);
	});
});

/**
 * Detail bug_d38cd0d0: malformed HTTP 200 protobuf bodies on unary fetch
 * read/append escaped as raw protobuf-ts exceptions instead of non-retryable
 * ProtocolError values.
 */
describe("malformed protobuf 200 responses (bug_d38cd0d0)", () => {
	const cleanup = cleanupAfterEach();

	it("surfaces malformed protobuf 200 responses as non-retryable ProtocolError on read() and append()", async () => {
		let requests = 0;
		const truncatedProto = Buffer.from([0x0a, 0x64]);
		const server = await serveHttp1((req, res) => {
			requests++;
			req.resume();
			req.on("end", () => {
				res.writeHead(200, { "content-type": "application/protobuf" });
				res.end(truncatedProto);
			});
		});
		cleanup(server.close);

		const stream = new S2({
			accessToken: "token",
			endpoints: { account: server.origin, basin: server.origin },
			retry: { maxAttempts: 2, minBaseDelayMillis: 1, maxBaseDelayMillis: 5 },
		})
			.basin("test-basin")
			.stream("events", { forceTransport: "fetch" });
		cleanup(() => withinDeadline(stream.close()));

		const readErr = await stream
			.read(undefined, { as: "bytes" })
			.catch((e) => e);
		expect(readErr).toBeInstanceOf(ProtocolError);
		expect(readErr.isRetryable()).toBe(false);
		expect(readErr.hasNoSideEffects()).toBe(true);
		expect(readErr.cause).toBeInstanceOf(Error);
		expect(requests).toBe(1);

		const appendErr = await stream
			.append(
				AppendInput.create([AppendRecord.bytes({ body: new Uint8Array([1]) })]),
			)
			.catch((e) => e);
		expect(appendErr).toBeInstanceOf(ProtocolError);
		expect(appendErr.isRetryable()).toBe(false);
		expect(appendErr.hasNoSideEffects()).toBe(false);
		expect(appendErr.cause).toBeInstanceOf(Error);
		expect(requests).toBe(2);
	});
});
