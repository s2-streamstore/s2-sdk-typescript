import { createHash } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { ServerError } from "../../error.js";
import { assertCompressionSupported } from "../../lib/stream/transport/s2s/compression.js";
import { S2SDecoder } from "../../lib/stream/transport/s2s/decode.js";
import { type ByteChunk, bytesOf, caseTitle, loadVectors } from "./vectors.js";

type ExpectedMessage = {
	payload_hex?: string;
	payload_len?: number;
	payload_sha256?: string;
	reconnect_advised: boolean;
};

type FrameCase = {
	rule: string;
	name: string;
	bytes: ByteChunk[];
	expect: {
		messages: ExpectedMessage[];
		end: {
			type: string;
			status?: number;
			code?: string | null;
			message?: string;
		};
	};
};

function decodeAll(bytes: Uint8Array, chunkSize: number) {
	const decoder = new S2SDecoder();
	const messages: { payload: Buffer; reconnect_advised: boolean }[] = [];
	try {
		for (let offset = 0; offset < bytes.length; offset += chunkSize) {
			decoder.push(bytes.subarray(offset, offset + chunkSize));
			for (let m = decoder.next(); m !== null; m = decoder.next()) {
				messages.push({
					payload: Buffer.from(m.payload),
					reconnect_advised: m.reconnectAdvised,
				});
			}
		}
		decoder.finish();
	} catch (error) {
		const e = error as Error;
		return {
			messages,
			end:
				e instanceof ServerError
					? {
							type: e.name,
							status: e.status,
							code: e.code ?? null,
							message: e.message,
						}
					: { type: e.name },
		};
	}
	return { messages, end: { type: "clean" } };
}

// spec: r1 C6, E2, F1, T9
describe("s2s-frames.json vectors", () => {
	const cases = loadVectors<FrameCase>("s2s-frames.json");
	// Node gained zstd in 22.15; the SDK never negotiates it on older versions.
	let zstd = true;
	beforeAll(async () => {
		await assertCompressionSupported("gzip");
		zstd = await assertCompressionSupported("zstd").then(
			() => true,
			() => false,
		);
	});
	it.for(cases.map((c, i) => [caseTitle(c, i), c] as const))(
		"%s",
		([, c], ctx) => {
			if (!zstd && c.name.includes("zstd")) ctx.skip();
			const bytes = bytesOf(c.bytes);
			// Whole, and split mid-frame, since the network may split anywhere.
			const split = bytes.length < 4096 ? 7 : 64 * 1024;
			for (const chunkSize of [Math.max(bytes.length, 1), split]) {
				const decoded = decodeAll(bytes, chunkSize);
				expect(decoded.end).toEqual(c.expect.end);
				expect(decoded.messages.map((m) => m.reconnect_advised)).toEqual(
					c.expect.messages.map((m) => m.reconnect_advised),
				);
				decoded.messages.forEach((m, i) => {
					const want = c.expect.messages[i]!;
					if (want.payload_hex !== undefined) {
						expect(m.payload.toString("hex")).toBe(want.payload_hex);
					} else {
						expect(m.payload.length).toBe(want.payload_len);
						expect(createHash("sha256").update(m.payload).digest("hex")).toBe(
							want.payload_sha256,
						);
					}
				});
			}
		},
	);
});
