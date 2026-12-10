import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../generated/index.js", async () => {
	const actual = await vi.importActual<
		typeof import("../../generated/index.js")
	>("../../generated/index.js");
	return {
		...actual,
		reconfigureStream: vi.fn(),
	};
});

import { ValidationError } from "../../error.js";
import * as Generated from "../../generated/index.js";
import { S2Streams } from "../../streams.js";

/**
 * Issue #183: streams.reconfigure sent deleteOnEmpty.minAgeSecs unchecked.
 *
 * The regression is in `S2Streams.reconfigure()`. These tests call the real
 * method and inspect the actual request body passed to the generated client.
 */

describe("Issue #183: streams.reconfigure must validate deleteOnEmpty.minAgeSecs", () => {
	beforeEach(() => {
		vi.resetAllMocks();
		vi.mocked(Generated.reconfigureStream).mockResolvedValue({
			data: {},
			response: { status: 200 },
		} as any);
	});

	// The SDK used to floor and clamp these; it now rejects them rather than
	// send a value the caller did not give.
	it.each([3.7, -5])(
		"rejects minAgeSecs %s before sending",
		async (minAgeSecs) => {
			const streams = new S2Streams({} as any);

			await expect(
				streams.reconfigure({
					stream: "test-stream",
					deleteOnEmpty: { minAgeSecs },
				}),
			).rejects.toBeInstanceOf(ValidationError);
			expect(Generated.reconfigureStream).not.toHaveBeenCalled();
		},
	);
});
