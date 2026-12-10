import { describe, expect, it } from "vitest";
import { ValidationError } from "../error.js";
import { EncryptionKey, EncryptionKeyLengthError } from "../index.js";

const KEY_B64 = "AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA=";
const KEY_BYTES = new Uint8Array([
	1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22,
	23, 24, 25, 26, 27, 28, 29, 30, 31, 32,
]);

describe("EncryptionKey", () => {
	it("trims base64-encoded string input", () => {
		expect(EncryptionKey.from(`  ${KEY_B64}\n`)).toBe(KEY_B64);
	});

	it("encodes raw key material as base64", () => {
		expect(EncryptionKey.from(KEY_BYTES)).toBe(KEY_B64);
	});

	it("reports invalid key length as a validation error", () => {
		try {
			EncryptionKey.from("   ");
			throw new Error("expected EncryptionKey.from() to throw");
		} catch (error) {
			expect(error).toBeInstanceOf(EncryptionKeyLengthError);
			expect(error).toBeInstanceOf(ValidationError);
			expect(error).toMatchObject({
				message: "invalid encryption key: key material is empty",
				length: 0,
			});
		}
	});
});
