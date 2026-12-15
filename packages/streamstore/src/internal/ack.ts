import { ProtocolError } from "../error.js";
import type { AppendAck, AppendInput } from "../types.js";

export function validateAppendAck(
	ack: AppendAck,
	input: AppendInput,
	previous?: AppendAck,
): void {
	const { start, end, tail } = ack;
	const count = input.records.length;
	if (end.seqNum - start.seqNum !== count) {
		throw new ProtocolError("Append ack count does not match the batch");
	}
	if (input.matchSeqNum !== undefined && start.seqNum !== input.matchSeqNum) {
		throw new ProtocolError("Append ack starts at the wrong sequence number");
	}
	if (
		start.timestamp > end.timestamp ||
		(count === 1 && start.timestamp !== end.timestamp)
	) {
		throw new ProtocolError("Append ack has inconsistent timestamps");
	}
	if (
		tail.seqNum < end.seqNum ||
		tail.timestamp < end.timestamp ||
		(tail.seqNum === end.seqNum && tail.timestamp !== end.timestamp)
	) {
		throw new ProtocolError(
			"Append ack tail is inconsistent with the batch end",
		);
	}
	if (
		previous &&
		(start.seqNum < previous.end.seqNum ||
			start.timestamp < previous.end.timestamp ||
			tail.seqNum < previous.tail.seqNum ||
			tail.timestamp < previous.tail.timestamp)
	) {
		throw new ProtocolError("Append ack regressed behind the previous ack");
	}
}
