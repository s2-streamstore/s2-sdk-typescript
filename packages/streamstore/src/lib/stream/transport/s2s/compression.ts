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
				throw new ValidationError(
					"zstd decompression requires Node.js v22.15+",
				);
			}
			return checked(z.zstdDecompressSync(body, { maxOutputLength }));
		}
	}
}
