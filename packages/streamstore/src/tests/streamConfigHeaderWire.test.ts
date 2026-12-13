import { describe, expect, it } from "vitest";
import { S2_ENCRYPTION_KEY_HEADER } from "../lib/encryption.js";
import * as Redacted from "../lib/redacted.js";
import { FetchTransport } from "../lib/stream/transport/fetch/index.js";
import { S2STransport } from "../lib/stream/transport/s2s/index.js";
import type { SessionTransport } from "../lib/stream/types.js";
import { S2_STREAM_CONFIG_HEADER } from "../lib/stream-config.js";
import { S2 } from "../s2.js";
import { AppendInput, AppendRecord, type StreamConfig } from "../types.js";
import { s2sAckFrame, serveHttp1, serveHttp2, waitFor } from "./helpers.js";

const TEST_TIMEOUT_MS = 15_000;

const streamConfig: StreamConfig = {
	retentionPolicy: { ageSecs: 3600 },
	deleteOnEmpty: { minAgeSecs: 300 },
};

const expectedHeader = JSON.stringify({
	retention_policy: { age: 3600 },
	delete_on_empty: { min_age_secs: 300 },
});

type Captured = { method: string; path: string; header: string | undefined };

const failure = JSON.stringify({ message: "boom" });

/** Fails the first request of each method with a retryable 500. */
function firstAttemptFails() {
	const seen = new Set<string>();
	return (method: string) => {
		if (seen.has(method)) return false;
		seen.add(method);
		return true;
	};
}

interface TestServer {
	origin: string;
	requests: Captured[];
	close: () => Promise<void>;
}

/**
 * HTTP/2 server: fails the first GET and POST with a 500, then holds GETs open
 * and acks every POST frame with an s2s AppendAck.
 */
async function startH2Server(): Promise<TestServer> {
	const requests: Captured[] = [];
	const shouldFail = firstAttemptFails();
	const ackFrame = s2sAckFrame(0, 1);

	const server = await serveHttp2((stream, headers) => {
		requests.push({
			method: headers[":method"] ?? "",
			path: headers[":path"] ?? "",
			header: headers[S2_STREAM_CONFIG_HEADER] as string | undefined,
		});
		if (shouldFail(headers[":method"] ?? "")) {
			stream.respond({ ":status": 500, "content-type": "application/json" });
			stream.end(failure);
			return;
		}
		stream.respond({ ":status": 200 });
		if (headers[":method"] === "POST") {
			stream.on("data", () => stream.write(ackFrame));
		}
	});
	return { ...server, requests };
}

/**
 * HTTP/1.1 server: fails the first GET and POST with a 500, then holds GETs
 * open as SSE and acks every POST with a JSON AppendAck.
 */
async function startH1Server(): Promise<TestServer> {
	const requests: Captured[] = [];
	const shouldFail = firstAttemptFails();
	const server = await serveHttp1((req, res) => {
		requests.push({
			method: req.method ?? "",
			path: req.url ?? "",
			header: req.headers[S2_STREAM_CONFIG_HEADER] as string | undefined,
		});
		if (shouldFail(req.method ?? "")) {
			req.on("data", () => {});
			req.on("end", () => {
				res.writeHead(500, { "content-type": "application/json" });
				res.end(failure);
			});
			return;
		}
		if (req.method === "POST") {
			req.on("data", () => {});
			req.on("end", () => {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(
					JSON.stringify({
						start: { seq_num: 0, timestamp: 1 },
						end: { seq_num: 1, timestamp: 1 },
						tail: { seq_num: 1, timestamp: 1 },
					}),
				);
			});
			return;
		}
		res.writeHead(200, { "content-type": "text/event-stream" });
		res.flushHeaders();
	});
	return { ...server, requests };
}

async function exercise(transport: SessionTransport, server: TestServer) {
	const readSession = await transport.makeReadSession("events", {
		seq_num: 0,
		stream_config: streamConfig,
	});
	const appendSession = await transport.makeAppendSession("events", {
		streamConfig,
	});
	const ticket = await appendSession.submit(
		AppendInput.create([AppendRecord.string({ body: "a" })]),
	);
	await ticket.ack();
	await appendSession.close();
	await waitFor(
		() => server.requests.filter((r) => r.method === "GET").length >= 2,
	);
	await readSession.cancel();

	const reads = server.requests.filter((r) => r.method === "GET");
	const appends = server.requests.filter((r) => r.method === "POST");
	expect(reads.length).toBeGreaterThanOrEqual(2);
	expect(appends.length).toBeGreaterThanOrEqual(2);
	for (const r of reads) {
		expect(r.path).toBe("/v1/streams/events/records?seq_num=0");
	}
	for (const r of [...reads, ...appends]) {
		expect(r.header).toBe(expectedHeader);
	}
}

const retry = { maxAttempts: 3, minBaseDelayMillis: 1, maxBaseDelayMillis: 5 };

describe("s2-stream-config on the wire", () => {
	it(
		"is sent by s2s read and append sessions on connect and reconnect",
		async () => {
			const server = await startH2Server();
			const transport = new S2STransport({
				baseUrl: `${server.origin}/v1`,
				accessToken: Redacted.make("token"),
				retry,
			});
			try {
				await exercise(transport, server);
			} finally {
				await server.close().catch(() => {});
				await transport.close().catch(() => {});
			}
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"is sent by fetch read and append sessions on connect and reconnect",
		async () => {
			const server = await startH1Server();
			const transport = new FetchTransport({
				baseUrl: `${server.origin}/v1`,
				accessToken: Redacted.make("token"),
				retry,
			});
			try {
				await exercise(transport, server);
			} finally {
				await server.close().catch(() => {});
				await transport.close().catch(() => {});
			}
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"sends handle-level streamConfig on s2s and fetch sessions across reconnects",
		async () => {
			for (const kind of ["s2s", "fetch"] as const) {
				const server =
					kind === "s2s" ? await startH2Server() : await startH1Server();
				const config = {
					baseUrl: `${server.origin}/v1`,
					accessToken: Redacted.make("token"),
					streamConfig,
					retry,
				};
				const transport: SessionTransport =
					kind === "s2s"
						? new S2STransport(config)
						: new FetchTransport(config);
				try {
					const readSession = await transport.makeReadSession("events", {
						seq_num: 0,
					});
					const appendSession = await transport.makeAppendSession("events");
					const ticket = await appendSession.submit(
						AppendInput.create([AppendRecord.string({ body: "a" })]),
					);
					await ticket.ack();
					await appendSession.close();
					await waitFor(
						() => server.requests.filter((r) => r.method === "GET").length >= 2,
					);
					await readSession.cancel();

					const reads = server.requests.filter((r) => r.method === "GET");
					const appends = server.requests.filter((r) => r.method === "POST");
					expect(reads.length).toBeGreaterThanOrEqual(2);
					expect(appends.length).toBeGreaterThanOrEqual(2);
					for (const r of [...reads, ...appends]) {
						expect(r.header).toBe(expectedHeader);
					}
				} finally {
					await server.close().catch(() => {});
					await transport.close().catch(() => {});
				}
			}
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"is sent by checkTail on initial attempt and retries without s2-encryption-key, and omitted when unset",
		async () => {
			const seen: Array<{
				method: string;
				path: string;
				streamConfig: string | undefined;
				encryptionKey: string | undefined;
			}> = [];
			let failNext = true;
			const server = await serveHttp1((req, res) => {
				seen.push({
					method: req.method ?? "",
					path: req.url ?? "",
					streamConfig: req.headers[S2_STREAM_CONFIG_HEADER] as
						| string
						| undefined,
					encryptionKey: req.headers[S2_ENCRYPTION_KEY_HEADER] as
						| string
						| undefined,
				});
				if (failNext) {
					failNext = false;
					res.writeHead(500, { "content-type": "application/json" });
					res.end(failure);
					return;
				}
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify({ tail: { seq_num: 42, timestamp: 1234 } }));
			});

			try {
				const client = new S2({
					accessToken: "token",
					endpoints: {
						account: server.origin,
						basin: server.origin,
					},
					retry,
				});
				const basin = client.basin("demo-basin");
				const mutableConfig: StreamConfig = {
					retentionPolicy: { ageSecs: 3600 },
					deleteOnEmpty: { minAgeSecs: 300 },
				};
				const stream = basin.stream("events", {
					encryptionKey: "AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA=",
					streamConfig: mutableConfig,
				});
				// Mutate after stream construction to verify C10 snapshotting across retries.
				(mutableConfig.retentionPolicy as { ageSecs: number }).ageSecs = 1;

				const res = await stream.checkTail();
				expect(res.tail.seqNum).toBe(42);
				expect(seen).toHaveLength(2);
				for (const req of seen) {
					expect(req.method).toBe("GET");
					expect(req.path).toBe("/v1/streams/events/records/tail");
					expect(req.streamConfig).toBe(expectedHeader);
					expect(req.encryptionKey).toBeUndefined();
				}

				const unconfigured = basin.stream("events");
				await unconfigured.checkTail();
				expect(seen).toHaveLength(3);
				expect(seen[2]?.streamConfig).toBeUndefined();
				expect(seen[2]?.encryptionKey).toBeUndefined();
			} finally {
				await server.close().catch(() => {});
			}
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"ignores post-call mutation of sessionOptions.streamConfig when initially unset across s2s and fetch reconnects",
		async () => {
			for (const kind of ["s2s", "fetch"] as const) {
				const server =
					kind === "s2s" ? await startH2Server() : await startH1Server();
				const config = {
					baseUrl: `${server.origin}/v1`,
					accessToken: Redacted.make("token"),
					retry,
				};
				const transport: SessionTransport =
					kind === "s2s"
						? new S2STransport(config)
						: new FetchTransport(config);
				try {
					const sessionOptions: {
						maxInflightBatches: number;
						streamConfig?: StreamConfig;
					} = { maxInflightBatches: 2 };
					const appendSession = await transport.makeAppendSession(
						"events",
						sessionOptions,
					);
					// Mutate after appendSession() is created, before lazy connect and reconnect.
					sessionOptions.streamConfig = streamConfig;

					const ticket = await appendSession.submit(
						AppendInput.create([AppendRecord.string({ body: "a" })]),
					);
					await ticket.ack();
					await appendSession.close();

					const appends = server.requests.filter((r) => r.method === "POST");
					expect(appends.length).toBeGreaterThanOrEqual(2);
					for (const r of appends) {
						expect(r.header).toBeUndefined();
					}
				} finally {
					await server.close().catch(() => {});
					await transport.close().catch(() => {});
				}
			}
		},
		TEST_TIMEOUT_MS,
	);
});
