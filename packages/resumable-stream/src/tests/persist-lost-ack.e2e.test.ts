import http from "node:http";
import type { AddressInfo } from "node:net";
import {
	AppendInput,
	AppendRecord,
	S2,
	S2Environment,
	type S2Stream,
} from "@s2-dev/streamstore";
import { afterAll, describe, expect, it } from "vitest";
import { persistToS2 } from "../protocol.js";

// The proxy speaks plain HTTP/1.1, so these tests need a local S2 server
// over plain HTTP, such as S2 Lite.
const endpoint = process.env.S2_BASIN_ENDPOINT;
const lite =
	!!process.env.S2_ACCESS_TOKEN &&
	endpoint?.startsWith("http://") &&
	process.env.S2_ACCOUNT_ENDPOINT === endpoint;
const describeIf = lite ? describe : describe.skip;

describeIf("persistToS2 when an append's reply is lost", () => {
	const direct = lite
		? new S2(S2Environment.parse() as { accessToken: string })
		: (undefined as unknown as S2);
	const servers: http.Server[] = [];
	const basins: string[] = [];

	afterAll(async () => {
		for (const server of servers) server.close();
		for (const basin of basins) {
			await direct.basins.delete({ basin }).catch(() => {});
		}
	});

	/**
	 * A proxy that forwards the first request containing `marker` to S2, runs
	 * `beforeDrop`, then drops the reply.
	 */
	async function proxyDroppingReplyTo(
		marker: string | undefined,
		beforeDrop?: () => Promise<unknown>,
	) {
		const upstream = new URL(endpoint!);
		let dropped = false;
		const server = http.createServer((req, res) => {
			const chunks: Buffer[] = [];
			req.on("data", (chunk) => chunks.push(chunk));
			req.on("end", () => {
				const body = Buffer.concat(chunks);
				const forward = http.request(
					{
						host: upstream.hostname,
						port: upstream.port,
						method: req.method,
						path: req.url,
						headers: req.headers,
					},
					(upstreamRes) => {
						const reply: Buffer[] = [];
						upstreamRes.on("data", (chunk) => reply.push(chunk));
						upstreamRes.on("end", async () => {
							if (
								marker !== undefined &&
								!dropped &&
								body.toString("latin1").includes(marker)
							) {
								dropped = true;
								await beforeDrop?.();
								req.socket.destroy();
								return;
							}
							res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
							res.end(Buffer.concat(reply));
						});
					},
				);
				forward.end(body);
			});
		});
		servers.push(server);
		await new Promise<void>((resolve) => server.listen(0, resolve));
		return {
			url: `http://localhost:${(server.address() as AddressInfo).port}`,
			dropped: () => dropped,
		};
	}

	async function setup(
		dropReplyTo?: string,
		beforeDrop?: (stream: S2Stream) => Promise<unknown>,
	) {
		const basin = `lost-ack-${Math.random().toString(36).slice(2, 10)}`;
		basins.push(basin);
		await direct.basins.create({
			basin,
			config: { createStreamOnAppend: true },
		});
		const stream = direct.basin(basin).stream("s");
		await stream.append(
			AppendInput.create([AppendRecord.fence("session-1")], {
				fencingToken: "",
				matchSeqNum: 0,
			}),
		);
		const proxy = await proxyDroppingReplyTo(dropReplyTo, () =>
			beforeDrop ? beforeDrop(stream) : Promise.resolve(),
		);
		const viaProxy = new S2({
			accessToken: process.env.S2_ACCESS_TOKEN!,
			endpoints: { account: proxy.url, basin: proxy.url },
		});
		const s2 = {
			basin: (name: string) => ({
				stream: (streamName: string) =>
					viaProxy.basin(name).stream(streamName, { forceTransport: "fetch" }),
			}),
		} as unknown as S2;
		const bodies = async () => {
			const batch = await stream.read(
				{ start: { from: { seqNum: 0 } }, stop: { waitSecs: 0 } },
				{ as: "string" },
			);
			return batch.records.map((record) => record.body);
		};
		return { basin, stream, s2, bodies, dropped: proxy.dropped };
	}

	function persist(s2: S2, basin: string, values: string[]) {
		const appended: number[] = [];
		const done = persistToS2({
			s2,
			basin,
			stream: "s",
			source: (async function* () {
				yield* values;
			})(),
			fencingToken: "session-1",
			batchSize: 1,
			lingerDuration: 0,
			matchSeqNumStart: 1,
			toRecord: (value: string) => AppendRecord.string({ body: value }),
			finalRecords: (error: unknown) =>
				error === undefined
					? [AppendRecord.fence("end-1-done")]
					: [
							AppendRecord.string({ body: "ERROR" }),
							AppendRecord.fence("error-1-x"),
						],
			onAppended: (seqNum: number) => appended.push(seqNum),
		});
		return { done, appended };
	}

	it("continues after a lost mid-stream reply without losing or repeating records", async () => {
		const { basin, s2, bodies, dropped } = await setup("beta");
		const { done, appended } = persist(s2, basin, [
			"alpha",
			"beta",
			"gamma",
			"delta",
		]);

		await done;
		expect(dropped()).toBe(true);
		expect(await bodies()).toEqual([
			"session-1",
			"alpha",
			"beta",
			"gamma",
			"delta",
			"end-1-done",
		]);
		expect(appended).toEqual([1, 2, 3, 4]);
	}, 30_000);

	it("finishes when the terminal fence's reply is lost", async () => {
		const { basin, s2, bodies, dropped } = await setup("end-1-done");
		const { done } = persist(s2, basin, ["alpha", "beta"]);

		await done;
		expect(dropped()).toBe(true);
		expect(await bodies()).toEqual([
			"session-1",
			"alpha",
			"beta",
			"end-1-done",
		]);
	}, 30_000);

	it("skips a foreign trim that moved the stream and writes all records in order (SPEC 6.2 / I9)", async () => {
		const { basin, stream, s2, bodies } = await setup();
		await stream.append(
			AppendInput.create([AppendRecord.trim(0)], { fencingToken: "session-1" }),
		);
		const { done, appended } = persist(s2, basin, ["alpha", "beta", "gamma"]);

		await done;
		expect(appended).toEqual([2, 3, 4]);
		const stored = (await bodies()).filter((b) => !b.includes("\0"));
		expect(stored).toEqual([
			"session-1",
			"alpha",
			"beta",
			"gamma",
			"end-1-done",
		]);
	}, 30_000);

	it("skips a foreign trim landing while an append's reply is lost (SPEC 6.2 / I9)", async () => {
		const { basin, s2, bodies, dropped } = await setup("alpha", (stream) =>
			stream.append(
				AppendInput.create([AppendRecord.trim(0)], {
					fencingToken: "session-1",
				}),
			),
		);
		const { done, appended } = persist(s2, basin, ["alpha", "beta", "gamma"]);

		await done;
		expect(dropped()).toBe(true);
		expect(appended).toEqual([1, 3, 4]);
		const stored = (await bodies()).filter((b) => !b.includes("\0"));
		expect(stored).toEqual([
			"session-1",
			"alpha",
			"beta",
			"gamma",
			"end-1-done",
		]);
	}, 30_000);

	it("fails when another writer's data record lands while an append's reply is lost", async () => {
		const { basin, s2, bodies, dropped } = await setup("alpha", (stream) =>
			stream.append(
				AppendInput.create([AppendRecord.string({ body: "rogue" })], {
					fencingToken: "session-1",
				}),
			),
		);
		const { done, appended } = persist(s2, basin, ["alpha", "beta", "gamma"]);

		await expect(done).rejects.toThrow(/Another writer appended/);
		expect(dropped()).toBe(true);
		expect(appended).not.toContain(2);
		// The error fence still ends readers.
		expect((await bodies()).at(-1)).toBe("error-1-x");
	}, 30_000);
});
