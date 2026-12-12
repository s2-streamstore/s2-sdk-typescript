import { describe, expect, it } from "vitest";
import {
	ConnectionLostError,
	markReadOnly,
	ProtocolError,
	serverError,
} from "../../error.js";
import type { ReadAttempt, ReadMessage } from "../../lib/read-core.js";
import { ReadSessionImpl } from "../../lib/read-session.js";
import type { ReadArgs } from "../../lib/stream/types.js";
import type { ReadRecord } from "../../types.js";
import {
	caseTitle,
	integersAreSafe,
	loadVectors,
	pickBranch,
} from "./vectors.js";

type Position = { seq_num: string; timestamp: string };
type State = {
	iteration?: "clean" | { record: string } | { error: string } | null;
	next_seq_num: string | null;
	last_observed_tail: Position | null;
	is_caught_up: boolean;
	is_open?: boolean;
};
type Expect = State | { if_representable: State; otherwise: State };
type Step = {
	op: string;
	expect?: Expect;
	records?: { seq_num: string; timestamp: string; body_len?: number }[];
	tail?: Position | null;
	reconnect_advised?: boolean;
	status?: number;
	code?: string;
	message?: string;
	until_caught_up?: boolean;
	expect_request?: Record<string, string | boolean | null>;
};
type ReadStateCase = {
	rule: string;
	name: string;
	start: Record<string, string | boolean>;
	stop?: Record<string, string>;
	steps: Step[];
};

type ServerEvent =
	| { message: ReadMessage<"bytes"> }
	| { end: true }
	| { error: Error };

/** The wire decoder rejects integers a JavaScript number cannot hold. */
function int(text: string): number {
	const value = Number(text);
	if (!Number.isSafeInteger(value)) {
		throw new ProtocolError(`${text} is not a safe integer`);
	}
	return value;
}

function position(tail: Position) {
	return { seq_num: int(tail.seq_num), timestamp: int(tail.timestamp) };
}

/** One scripted request: events queue until the session pulls them. */
class MockAttempt implements ReadAttempt<"bytes"> {
	args?: ReadArgs<"bytes">;
	ended = false;
	private readonly events: (() => ServerEvent)[] = [];
	private wake?: () => void;

	push(event: () => ServerEvent): void {
		this.events.push(event);
		this.wake?.();
	}

	async next(): Promise<ReadMessage<"bytes"> | undefined> {
		while (this.events.length === 0) {
			await new Promise<void>((resolve) => {
				this.wake = resolve;
			});
		}
		const event = this.events.shift()!();
		if ("error" in event) {
			throw event.error;
		}
		return "end" in event ? undefined : event.message;
	}

	end(): void {
		this.ended = true;
	}
}

type Pull = {
	untilCaughtUp: boolean;
	result: Promise<IteratorResult<ReadRecord<"bytes">>>;
};

async function runCase(c: ReadStateCase): Promise<void> {
	const representable = integersAreSafe(JSON.stringify(c));
	const num = (value: string | boolean | undefined) =>
		value === undefined ? undefined : Number(value);
	const args: ReadArgs<"bytes"> = {
		as: "bytes",
		seq_num: num(c.start.seq_num),
		timestamp: num(c.start.timestamp),
		tail_offset: num(c.start.tail_offset),
		clamp: c.start.clamp === true ? true : undefined,
		count: num(c.stop?.count),
		bytes: num(c.stop?.bytes),
		until: num(c.stop?.until),
		wait: num(c.stop?.wait),
	};
	for (const key of Object.keys(args) as (keyof typeof args)[]) {
		if (args[key] === undefined) delete args[key];
	}

	// The session may open a request only once the script has reached it.
	const attempts = [new MockAttempt()];
	let opened = 0;
	let onOpen: (() => void) | undefined;
	const abort = new AbortController();
	const session = new ReadSessionImpl<"bytes">(
		(requestArgs) => {
			const attempt = attempts[opened];
			if (!attempt) {
				throw new Error("the session opened an unexpected extra request");
			}
			attempt.args = requestArgs;
			opened++;
			onOpen?.();
			return attempt;
		},
		args,
		{ minBaseDelayMillis: 0, maxBaseDelayMillis: 0 },
		{ signal: abort.signal },
	);
	let current = attempts[0]!;
	let pending: Pull | undefined;
	let reader: ReadableStreamDefaultReader<ReadRecord<"bytes">> | undefined;
	let catchUp: AsyncIterableIterator<ReadRecord<"bytes">> | undefined;

	const startPull = (untilCaughtUp: boolean): Pull => {
		let result: Pull["result"];
		if (untilCaughtUp) {
			catchUp ??= session.untilCaughtUp();
			result = catchUp.next();
		} else {
			catchUp?.return?.();
			catchUp = undefined;
			const held = session.getReader();
			reader = held;
			result = held.read().finally(() => {
				held.releaseLock();
				if (reader === held) reader = undefined;
			}) as Pull["result"];
		}
		result.catch(() => {});
		return { untilCaughtUp, result };
	};

	const state = (expected: State) => ({
		next_seq_num:
			session.nextSeqNum === undefined ? null : String(session.nextSeqNum),
		last_observed_tail: session.lastObservedTail
			? {
					seq_num: String(session.lastObservedTail.seqNum),
					timestamp: String(session.lastObservedTail.timestamp),
				}
			: null,
		is_caught_up: session.isCaughtUp,
		...("is_open" in expected ? { is_open: session.isOpen } : {}),
	});

	const outcome = async (pull: Pull): Promise<State["iteration"]> => {
		try {
			const result = await pull.result;
			return result.done ? "clean" : { record: String(result.value.seqNum) };
		} catch (error) {
			return { error: (error as Error).name };
		}
	};

	for (const step of c.steps) {
		const expected = step.expect
			? pickBranch(step.expect, representable)
			: undefined;
		switch (step.op) {
			case "receive_batch":
			case "receive_heartbeat":
				current.push(() => ({
					message: {
						records: (step.records ?? []).map((record) => ({
							seq_num: int(record.seq_num),
							timestamp: int(record.timestamp),
							body: new Uint8Array(record.body_len ?? 0),
							headers: [],
						})),
						...(step.tail ? { tail: position(step.tail) } : {}),
						...(step.reconnect_advised ? { reconnectAdvised: true } : {}),
					},
				}));
				break;
			case "receive_clean_end":
				current.push(() => ({ end: true }));
				break;
			case "disconnect":
				current.push(() => ({
					error: new ConnectionLostError("connection lost"),
				}));
				break;
			case "receive_error": {
				const body = JSON.stringify({
					code: step.code,
					message: step.message,
					tail: step.tail ? position(step.tail) : undefined,
				});
				current.push(() => ({
					error: markReadOnly(serverError(step.status!, body)),
				}));
				break;
			}
			case "next_request": {
				const index = attempts.push(new MockAttempt()) - 1;
				const opening = new Promise<void>((resolve) => {
					onOpen = () => {
						if (opened > index) resolve();
					};
				});
				pending ??= startPull(step.until_caught_up === true);
				await Promise.race([
					opening,
					pending.result.then(
						() => {
							throw new Error("the pull settled before a new request opened");
						},
						(error) => {
							throw error;
						},
					),
				]);
				onOpen = undefined;
				expect(current.ended).toBe(true);
				current = attempts[index]!;
				const sent = current.args as Record<string, unknown>;
				for (const [key, value] of Object.entries(step.expect_request ?? {})) {
					const actual = sent[key];
					expect(
						actual === undefined
							? null
							: typeof actual === "number"
								? String(actual)
								: actual,
						`request ${key}`,
					).toEqual(value);
				}
				break;
			}
			case "check":
				expect(state(expected!)).toEqual(expected);
				break;
			case "pull":
			case "pull_until_caught_up": {
				const untilCaughtUp = step.op === "pull_until_caught_up";
				if (pending && pending.untilCaughtUp !== untilCaughtUp) {
					throw new Error("a pull of the other kind is pending");
				}
				const pull = pending ?? startPull(untilCaughtUp);
				pending = undefined;
				let iteration = await outcome(pull);
				// Reads on a canceled ReadableStream resolve as done.
				let want = expected!.iteration;
				if (
					want &&
					typeof want === "object" &&
					"error" in want &&
					want.error === "SessionClosedError"
				) {
					want = "clean";
				}
				if (
					iteration &&
					typeof iteration === "object" &&
					"error" in iteration
				) {
					iteration = { error: iteration.error };
				}
				expect({ ...state(expected!), iteration }).toEqual({
					...expected,
					iteration: want,
				});
				break;
			}
			case "close":
				// cancel() on an errored stream rejects.
				await (reader ? reader.cancel() : session.cancel()).catch(() => {});
				expect(state(expected!)).toEqual(expected);
				break;
			case "abort":
				abort.abort();
				expect(state(expected!)).toEqual(expected);
				break;
			default:
				throw new Error(`unknown step ${step.op}`);
		}
	}
	if (session.isOpen) {
		abort.abort();
	}
	await pending?.result.catch(() => {});
	expect(opened, "requests opened").toBeLessThanOrEqual(attempts.length);
	expect(session.isOpen).toBe(false);
}

// spec: r1 R1, R5, R6, R6a, R6b, R6c, R7, R7a, R7b, R7c, R7d, R8, R8a, R8b, R8c, R9, R9a, R9b, R9c, R9d, R10, R10a, R10b, R10c, T6a, T6b, T10
describe("read_state.json vectors", () => {
	const cases = loadVectors<ReadStateCase>("read_state.json");
	it.each(cases.map((c, i) => [caseTitle(c, i), c] as const))(
		"%s",
		async (_, c) => {
			await runCase(c);
		},
		5_000,
	);
});
