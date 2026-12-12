/**
 * S2S Protocol Message Framing
 *
 * Message format:
 * - 3 bytes: Length prefix (total message length including flag byte, big-endian)
 * - 1 byte: Flag byte [T][CC][A][RRRR]
 *   - T (bit 7): Terminal flag (1 = stream ends after this message)
 *   - CC (bits 6-5): Compression (00=none, 01=zstd, 10=gzip)
 *   - A (bit 4): Reconnect advised (regular frames only; the server is
 *     draining and asks the session to move to a new connection)
 *   - RRRR (bits 3-0): Reserved
 * - Variable: Body (protobuf message or JSON error for terminal frames)
 */

export type CompressionType = "none" | "zstd" | "gzip";

const FLAG_TOTAL_SIZE = 1;
const STATUS_CODE_SIZE = 2;
export const MAX_FRAME_BYTES = 2.5 * 1024 * 1024;
export const MAX_FRAME_PAYLOAD_BYTES = MAX_FRAME_BYTES - FLAG_TOTAL_SIZE;
export const MAX_DECOMPRESSED_PAYLOAD_BYTES = MAX_FRAME_PAYLOAD_BYTES;

export interface S2SFrame {
	terminal: boolean;
	compression: CompressionType;
	/** Server is draining; the session should move to a new connection. */
	reconnectAdvised: boolean;
	body: Uint8Array;
	statusCode?: number; // Only for terminal frames
}

/**
 * Frame a message for s2s protocol
 */
export function frameMessage(opts: {
	terminal: boolean;
	compression?: CompressionType;
	body: Uint8Array;
	statusCode?: number;
}): Uint8Array {
	const compression = opts.terminal ? "none" : (opts.compression ?? "none");

	// Build flag byte
	let flag = 0;
	if (opts.terminal) {
		flag |= 0x80; // Set bit 7
	}
	if (compression === "zstd") {
		flag |= 0x20; // Set bit 5
	} else if (compression === "gzip") {
		flag |= 0x40; // Set bit 6
	}

	// For terminal frames with status code, prepend 2-byte status code to body
	let body = opts.body;
	if (opts.terminal && opts.statusCode !== undefined) {
		const statusBytes = new Uint8Array(2);
		statusBytes[0] = (opts.statusCode >> 8) & 0xff;
		statusBytes[1] = opts.statusCode & 0xff;
		body = new Uint8Array(statusBytes.length + opts.body.length);
		body.set(statusBytes, 0);
		body.set(opts.body, statusBytes.length);
	}

	// Calculate total length (flag + body)
	const length = 1 + body.length;

	if (length > MAX_FRAME_BYTES) {
		throw new Error(
			`Message too large: ${length} bytes (max ${MAX_FRAME_BYTES} bytes)`,
		);
	}

	// Allocate frame buffer
	const frame = new Uint8Array(3 + length);

	// Write 3-byte length prefix (big-endian)
	frame[0] = (length >> 16) & 0xff;
	frame[1] = (length >> 8) & 0xff;
	frame[2] = length & 0xff;

	// Write flag byte
	frame[3] = flag;

	// Write body
	frame.set(body, 4);

	return frame;
}

/**
 * Parser for reading s2s frames from a stream
 */
export class S2SFrameParser {
	private buffer: Uint8Array = new Uint8Array(0);

	/**
	 * Add data to the parser buffer
	 */
	public push(data: Uint8Array): void {
		const newBuffer = new Uint8Array(this.buffer.length + data.length);
		newBuffer.set(this.buffer, 0);
		newBuffer.set(data, this.buffer.length);
		this.buffer = newBuffer;
	}

	/**
	 * Try to parse the next frame from the buffer
	 * Returns null if not enough data available
	 */
	public parseFrame(): S2SFrame | null {
		// The length prefix is checked as soon as it arrives, so a bad one
		// fails even if the response ends right after it.
		if (this.buffer.length < 3) {
			return null;
		}

		// Read 3-byte length prefix (big-endian)
		const length =
			(this.buffer[0]! << 16) | (this.buffer[1]! << 8) | this.buffer[2]!;

		if (length > MAX_FRAME_BYTES) {
			throw new Error("frame exceeds decode limit");
		}

		// The protocol requires at least a flag byte, so length must be >= 1
		if (length < 1) {
			throw new Error(
				`Invalid S2S frame: length prefix is 0, but the flag byte is mandatory (minimum length is 1)`,
			);
		}

		// Check if we have the full message
		if (this.buffer.length < 3 + length) {
			return null;
		}

		// Read flag byte
		const flag = this.buffer[3]!;
		const terminal = (flag & 0x80) !== 0;
		const reconnectAdvised = !terminal && (flag & 0x10) !== 0;
		const compressionBits = (flag & 0x60) >> 5;
		let compression: CompressionType;
		switch (compressionBits) {
			case 0:
				compression = "none";
				break;
			case 1:
				compression = "zstd";
				break;
			case 2:
				compression = "gzip";
				break;
			default:
				// A terminal message is never compressed; its other flag bits
				// are ignored.
				if (!terminal) {
					throw new Error("unknown compression algorithm");
				}
				compression = "none";
		}

		// Extract body (length includes flag byte, so body is length - 1 bytes)
		let body = this.buffer.slice(4, 4 + length - 1);
		let statusCode: number | undefined;

		// For terminal frames, check for status code
		if (terminal) {
			if (body.length < STATUS_CODE_SIZE) {
				throw new Error("terminal message missing status code");
			}
			statusCode = (body[0]! << 8) | body[1]!;
			body = body.slice(STATUS_CODE_SIZE);
		}

		// Remove parsed frame from buffer
		this.buffer = this.buffer.slice(3 + length);

		return {
			terminal,
			compression,
			reconnectAdvised,
			body,
			statusCode,
		};
	}

	/**
	 * Check if parser has any buffered data
	 */
	public hasData(): boolean {
		return this.buffer.length > 0;
	}
}
