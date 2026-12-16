import { randomBytes } from "node:crypto";
import * as zlib from "node:zlib";
import { describe, expect, it } from "vitest";
import { ProtocolError } from "../error.js";
import {
	assertCompressionSupported,
	compressIfSmaller,
	decompressFrameBody,
} from "../lib/stream/transport/s2s/compression.js";
import {
	type CompressionType,
	frameMessage,
	MAX_FRAME_BYTES,
	MAX_FRAME_PAYLOAD_BYTES,
	S2SFrameParser,
} from "../lib/stream/transport/s2s/framing.js";

const hasZstd =
	typeof (zlib as unknown as { zstdCompressSync?: unknown })
		.zstdCompressSync === "function";

const algorithms: CompressionType[] = [
	"gzip",
	...(hasZstd ? ["zstd"] : []),
] as CompressionType[];

describe("s2s frame compression round-trip", () => {
	it.each(algorithms)("encodes and decodes %s frames", async (alg) => {
		const payload = new TextEncoder().encode(
			"the quick brown fox jumps over the lazy dog ".repeat(100),
		);

		await assertCompressionSupported(alg);
		const compressed = compressIfSmaller(payload, alg);
		expect(compressed).not.toEqual(payload);

		const frame = frameMessage({
			terminal: false,
			compression: alg,
			body: compressed,
		});

		const parser = new S2SFrameParser();
		parser.push(frame);
		const parsed = parser.parseFrame();
		expect(parsed).not.toBeNull();
		expect(parsed?.compression).toBe(alg);
		expect(parsed?.terminal).toBe(false);

		const decompressed = decompressFrameBody(parsed!.body, parsed!.compression);
		expect(new TextDecoder().decode(decompressed)).toBe(
			new TextDecoder().decode(payload),
		);
	});

	it("keeps a full frame uncompressed when gzip would exceed the limit", async () => {
		await assertCompressionSupported("gzip");
		const payload = randomBytes(MAX_FRAME_PAYLOAD_BYTES);
		const body = compressIfSmaller(payload, "gzip");
		expect(body).toBe(payload);
		expect(frameMessage({ terminal: false, body }).length).toBe(
			MAX_FRAME_BYTES + 3,
		);
	});

	it.each(algorithms)(
		"keeps terminal frames plaintext when %s is requested",
		async (alg) => {
			const payload = new TextEncoder().encode(
				JSON.stringify({ code: "BAD_REQUEST", message: "plain error" }),
			);
			const frame = frameMessage({
				terminal: true,
				statusCode: 400,
				compression: alg,
				body: payload,
			});

			const parser = new S2SFrameParser();
			parser.push(frame);
			const parsed = parser.parseFrame();
			expect(parsed).not.toBeNull();
			expect(parsed?.terminal).toBe(true);
			expect(parsed?.statusCode).toBe(400);
			expect(parsed?.compression).toBe("none");

			expect(JSON.parse(new TextDecoder().decode(parsed!.body))).toEqual({
				code: "BAD_REQUEST",
				message: "plain error",
			});
		},
	);

	it("enforces the 2.5 MiB frame encode limit", () => {
		expect(() =>
			frameMessage({
				terminal: false,
				body: new Uint8Array(MAX_FRAME_PAYLOAD_BYTES),
			}),
		).not.toThrow();

		expect(() =>
			frameMessage({
				terminal: false,
				body: new Uint8Array(MAX_FRAME_PAYLOAD_BYTES + 1),
			}),
		).toThrow("Message too large");
	});

	it("rejects an oversized length before the body arrives", () => {
		const prefix = Buffer.alloc(3);
		prefix.writeUIntBE(MAX_FRAME_BYTES + 1, 0, 3);
		const parser = new S2SFrameParser();
		parser.push(prefix);
		expect(() => parser.parseFrame()).toThrow(ProtocolError);
	});
});
