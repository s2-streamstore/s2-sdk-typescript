import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import * as zlib from "node:zlib";
import { describe, expect, it } from "vitest";
import { ProtocolError } from "../error.js";
import {
	assertCompressionSupported,
	compressIfSmaller,
	decodeFrameBody,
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

function rawFrame(length: number, flag: number, body = new Uint8Array(0)) {
	return new Uint8Array([
		(length >> 16) & 0xff,
		(length >> 8) & 0xff,
		length & 0xff,
		flag,
		...body,
	]);
}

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

	it("rejects frames over the 2.5 MiB decode limit", () => {
		const parser = new S2SFrameParser();
		parser.push(rawFrame(MAX_FRAME_BYTES + 1, 0));
		expect(() => parser.parseFrame()).toThrow("frame exceeds decode limit");
	});

	it("rejects unknown compression bits", () => {
		const parser = new S2SFrameParser();
		parser.push(rawFrame(1, 0x60));
		expect(() => parser.parseFrame()).toThrow("unknown compression algorithm");
	});

	it("rejects terminal frames missing a status code", () => {
		const parser = new S2SFrameParser();
		parser.push(rawFrame(1, 0x80));
		expect(() => parser.parseFrame()).toThrow(
			"terminal message missing status code",
		);
	});
});

const frames = JSON.parse(
	readFileSync(
		new URL(
			"../../../../s2-specs/sdk/vectors/s2s-frames.json",
			import.meta.url,
		),
		"utf8",
	),
).cases as {
	rule: string;
	name: string;
	bytes: ({ hex: string } | { zeros: number })[];
	expect: {
		messages: { payload_len: number; payload_sha256: string }[];
		end: { type: string };
	};
}[];

// spec: r1 C6
for (const test of frames.filter(
	(c) => c.rule === "C6" || c.name === "message of the largest length",
)) {
	const encoding = test.name.startsWith("zstd") ? "zstd" : "gzip";
	it.skipIf(encoding === "zstd" && !hasZstd)(test.name, async () => {
		await assertCompressionSupported(encoding);
		const parser = new S2SFrameParser();
		for (const part of test.bytes)
			parser.push(
				"hex" in part ? Buffer.from(part.hex, "hex") : Buffer.alloc(part.zeros),
			);
		const decode = () => decodeFrameBody(parser.parseFrame()!, encoding);
		if (test.expect.end.type === "ProtocolError") {
			expect(decode).toThrow(ProtocolError);
			return;
		}
		const payload = decode();
		const expected = test.expect.messages[0]!;
		expect(payload.byteLength).toBe(expected.payload_len);
		expect(createHash("sha256").update(payload).digest("hex")).toBe(
			expected.payload_sha256,
		);
	});
}
