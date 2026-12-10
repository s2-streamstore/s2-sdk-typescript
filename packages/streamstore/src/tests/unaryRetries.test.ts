import type { IncomingMessage, ServerResponse } from "node:http";
import { expect, it } from "vitest";
import { AbortedError, ServerError, TimeoutError } from "../error.js";
import { AppendInput, AppendRecord, S2 } from "../index.js";
import { cleanupAfterEach, serveHttp1, withinDeadline } from "./helpers.js";

const cleanup = cleanupAfterEach();

type Seen = { path: string; attempt?: string; token?: string };

async function serve(
	respond: (req: IncomingMessage, res: ServerResponse, n: number) => void,
) {
	const seen: Seen[] = [];
	const server = await serveHttp1((req, res) => {
		seen.push({
			path: `${req.method} ${req.url}`,
			attempt: req.headers["s2-attempt"] as string | undefined,
			token: req.headers["s2-request-token"] as string | undefined,
		});
		respond(req, res, seen.length);
	});
	cleanup(server.close);
	const s2 = new S2({
		accessToken: "token",
		endpoints: { account: server.origin, basin: server.origin },
		requestTimeoutMillis: 150,
		retry: { maxAttempts: 3, minBaseDelayMillis: 1, maxBaseDelayMillis: 2 },
	});
	return { seen, s2 };
}

const unavailable = (res: ServerResponse) => {
	res.writeHead(503, { "content-type": "application/json" });
	res.end(JSON.stringify({ code: "unavailable", message: "try again" }));
};

// spec: r1 T1, T2b, T4, M1
it("retries a create with one request token and counts attempts", async () => {
	const { seen, s2 } = await serve((_req, res) => unavailable(res));

	const error = await withinDeadline(
		s2.basins.create({ basin: "my-basin" }).catch((e) => e),
	);

	// The last attempt's own error, not a "retries exhausted" one.
	expect(error).toBeInstanceOf(ServerError);
	expect(error.status).toBe(503);
	expect(seen.map((r) => r.attempt)).toEqual(["1", "2", "3"]);
	expect(seen[0]!.token).toBeTruthy();
	expect(new Set(seen.map((r) => r.token)).size).toBe(1);
});

// spec: r1 T2d, M5
it("does not repeat issuing a token that may have been issued", async () => {
	const { seen, s2 } = await serve((_req, res) => {
		res.writeHead(500, { "content-type": "application/json" });
		res.end(JSON.stringify({ code: "internal", message: "boom" }));
	});

	const error = await withinDeadline(
		s2.accessTokens
			.issue({ id: "my-token", scope: { ops: ["list-basins"] } })
			.catch((e) => e),
	);

	expect(error).toBeInstanceOf(ServerError);
	expect(seen.length).toBe(1);
});

// spec: r1 T7, T7b
it("times out each attempt of a unary call on its own", async () => {
	const { seen, s2 } = await serve((_req, res, n) => {
		if (n === 3) {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ basins: [], has_more: false }));
		}
		// The first two requests never get a response.
	});

	const started = Date.now();
	const page = await withinDeadline(s2.basins.list());

	expect(page.basins).toEqual([]);
	expect(seen.map((r) => r.attempt)).toEqual(["1", "2", "3"]);
	expect(Date.now() - started).toBeGreaterThanOrEqual(290);
});

// spec: r1 T7b
it("fails with TimeoutError when every attempt times out", async () => {
	const { seen, s2 } = await serve(() => {});

	const error = await withinDeadline(s2.basins.list().catch((e) => e));

	expect(error).toBeInstanceOf(TimeoutError);
	expect(seen.length).toBe(3);
});

// spec: r1 T8, C12
it.each(["signal", "close"] as const)(
	"stops a unary call waiting to retry (%s)",
	async (how) => {
		const { seen, s2 } = await serve((_req, res) => {
			res.writeHead(503, {
				"content-type": "application/json",
				"retry-after-ms": "30000",
			});
			res.end(JSON.stringify({ code: "unavailable", message: "try again" }));
		});
		const controller = new AbortController();

		const call = s2.basins
			.list({}, { signal: controller.signal })
			.catch((e) => e);
		await withinDeadline(
			(async () => {
				while (seen.length === 0) {
					await new Promise((r) => setTimeout(r, 5));
				}
			})(),
		);
		if (how === "signal") {
			controller.abort();
		} else {
			await s2.close();
		}

		expect(await withinDeadline(call)).toBeInstanceOf(AbortedError);
		expect(seen.length).toBe(1);
	},
);

// spec: r1 E7, E8
it("names the operation, basin, stream and attempts in the error", async () => {
	const { s2 } = await serve((_req, res) => unavailable(res));
	const stream = s2
		.basin("my-basin")
		.stream("my-stream", { forceTransport: "fetch" });
	const unhandled: unknown[] = [];
	const onUnhandled = (reason: unknown) => unhandled.push(reason);
	process.on("unhandledRejection", onUnhandled);
	cleanup(async () => {
		process.off("unhandledRejection", onUnhandled);
	});
	const where =
		'(basin "my-basin", stream "my-stream") failed after 3 attempts: try again';

	const unary = await withinDeadline(stream.checkTail().catch((e) => e));
	expect(unary.message).toBe(`checkTail ${where}`);

	const readSession = await stream.readSession({
		start: { from: { seqNum: 0 } },
	});
	const read = await withinDeadline(
		readSession[Symbol.asyncIterator]()
			.next()
			.catch((e) => e),
	);
	expect(read.message).toBe(`readSession ${where}`);

	// The ticket is never awaited, which must not surface as an unhandled rejection.
	const appendSession = await stream.appendSession();
	await appendSession.submit(
		AppendInput.create([AppendRecord.string({ body: "x" })]),
	);
	const closed = await withinDeadline(appendSession.close().catch((e) => e));
	expect(closed).toBeInstanceOf(ServerError);
	expect(closed.message).toBe(`appendSession ${where}`);

	// Only the first attempt is counted when there was no retry.
	const once = await s2.accessTokens
		.issue({ id: "t", scope: {} })
		.catch((e) => e);
	expect(once.message).toBe("accessTokens.issue failed: try again");

	await new Promise((resolve) => setTimeout(resolve, 20));
	expect(unhandled).toEqual([]);
});

// spec: r1 R3, R4
it("returns a read's batch as the server sent it, and the tail", async () => {
	const tail = { seq_num: 7, timestamp: 1700000000000 };
	const batches = [
		{ records: [], tail },
		{
			records: [{ seq_num: 5, timestamp: 9, body: "a", headers: [["k", "v"]] }],
		},
	];
	const { s2 } = await serve((req, res) => {
		res.writeHead(200, { "content-type": "application/json" });
		res.end(
			JSON.stringify(req.url?.includes("/tail") ? { tail } : batches.shift()),
		);
	});
	const stream = s2.basin("my-basin").stream("s", { forceTransport: "fetch" });
	const sdkTail = { seqNum: 7, timestamp: 1700000000000 };

	// An empty batch is returned, not retried or turned into an error.
	expect(await stream.read({ start: { from: { seqNum: 7 } } })).toEqual({
		records: [],
		tail: sdkTail,
	});
	expect(await stream.read({ start: { from: { seqNum: 5 } } })).toEqual({
		records: [{ seqNum: 5, timestamp: 9, body: "a", headers: [["k", "v"]] }],
	});
	expect(await stream.checkTail()).toEqual({ tail: sdkTail });
});
