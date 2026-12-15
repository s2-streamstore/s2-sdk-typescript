import { describe, expect, it } from "vitest";
import { ReadUnwrittenError, S2Error, ServerError } from "../../error.js";
import { readResponseError } from "../../lib/stream/transport/fetch/shared.js";

/**
 * Issue #154: SDK SSE read session crashes when server returns non-JSON error responses.
 */
describe("Issue #154: non-object error responses should not crash", () => {
	it("handles string error (non-JSON response body) gracefully", () => {
		const result = readResponseError(
			{ status: 502, statusText: "Bad Gateway" },
			"Bad Gateway",
		);

		expect(result).toBeInstanceOf(ServerError);
		expect((result as ServerError).serverMessage).toBe("Bad Gateway");
		expect(result.message).toBe("HTTP 502: Bad Gateway");
		expect((result as ServerError).status).toBe(502);
		expect((result as ServerError).code).toBeUndefined();
	});

	it("handles object error with message correctly", () => {
		const result = readResponseError(
			{ status: 404, statusText: "Not Found" },
			{ message: "Stream not found", code: "stream_not_found" },
		);

		expect(result).toBeInstanceOf(ServerError);
		expect((result as ServerError).serverMessage).toBe("Stream not found");
		expect(result.message).toBe(
			"stream_not_found (HTTP 404): Stream not found",
		);
		expect((result as ServerError).code).toBe("stream_not_found");
		expect((result as ServerError).status).toBe(404);
	});

	it("keeps 416 with string error as plain ServerError (no fabricated tail)", () => {
		const result = readResponseError(
			{ status: 416, statusText: "Range Not Satisfiable" },
			"Requested Range Not Satisfiable",
		);

		expect(result).toBeInstanceOf(ServerError);
		expect(result).not.toBeInstanceOf(ReadUnwrittenError);
		expect((result as ServerError).status).toBe(416);
		expect((result as ServerError).serverMessage).toBe(
			"Requested Range Not Satisfiable",
		);
		expect(result.message).toBe("HTTP 416: Requested Range Not Satisfiable");
	});

	it("handles null error gracefully", () => {
		const result = readResponseError(
			{ status: 500, statusText: "Internal Server Error" },
			null,
		);

		expect(result).toBeInstanceOf(S2Error);
		expect(result).toBeInstanceOf(ServerError);
		expect((result as ServerError).serverMessage).toBe("500");
		expect(result.message).toBe("HTTP 500");
		expect((result as ServerError).status).toBe(500);
	});
});
