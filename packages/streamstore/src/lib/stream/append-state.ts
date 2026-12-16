import type { S2Error } from "../../error.js";
import type { AppendAck } from "../../types.js";

type AppendStatus =
	| {
			readonly status: "open" | "closing" | "closed";
			readonly failure: undefined;
	  }
	| { readonly status: "failed"; readonly failure: S2Error };

type AppendState = AppendStatus & {
	/** Metered bytes in accepted work awaiting acknowledgment. */
	readonly unackedBytes: number;
	/** Last acknowledged batch, retained after close. */
	readonly lastAck: AppendAck | undefined;
};

/** A snapshot of an append session, counting batches. */
export type AppendSessionState = AppendState & {
	readonly unackedBatches: number;
	readonly ackedBatches: number;
};

/** A snapshot of a producer, including records in the partial batch. */
export type ProducerState = AppendState & {
	readonly unackedRecords: number;
	readonly ackedRecords: number;
};

export function appendStatus(
	closing: boolean,
	pending: number,
	failure?: S2Error,
): AppendStatus {
	if (failure) return { status: "failed", failure };
	if (!closing) return { status: "open", failure: undefined };
	return { status: pending === 0 ? "closed" : "closing", failure: undefined };
}

export function copyAck({ start, end, tail }: AppendAck): AppendAck {
	return { start: { ...start }, end: { ...end }, tail: { ...tail } };
}
