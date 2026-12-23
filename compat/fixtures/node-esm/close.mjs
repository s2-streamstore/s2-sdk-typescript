// Regression: `await stream.close()` as the last thing a script does never
// settled, and Node exited with code 13 (unsettled top-level await), because
// the pooled HTTP/2 connection it waited on did not keep the event loop alive.
//
// With arguments this is that script. Without, it runs the script once with
// the read session's HTTP/2 stream still open at close, and once with the
// connection already idle (the read failed: the stream does not exist).

import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { AppendInput, AppendRecord, S2 } from "@s2-dev/streamstore";
import { optionsFromEnv } from "./smoke.mjs";

const options = optionsFromEnv(process.env);
const s2 = new S2({
	accessToken: options.accessToken,
	endpoints: { account: options.account, basin: options.basin },
});
const [basinName, streamName] = process.argv.slice(2);

if (streamName) {
	const stream = s2.basin(basinName).stream(streamName, { forceTransport: "s2s" });
	try {
		const session = await stream.readSession({
			start: { from: { seqNum: 0 } },
			stop: { limits: { count: 1 } },
		});
		for await (const _ of session) {
		}
	} catch (error) {
		if (error?.code !== "stream_not_found") throw error;
	}
	await stream.close();
	console.log("closed");
} else {
	const basinName = options.basinName ?? `compat-${Math.random().toString(36).slice(2, 12)}`;
	if (!options.basinName) await s2.basins.create({ basin: basinName });
	const basin = s2.basin(basinName);
	const name = `close-${Math.random().toString(36).slice(2, 10)}`;
	let failed = false;
	try {
		await basin.streams.create({ stream: name });
		await basin.stream(name).append(AppendInput.create([AppendRecord.string({ body: "x" })]));
		for (const streamName of [name, `${name}-missing`]) {
			const { status, stdout, stderr } = spawnSync(
				process.execPath,
				[fileURLToPath(import.meta.url), basinName, streamName],
				{ encoding: "utf8", timeout: 30_000 },
			);
			if (status !== 0 || !stdout.includes("closed")) {
				failed = true;
				console.error(`closing a handle to ${streamName} exited with ${status}\n${stderr}`);
			}
		}
	} finally {
		await basin.streams.delete({ stream: name }).catch(() => {});
		if (!options.basinName) await s2.basins.delete({ basin: basinName }).catch(() => {});
	}
	if (failed) process.exit(1);
	console.log("ok");
}
