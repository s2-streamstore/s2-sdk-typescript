import { describe, expect, it } from "vitest";
import { ProtocolError } from "../../error.js";
import * as Proto from "../../generated/proto/s2.js";
import { validateAppendAck } from "../../lib/ack.js";
import {
	decodeProtoAppendAck,
	protoAppendAckToJson,
} from "../../lib/stream/transport/proto.js";
import type { AppendAck } from "../../types.js";
import { caseTitle, integersAreSafe, loadVectors } from "./vectors.js";

type Position = { seq_num: string; timestamp: string } | null;
type Ack = { start: Position; end: Position; tail: Position };
type AcksCase = {
	rule: string;
	name: string;
	record_count?: number;
	match_seq_num?: string;
	has_in_flight?: boolean;
	prev_ack?: Ack;
	ack: Ack;
	expect:
		| "valid"
		| "ProtocolError"
		| { if_representable: "valid"; otherwise: "ProtocolError" };
};

/** Decodes the ack from its protobuf wire form, as both transports do. */
function decode(ack: Ack): AppendAck {
	const pos = (p: Position) =>
		p
			? { seqNum: BigInt(p.seq_num), timestamp: BigInt(p.timestamp) }
			: undefined;
	const wire = Proto.AppendAck.toBinary(
		Proto.AppendAck.create({
			start: pos(ack.start),
			end: pos(ack.end),
			tail: pos(ack.tail),
		}),
	);
	return protoAppendAckToJson(decodeProtoAppendAck(wire));
}

// spec: r1 A1, D4
describe("acks.json vectors", () => {
	const cases = loadVectors<AcksCase>("acks.json");
	it.each(cases.map((c, i) => [caseTitle(c, i), c] as const))("%s", (_, c) => {
		const expected =
			typeof c.expect === "string"
				? c.expect
				: integersAreSafe(JSON.stringify(c.ack))
					? c.expect.if_representable
					: c.expect.otherwise;
		const check = () =>
			validateAppendAck(
				decode(c.ack),
				c.has_in_flight === false
					? undefined
					: {
							recordCount: c.record_count!,
							matchSeqNum:
								c.match_seq_num === undefined
									? undefined
									: Number(c.match_seq_num),
						},
				c.prev_ack && decode(c.prev_ack),
			);
		if (expected === "valid") {
			check();
		} else {
			expect(check).toThrow(ProtocolError);
		}
	});
});
