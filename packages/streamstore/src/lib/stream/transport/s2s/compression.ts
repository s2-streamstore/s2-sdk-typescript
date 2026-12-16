import type { InputType } from "node:zlib";
import { ProtocolError, ValidationError } from "../../../../error.js";
import {
	type CompressionType,
	MAX_DECOMPRESSED_PAYLOAD_BYTES,
	type S2SFrame,
} from "./framing.js";

type CompressionOptions = { maxOutputLength?: number };
type CompressionSyncFn = (
	data: InputType,
	options?: CompressionOptions,
) => Buffer;

interface CompressionModule {
	gzipSync: CompressionSyncFn;
	gunzipSync: CompressionSyncFn;
	zstdCompressSync?: CompressionSyncFn;
	zstdDecompressSync?: CompressionSyncFn;
}

const nodeZlibSpecifier = "node:zlib";
let zlibModule: CompressionModule | undefined;
let zlibPromise: Promise<CompressionModule> | undefined;

async function loadZlib(): Promise<CompressionModule> {
	if (!zlibPromise) {
		zlibPromise = import(
			/* webpackIgnore: true */
			/* @vite-ignore */
			nodeZlibSpecifier
		).then((mod) => {
			zlibModule = mod as CompressionModule;
			return zlibModule;
		});
	}
	return zlibPromise;
}

function getLoadedZlib(type: CompressionType): CompressionModule {
	if (!zlibModule) {
		throw new ProtocolError(
			`received unexpected ${type}-compressed frame: compression was not negotiated`,
		);
	}
	return zlibModule;
}

export async function assertCompressionSupported(
	type: CompressionType,
): Promise<void> {
	if (type === "none") {
		return;
	}
	const z = await loadZlib();
	if (type === "zstd" && (!z.zstdCompressSync || !z.zstdDecompressSync)) {
		throw new ValidationError(
			"zstd compression requires Node.js v22.15+ (zlib zstd APIs are unavailable in this runtime)",
		);
	}
}

export function acceptEncodingHeader(compression: CompressionType): string {
	return compression === "none" ? "identity" : compression;
}

/** Number of decoding steps, or undefined for an unexpected encoding. */
export function decodingSteps(
	header: string,
	compression: CompressionType,
): number | undefined {
	let steps = 0;
	for (const part of header.split(",")) {
		const coding = part.trim().toLowerCase();
		if (coding === "identity") continue;
		if (compression === "none" || coding !== compression) return undefined;
		steps++;
	}
	return steps;
}

// Both unary bodies and session frames use the uncompressed size for this threshold.
const COMPRESSION_THRESHOLD_BYTES = 1024;

export function compressIfSmaller(
	body: Uint8Array,
	type: CompressionType,
): Uint8Array {
	if (type === "none" || body.byteLength < COMPRESSION_THRESHOLD_BYTES)
		return body;
	const z = getLoadedZlib(type);
	const compressed =
		type === "gzip" ? z.gzipSync(body) : z.zstdCompressSync!(body);
	return compressed.byteLength < body.byteLength ? compressed : body;
}

export function decodeFrameBody(
	frame: S2SFrame,
	configured: CompressionType,
): Uint8Array {
	if (frame.compression !== "none" && frame.compression !== configured) {
		throw new ProtocolError(
			`Unexpected ${frame.compression} frame with compression set to ${configured}`,
		);
	}
	try {
		return decompressFrameBody(frame.body, frame.compression);
	} catch {
		throw new ProtocolError(`Invalid or oversized ${frame.compression} frame`);
	}
}

export function decompressFrameBody(
	body: Uint8Array,
	type: CompressionType,
	maxOutputLength: number = MAX_DECOMPRESSED_PAYLOAD_BYTES,
): Uint8Array {
	function checked(bytes: Uint8Array) {
		if (bytes.byteLength > maxOutputLength) {
			throw new ProtocolError("payload exceeds decompressed limit");
		}
		return bytes;
	}
	switch (type) {
		case "none":
			return checked(body);
		case "gzip":
			return checked(getLoadedZlib(type).gunzipSync(body, { maxOutputLength }));
		case "zstd": {
			const z = getLoadedZlib(type);
			if (!z.zstdDecompressSync) {
				throw new ProtocolError("zstd decompression requires Node.js v22.15+");
			}
			validateZstdFrames(body);
			return checked(z.zstdDecompressSync(body, { maxOutputLength }));
		}
	}
}

// Node 22 and 24 can return a valid prefix when the last zstd block is missing.
// Check the frame boundaries (RFC 8878 section 3.1) before trusting that prefix.
function validateZstdFrames(bytes: Uint8Array): void {
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	let offset = 0;
	function take(size: number) {
		const start = offset;
		offset += size;
		if (offset > bytes.length) throw new ProtocolError("Truncated zstd frame");
		return start;
	}
	do {
		const magic = view.getUint32(take(4), true);
		if (magic >>> 4 === 0x184d2a5) {
			take(view.getUint32(take(4), true));
			continue;
		}
		if (magic !== 0xfd2fb528) throw new ProtocolError("Invalid zstd frame");
		const flags = bytes[take(1)]!;
		const singleSegment = (flags & 32) !== 0;
		if (!singleSegment) take(1);
		const dictSize = flags & 3;
		if (dictSize) take(1 << (dictSize - 1));
		const contentSize = flags >>> 6;
		if (contentSize || singleSegment) take(1 << contentSize);
		for (;;) {
			const i = take(3);
			const header = bytes[i]! | (bytes[i + 1]! << 8) | (bytes[i + 2]! << 16);
			// A run-length block stores only the repeated byte.
			take(((header >> 1) & 3) === 1 ? 1 : header >>> 3);
			if (header & 1) break;
		}
		if (flags & 4) take(4);
	} while (offset < bytes.length);
}
