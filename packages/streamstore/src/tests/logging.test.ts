import { inspect } from "node:util";
import debug from "debug";
import { afterEach, expect, it, vi } from "vitest";
import {
	AppendInput,
	AppendRecord,
	ProtocolError,
	S2,
	type S2ClientOptions,
	S2Environment,
} from "../index.js";
import * as Redacted from "../lib/redacted.js";

afterEach(() => {
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
});

// L1, L2, L3
it.each([false, true])(
	"keeps server details out of logs with debug enabled=%s",
	async (enabled) => {
		const log = vi.spyOn(debug, "log").mockImplementation(() => {});
		const previous = debug.disable();
		if (enabled) debug.enable("s2:*");
		const sdk = new S2({ accessToken: "private-token" });
		try {
			const stream = sdk.basin("test-basin").stream("events", {
				forceTransport: "fetch",
				encryptionKey: "AQIDBAUG",
			});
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
			expect(log.mock.calls.length > 0).toBe(enabled);
			expect(
				inspect(log.mock.calls, { depth: null, maxArrayLength: null }),
			).not.toMatch(/private-record|private-token|AQIDBAUG/);
		} finally {
			sdk.close();
			debug.enable(previous);
		}
	},
);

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

it("redacts environment settings when printed and keeps the token usable", async () => {
	const token = "synthetic-token";
	vi.stubEnv("S2_ACCESS_TOKEN", token);
	vi.stubEnv("S2_ACCOUNT_ENDPOINT", undefined);
	vi.stubEnv("S2_BASIN_ENDPOINT", undefined);
	const settings = S2Environment.parse();
	expect(inspect(settings)).not.toContain(token);
	expect(inspect(settings, { customInspect: false })).not.toContain(token);
	expect(JSON.stringify(settings)).not.toContain(token);

	const fetch = vi.fn(async (_request: Request) =>
		Response.json({ basins: [], has_more: false }),
	);
	vi.stubGlobal("fetch", fetch);
	const sdk = new S2({ ...settings } as S2ClientOptions);
	try {
		await sdk.basins.list();
		expect(fetch.mock.calls[0]![0].headers.get("authorization")).toBe(
			`Bearer ${token}`,
		);
	} finally {
		sdk.close();
	}
});

// Regression: #91
it("keeps tokens redacted in text and JSON even if code tries to replace toJSON", () => {
	const token = Redacted.make("secret");
	expect(() => {
		Object.getPrototypeOf(token).toJSON = () => Redacted.value(token);
	}).toThrow();
	expect(JSON.stringify(token)).toBe('"<redacted>"');
	expect(String(token)).toBe("<redacted>");
	expect(Redacted.value(token)).toBe("secret");
	expect(Redacted).not.toHaveProperty("redactedRegistry");
	expect(Redacted).not.toHaveProperty("proto");
});
