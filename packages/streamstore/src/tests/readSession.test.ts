import { afterEach, describe, expect, it, vi } from "vitest";
import { AbortedError, ValidationError } from "../error.js";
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

	// spec: r1 R9c, R9d
	it("fails every later pull with the same error once the session failed or was aborted", async () => {
		const failed = () =>
			new ReadSessionImpl<"string">(
				() => ({
					async next() {
						throw new ValidationError("bad request");
					},
					end() {},
				}),
				{ seq_num: 0 },
			);

		const reader = failed().getReader();
		const first = await reader.read().catch((e) => e);
		expect(first).toBeInstanceOf(ValidationError);
		expect(await reader.read().catch((e) => e)).toBe(first);

		const catchUp = failed().untilCaughtUp();
		const firstCatchUp = await catchUp.next().catch((e) => e);
		expect(firstCatchUp).toBeInstanceOf(ValidationError);
		expect(await catchUp.next().catch((e) => e)).toBe(firstCatchUp);

		const abort = new AbortController();
		const aborted = new ReadSessionImpl<"string">(
			() => ({ next: () => new Promise(() => {}), end() {} }),
			{ seq_num: 0 },
			undefined,
			{ signal: abort.signal },
		);
		const abortedPulls = aborted.untilCaughtUp();
		const pending = abortedPulls.next().catch((e) => e);
		abort.abort();
		const abortError = await pending;
		expect(abortError).toBeInstanceOf(AbortedError);
		expect(await abortedPulls.next().catch((e) => e)).toBe(abortError);
		expect(
			await aborted
				.getReader()
				.read()
				.catch((e) => e),
		).toBe(abortError);
	});

	// spec: r1 R6d
	it("returns heartbeats between records from nextEvent(), mixed with other ways of reading", async () => {
		const { session } = scripted({ seq_num: 0, count: 3 }, [
			[
				{ records: [record(0)], tail: tail(1) },
				{ records: [], tail: tail(1) },
				{ records: [record(1)], tail: tail(3) },
				{ records: [record(2)], tail: tail(3) },
			],
		]);
		const events: unknown[] = [];
		const next = async () => {
			const event = await session.nextEvent();
			events.push(
				event?.type === "record"
					? `record ${event.record.seqNum}`
					: event && `heartbeat ${event.tail.seqNum}`,
			);
		};

		// A batch that carries a tail gives its record and no heartbeat.
		await next();
		await next();
		expect(session.lastObservedTail?.seqNum).toBe(1);
		expect(session.isCaughtUp).toBe(true);

		const reader = session.getReader();
		await expect(session.nextEvent()).rejects.toBeInstanceOf(TypeError);
		events.push(`read ${(await reader.read()).value?.seqNum}`);
		reader.releaseLock();

		const pending = session.nextEvent();
		await expect(session.nextEvent()).rejects.toBeInstanceOf(TypeError);
		await pending;
		await next();
		expect(events).toEqual(["record 0", "heartbeat 1", "read 1", null]);
		expect((await pending)?.type).toBe("record");
		expect(session.isOpen).toBe(false);
	});

	// spec: r1 R6d
	it("keeps order in nextEvent() after a reader lets go of a read in flight", async () => {
		// Each message is sent by hand, so a read can be left in flight.
		const sends: ((message: Message) => void)[] = [];
		const session = new ReadSessionImpl<"string">(
			() => ({
				next: () => new Promise((resolve) => sends.push(resolve)),
				end() {},
			}),
			{ seq_num: 0 },
		);
		const abandon = async () => {
			const reader = session.getReader();
			const read = reader.read().catch(() => {});
			await new Promise((resolve) => setTimeout(resolve, 0));
			reader.releaseLock();
			await read;
		};

		// The abandoned read's heartbeat goes to the nextEvent() waiting on it.
		await abandon();
		const heartbeat = session.nextEvent();
		sends.shift()!({ records: [], tail: tail(0) });
		expect(await heartbeat).toEqual({
			type: "heartbeat",
			tail: { seqNum: 0, timestamp: 100 },
		});

		// The abandoned read's record comes before the one after it.
		await abandon();
		const first = session.nextEvent();
		sends.shift()!({ records: [record(0)], tail: tail(2) });
		expect(await first).toMatchObject({ record: { seqNum: 0 } });
		const second = session.nextEvent();
		await new Promise((resolve) => setTimeout(resolve, 0));
		sends.shift()!({ records: [record(1)], tail: tail(2) });
		expect(await second).toMatchObject({ record: { seqNum: 1 } });
		await session.cancel();
	});
});
