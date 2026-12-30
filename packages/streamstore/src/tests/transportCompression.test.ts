import { type AddressInfo, createServer } from "node:net";
import {
	gunzipSync,
	gzipSync,
	zstdCompressSync,
	zstdDecompressSync,
} from "node:zlib";
import { expect, it } from "vitest";
import * as Proto from "../generated/proto/s2.js";
import {
	AppendInput,
	AppendRecord,
	ProtocolError,
	ResponseTooLargeError,
	S2,
	type S2Compression,
} from "../index.js";
import { frameMessage } from "../lib/stream/transport/s2s/framing.js";
import {
	cleanupAfterEach,
	encodeProto,
	s2sAckFrame,
	serveHttp1,
	serveHttp2,
	withinDeadline,
} from "./helpers.js";

const cleanup = cleanupAfterEach();

function client(origin: string, compression: S2Compression) {
	return new S2({
		accessToken: "token",
		endpoints: { account: origin, basin: origin },
		compression,
		retry: { maxAttempts: 1 },
	});
}

const batch = (body: string) =>
	AppendInput.create([AppendRecord.string({ body })]);

// spec: r1 C5, C6, C7
it.each(
	(["none", "gzip", "zstd"] as const).filter(
		(c) => c !== "zstd" || typeof zstdCompressSync === "function",
	),
)("uses %s for account, basin and stream requests", async (compression) => {
	const requests: unknown[] = [];
	const server = await serveHttp1((req, res) => {
		const chunks: Buffer[] = [];
		req.on("data", (chunk) => chunks.push(chunk));
		req.on("end", () => {
			const encoding = req.headers["content-encoding"];
			const body = Buffer.concat(chunks);
			const decoded =
				encoding === "gzip"
					? gunzipSync(body)
					: encoding === "zstd"
						? zstdDecompressSync(body)
						: body;
			requests.push([
				req.headers["accept-encoding"],
				req.headers["user-agent"],
				encoding,
				decoded.length && JSON.parse(decoded.toString()).records[0].body,
			]);
			const pos = { seq_num: 1, timestamp: 1 };
			const data = JSON.stringify({
				basins: [],
				streams: [],
				has_more: false,
				start: { ...pos, seq_num: 0 },
				end: pos,
				tail: pos,
			});
			res.setHeader("content-type", "application/json");
			if (compression !== "none")
				res.setHeader("content-encoding", compression);
			res.end(
				compression === "gzip"
					? gzipSync(data)
					: compression === "zstd"
						? zstdCompressSync(data)
						: data,
			);
		});
	});
	cleanup(server.close);
	const sdk = client(server.origin, compression);
	const basin = sdk.basin("test-basin");
	const stream = basin.stream("events", { forceTransport: "fetch" });
	cleanup(() => stream.close());
	await sdk.basins.list();
	await basin.streams.list();
	await stream.append(batch("small"));
	const large = "a".repeat(4096);
	const session = await stream.appendSession();
	await (await session.submit(batch(large))).ack();
	const accept = compression === "none" ? "identity" : compression;
	const agent = expect.stringMatching(/^s2-sdk-typescript\//);
	expect(requests).toEqual([
		[accept, agent, undefined, 0],
		[accept, agent, undefined, 0],
		[accept, agent, undefined, "small"],
		[accept, agent, compression === "none" ? undefined : compression, large],
	]);
});

// spec: r1 C6
it("decodes stacked encodings without decoding a single gzip response twice", async () => {
	const json = JSON.stringify({ basins: [], has_more: false });
	const gzip = gzipSync(json);
	const responses = [
		["gzip, identity", gzip],
		["identity, gzip", gzip],
		["gzip, gzip", gzipSync(gzip)],
		["gzip", gzip],
	] as const;
	let index = 0;
	const server = await serveHttp1((_req, res) => {
		const [encoding, body] = responses[index++]!;
		res.writeHead(200, {
			"content-encoding": encoding,
			"content-type": "application/json",
		});
		res.end(body);
	});
	cleanup(server.close);
	const sdk = client(server.origin, "gzip");
	for (const [encoding] of responses) {
		await expect(sdk.basins.list(), encoding).resolves.toMatchObject({
			basins: [],
		});
	}
});

// spec: r1 C6, E2
it("rejects unexpected response encodings without trusting an encoded error body", async () => {
	let status = 200;
	const server = await serveHttp1((_req, res) => {
		res.writeHead(status, {
			"content-encoding": "gzip",
			"content-type": "application/json",
		});
		res.end(
			gzipSync(
				JSON.stringify({ basins: [], has_more: false, code: "untrusted" }),
			),
		);
	});
	cleanup(server.close);
	const sdk = client(server.origin, "none");
	await expect(sdk.basins.list()).rejects.toMatchObject({
		name: "ProtocolError",
	});
	status = 400;
	await expect(sdk.basins.list()).rejects.toMatchObject({
		name: "ServerError",
		status,
		code: undefined,
	});
});

// spec: r1 C5, C6
it("checks compression for each HTTP/2 session even after another client loaded gzip", async () => {
	const advertised: string[] = [];
	const server = await serveHttp2((stream, headers) => {
		advertised.push(String(headers["accept-encoding"]));
		stream.respond({ ":status": 200 });
		if (headers[":method"] === "POST") {
			const ack = s2sAckFrame(0, 1);
			const bad = frameMessage({
				terminal: false,
				compression: "gzip",
				body: gzipSync(ack.subarray(4)),
			});
			stream.once("data", () => stream.end(Buffer.concat([bad, ack])));
			return;
		}
		stream.end(
			frameMessage({
				terminal: false,
				compression: "gzip",
				body: gzipSync(
					encodeProto(Proto.ReadBatchSchema, {
						records: [
							{
								seqNum: 0n,
								timestamp: 1n,
								headers: [],
								body: new Uint8Array(),
							},
						],
						tail: { seqNum: 1n, timestamp: 1n },
					}),
				),
			}),
		);
	});
	cleanup(server.close);
	for (const compression of ["gzip", "none"] as const) {
		const stream = client(server.origin, compression)
			.basin("test-basin")
			.stream("events", { forceTransport: "s2s" });
		cleanup(() => stream.close());
		const read = async () => {
			for await (const _ of await stream.readSession({
				start: { from: { seqNum: 0 } },
				stop: { limits: { count: 1 } },
			})) {
			}
		};
		if (compression === "gzip") await withinDeadline(read());
		else {
			await expect(withinDeadline(read())).rejects.toMatchObject({
				name: "ProtocolError",
			});
			const session = await stream.appendSession();
			const ticket = await session.submit(batch("a"));
			await expect(withinDeadline(ticket.ack())).rejects.toMatchObject({
				name: "ProtocolError",
			});
		}
	}
	expect(advertised).toEqual(["gzip", "identity", "identity"]);
});

// spec: r1 C6, R3, T9
it.skipIf(typeof zstdCompressSync !== "function")(
	"rejects a truncated zstd read even when the prefix is a valid batch",
	async () => {
		// Put the second record in a separate zstd block.
		const encode = (seqNum: bigint, size: number) =>
			encodeProto(Proto.ReadBatchSchema, {
				records: [
					{
						seqNum,
						timestamp: 1n,
						headers: [],
						body: Buffer.alloc(size, 65),
					},
				],
			});
		const block = 128 * 1024;
		const first = encode(0n, 2 * block - encode(0n, block).length);
		const full = zstdCompressSync(Buffer.concat([first, encode(1n, 64000)]));
		let body = full;
		const server = await serveHttp1((_req, res) => {
			res.writeHead(200, {
				"content-type": "application/protobuf",
				"content-encoding": "zstd",
				"content-length": body.length,
			});
			res.end(body);
		});
		cleanup(server.close);
		const sdk = client(server.origin, "zstd");
		cleanup(async () => sdk.close());
		const stream = sdk.basin("test-basin").stream("events");
		const read = () => stream.read({}, { as: "bytes" });
		expect((await read()).records).toHaveLength(2);
		body = full.subarray(0, -1);
		await expect(read()).rejects.toMatchObject({ name: "ProtocolError" });
	},
);

// spec: r1 C6, R3, T9
it("distinguishes an empty protobuf batch from a missing or oversized response", async () => {
	let status = 200;
	let body = gzipSync("");
	const server = await serveHttp1((_req, res) => {
		if (status === 204) {
			res.writeHead(status);
			res.end();
			return;
		}
		res.writeHead(status, { "content-encoding": "gzip" });
		res.end(body);
	});
	cleanup(server.close);
	const sdk = client(server.origin, "gzip");
	cleanup(async () => sdk.close());
	const stream = sdk.basin("test-basin").stream("events");
	const read = () => stream.read({}, { as: "bytes" });
	expect((await read()).records).toEqual([]);
	status = 204;
	await expect(read()).rejects.toMatchObject({ name: "ProtocolError" });
	status = 200;
	body = gzipSync('{"records":[]}').subarray(0, -8);
	await expect(stream.read()).rejects.toMatchObject({ name: "ProtocolError" });
	body = gzipSync('{"records":[]}' + " ".repeat(8 * 1024 * 1024));
	const oversized = await stream.read().catch((e) => e);
	expect(oversized).toMatchObject({ name: "ProtocolError" });
	expect(oversized).toBeInstanceOf(ProtocolError);
	expect(oversized).toBeInstanceOf(ResponseTooLargeError);
});

// spec: r1 T7a, T2c
it.skipIf(typeof Bun !== "undefined")(
	"retries a compressed append when TLS stalls before sending",
	async () => {
		let connections = 0;
		const server = createServer((socket) => {
			connections++;
			socket.on("error", () => {});
			socket.resume();
		});
		await new Promise<void>((resolve) =>
			server.listen(0, "127.0.0.1", resolve),
		);
		const origin = `https://127.0.0.1:${(server.address() as AddressInfo).port}`;
		const sdk = new S2({
			accessToken: "test",
			endpoints: { account: origin, basin: origin },
			compression: "gzip",
			connectionTimeoutMillis: 100,
			requestTimeoutMillis: 50,
			retry: {
				appendRetryPolicy: "noSideEffects",
				maxAttempts: 2,
				minBaseDelayMillis: 0,
				maxBaseDelayMillis: 0,
			},
		});
		try {
			const stream = sdk
				.basin("test-basin")
				.stream("events", { forceTransport: "fetch" });
			const input = batch("x".repeat(2048));
			await expect(withinDeadline(stream.append(input))).rejects.toMatchObject({
				name: "ConnectError",
			});
			expect(connections).toBe(2);
			const session = await stream.appendSession();
			const ticket = await session.submit(input);
			await expect(withinDeadline(ticket.ack())).rejects.toMatchObject({
				name: "ConnectError",
			});
			expect(connections).toBe(4);
		} finally {
			sdk.close();
			server.close();
		}
	},
);
