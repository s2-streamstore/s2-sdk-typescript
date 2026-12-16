import { createHash } from "node:crypto";
import * as zlib from "node:zlib";
import { assert, expect, it } from "vitest";
import frames from "../../../../s2-specs/sdk/vectors/s2s-frames.json" with {
	type: "json",
};
import { ConnectionLostError, ProtocolError, ServerError } from "../error.js";
import { S2 } from "../index.js";
import {
	assertCompressionSupported,
	decodeFrameBody,
} from "../lib/stream/transport/s2s/compression.js";
import {
	type CompressionType,
	S2SFrameParser,
} from "../lib/stream/transport/s2s/framing.js";
import { cleanupAfterEach, serveHttp2, withinDeadline } from "./helpers.js";

const cleanup = cleanupAfterEach();
const hasZstd =
	typeof zlib.zstdCompressSync === "function" &&
	typeof zlib.zstdDecompressSync === "function";

// Regular payloads are opaque bytes. Only the ending can go through a protobuf read session.
function checkMessages(
	wire: Buffer,
	compression: CompressionType,
	{ rule, expect: expected }: (typeof frames.cases)[number],
) {
	const parser = new S2SFrameParser();
	parser.push(wire);
	let offset = 0;
	for (const message of expected.messages) {
		const frame = parser.parseFrame();
		assert(frame && !frame.terminal);
		expect(frame.compression).toBe(compression);
		expect(frame.reconnectAdvised).toBe(message.reconnect_advised);
		const payload = decodeFrameBody(frame, compression);
		if ("payload_hex" in message) {
			expect(Buffer.from(payload).toString("hex")).toBe(message.payload_hex);
		} else {
			expect(payload.byteLength).toBe(message.payload_len);
			expect(createHash("sha256").update(payload).digest("hex")).toBe(
				message.payload_sha256,
			);
		}
		offset += 4 + frame.body.byteLength;
	}

	if (expected.end.type === "clean") {
		expect(parser.hasData()).toBe(false);
	} else if (expected.end.type === "ConnectionLostError") {
		expect(parser.parseFrame()).toBeNull();
		expect(parser.hasData()).toBe(true);
	} else if (expected.end.type === "ServerError") {
		expect(parser.parseFrame()).toMatchObject({
			terminal: true,
			compression: "none",
			reconnectAdvised: false,
			statusCode: expected.end.status,
		});
	} else if (expected.end.type === "ProtocolError" && rule !== "E2") {
		// Invalid protobuf would also fail, so check the frame itself.
		expect(() => {
			const frame = parser.parseFrame();
			assert(frame);
			decodeFrameBody(frame, compression);
		}).toThrow(ProtocolError);
	}
	return wire.subarray(offset);
}

// spec: r1 C6, E2, F1, T9
for (const test of frames.cases) {
	const { name, bytes } = test;
	const { end } = test.expect;
	const compression =
		(["gzip", "zstd"] as const).find((kind) => name.startsWith(kind)) ?? "none";
	it.skipIf(compression === "zstd" && !hasZstd)(name, async () => {
		await assertCompressionSupported(compression);
		const wire = Buffer.concat(
			bytes.map((part) =>
				part.hex !== undefined
					? Buffer.from(part.hex, "hex")
					: Buffer.alloc(part.zeros),
			),
		);
		const rest = checkMessages(wire, compression, test);

		const server = await serveHttp2((stream) => {
			stream.respond({ ":status": 200 });
			stream.end(rest);
		});
		cleanup(server.close);
		const client = new S2({
			accessToken: "token",
			endpoints: { account: server.origin, basin: server.origin },
			compression,
			retry: { maxAttempts: 1 },
		});
		cleanup(async () => client.close());
		const session = await client
			.basin("my-basin")
			.stream("s", { forceTransport: "s2s" })
			.readSession({ stop: { waitSecs: 0 } });
		const next = withinDeadline(session.getReader().read());
		if (end.type === "clean") {
			await expect(next).resolves.toMatchObject({ done: true });
			return;
		}
		const error = await next.catch((error: unknown) => error);
		if (end.type === "ConnectionLostError") {
			expect(error).toBeInstanceOf(ConnectionLostError);
		} else if (end.type === "ProtocolError") {
			assert.instanceOf(error, ProtocolError);
			expect(error.isRetryable()).toBe(false);
			expect(error.hasNoSideEffects()).toBe(true);
		} else {
			expect(end.type).toBe("ServerError");
			assert.instanceOf(error, ServerError);
			expect(error.status).toBe(end.status);
			expect(error.code ?? null).toBe(end.code);
			expect(error.serverMessage).toBe(end.message);
			expect(error.hasNoSideEffects()).toBe(true);
			expect(error.message).toContain("readSession");
			expect(error.message).toContain("basin=my-basin");
			expect(error.message).toContain("stream=s");
		}
	});
}
