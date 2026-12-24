import net, { type AddressInfo, type Socket } from "node:net";

/**
 * A TCP proxy in front of a local server that breaks connections on request,
 * so a test can show what the SDK does when the network fails mid-request.
 */
export interface FaultProxy {
	origin: string;
	// Each fault returns how many open connections it applied to.
	/** Resets every open connection. */
	reset(): number;
	/** Stops forwarding in both directions for `ms`; nothing is dropped. */
	stall(ms: number): number;
	/** Cuts each connection partway through the next chunk the server sends. */
	truncate(): number;
	/**
	 * Sends each HTTP/2 connection a GOAWAY that accepts no new streams, then
	 * closes the connection after `graceMs`, as a draining server does.
	 */
	goAway(graceMs: number): number;
	close(): Promise<void>;
}

const H2_PREFACE = Buffer.from("PRI * HTTP/2.0");
const FRAME_HEADER_BYTES = 9;
// GOAWAY on stream 0: last stream ID 2^31-1, error code NO_ERROR.
const GOAWAY = Buffer.from([
	0, 0, 8, 7, 0, 0, 0, 0, 0, 0x7f, 0xff, 0xff, 0xff, 0, 0, 0, 0,
]);

interface Connection {
	client: Socket;
	upstream: Socket;
	http2: boolean | undefined;
	/** What the client sent first, kept until `http2` is known. */
	first: Buffer;
	truncateNext: boolean;
	goAwayGraceMs: number | undefined;
	/** Position in the server's HTTP/2 frame stream. */
	headerBytes: number;
	header: Buffer;
	payloadLeft: number;
}

export async function startFaultProxy(target: {
	host: string;
	port: number;
}): Promise<FaultProxy> {
	const connections = new Set<Connection>();
	let stalledUntil = 0;
	let resumeTimer: ReturnType<typeof setTimeout> | undefined;

	const destroy = (conn: Connection) => {
		conn.client.destroy();
		conn.upstream.destroy();
		connections.delete(conn);
	};

	const sendGoAway = (conn: Connection) => {
		const graceMs = conn.goAwayGraceMs;
		if (graceMs === undefined) return;
		conn.goAwayGraceMs = undefined;
		conn.client.write(GOAWAY);
		setTimeout(() => destroy(conn), graceMs);
	};

	// Forwards server bytes, tracking HTTP/2 frame boundaries so a GOAWAY can
	// be inserted between two frames.
	const forwardFromServer = (conn: Connection, chunk: Buffer) => {
		if (conn.truncateNext) {
			conn.client.write(chunk.subarray(0, Math.ceil(chunk.length / 2)), () =>
				destroy(conn),
			);
			conn.truncateNext = false;
			return;
		}
		if (!conn.http2) {
			conn.client.write(chunk);
			return;
		}
		let offset = 0;
		while (offset < chunk.length) {
			if (conn.payloadLeft === 0 && conn.headerBytes === 0) sendGoAway(conn);
			let end: number;
			if (conn.payloadLeft > 0) {
				end = Math.min(chunk.length, offset + conn.payloadLeft);
				conn.payloadLeft -= end - offset;
			} else {
				end = Math.min(
					chunk.length,
					offset + FRAME_HEADER_BYTES - conn.headerBytes,
				);
				chunk.copy(conn.header, conn.headerBytes, offset, end);
				conn.headerBytes += end - offset;
				if (conn.headerBytes === FRAME_HEADER_BYTES) {
					conn.payloadLeft = conn.header.readUIntBE(0, 3);
					conn.headerBytes = 0;
				}
			}
			conn.client.write(chunk.subarray(offset, end));
			offset = end;
		}
	};

	const server = net.createServer((client) => {
		const upstream = net.connect(target.port, target.host);
		const conn: Connection = {
			client,
			upstream,
			http2: undefined,
			first: Buffer.alloc(0),
			truncateNext: false,
			goAwayGraceMs: undefined,
			headerBytes: 0,
			header: Buffer.alloc(FRAME_HEADER_BYTES),
			payloadLeft: 0,
		};
		connections.add(conn);
		if (Date.now() < stalledUntil) {
			client.pause();
			upstream.pause();
		}
		client.on("data", (chunk) => {
			const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
			// The preface may arrive split over several chunks.
			if (conn.http2 === undefined) {
				conn.first = Buffer.concat([conn.first, buf]);
				if (conn.first.length >= H2_PREFACE.length) {
					conn.http2 = conn.first
						.subarray(0, H2_PREFACE.length)
						.equals(H2_PREFACE);
				}
			}
			upstream.write(buf);
		});
		upstream.on("data", (chunk) =>
			forwardFromServer(
				conn,
				typeof chunk === "string" ? Buffer.from(chunk) : chunk,
			),
		);
		client.on("end", () => upstream.end());
		upstream.on("end", () => client.end());
		for (const socket of [client, upstream]) {
			socket.on("error", () => destroy(conn));
			socket.on("close", () => destroy(conn));
		}
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as AddressInfo;

	return {
		origin: `http://127.0.0.1:${port}`,
		reset() {
			const open = [...connections];
			for (const conn of open) {
				conn.client.resetAndDestroy();
				destroy(conn);
			}
			return open.length;
		},
		stall(ms) {
			stalledUntil = Math.max(stalledUntil, Date.now() + ms);
			for (const conn of connections) {
				conn.client.pause();
				conn.upstream.pause();
			}
			clearTimeout(resumeTimer);
			resumeTimer = setTimeout(() => {
				stalledUntil = 0;
				for (const conn of connections) {
					conn.client.resume();
					conn.upstream.resume();
				}
			}, stalledUntil - Date.now());
			return connections.size;
		},
		truncate() {
			for (const conn of connections) conn.truncateNext = true;
			return connections.size;
		},
		goAway(graceMs) {
			let sent = 0;
			for (const conn of connections) {
				if (!conn.http2) continue;
				sent++;
				conn.goAwayGraceMs = graceMs;
				if (conn.payloadLeft === 0 && conn.headerBytes === 0) sendGoAway(conn);
			}
			return sent;
		},
		async close() {
			clearTimeout(resumeTimer);
			for (const conn of [...connections]) destroy(conn);
			await new Promise((resolve) => server.close(resolve));
		},
	};
}
