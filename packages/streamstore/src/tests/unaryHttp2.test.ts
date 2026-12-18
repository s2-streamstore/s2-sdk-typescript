import { constants as h2Constants } from "node:http2";
import { describe, expect, it } from "vitest";
import * as Proto from "../generated/proto/s2.js";
import { S2 } from "../index.js";
import { detectRuntime, supportsHttp2 } from "../lib/stream/runtime.js";
import { AppendInput, AppendRecord } from "../types.js";
import { cleanupAfterEach, serveHttp2, withinDeadline } from "./helpers.js";

const cleanup = cleanupAfterEach();

const appendAck = Buffer.from(
	Proto.AppendAck.toBinary({
		start: { seqNum: 0n, timestamp: 1n },
		end: { seqNum: 1n, timestamp: 1n },
		tail: { seqNum: 1n, timestamp: 1n },
	}),
);

function client(origin: string) {
	const s2 = new S2({
		accessToken: "test",
		endpoints: { account: origin, basin: origin },
		forceTransport: "s2s",
		retry: {
			maxAttempts: 3,
			minBaseDelayMillis: 1,
			maxBaseDelayMillis: 5,
			appendRetryPolicy: "noSideEffects",
		},
	});
	cleanup(async () => s2.close());
	return s2.basin("test-basin").stream("events");
}

// Runtimes without usable HTTP/2 send unary calls with fetch.
describe.skipIf(!supportsHttp2())("unary calls over HTTP/2", () => {
	// spec: r1 C13
	it("share the client's HTTP/2 connection", async () => {
		const server = await serveHttp2((stream) => {
			stream.respond({ ":status": 200, "content-type": "application/json" });
			stream.end(JSON.stringify({ tail: { seq_num: 5, timestamp: 1 } }));
		});
		cleanup(server.close);
		const stream = client(server.origin);

		const tails = await withinDeadline(
			Promise.all(Array.from({ length: 20 }, () => stream.checkTail())),
		);

		expect(tails.map((t) => t.tail.seqNum)).toEqual(Array(20).fill(5));
		expect(server.sessionCount()).toBe(1);
	});

	// spec: r1 T9
	// Bun reports a peer's RST_STREAM as a clean close (rstCode 0, no error), so
	// a refused stream cannot be told apart from an ambiguous reset there.
	it.skipIf(detectRuntime() === "bun")(
		"retry a refused append under noSideEffects but not an ambiguous reset",
		async () => {
			const outcomes: Array<"refuse" | "reset" | "ack"> = [];
			let attempts = 0;
			const server = await serveHttp2((stream) => {
				attempts++;
				const outcome = outcomes.shift() ?? "ack";
				if (outcome === "refuse") {
					stream.close(h2Constants.NGHTTP2_REFUSED_STREAM);
				} else if (outcome === "reset") {
					stream.on("data", () =>
						stream.close(h2Constants.NGHTTP2_INTERNAL_ERROR),
					);
				} else {
					stream.resume();
					stream.on("end", () => {
						stream.respond({
							":status": 200,
							"content-type": "application/protobuf",
						});
						stream.end(appendAck);
					});
				}
			});
			cleanup(server.close);
			const stream = client(server.origin);
			const append = () =>
				withinDeadline(
					stream.append(
						AppendInput.create([
							AppendRecord.bytes({ body: new Uint8Array([1]) }),
						]),
					),
				);

			outcomes.push("refuse", "ack");
			await expect(append()).resolves.toMatchObject({ end: { seqNum: 1 } });
			expect(attempts).toBe(2);

			attempts = 0;
			outcomes.push("reset", "ack");
			await expect(append()).rejects.toMatchObject({
				name: "ConnectionLostError",
			});
			expect(attempts).toBe(1);
		},
	);
});
