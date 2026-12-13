import { S2Error } from "../error.js";
import { encodeToBase64 } from "./base64.js";
import * as Redacted from "./redacted.js";

/**
 * Encryption algorithm for basin-level default stream encryption.
 */
export type EncryptionAlgorithm = "aegis-256" | "aes-256-gcm";

/**
 * Accepted input for client-supplied encryption keys.
 *
 * - `string`: base64-encoded key material
 * - `Uint8Array`: raw key material, which will be base64-encoded automatically
 */
export type EncryptionKeyInput = string | Uint8Array;

/**
 * Request header used for per-stream append/read encryption keys.
 */
export const S2_ENCRYPTION_KEY_HEADER = "s2-encryption-key";

export class EncryptionKeyLengthError extends S2Error {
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
 * Helpers for normalizing client-supplied encryption keys.
 */
export const EncryptionKey = {
	/**
	 * Normalize key material into the base64-encoded header form accepted by S2.
	 *
	 * Rejects empty keys and non-base64 strings; key length validation is
	 * otherwise left to the server since the required length depends on the
	 * stream's cipher.
	 *
	 * @throws {EncryptionKeyLengthError} If the key is empty
	 * @throws {EncryptionKeyFormatError} If a string key is not valid standard base64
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
