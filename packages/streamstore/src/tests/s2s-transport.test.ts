import { describe, expect, it } from "vitest";
import { AppendInput, AppendRecord } from "../index.js";
import { buildProtoAppendInput } from "../lib/stream/transport/proto.js";
import {
	frameMessage,
	S2SFrameParser,
} from "../lib/stream/transport/s2s/framing.js";
import { readQueryString } from "../lib/stream/transport/s2s/index.js";

const makeRecords = (): AppendRecord[] => [
	AppendRecord.string({ body: "hello" }),
];

describe("S2S transport proto serialization", () => {
	it("encodes matchSeqNum = 0 instead of dropping it", () => {
		const records = makeRecords();
		const input = AppendInput.create(records, { matchSeqNum: 0 });

		const proto = buildProtoAppendInput(input);

		// Proto stores as bigint internally
		expect(proto.matchSeqNum).toBe(0n);
	});

	it("omits matchSeqNum when it is undefined", () => {
		const records = makeRecords();
		const input = AppendInput.create(records);

		const proto = buildProtoAppendInput(input);

		expect(proto.matchSeqNum).toBeUndefined();
	});
});

describe("S2S read session query", () => {
	it("forwards clamp alongside the start position", () => {
		const params = new URLSearchParams(
			readQueryString({ seq_num: 999_999, clamp: true }),
		);
		expect(params.get("seq_num")).toBe("999999");
		expect(params.get("clamp")).toBe("true");
	});

	it("forwards an explicit clamp=false", () => {
		expect(readQueryString({ tail_offset: 0, clamp: false })).toBe(
			"tail_offset=0&clamp=false",
		);
	});

	it("forwards every server-side read parameter and nothing else", () => {
		const params = new URLSearchParams(
			readQueryString({
				timestamp: 1_700_000_000_000,
				clamp: true,
				count: 10,
				bytes: 1024,
				wait: 30,
				until: 1_700_000_100_000,
				as: "bytes",
				ignore_command_records: true,
			}),
		);
		expect([...params.keys()].sort()).toEqual([
			"bytes",
			"clamp",
			"count",
			"timestamp",
			"until",
			"wait",
		]);
	});

	it("omits unset parameters", () => {
		expect(readQueryString(undefined)).toBe("");
		expect(readQueryString({})).toBe("");
		expect(readQueryString({ seq_num: 0 })).toBe("seq_num=0");
	});
});

// Regression: #182
describe("S2S frame boundaries", () => {
	it("rejects a frame with length=0", () => {
		const parser = new S2SFrameParser();

		// Construct a zero-length frame: 3-byte length prefix encoding 0, then a
		// byte that would be misinterpreted as a flag
		const zeroLengthFrame = new Uint8Array([0x00, 0x00, 0x00, 0x00]);
		parser.push(zeroLengthFrame);

		// Before fix: parseFrame() would return a frame (with empty body) and
		// corrupt the buffer. After fix: it should throw an error.
		expect(() => parser.parseFrame()).toThrow();
	});

	it("does not desynchronize subsequent frames after a zero-length frame", () => {
		const parser = new S2SFrameParser();

		// Push a zero-length frame followed by a valid frame
		const zeroLengthFrame = new Uint8Array([0x00, 0x00, 0x00]);
		const validFrame = frameMessage({
			terminal: false,
			body: new Uint8Array([0x01, 0x02, 0x03]),
		});

		const combined = new Uint8Array(zeroLengthFrame.length + validFrame.length);
		combined.set(zeroLengthFrame, 0);
		combined.set(validFrame, zeroLengthFrame.length);
		parser.push(combined);

		// The parser should throw on the zero-length frame rather than silently
		// consuming it and misaligning subsequent reads
		expect(() => parser.parseFrame()).toThrow();
	});

	it("parses valid frames correctly (sanity check)", () => {
		const parser = new S2SFrameParser();
		const body = new Uint8Array([0xde, 0xad, 0xbe, 0xef]);

		const frame = frameMessage({
			terminal: false,
			body,
		});
		parser.push(frame);

		const parsed = parser.parseFrame();
		expect(parsed).not.toBeNull();
		expect(parsed!.terminal).toBe(false);
		expect(parsed!.body).toEqual(body);
	});

	it("frameMessage always produces length >= 1", () => {
		// The sender side always produces valid frames (length = 1 + body.length)
		const frame = frameMessage({
			terminal: false,
			body: new Uint8Array(0),
		});

		// 3-byte length prefix should encode at least 1
		const length = (frame[0]! << 16) | (frame[1]! << 8) | frame[2]!;
		expect(length).toBeGreaterThanOrEqual(1);
	});
});
