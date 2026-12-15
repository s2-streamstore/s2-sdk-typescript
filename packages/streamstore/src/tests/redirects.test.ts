import { readFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
import { ProtocolError, ServerError } from "../error.js";
import { S2 } from "../index.js";
import { isRetryable } from "../lib/retry.js";
import { AppendInput, AppendRecord } from "../types.js";
import {
	cleanupAfterEach,
	serveHttp1,
	serveHttp2,
	withinDeadline,
} from "./helpers.js";

const cleanup = cleanupAfterEach();
const redirect = JSON.parse(
	readFileSync(
		new URL("../../../../s2-specs/sdk/vectors/errors.json", import.meta.url),
		"utf8",
	),
).cases.find((c: { rule: string }) => c.rule === "C8");

// spec: r1 C8
it.each(["fetch", "s2s"] as const)(
	"never follows redirects (%s)",
	async (transport) => {
		let redirected = 0;
		const target = await serveHttp1((_req, res) => {
			redirected++;
			res.end("{}");
		});
		cleanup(target.close);
		let requests = 0;
		const location = `${target.origin}/`;

		const server =
			transport === "fetch"
				? await serveHttp1((_req, res) => {
						requests++;
						// Drop the connection mid-body: the 307 must still be reported.
						res.writeHead(307, { location, "content-length": "100" });
						res.write("partial");
						setTimeout(() => res.destroy(), 20);
					})
				: await serveHttp2((stream) => {
						requests++;
						stream.respond({ ":status": 307, location });
						stream.end();
					});
		cleanup(server.close);

		const stream = new S2({
			accessToken: "token",
			endpoints: { account: server.origin, basin: server.origin },
			retry: { maxAttempts: 2, minBaseDelayMillis: 1, maxBaseDelayMillis: 1 },
		})
			.basin("test-basin")
			.stream("stream", { forceTransport: transport });
		cleanup(() => withinDeadline(stream.close()));

		const calls: Array<() => Promise<unknown>> = [
			async () => {
				for await (const _ of await stream.readSession({
					start: { from: { seqNum: 0 } },
				})) {
				}
			},
			async () => {
				const session = await stream.appendSession();
				const ticket = await session.submit(
					AppendInput.create([AppendRecord.string({ body: "a" })]),
				);
				await ticket.ack();
			},
		];
		for (const call of calls) {
			const error = await withinDeadline(call()).catch((e: unknown) => e);
			expect(error).toBeInstanceOf(ServerError);
			expect((error as ServerError).status).toBe(307);
		}
		expect(requests).toBe(calls.length);
		expect(redirected).toBe(0);
	},
);

// spec: r1 C8
it("preserves a redirect status on unary append", async () => {
	const server = await serveHttp1((_req, res) => {
		res.writeHead(redirect.status, { location: "/other" });
		res.end(redirect.body);
	});
	cleanup(server.close);
	const stream = new S2({
		accessToken: "token",
		endpoints: { account: server.origin, basin: server.origin },
	})
		.basin("test-basin")
		.stream("events");
	const error = await stream
		.append(AppendInput.create([AppendRecord.string({ body: "a" })]))
		.catch((e) => e);
	expect(error).toBeInstanceOf(ServerError);
	expect(error.serverMessage).toBe(redirect.expect.message);
	expect(error.status).toBe(redirect.expect.status);
	expect(error.code ?? null).toBe(redirect.expect.code);
	expect(isRetryable(error)).toBe(redirect.expect.is_retryable);
	expect(error.hasNoSideEffects()).toBe(redirect.expect.has_no_side_effects);
});

// spec: r1 C8
it("reports opaque browser redirects without retrying or reading the body", async () => {
	const fetch = vi.fn(async () => ({ type: "opaqueredirect", status: 0 }));
	vi.stubGlobal("fetch", fetch);
	try {
		await expect(
			new S2({ accessToken: "token" }).basins.list(),
		).rejects.toBeInstanceOf(ProtocolError);
		expect(fetch).toHaveBeenCalledTimes(1);
	} finally {
		vi.unstubAllGlobals();
	}
});
