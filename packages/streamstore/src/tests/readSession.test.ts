import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReadMessage } from "../lib/read-core.js";
import { ReadSessionImpl } from "../lib/read-session.js";
import type { ReadArgs } from "../lib/stream/types.js";

type Message = ReadMessage<"string">;

/** A session whose requests each replay one script, then end cleanly. */
function scripted(args: ReadArgs<"string">, scripts: (Message | number)[][]) {
	const requests: ReadArgs<"string">[] = [];
	const session = new ReadSessionImpl<"string">((requestArgs) => {
		requests.push(requestArgs);
		const script = scripts[requests.length - 1] ?? [];
		let next = 0;
		return {
			async next() {
				const step = script[next++];
				// A number is time the server takes before its next message.
				if (typeof step === "number") {
					vi.advanceTimersByTime(step);
					return this.next();
				}
				return step;
			},
			end() {},
		};
	}, args);
	return { session, requests };
}

const record = (seqNum: number, extra: object = {}) => ({
	seq_num: seqNum,
	timestamp: 100 + seqNum,
	body: "x",
	...extra,
});
const tail = (seqNum: number) => ({ seq_num: seqNum, timestamp: 100 + seqNum });

afterEach(() => {
	vi.useRealTimers();
});

describe("read session", () => {
	// spec: r1 R10d
	it("asks each new request for the wait left, and restarts a full wait after serving records", async () => {
		vi.useFakeTimers({ toFake: ["performance"] });
		const { session, requests } = scripted({ seq_num: 0, wait: 10 }, [
			// Idle for 3.5 s after a record, then the server hands over.
			[
				{ records: [record(0)], tail: tail(1) },
				3_500,
				{ records: [], tail: tail(1), reconnectAdvised: true },
			],
			// The reduced wait is cut short by a record, so the caller is still
			// owed a full wait when the response ends.
			[{ records: [record(1)], tail: tail(2) }],
			[],
		]);

		const seen: number[] = [];
		for await (const r of session) {
			seen.push(r.seqNum);
		}

		expect(seen).toEqual([0, 1]);
		expect(requests.map((r) => [r.seq_num, r.wait])).toEqual([
			[0, 10],
			[1, 7],
			[2, 10],
		]);
	});

	// spec: r1 R6c, R8b
	it("lets untilCaughtUp() skip ignored command records and refuses a locked session", async () => {
		const fence = record(1, { headers: [["", "fence"]] });
		const { session } = scripted(
			{ seq_num: 0, count: 10, ignore_command_records: true },
			[[{ records: [record(0), fence], tail: tail(2) }]],
		);

		const seen: number[] = [];
		for await (const r of session.untilCaughtUp()) {
			seen.push(r.seqNum);
		}
		expect(seen).toEqual([0]);
		expect(session.nextSeqNum).toBe(2);
		expect(session.isCaughtUp).toBe(true);
		expect(session.isOpen).toBe(true);

		const reader = session.getReader();
		await expect(session.untilCaughtUp().next()).rejects.toBeInstanceOf(
			TypeError,
		);
		await reader.cancel();
	});
});
