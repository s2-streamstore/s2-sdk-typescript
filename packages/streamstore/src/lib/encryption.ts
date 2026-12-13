import { S2Error } from "../error.js";
import { encodeToBase64 } from "./base64.js";
import * as Redacted from "./redacted.js";

/**
 * Encryption algorithm for basin-level default stream encryption.
 */
export type EncryptionAlgorithm = "aegis-256" | "aes-256-gcm";

/**
 * Client-supplied encryption key input for server-side encryption.
 *
 * - `string`: standard padded base64 text (surrounding whitespace is ignored)
 * - `Uint8Array`: raw key bytes, encoded as standard padded base64 automatically
 *
 * Key length validation beyond non-emptiness is left to the server, since the
 * required length depends on the stream's cipher.
 */
export type EncryptionKeyInput = string | Uint8Array;

/**
 * Request header used for per-stream append/read encryption keys.
 */
export const S2_ENCRYPTION_KEY_HEADER = "s2-encryption-key";

/**
 * Thrown when a client-supplied encryption key is empty.
 *
 * Key length validation beyond non-emptiness is left to the server, since the
 * required length depends on the stream's cipher.
 */
export class EncryptionKeyLengthError extends S2Error {
	/** Length of the supplied key material (characters for strings, bytes for `Uint8Array`). */
	public readonly length: number;

	constructor(length: number) {
		super({
			message: `invalid encryption key: key material length ${length} is out of range`,
			origin: "sdk",
		});
		this.length = length;
		this.name = "EncryptionKeyLengthError";
	}
}

/**
 * Thrown when a string encryption key is not valid standard padded base64.
 */
export class EncryptionKeyFormatError extends S2Error {
	constructor() {
		super({
			message: "invalid encryption key: key material is not valid base64",
			origin: "sdk",
		});
		this.name = "EncryptionKeyFormatError";
	}
}

const BASE64_PATTERN =
	/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

/**
 * Helpers for normalizing client-supplied encryption keys for server-side encryption.
 */
export const EncryptionKey = {
	/**
	 * Normalize non-empty key material into standard padded base64 for the
	 * `s2-encryption-key` header.
	 *
	 * Accepts raw key bytes (`Uint8Array`) or standard padded base64 text
	 * (`string`, ignoring surrounding whitespace). Key length validation beyond
	 * non-emptiness is left to the server, since the required length depends on
	 * the stream's cipher.
	 *
	 * @throws {EncryptionKeyLengthError} If the key is empty.
	 * @throws {EncryptionKeyFormatError} If a string key is not valid standard padded base64.
	 */
	from(value: EncryptionKeyInput): string {
		const normalized =
			typeof value === "string" ? value.trim() : encodeToBase64(value);
		const keyMaterialLength =
			typeof value === "string" ? normalized.length : value.byteLength;

		// Key length validation beyond non-emptiness is left to the server,
		// since the required length depends on the stream's cipher.
		if (normalized.length === 0) {
			throw new EncryptionKeyLengthError(keyMaterialLength);
		}
		if (!BASE64_PATTERN.test(normalized)) {
			throw new EncryptionKeyFormatError();
		}

		return normalized;
	},
};

export function resolveEncryptionKey(
	value: EncryptionKeyInput | undefined | null,
): Redacted.Redacted<string> | undefined {
	if (value === undefined || value === null) {
		return undefined;
	}

	return Redacted.make(EncryptionKey.from(value));
}
