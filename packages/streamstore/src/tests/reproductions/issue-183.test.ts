import { expect, it, vi } from "vitest";
import { S2 } from "../../index.js";

it("rejects invalid delete-on-empty durations before reconfiguring a stream (#183)", async () => {
	const streams = new S2({ accessToken: "test" }).basin("test-basin").streams;
	const fetch = vi.spyOn(globalThis, "fetch");
	try {
		for (const minAgeSecs of [3.7, -5]) {
			await expect(
				streams.reconfigure({
					stream: "test-stream",
					deleteOnEmpty: { minAgeSecs },
				}),
			).rejects.toMatchObject({ name: "ValidationError" });
		}
		expect(fetch).not.toHaveBeenCalled();
	} finally {
		fetch.mockRestore();
	}
});
