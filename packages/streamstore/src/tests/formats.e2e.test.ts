import { beforeAll, describe, expect, it } from "vitest";
import { type S2ClientOptions, S2Environment } from "../common.js";
import { AppendInput, AppendRecord, S2 } from "../index.js";
import type { SessionTransports } from "../lib/stream/types.js";
import { hasBasinEnv, useTestBasin } from "./e2eBasin.js";

const transports: SessionTransports[] = ["fetch", "s2s"];
const describeIf = hasBasinEnv ? describe : describe.skip;

describeIf("Mixed format integration tests", () => {
	const testBasin = useTestBasin();
	let s2: S2;
	let basinName: string;
	const createdStreams: string[] = [];
	const encoder = new TextEncoder();
	const decoder = new TextDecoder();

	const bytesHeader = (label: string): [Uint8Array, Uint8Array] => [
		encoder.encode("x-test-format"),
		encoder.encode(label),
	];

	const decodeHeaderValue = (
		headers: ReadonlyArray<readonly [Uint8Array, Uint8Array]> | undefined,
		name: string,
	): string | undefined => {
		if (!headers) return undefined;
		for (const [rawName, rawValue] of headers) {
			if (decoder.decode(rawName) === name) {
				return decoder.decode(rawValue);
			}
		}
		return undefined;
	};

	const getStringHeaderValue = (
		headers: ReadonlyArray<readonly [string, string]> | undefined,
		name: string,
	): string | undefined => {
		if (!headers) return undefined;
		for (const [headerName, headerValue] of headers) {
			if (headerName === name) {
				return headerValue;
			}
		}
		return undefined;
	};

	beforeAll(() => {
		const basin = testBasin();
		if (!basin) return;
		const env = S2Environment.parse();
		if (!env.accessToken) return;
		s2 = new S2(env as S2ClientOptions);
		basinName = basin;
	});

	it.each(transports)(
		"supports mixed string/bytes across unary and session APIs (%s)",
		async (transport) => {
			const basin = s2.basin(basinName);
			const streamName = `integration-formats-${transport}-${crypto.randomUUID()}`;
			await basin.streams.create({ stream: streamName });
			createdStreams.push(streamName);
			const stream = basin.stream(streamName, { forceTransport: transport });

			// Append a mixed batch via unary append
			const unaryInput = AppendInput.create([
				AppendRecord.string({
					body: "unary-string",
					headers: [["x-test-format", "string-unary"]],
				}),
				AppendRecord.bytes({
					body: encoder.encode("unary-bytes"),
					headers: [bytesHeader("bytes-unary")],
				}),
			]);
			await stream.append(unaryInput);

			// Append another mixed batch via append session
			const sessionRecords = [
				AppendRecord.string({
					body: "session-string",
					headers: [["x-test-format", "string-session"]],
				}),
				AppendRecord.bytes({
					body: encoder.encode("session-bytes"),
					headers: [bytesHeader("bytes-session")],
				}),
			];
			const session = await stream.appendSession();
			await session.submit(AppendInput.create(sessionRecords));
			await session.close();

			// Unary read as strings
			const readAsString = await stream.read({
				start: { from: { seqNum: 0 } },
				stop: { limits: { count: 10 } },
			});
			expect(readAsString.records.length).toBe(4);
			const stringRecords = readAsString.records.filter((record) =>
				getStringHeaderValue(record.headers, "x-test-format")?.startsWith(
					"string",
				),
			);
			expect(stringRecords.map((record) => record.body)).toEqual(
				expect.arrayContaining(["unary-string", "session-string"]),
			);

			// Unary read as bytes
			const readAsBytes = await stream.read(
				{
					start: { from: { seqNum: 0 } },
					stop: { limits: { count: 10 } },
				},
				{ as: "bytes" },
			);
			expect(readAsBytes.records.length).toBe(4);
			const unaryBytesMap = new Map<string, string>();
			for (const record of readAsBytes.records) {
				const label = decodeHeaderValue(record.headers, "x-test-format");
				if (label && record.body) {
					unaryBytesMap.set(label, decoder.decode(record.body));
				}
			}
			expect(unaryBytesMap.get("string-unary")).toBe("unary-string");
			expect(unaryBytesMap.get("bytes-unary")).toBe("unary-bytes");
			expect(unaryBytesMap.get("string-session")).toBe("session-string");
			expect(unaryBytesMap.get("bytes-session")).toBe("session-bytes");

			// Streaming read session (strings)
			const readSessionStrings = await stream.readSession({
				start: { from: { seqNum: 0 } },
				stop: { limits: { count: 4 } },
			});
			const sessionStringMap = new Map<string, string>();
			let seen = 0;
			for await (const record of readSessionStrings) {
				const label = getStringHeaderValue(record.headers, "x-test-format");
				if (label?.startsWith("string") && record.body) {
					sessionStringMap.set(label, record.body);
				}
				seen += 1;
				if (seen >= 4) {
					break;
				}
			}
			await readSessionStrings.cancel();
			expect(sessionStringMap.get("string-unary")).toBe("unary-string");
			expect(sessionStringMap.get("string-session")).toBe("session-string");

			// Streaming read session (bytes)
			const readSessionBytes = await stream.readSession(
				{
					start: { from: { seqNum: 0 } },
					stop: { limits: { count: 4 } },
				},
				{ as: "bytes" },
			);
			const sessionBytesMap = new Map<string, string>();
			let bytesSeen = 0;
			for await (const record of readSessionBytes) {
				const label = decodeHeaderValue(record.headers, "x-test-format");
				if (label && record.body) {
					sessionBytesMap.set(label, decoder.decode(record.body));
				}
				bytesSeen += 1;
				if (bytesSeen >= 4) {
					break;
				}
			}
			await readSessionBytes.cancel();
			expect(sessionBytesMap.get("string-unary")).toBe("unary-string");
			expect(sessionBytesMap.get("bytes-unary")).toBe("unary-bytes");
			expect(sessionBytesMap.get("string-session")).toBe("session-string");
			expect(sessionBytesMap.get("bytes-session")).toBe("session-bytes");
		},
	);
});
