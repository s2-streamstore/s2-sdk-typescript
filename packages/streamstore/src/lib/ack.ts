import { ProtocolError } from "../error.js";
import type { AppendAck, StreamPosition } from "../types.js";

function position(value: unknown, name: string): StreamPosition {
	const pos = value as { seq_num?: unknown; timestamp?: unknown } | null;
	const seqNum = pos?.seq_num;
	const timestamp = pos?.timestamp;
	if (
		typeof seqNum !== "number" ||
		typeof timestamp !== "number" ||
		!Number.isSafeInteger(seqNum) ||
		!Number.isSafeInteger(timestamp) ||
		seqNum < 0 ||
		timestamp < 0
	) {
		throw new ProtocolError(
			`append ack ${name} position is missing or not an exact integer`,
		);
	}
	return { seqNum, timestamp };
}

/** Reads an append ack from a decoded JSON response body. */
export function appendAckFromJson(body: unknown): AppendAck {
	const ack = (body ?? {}) as Record<string, unknown>;
	return {
		start: position(ack.start, "start"),
		end: position(ack.end, "end"),
		tail: position(ack.tail, "tail"),
	};
}

/**
 * Checks an ack against the batch it claims to acknowledge and, on a session,
 * against the ack before it. An ack that fails is not applied.
 *
 * @param batch The oldest batch in flight, or `undefined` if there is none
 * @throws {ProtocolError} If the ack is not one the server could send for the batch
 */
export function validateAppendAck(
	ack: AppendAck,
	batch: { recordCount: number; matchSeqNum?: number } | undefined,
	previous?: AppendAck,
): void {
	const fail = (reason: string): never => {
		throw new ProtocolError(`invalid append ack: ${reason}`);
	};
	if (!batch) {
		return fail("no batch is awaiting an ack");
	}
	const { start, end, tail } = ack;
	for (const pos of [start, end, tail]) {
		if (
			!Number.isSafeInteger(pos.seqNum) ||
			!Number.isSafeInteger(pos.timestamp) ||
			pos.seqNum < 0 ||
			pos.timestamp < 0
		) {
			fail("a position is not an exact integer");
		}
	}
	if (end.seqNum - start.seqNum !== batch.recordCount) {
		fail(
			`it covers ${end.seqNum - start.seqNum} records, the batch has ${batch.recordCount}`,
		);
	}
	if (batch.matchSeqNum !== undefined && start.seqNum !== batch.matchSeqNum) {
		fail(
			`it starts at ${start.seqNum}, not at matchSeqNum ${batch.matchSeqNum}`,
		);
	}
	if (
		start.timestamp > end.timestamp ||
		(batch.recordCount === 1 && start.timestamp !== end.timestamp)
	) {
		fail("its start and end timestamps disagree");
	}
	if (
		tail.seqNum < end.seqNum ||
		tail.timestamp < end.timestamp ||
		(tail.seqNum === end.seqNum && tail.timestamp !== end.timestamp)
	) {
		fail("its tail is behind its end");
	}
	if (
		previous &&
		(start.seqNum < previous.end.seqNum ||
			start.timestamp < previous.end.timestamp ||
			tail.seqNum < previous.tail.seqNum ||
			tail.timestamp < previous.tail.timestamp)
	) {
		fail("it is behind the previous ack");
	}
}
