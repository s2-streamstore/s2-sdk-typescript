import { expect, it } from "vitest";
import keys from "../../../../s2-specs/sdk/vectors/keys.json" with {
	type: "json",
};
import {
	EncryptionKey,
	EncryptionKeyFormatError,
	EncryptionKeyLengthError,
	S2,
	S2Error,
	ValidationError,
} from "../index.js";
import { cleanupAfterEach, serveHttp1 } from "./helpers.js";

const cleanup = cleanupAfterEach();

// spec: r1 C4
it.each(keys.cases)("$name", async ({ text, bytes_hex, expect: expected }) => {
	const input = text ?? new Uint8Array(Buffer.from(bytes_hex!, "hex"));
	if (expected.error) {
		expect(expected.error).toBe("ValidationError");
		try {
			EncryptionKey.from(input);
		} catch (error) {
			expect(error).toBeInstanceOf(ValidationError);
			expect(error).toBeInstanceOf(S2Error);
			if (typeof input === "string" && input.trim()) {
				expect(error).toBeInstanceOf(EncryptionKeyFormatError);
			} else {
				expect(error).toBeInstanceOf(EncryptionKeyLengthError);
				expect(error).toMatchObject({
					message:
						"invalid encryption key: key material length 0 is out of range",
					length: 0,
				});
				expect(error).not.toHaveProperty("status");
				expect(error).not.toHaveProperty("code");
			}
			return;
		}
		expect.fail("Accepted an invalid encryption key");
	}

	expect(EncryptionKey.from(input)).toBe(expected.header);
	const headers: (string | string[] | undefined)[] = [];
	const server = await serveHttp1((req, res) => {
		headers.push(req.headers["s2-encryption-key"]);
		res.writeHead(200, { "content-type": "text/event-stream" });
		res.end("data: [DONE]\n\n");
	});
	cleanup(server.close);
	const client = new S2({
		accessToken: "test",
		endpoints: { account: server.origin, basin: server.origin },
		retry: { maxAttempts: 1 },
	});
	const stream = client.basin("test-basin").stream("events", {
		encryptionKey: input,
		forceTransport: "fetch",
	});
	const session = await stream.readSession({ stop: { waitSecs: 0 } });
	expect((await session.getReader().read()).done).toBe(true);
	expect(headers).toEqual([expected.header]);
	client.close();
});

it("leaves cipher-specific length limits to the server", () => {
	const bytes = new Uint8Array(64).fill(0xab);
	const key = EncryptionKey.from(bytes);
	expect(key).toBe(Buffer.from(bytes).toString("base64"));
	expect(EncryptionKey.from(key)).toBe(key);
});
