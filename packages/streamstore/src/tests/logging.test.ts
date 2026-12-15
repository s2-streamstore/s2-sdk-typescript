import { inspect } from "node:util";
import debug from "debug";
import { afterEach, expect, it, vi } from "vitest";
import { AppendInput, AppendRecord, ProtocolError, S2 } from "../index.js";

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

it("keeps server details available to append callers but out of debug logs", async () => {
	const log = vi.spyOn(debug, "log").mockImplementation(() => {});
	const previous = debug.disable();
	debug.enable("s2:*");
	const sdk = new S2({ accessToken: "private-token" });
	try {
		const stream = sdk
			.basin("test-basin")
			.stream("events", { forceTransport: "fetch", encryptionKey: "AQIDBAUG" });
		const body = "private-record";
		vi.stubGlobal("fetch", async () =>
			Response.json({ code: "bad_request", message: body }, { status: 400 }),
		);
		const session = await stream.appendSession();
		const ticket = await session.submit(
			AppendInput.create([AppendRecord.string({ body })]),
		);
		await expect(ticket.ack()).rejects.toMatchObject({ serverMessage: body });
		await expect(session.close()).rejects.toMatchObject({ status: 400 });
		expect(log).toHaveBeenCalled();
		expect(
			inspect(log.mock.calls, { depth: null, maxArrayLength: null }),
		).not.toMatch(/private-record|private-token|AQIDBAUG/);
	} finally {
		sdk.close();
		debug.enable(previous);
	}
});

it("does not quote response data in JSON parse errors", async () => {
	const sdk = new S2({ accessToken: "test" });
	try {
		vi.stubGlobal(
			"fetch",
			async () =>
				new Response('{"records":[{"body":private}]}', {
					headers: { "content-type": "application/json" },
				}),
		);
		const failure = await sdk
			.basin("test-basin")
			.stream("events")
			.read()
			.catch((error) => error);
		expect(failure).toBeInstanceOf(ProtocolError);
		expect(inspect(failure)).not.toContain("private");
	} finally {
		sdk.close();
	}
});
