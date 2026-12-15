import { describe, expect, it } from "vitest";
import {
	ConnectionLostError,
	ProtocolError,
	s2Error,
	transportError,
} from "../../error.js";

describe("Issue #141 reproduction", () => {
	describe("genuine connection errors are correctly identified", () => {
		it("Node.js: 'fetch failed'", () => {
			const result = transportError(new Error("fetch failed"));
			expect(result).toBeInstanceOf(ConnectionLostError);
			expect(result.isRetryable()).toBe(true);
		});

		it("Chrome: 'Failed to fetch'", () => {
			const result = transportError(new Error("Failed to fetch"));
			expect(result).toBeInstanceOf(ConnectionLostError);
			expect(result.isRetryable()).toBe(true);
		});

		it("Firefox: 'NetworkError when attempting to fetch resource'", () => {
			const result = transportError(
				new Error("NetworkError when attempting to fetch resource"),
			);
			expect(result).toBeInstanceOf(ConnectionLostError);
			expect(result.isRetryable()).toBe(true);
		});

		it("Safari: 'Load failed'", () => {
			const result = transportError(new Error("Load failed"));
			expect(result).toBeInstanceOf(ConnectionLostError);
			expect(result.isRetryable()).toBe(true);
		});
	});

	describe("messages with trailing punctuation are still matched", () => {
		it("Firefox with trailing period: 'NetworkError when attempting to fetch resource.'", () => {
			const result = transportError(
				new Error("NetworkError when attempting to fetch resource."),
			);
			expect(result).toBeInstanceOf(ConnectionLostError);
		});

		it("trailing whitespace: 'fetch failed '", () => {
			const result = transportError(new Error("fetch failed "));
			expect(result).toBeInstanceOf(ConnectionLostError);
		});
	});

	describe("messages containing connection substrings with additional context are NOT misclassified", () => {
		it("should not match 'Stream failed to fetch not found'", () => {
			const result = s2Error(new Error("Stream 'failed to fetch' not found"));
			expect(result).toBeInstanceOf(ProtocolError);
			expect(result.isRetryable()).toBe(false);
		});

		it("should not match 'Operation failed to fetch data from cache'", () => {
			const result = s2Error(
				new Error("Operation failed to fetch data from cache"),
			);
			expect(result).toBeInstanceOf(ProtocolError);
			expect(result.isRetryable()).toBe(false);
		});

		it("should not match 'The networkerror handler triggered'", () => {
			const result = s2Error(new Error("The networkerror handler triggered"));
			expect(result).toBeInstanceOf(ProtocolError);
			expect(result.isRetryable()).toBe(false);
		});

		it("should not match 'Image load failed for large payload'", () => {
			const result = s2Error(new Error("Image load failed for large payload"));
			expect(result).toBeInstanceOf(ProtocolError);
			expect(result.isRetryable()).toBe(false);
		});
	});
});
