import { expect, it } from "vitest";
import names from "../../../../s2-specs/sdk/vectors/names.json" with {
	type: "json",
};
import { S2Basin } from "../basin.js";
import { S2, ValidationError } from "../index.js";
import * as Redacted from "../lib/redacted.js";
import { cleanupAfterEach, serveHttp1 } from "./helpers.js";

const cleanup = cleanupAfterEach();

// spec: r1 C9
it("validates basin names across APIs before sending requests", async () => {
	let requests = 0;
	const server = await serveHttp1((_req, res) => {
		requests++;
		res.writeHead(500);
		res.end();
	});
	cleanup(server.close);
	const client = new S2({
		accessToken: "token",
		endpoints: { account: server.origin, basin: server.origin },
		retry: { maxAttempts: 1 },
	});

	for (const { basin, expect: expected } of names.cases) {
		if (expected === "valid") {
			expect(() => client.basin(basin), basin).not.toThrow();
			continue;
		}
		expect(expected).toBe("ValidationError");
		expect(() => client.basin(basin), basin).toThrow(ValidationError);
		expect(
			() =>
				new S2Basin(basin, {
					accessToken: Redacted.make("token"),
					baseUrl: server.origin,
					includeBasinHeader: false,
				}),
			basin,
		).toThrow(ValidationError);

		const calls: Record<string, () => Promise<unknown>> = {
			create: () => client.basins.create({ basin }),
			getConfig: () => client.basins.getConfig({ basin }),
			delete: () => client.basins.delete({ basin }),
			ensure: () => client.basins.ensure({ basin }),
			reconfigure: () => client.basins.reconfigure({ basin }),
			basinMetrics: () => client.metrics.basin({ basin, set: "storage" }),
			streamMetrics: () =>
				client.metrics.stream({ basin, stream: "my-stream", set: "storage" }),
		};
		for (const [name, call] of Object.entries(calls)) {
			await expect(
				Promise.resolve().then(call),
				`${name}(${JSON.stringify(basin)})`,
			).rejects.toBeInstanceOf(ValidationError);
		}
	}

	expect(() => client.basin("name/path")).toThrow(ValidationError);
	expect(() => client.basin(Object.create(null))).toThrow(ValidationError);
	expect(requests).toBe(0);
	client.close();
});
