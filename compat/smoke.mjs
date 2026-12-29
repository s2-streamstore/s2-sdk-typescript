// A short end-to-end run of the SDK that uses only web-standard globals, so
// the same file runs in Node, Bun, Workers and browsers.
//
// `sdk` is the module under test, however the environment loaded it.

const BYTES = new Uint8Array([0, 255, 128, 10, 13, 34]);

function check(condition, message) {
	if (!condition) throw new Error(`smoke check failed: ${message}`);
}

function sameBytes(a, b) {
	return a.length === b.length && a.every((byte, i) => byte === b[i]);
}

async function withTimeout(promise, what, ms = 30_000) {
	let timer;
	const timeout = new Promise((_, reject) => {
		timer = setTimeout(() => reject(new Error(`${what} timed out`)), ms);
	});
	try {
		return await Promise.race([promise, timeout]);
	} finally {
		clearTimeout(timer);
	}
}

async function smokeTransport(sdk, basin, transport) {
	const name = `smoke-${transport ?? "default"}-${Math.random().toString(36).slice(2, 10)}`;
	await basin.streams.create({ stream: name });
	try {
		await smokeStream(sdk, basin, name, transport);
	} catch (error) {
		// The basin may outlive this run, so don't leave the stream in it.
		await basin.streams.delete({ stream: name }).catch(() => {});
		throw error;
	}
	await basin.streams.delete({ stream: name });
}

async function smokeStream(sdk, basin, name, transport) {
	const { AppendInput, AppendRecord, S2Error } = sdk;
	// The stream exists and is not encrypted, so the key and the config change
	// nothing. They are here for their headers: in a browser, S2 must allow
	// each header the SDK can send.
	const stream = basin.stream(name, {
		...(transport ? { forceTransport: transport } : {}),
		encryptionKey: new Uint8Array(32).fill(1),
		streamConfig: { storageClass: "standard" },
	});

	// Unary append and read keep text, arbitrary bytes and headers intact.
	const ack = await stream.append(
		AppendInput.create([
			AppendRecord.string({ body: "héllo", headers: [["k", "v"]] }),
			AppendRecord.bytes({ body: BYTES, headers: [[BYTES, BYTES]] }),
		]),
	);
	check(ack.end.seqNum === 2, `unary append ack ends at ${ack.end.seqNum}`);

	const text = await stream.read({ start: { from: { seqNum: 0 } }, stop: { limits: { count: 1 } } });
	check(text.records[0]?.body === "héllo", "unary read returns the text body");
	const binary = await stream.read(
		{ start: { from: { seqNum: 1 } }, stop: { limits: { count: 1 } } },
		{ as: "bytes" },
	);
	check(sameBytes(binary.records[0].body, BYTES), "unary read returns the bytes");
	check(
		sameBytes(binary.records[0].headers[0][0], BYTES),
		"unary read returns byte headers",
	);

	// A tailing read session receives what an append session writes after it opens.
	const BATCHES = 20;
	const reader = await stream.readSession(
		// With a limit the server stops at the tail unless told to wait.
		{
			start: { from: { seqNum: 2 } },
			stop: { limits: { count: BATCHES * 2 }, waitSecs: 30 },
		},
		{ as: "bytes" },
	);
	const received = (async () => {
		const seqNums = [];
		for await (const record of reader) {
			check(sameBytes(record.body, BYTES), `record ${record.seqNum} body`);
			seqNums.push(record.seqNum);
		}
		return seqNums;
	})();

	const writer = await stream.appendSession();
	const tickets = [];
	for (let i = 0; i < BATCHES; i++) {
		tickets.push(
			await writer.submit(
				AppendInput.create([
					AppendRecord.bytes({ body: BYTES }),
					AppendRecord.bytes({ body: BYTES }),
				]),
			),
		);
	}
	const acks = await withTimeout(
		Promise.all(tickets.map((ticket) => ticket.ack())),
		"append session acks",
	);
	acks.forEach((sessionAck, i) => {
		check(sessionAck.start.seqNum === 2 + i * 2, `batch ${i} acked in order`);
	});
	await withTimeout(writer.close(), "append session close");

	const seqNums = await withTimeout(received, "read session");
	check(
		seqNums.length === BATCHES * 2 && seqNums.every((seqNum, i) => seqNum === 2 + i),
		`read session yields ${BATCHES * 2} records in order, got ${seqNums.join(",")}`,
	);

	// Canceling a tailing read session partway ends it, and the stream handle
	// can then close.
	const tailing = await stream.readSession({ start: { from: { seqNum: 0 } } });
	const tailReader = tailing.getReader();
	const first = await withTimeout(tailReader.read(), "tailing read");
	check(first.value?.seqNum === 0, "tailing read session starts at 0");
	await withTimeout(tailReader.cancel(), "read session cancel");

	const tail = await stream.checkTail();
	check(tail.tail.seqNum === 2 + BATCHES * 2, `tail is ${tail.tail.seqNum}`);

	// On Fetch, a Producer keeps packing its partial batch while an earlier POST
	// is in flight, even with lingerMillis: 0.
	if (transport === "fetch") {
		const baseSeq = tail.tail.seqNum;
		const origFetch = globalThis.fetch;
		const boundFetch = origFetch.bind(globalThis);
		let firstStarted;
		const firstPostStarted = new Promise((resolve) => {
			firstStarted = resolve;
		});
		let releaseGate;
		const gate = new Promise((resolve) => {
			releaseGate = resolve;
		});
		let postCount = 0;
		globalThis.fetch = async (...args) => {
			const input = args[0];
			const method = (
				args[1]?.method ?? (input instanceof Request ? input.method : "GET")
			).toUpperCase();
			const isFirstAppend = method === "POST" && postCount++ === 0;
			if (isFirstAppend) firstStarted();
			const response = await boundFetch(...args);
			if (isFirstAppend) await gate;
			return response;
		};
		try {
			const producer = await stream.producer({ lingerMillis: 0 });
			const producerTickets = [];
			producerTickets.push(
				await producer.submit(AppendRecord.string({ body: "p-0" })),
			);
			await withTimeout(firstPostStarted, "first producer POST");
			for (let i = 1; i < 10; i++) {
				producerTickets.push(
					await producer.submit(AppendRecord.string({ body: `p-${i}` })),
				);
				await new Promise((resolve) => setTimeout(resolve, 10));
			}
			releaseGate();
			const producerAcks = await withTimeout(
				Promise.all(producerTickets.map((ticket) => ticket.ack())),
				"producer acks",
			);
			await withTimeout(producer.close(), "producer close");
			check(
				producerAcks.every((a, i) => a.seqNum === baseSeq + i),
				`producer acks contiguous from ${baseSeq}`,
			);
			const batchStarts = [
				...new Set(producerAcks.map((a) => a.batch.start.seqNum)),
			];
			check(
				batchStarts.length === 2 &&
					batchStarts[0] === baseSeq &&
					batchStarts[1] === baseSeq + 1,
				`expected 2 packed batches starting at ${baseSeq},${baseSeq + 1}; got ${batchStarts.join(",")}`,
			);
		} finally {
			releaseGate();
			globalThis.fetch = origFetch;
		}
	}

	// A server error arrives as the SDK's own error type.
	const missing = basin.stream(
		`${name}-missing`,
		transport ? { forceTransport: transport } : undefined,
	);
	const failure = await missing.checkTail().then(
		() => undefined,
		(error) => error,
	);
	check(failure instanceof S2Error, `missing stream fails with S2Error, got ${failure}`);

	await withTimeout(missing.close(), "stream close");
	await withTimeout(stream.close(), "stream close");
}

/**
 * @param sdk the `@s2-dev/streamstore` module
 * @param options.accessToken
 * @param options.account account endpoint
 * @param options.basin basin endpoint
 * @param options.basinName an existing basin to run in; one is created and deleted when unset
 * @param options.transports transports to run over; `"auto"` leaves the choice to the SDK
 */
export async function smoke(sdk, options) {
	const s2 = new sdk.S2({
		accessToken: options.accessToken,
		endpoints: { account: options.account, basin: options.basin },
	});
	const run = async (basinName) => {
		const basin = s2.basin(basinName);
		for (const transport of options.transports ?? ["auto"]) {
			try {
				await smokeTransport(
					sdk,
					basin,
					transport === "auto" ? undefined : transport,
				);
			} catch (error) {
				throw new Error(`transport ${transport}: ${error?.message}`, {
					cause: error,
				});
			}
		}
	};
	if (options.basinName) {
		await run(options.basinName);
		return "ok";
	}
	const basinName = `compat-${Math.random().toString(36).slice(2, 12)}`;
	await s2.basins.create({ basin: basinName });
	try {
		await run(basinName);
	} catch (error) {
		// Report the failure itself, not a cleanup error that follows from it.
		await s2.basins.delete({ basin: basinName }).catch(() => {});
		throw error;
	}
	await s2.basins.delete({ basin: basinName });
	return "ok";
}

/** Options from the same environment variables the SDK's e2e tests use. */
export function optionsFromEnv(env) {
	const transports = (env.S2_TEST_TRANSPORTS ?? "fetch,s2s,auto").split(",");
	// Without endpoints the SDK would use production.
	if (!env.S2_ACCOUNT_ENDPOINT || !env.S2_BASIN_ENDPOINT) {
		throw new Error("set S2_ACCOUNT_ENDPOINT and S2_BASIN_ENDPOINT");
	}
	return {
		accessToken: env.S2_ACCESS_TOKEN ?? "test",
		account: env.S2_ACCOUNT_ENDPOINT,
		basin: env.S2_BASIN_ENDPOINT,
		// s2-lite starts empty, so a run against it has no basin to name.
		basinName: env.S2_BASIN || undefined,
		transports,
	};
}
