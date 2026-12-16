import { describe, expect, it } from "vitest";
import {
	ConnectionLostError,
	isReconnectAdvised,
	reconnectAdvisedError,
} from "../error.js";
import { AdvisedReconnects } from "../lib/reconnect.js";
import { isRetryable } from "../lib/retry.js";
import { S2SFrameParser } from "../lib/stream/transport/s2s/framing.js";

it("reads the advice bit alongside compression", () => {
	const parser = new S2SFrameParser();
	parser.push(Uint8Array.of(0, 0, 2, 0x50, 1));
	expect(parser.parseFrame()).toMatchObject({
		compression: "gzip",
		reconnectAdvised: true,
	});
});

describe("reconnect advice error", () => {
	it("is retryable and free of side effects", () => {
		const error = reconnectAdvisedError();
		expect(error).toBeInstanceOf(ConnectionLostError);
		expect(isReconnectAdvised(error)).toBe(true);
		expect(isRetryable(error)).toBe(true);
		expect(error.hasNoSideEffects()).toBe(true);
	});
});

describe("advised reconnects", () => {
	it("acts on one advice before staying on", () => {
		const advised = new AdvisedReconnects();
		expect(advised.shouldReconnect(0)).toBe(true);
		advised.record(0);
		expect(advised.shouldReconnect(1)).toBe(false);
	});

	it("allows another reconnect after the idle gap", () => {
		const advised = new AdvisedReconnects();
		advised.record(0);
		expect(advised.shouldReconnect(60_000)).toBe(false);
		expect(advised.shouldReconnect(60_001)).toBe(true);
	});
});
