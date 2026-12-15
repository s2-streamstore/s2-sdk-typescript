import { describe, expect, it } from "vitest";
import { S2Error, ValidationError } from "../error.js";
import {
	EncryptionKey,
	EncryptionKeyFormatError,
	EncryptionKeyLengthError,
} from "../index.js";

const KEY_B64 = "AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA=";
const KEY_BYTES = new Uint8Array([
	1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22,
	23, 24, 25, 26, 27, 28, 29, 30, 31, 32,
]);

describe("EncryptionKey", () => {
	it("normalizes base64 strings and raw bytes and defers key length checks to the server", () => {
		expect(EncryptionKey.from(KEY_B64)).toBe(KEY_B64);
		expect(EncryptionKey.from(`  ${KEY_B64}\n`)).toBe(KEY_B64);
		expect(EncryptionKey.from(KEY_BYTES)).toBe(KEY_B64);
		// Short and long valid keys are accepted; cipher-specific length checks belong on the server.
		expect(EncryptionKey.from("+/8=")).toBe("+/8=");
		const longBytes = new Uint8Array(64).fill(0xab);
		const longB64 = EncryptionKey.from(longBytes);
		expect(longB64.length).toBe(88);
		expect(EncryptionKey.from(longB64)).toBe(longB64);
	});

	it("rejects empty keys as an sdk error without an HTTP status", () => {
		for (const input of ["", "   \n", new Uint8Array(0)]) {
			try {
				EncryptionKey.from(input);
				throw new Error("expected EncryptionKey.from() to throw");
			} catch (error) {
				expect(error).toBeInstanceOf(EncryptionKeyLengthError);
				expect(error).toBeInstanceOf(ValidationError);
				expect(error).toBeInstanceOf(S2Error);
				expect(error).toMatchObject({
					message:
						"invalid encryption key: key material length 0 is out of range",
					length: 0,
				});
				expect("status" in (error as object)).toBe(false);
				expect("code" in (error as object)).toBe(false);
			}
		}
	});

	it("rejects non-standard base64 text", () => {
		const invalid = [
			"!!!INVALID!!!",
			"AAECAwQFBgcICQoLDA0O\nDxAREhMUFRYXGBkaGxwdHh8=",
			"AAECAwQFBgcICQoLDA0O DxAREhMUFRYXGBkaGxwdHh8=",
			"AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8",
			"-_8=",
		];
		for (const input of invalid) {
			expect(() => EncryptionKey.from(input)).toThrowError(
				EncryptionKeyFormatError,
			);
		}
	});
});
