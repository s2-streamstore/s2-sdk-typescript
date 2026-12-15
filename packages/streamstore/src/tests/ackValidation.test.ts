import { afterEach, expect, it, vi } from "vitest";
import * as Proto from "../generated/proto/s2.js";
import { AppendInput, AppendRecord, S2 } from "../index.js";
import { s2sAckFrame, serveHttp2, withinDeadline } from "./helpers.js";

afterEach(() => vi.unstubAllGlobals());

const record = AppendRecord.string({ body: "a" });
const batch = AppendInput.create([record]);
const pos = (seq_num: number, timestamp = 1) => ({ seq_num, timestamp });

it("rejects impossible JSON acks without retrying or rounding an unsafe batch end", async () => {
	const sdk = new S2({ accessToken: "test" });
	const stream = sdk.basin("test-basin").stream("events");
	const fetch = vi.fn();
	vi.stubGlobal("fetch", fetch);
	const max = Number.MAX_SAFE_INTEGER;
	await expect(
		stream.append({ ...batch, matchSeqNum: max }),
	).rejects.toMatchObject({ name: "ValidationError" });
	expect(fetch).not.toHaveBeenCalled();
	const valid = { start: pos(7), end: pos(8), tail: pos(9) };
	for (const override of [
		{ start: pos(6), end: pos(7) },
		{ end: pos(9) },
		{ start: pos(7, 0) },
		{ tail: pos(8, 2) },
		{ tail: pos(9, max + 1) },
		{ tail: null },
	]) {
		fetch.mockResolvedValueOnce(Response.json({ ...valid, ...override }));
		await expect(
			stream.append({ ...batch, matchSeqNum: 7 }),
		).rejects.toMatchObject({ name: "ProtocolError" });
	}
	fetch.mockResolvedValueOnce(
		new Response("{", { headers: { "Content-Type": "application/json" } }),
	);
	await expect(stream.append(batch)).rejects.toMatchObject({
		name: "ProtocolError",
	});
	expect(fetch).toHaveBeenCalledTimes(7);
	fetch.mockResolvedValueOnce(
		Response.json({
			start: pos(max - 1, max),
			end: pos(max, max),
			tail: pos(max, max),
		}),
	);
	const ack = await stream.append({ ...batch, matchSeqNum: max - 1 });
	expect(ack.end).toEqual({ seqNum: max, timestamp: max });
	sdk.close();
});

it("rejects a missing protobuf tail instead of inferring it from end", async () => {
	const sdk = new S2({ accessToken: "test" });
	const stream = sdk.basin("test-basin").stream("events");
	const body = Proto.AppendAck.toBinary({
		start: { seqNum: 0n, timestamp: 1n },
		end: { seqNum: 1n, timestamp: 1n },
	});
	vi.stubGlobal("fetch", async () => new Response(new Uint8Array(body)));
	await expect(
		stream.append(
			AppendInput.create([AppendRecord.bytes({ body: new Uint8Array([1]) })]),
		),
	).rejects.toMatchObject({ name: "ProtocolError" });
	sdk.close();
});

it("stops queued fetch writes on a regressing tail and preserves the accepted ack", async () => {
	const sdk = new S2({ accessToken: "test" });
	const stream = sdk
		.basin("test-basin")
		.stream("events", { forceTransport: "fetch" });
	const fetch = vi
		.fn()
		.mockResolvedValueOnce(
			Response.json({ start: pos(0), end: pos(1), tail: pos(3) }),
		)
		.mockResolvedValueOnce(
			Response.json({ start: pos(1), end: pos(2), tail: pos(2) }),
		);
	vi.stubGlobal("fetch", fetch);
	const session = await stream.appendSession();
	const first = await (await session.submit(batch)).ack();
	Object.assign(first.tail, { seqNum: 1 });
	const [second, third] = await Promise.all([
		session.submit(batch),
		session.submit(batch),
	]);
	await expect(withinDeadline(second.ack())).rejects.toMatchObject({
		name: "ProtocolError",
	});
	await expect(withinDeadline(third.ack())).rejects.toMatchObject({
		name: "SessionClosedError",
	});
	expect(session.lastAckedPosition()?.tail.seqNum).toBe(3);
	expect(fetch).toHaveBeenCalledTimes(2);
	sdk.close();
});

it("settles the valid s2s ack before failing the session on an unsolicited ack", async () => {
	const server = await serveHttp2((stream) => {
		stream.respond({ ":status": 200 });
		stream.once("data", () =>
			stream.write(Buffer.concat([s2sAckFrame(0, 1), s2sAckFrame(1, 2)])),
		);
	});
	const sdk = new S2({
		accessToken: "test",
		endpoints: { account: server.origin, basin: server.origin },
	});
	try {
		const session = await sdk
			.basin("test-basin")
			.stream("events", { forceTransport: "s2s" })
			.appendSession();
		const ticket = await session.submit(batch);
		await expect(withinDeadline(ticket.ack())).resolves.toMatchObject({
			end: { seqNum: 1 },
		});
		await expect(withinDeadline(session.close())).rejects.toMatchObject({
			name: "ProtocolError",
		});
		expect(session.lastAckedPosition()?.end.seqNum).toBe(1);
	} finally {
		sdk.close();
		await server.close();
	}
});
