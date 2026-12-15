import { expect, it, vi } from "vitest";
import { ClientClosedError, S2 } from "../index.js";
import { createSessionTransport } from "../lib/stream/factory.js";

vi.mock("../lib/stream/factory.js", () => ({
	createSessionTransport: vi.fn(),
}));

// Regressions: #96, #140
it("shares a pending transport and closes it without opening sessions after close", async () => {
	const transport = {
		makeReadSession: vi.fn(),
		makeReadBatchSession: vi.fn(),
		makeAppendSession: vi.fn(),
		close: vi.fn(async () => {}),
	};
	vi.mocked(createSessionTransport).mockResolvedValue(transport);
	const client = new S2({ accessToken: "test" });
	const stream = client.basin("test-basin").stream("events");
	const sessions = [
		stream.readSession(),
		stream.readBatchSession(),
		stream.appendSession(),
	];
	const close = stream.close();
	await Promise.all(
		sessions.map((session) =>
			expect(session).rejects.toBeInstanceOf(ClientClosedError),
		),
	);
	await close;
	expect(createSessionTransport).toHaveBeenCalledTimes(1);
	expect(transport.makeReadSession).not.toHaveBeenCalled();
	expect(transport.makeReadBatchSession).not.toHaveBeenCalled();
	expect(transport.makeAppendSession).not.toHaveBeenCalled();
	expect(transport.close).toHaveBeenCalledTimes(1);
	await client.close();
}, 2000);
