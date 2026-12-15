import { beforeEach, describe, expect, it, vi } from "vitest";
import { S2 } from "../index.js";

vi.mock("../generated/index.js", async () => {
	const actual = await vi.importActual<typeof import("../generated/index.js")>(
		"../generated/index.js",
	);
	return {
		...actual,
		createStream: vi.fn(),
		reconfigureBasin: vi.fn(),
		reconfigureStream: vi.fn(),
	};
});

import { S2Basins } from "../basins.js";
import * as Generated from "../generated/index.js";
import { S2Streams } from "../streams.js";

describe("reconfiguration request paths (#196)", () => {
	beforeEach(() => {
		vi.resetAllMocks();
		vi.mocked(Generated.reconfigureBasin).mockResolvedValue({
			data: {},
			response: { status: 200 },
		} as any);
		vi.mocked(Generated.reconfigureStream).mockResolvedValue({
			data: {},
			response: { status: 200 },
		} as any);
	});

	it("actual streams.reconfigure sends the stream name only in path", async () => {
		const streams = new S2Streams({} as any);

		await streams.reconfigure({
			stream: "my-test-stream",
			storageClass: "express",
		});

		const call = vi.mocked(Generated.reconfigureStream).mock
			.calls[0]![0] as any;
		expect(call.path).toEqual({ stream: "my-test-stream" });
		expect(call.body).not.toHaveProperty("stream");
		expect(call.body.storage_class).toBe("express");
	});

	it("actual basins.reconfigure sends the basin name only in path", async () => {
		const basins = new S2Basins({} as any, {} as any);

		await basins.reconfigure({
			basin: "my-test-basin",
			createStreamOnAppend: true,
		});

		const call = vi.mocked(Generated.reconfigureBasin).mock.calls[0]![0] as any;
		expect(call.path).toEqual({ basin: "my-test-basin" });
		expect(call.body).not.toHaveProperty("basin");
		expect(call.body.create_stream_on_append).toBe(true);
	});
});

// Regression: #280
describe("stream creation responses", () => {
	it("exposes StreamInfo fields with dates as Date objects", async () => {
		vi.mocked(Generated.createStream).mockResolvedValue({
			data: {
				created_at: "2024-01-01T00:00:00Z",
				deleted_at: null,
				name: "events",
			},
			response: { headers: new Headers(), status: 201 },
		} as any);

		const streams = new S2Streams({} as any, {} as any);
		const info = await streams.create({ stream: "events" });

		expect(info.name).toBe("events");
		expect(info.createdAt).toBeInstanceOf(Date);
		expect(info.deletedAt).toBeNull();
		expect((info as unknown as { config?: unknown }).config).toBeUndefined();
	});
});

// Regression: #183
it("rejects invalid delete-on-empty durations before sending a request", async () => {
	const client = new S2({ accessToken: "test" });
	const streams = client.basin("test-basin").streams;
	vi.mocked(Generated.reconfigureStream).mockClear();
	try {
		for (const minAgeSecs of [3.7, -5]) {
			await expect(
				streams.reconfigure({
					stream: "test-stream",
					deleteOnEmpty: { minAgeSecs },
				}),
			).rejects.toMatchObject({ name: "ValidationError" });
		}
		expect(Generated.reconfigureStream).not.toHaveBeenCalled();
	} finally {
		await client.close();
	}
});
