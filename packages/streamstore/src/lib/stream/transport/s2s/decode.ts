import {
	ConnectionLostError,
	ProtocolError,
	S2Error,
	serverError,
} from "../../../../error.js";
import { decompressFrameBody } from "./compression.js";
import { S2SFrameParser } from "./framing.js";

/** A regular message of a session response. */
export type S2SMessage = {
	/** The decompressed payload. */
	payload: Uint8Array;
	/** Whether the server asked the session to move to a new connection. */
	reconnectAdvised: boolean;
};

/** Decodes the body of an `s2s` session response into its messages. */
export class S2SDecoder {
	private readonly parser = new S2SFrameParser();

	push(chunk: Uint8Array): void {
		this.parser.push(chunk);
	}

	/**
	 * The next regular message, or `null` when more bytes are needed.
	 *
	 * @throws {ServerError} At a terminal message with a status from 300 to 599.
	 * @throws {ProtocolError} At a malformed message, or a terminal message
	 *   with any other status.
	 */
	next(): S2SMessage | null {
		let frame: ReturnType<S2SFrameParser["parseFrame"]>;
		try {
			frame = this.parser.parseFrame();
		} catch (cause) {
			throw asProtocolError(cause);
		}
		if (!frame) {
			return null;
		}
		if (frame.terminal) {
			const status = frame.statusCode ?? 0;
			if (status < 300 || status > 599) {
				throw new ProtocolError(
					`session ended with a terminal message of status ${status}`,
				);
			}
			throw serverError(status, frame.body);
		}
		let payload: Uint8Array;
		try {
			payload = decompressFrameBody(frame.body, frame.compression);
		} catch (cause) {
			throw asProtocolError(cause);
		}
		return { payload, reconnectAdvised: frame.reconnectAdvised };
	}

	/**
	 * Call when the response body ends.
	 *
	 * @throws {ConnectionLostError} If it ended inside a message.
	 */
	finish(): void {
		if (this.parser.hasData()) {
			throw new ConnectionLostError("session response ended inside a message");
		}
	}
}

function asProtocolError(cause: unknown): S2Error {
	if (cause instanceof S2Error) {
		return cause;
	}
	return new ProtocolError(
		`malformed session message: ${cause instanceof Error ? cause.message : String(cause)}`,
		{ cause },
	);
}
