import { create, toBinary } from "@bufbuild/protobuf";
import { afterEach, assert, expect, it, vi } from "vitest";
import acks from "../../../../s2-specs/sdk/vectors/acks.json" with {
	type: "json",
};
import * as Proto from "../generated/proto/s2.js";
import {
	AppendInput,
	AppendRecord,
	type AppendSession,
	ProtocolError,
	S2,
} from "../index.js";
import {
	frameMessage,
	S2SFrameParser,
} from "../lib/stream/transport/s2s/framing.js";
import {
	cleanupAfterEach,
	serveHttp2,
	waitFor,
	withinDeadline,
} from "./helpers.js";

const cleanup = cleanupAfterEach();
afterEach(() => vi.unstubAllGlobals());

type Case = (typeof acks.cases)[number];
type Ack = Case["ack"];
const record = AppendRecord.string({ body: "a" });
const bytes = AppendRecord.bytes({ body: Uint8Array.of(1) });

function testStream(origin?: string) {
	const sdk = new S2({
		accessToken: "test",
		endpoints: origin ? { account: origin, basin: origin } : undefined,
	});
	cleanup(async () => sdk.close());
	return sdk
		.basin("test-basin")
		.stream("events", { forceTransport: origin ? "s2s" : "fetch" });
}

function positions<T>(ack: Ack, parse: (decimal: string) => T) {
	const position = (p: Ack["start"]) =>
		p ? { seqNum: parse(p.seq_num), timestamp: parse(p.timestamp) } : undefined;
	return {
		start: position(ack.start),
		end: position(ack.end),
		tail: position(ack.tail),
	};
}

function expectedAck(c: Case) {
	const ack = positions(c.ack, Number);
	let outcome = c.expect;
	if (typeof outcome !== "string") {
		const safe = Object.values(ack).every(
			(p) =>
				p &&
				Number.isSafeInteger(p.seqNum) &&
				Number.isSafeInteger(p.timestamp),
		);
		outcome = safe ? outcome.if_representable : outcome.otherwise;
	}
	if (outcome === "valid") return ack;
	expect(outcome).toBe("ProtocolError");
	return undefined;
}

function jsonAck(ack: Ack) {
	// Send the exact decimal digits, even outside JavaScript's safe range.
	return new Response(JSON.stringify(ack).replace(/"(\d+)"/g, "$1"), {
		headers: { "Content-Type": "application/json" },
	});
}

function protoAck(ack: Ack) {
	return toBinary(
		Proto.AppendAckSchema,
		create(Proto.AppendAckSchema, positions(ack, BigInt)),
	);
}

function input(count: number, match?: string, item: AppendRecord = record) {
	return AppendInput.create(
		Array.from({ length: count }, () => item),
		{
			matchSeqNum: match === undefined ? undefined : Number(match),
		},
	);
}

async function checkAck(
	result: Promise<unknown>,
	expected: ReturnType<typeof expectedAck>,
) {
	if (expected) {
		await expect(withinDeadline(result)).resolves.toEqual(expected);
		return;
	}
	const error = await withinDeadline(result).catch((error: unknown) => error);
	assert.instanceOf(error, ProtocolError);
	expect(error.isRetryable()).toBe(false);
	expect(error.hasNoSideEffects()).toBe(false);
}

// spec: r1 A1, D4
it.each(acks.cases.filter((c) => !c.prev_ack && c.has_in_flight !== false))(
	"append: $name",
	async (c) => {
		const stream = testStream();
		const fetch = vi
			.fn()
			.mockResolvedValueOnce(jsonAck(c.ack))
			.mockResolvedValueOnce(
				new Response(new Uint8Array(protoAck(c.ack)), {
					headers: { "Content-Type": "application/protobuf" },
				}),
			);
		vi.stubGlobal("fetch", fetch);
		const expected = expectedAck(c);
		const { record_count, match_seq_num } = c;
		assert(record_count !== undefined);
		await checkAck(stream.append(input(record_count, match_seq_num)), expected);
		await checkAck(
			stream.append(input(record_count, match_seq_num, bytes)),
			expected,
		);
		expect(fetch).toHaveBeenCalledTimes(2);
	},
);

async function checkSession(c: Case, session: AppendSession) {
	const previous = c.prev_ack && positions(c.prev_ack, Number);
	if (c.prev_ack) {
		const count =
			Number(c.prev_ack.end.seq_num) - Number(c.prev_ack.start.seq_num);
		const ticket = await session.submit(input(count));
		await expect(withinDeadline(ticket.ack())).resolves.toEqual(previous);
	}
	const accepted = expectedAck(c);
	if (c.has_in_flight === false) {
		await waitFor(() => session.state().status === "failed", 2000);
	} else {
		assert(c.record_count !== undefined);
		const ticket = await session.submit(input(c.record_count, c.match_seq_num));
		await checkAck(ticket.ack(), accepted);
	}

	expect(session.state()).toMatchObject({
		status: accepted ? "open" : "failed",
		failure: accepted ? undefined : expect.any(ProtocolError),
		ackedBatches: (previous ? 1 : 0) + (accepted ? 1 : 0),
		lastAck: accepted ?? previous,
		unackedBatches: 0,
		unackedBytes: 0,
	});
	const closed = withinDeadline(session.close());
	if (accepted) await closed;
	else await expect(closed).rejects.toBeInstanceOf(ProtocolError);
}

it.each(acks.cases.filter((c) => c.has_in_flight !== false))(
	"fetch session: $name",
	async (c) => {
		const fetch = vi.fn();
		if (c.prev_ack) fetch.mockResolvedValueOnce(jsonAck(c.prev_ack));
		fetch.mockResolvedValueOnce(jsonAck(c.ack));
		vi.stubGlobal("fetch", fetch);
		await checkSession(c, await testStream().appendSession());
		expect(fetch).toHaveBeenCalledTimes(c.prev_ack ? 2 : 1);
	},
);

it.each(acks.cases)("s2s session: $name", async (c) => {
	const frame = (ack: Ack) =>
		Buffer.from(frameMessage({ terminal: false, body: protoAck(ack) }));
	const frames = c.prev_ack
		? [frame(c.prev_ack), frame(c.ack)]
		: [frame(c.ack)];
	// An unsolicited ack follows the first one without waiting for a second batch.
	const responses =
		c.has_in_flight === false ? [Buffer.concat(frames)] : frames;
	let received = 0;
	const server = await serveHttp2((stream) => {
		stream.respond({ ":status": 200 });
		const parser = new S2SFrameParser();
		stream.on("data", (chunk: Buffer) => {
			parser.push(chunk);
			while (parser.parseFrame()) {
				const response = responses[received++];
				if (response) stream.write(response);
			}
		});
		stream.on("end", () => stream.end());
	});
	cleanup(server.close);
	await checkSession(c, await testStream(server.origin).appendSession());
	expect(received).toBe(responses.length);
});

const batch = input(1);
const pos = (seq_num: number) => ({ seq_num, timestamp: 1 });

it("rejects unsafe batch ends before sending and invalid JSON responses without retrying", async () => {
	const stream = testStream();
	const fetch = vi.fn();
	vi.stubGlobal("fetch", fetch);
	const max = Number.MAX_SAFE_INTEGER;
	await expect(
		stream.append({ ...batch, matchSeqNum: max }),
	).rejects.toMatchObject({ name: "ValidationError" });
	expect(fetch).not.toHaveBeenCalled();
	const unsafeTail = { seq_num: 2, timestamp: max + 1 };
	fetch
		.mockResolvedValueOnce(
			Response.json({ start: pos(0), end: pos(1), tail: unsafeTail }),
		)
		.mockResolvedValueOnce(
			new Response("{", { headers: { "Content-Type": "application/json" } }),
		)
		.mockResolvedValueOnce(
			Response.json({ start: pos(max - 1), end: pos(max), tail: pos(max) }),
		);
	await expect(stream.append(batch)).rejects.toBeInstanceOf(ProtocolError);
	await expect(stream.append(batch)).rejects.toBeInstanceOf(ProtocolError);
	const ack = await stream.append({ ...batch, matchSeqNum: max - 1 });
	expect(ack.end.seqNum).toBe(max);
	expect(fetch).toHaveBeenCalledTimes(3);
});

it("stops queued fetch writes on a regressing tail and preserves the accepted ack", async () => {
	const stream = testStream();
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
	expect(session.state().lastAck?.tail.seqNum).toBe(3);
	expect(fetch).toHaveBeenCalledTimes(2);
});
