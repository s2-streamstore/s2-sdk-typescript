import { describe, expect, it } from "vitest";
import { ProtocolError } from "../error.js";
import { AppendInput, AppendRecord, S2 } from "../index.js";
import { cleanupAfterEach, serveHttp1, withinDeadline } from "./helpers.js";

/**
 * Detail bug_d38cd0d0: malformed HTTP 200 protobuf bodies on unary fetch
 * read/append escaped as raw protobuf-ts exceptions instead of non-retryable
 * ProtocolError values.
 */
describe("malformed protobuf 200 responses (bug_d38cd0d0)", () => {
	const cleanup = cleanupAfterEach();

	it("surfaces malformed protobuf 200 responses as non-retryable ProtocolError on read() and append()", async () => {
		let requests = 0;
		const truncatedProto = Buffer.from([0x0a, 0x64]);
		const server = await serveHttp1((req, res) => {
			requests++;
			req.resume();
			req.on("end", () => {
				res.writeHead(200, { "content-type": "application/protobuf" });
				res.end(truncatedProto);
			});
		});
		cleanup(server.close);

		const stream = new S2({
			accessToken: "token",
			endpoints: { account: server.origin, basin: server.origin },
			retry: { maxAttempts: 2, minBaseDelayMillis: 1, maxBaseDelayMillis: 5 },
		})
			.basin("test-basin")
			.stream("events", { forceTransport: "fetch" });
		cleanup(() => withinDeadline(stream.close()));

		const readErr = await stream
			.read(undefined, { as: "bytes" })
			.catch((e) => e);
		expect(readErr).toBeInstanceOf(ProtocolError);
		expect(readErr.cause).toBeInstanceOf(Error);
		expect(requests).toBe(1);

		const appendErr = await stream
			.append(
				AppendInput.create([AppendRecord.bytes({ body: new Uint8Array([1]) })]),
			)
			.catch((e) => e);
		expect(appendErr).toBeInstanceOf(ProtocolError);
		expect(appendErr.cause).toBeInstanceOf(Error);
		expect(requests).toBe(2);
	});
});
