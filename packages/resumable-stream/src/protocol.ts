import {
	type AppendAck,
	AppendInput,
	AppendRecord,
	type Producer,
	type ReadRecord,
	randomToken,
	S2,
	S2Error,
	type S2Stream,
	SeqNumMismatchError,
	utf8ByteLength,
} from "@s2-dev/streamstore";

const PART_HEADER = "part";
const STOP_POLL_MS = 1000;
const MAX_PLAIN_BODY_BYTES = AppendRecord.maxBodyBytes();
const MAX_PART_BODY_BYTES = AppendRecord.maxBodyBytes([[PART_HEADER, "first"]]);
// FetchTransport sends string-only batches as JSON, where escapes (\", \\, \u001b)
// can expand up to 6x and hit the server's 2 MiB body limit. Records above this
// threshold (and all multipart parts) use UTF-8 bytes so FetchTransport sends
// application/protobuf instead.
const BINARY_RECORD_BYTES = 32 * 1024;
const textEncoder = new TextEncoder();

export function isFenceRecord(
	record: Pick<ReadRecord<"string">, "headers">,
): boolean {
	return (
		record.headers?.length === 1 &&
		record.headers[0]![0] === "" &&
		record.headers[0]![1] === "fence"
	);
}

export function isTrimRecord(
	record: Pick<ReadRecord<"string">, "headers">,
): boolean {
	return (
		record.headers?.length === 1 &&
		record.headers[0]![0] === "" &&
		record.headers[0]![1] === "trim"
	);
}

export function isTerminalFence(
	record: Pick<ReadRecord<"string">, "body">,
): boolean {
	return Boolean(
		record.body?.startsWith("end-") || record.body?.startsWith("error-"),
	);
}

/** A stop first fences the writer while retaining the generation's opening position. */
export function stoppingGenerationStart(token: string): number | undefined {
	const match = /^stop-([0-9a-z]+)-/.exec(token);
	const seqNum = match ? Number.parseInt(match[1]!, 36) : Number.NaN;
	return Number.isSafeInteger(seqNum) ? seqNum : undefined;
}

/**
 * Format a terminal fence token, optionally encoding the generation's opening
 * fence seqNum so shared-mode claims can trim older generations from a single
 * tail read without scanning previous payloads.
 */
export function terminalFenceToken(
	kind: "end" | "error",
	generationStartSeqNum?: number,
): string {
	const prefix =
		generationStartSeqNum !== undefined
			? `${kind}-${generationStartSeqNum.toString(36)}-`
			: `${kind}-`;
	return `${prefix}${randomToken(4)}`;
}

/** Extract the generation's opening fence seqNum from a terminal fence token, if encoded. */
export function terminalGenerationStart(token: string): number | undefined {
	const match = /^(?:end|error)-([0-9a-z]+)-/.exec(token);
	const seqNum = match ? Number.parseInt(match[1]!, 36) : Number.NaN;
	return Number.isSafeInteger(seqNum) ? seqNum : undefined;
}

export async function appendFenceCommand(
	stream: S2Stream,
	currentToken: string | null | undefined,
	newToken: string,
	options?: { matchSeqNum?: number },
): Promise<AppendAck> {
	return await stream.append(
		AppendInput.create([AppendRecord.fence(newToken, Date.now())], {
			fencingToken: currentToken ?? undefined,
			matchSeqNum: options?.matchSeqNum,
		}),
	);
}

export async function appendTrimCommand(
	stream: S2Stream,
	currentToken: string | null | undefined,
	trimBeforeSeqNum: number,
): Promise<AppendAck> {
	return await stream.append(
		AppendInput.create([AppendRecord.trim(trimBeforeSeqNum)], {
			fencingToken: currentToken ?? undefined,
		}),
	);
}

export function dataRecords(body: string): AppendRecord[] {
	// Every UTF-16 code unit encodes to at most 3 UTF-8 bytes (surrogate pairs
	// take 2 code units for 4 bytes), so small strings never need a full scan.
	if (body.length * 3 <= BINARY_RECORD_BYTES) {
		return [AppendRecord.string({ body })];
	}
	const byteLength = utf8ByteLength(body);
	if (byteLength <= BINARY_RECORD_BYTES) {
		return [AppendRecord.string({ body })];
	}
	if (byteLength <= MAX_PLAIN_BODY_BYTES) {
		return [AppendRecord.bytes({ body: textEncoder.encode(body) })];
	}
	// TextEncoder.encodeInto never splits a UTF-8 code point or surrogate pair;
	// AppendRecord.bytes copies each subarray before the next iteration reuses partBuf.
	const partBuf = new Uint8Array(MAX_PART_BODY_BYTES);
	const records: AppendRecord[] = [];
	for (let offset = 0; offset < body.length; ) {
		const { read, written } = textEncoder.encodeInto(
			offset === 0 ? body : body.slice(offset),
			partBuf,
		);
		if (read === 0) {
			throw new RangeError("Failed to encode UTF-8 chunk within record limit");
		}
		const isFirst = offset === 0;
		offset += read;
		const isLast = offset >= body.length;
		records.push(
			AppendRecord.bytes({
				body: partBuf.subarray(0, written),
				headers: [[PART_HEADER, isFirst ? "first" : isLast ? "last" : "more"]],
			}),
		);
	}
	return records;
}

export interface PartAssembler {
	push(
		record: Pick<ReadRecord<"string">, "headers" | "body">,
	): string | undefined;
	/** Drop any incomplete multipart payload (for example at a generation fence). */
	reset(): void;
}

export function createPartAssembler(): PartAssembler {
	let pending: string[] | null = null;
	return {
		push(record) {
			const header = record.headers?.[0];
			if (record.headers?.length !== 1 || header?.[0] !== PART_HEADER) {
				pending = null;
				return record.body;
			}
			if (header[1] === "first") {
				pending = [record.body];
				return undefined;
			}
			if (pending === null) return undefined;
			if (header[1] === "more") {
				pending.push(record.body);
				return undefined;
			}
			if (header[1] === "last") {
				pending.push(record.body);
				const body = pending.join("");
				pending = null;
				return body;
			}
			pending = null;
			return undefined;
		},
		reset() {
			pending = null;
		},
	};
}

export interface PersistToS2Options<T> {
	s2: S2;
	basin: string;
	stream: string;
	source: AsyncIterable<T>;
	fencingToken: string;
	batchSize: number;
	lingerDuration: number;
	toRecord: (value: T) => AppendRecord;
	finalRecords: (sourceError: unknown) => ReadonlyArray<AppendRecord>;
	matchSeqNumStart?: number;
	onSeqNumMismatch?: (error: SeqNumMismatchError) => void;
	/** Called when an append fails while the source is still running. */
	abortSource?: () => void;
	/** Called with a source record's sequence number once it is durable. */
	onAppended?: (seqNum: number) => void;
}

function combineErrors(errors: ReadonlyArray<unknown>): unknown | undefined {
	// Dedupe by identity: a terminal pump error surfaces from multiple phases.
	const failures = [...new Set(errors.filter((error) => error !== undefined))];
	if (failures.length === 0) return undefined;
	if (failures.length === 1) return failures[0];
	return new AggregateError(
		failures,
		"[resumable-stream] Failed to persist and finalize stream.",
	);
}

/**
 * Locate a {@link SeqNumMismatchError} in a persist failure. A mismatch is a
 * terminal pump error, so it surfaces from `producer.close()` and may be
 * combined with distinct errors from other phases (e.g. a source failure) —
 * hence the `AggregateError` case.
 */
function findSeqNumMismatch(failure: unknown): SeqNumMismatchError | undefined {
	if (failure instanceof S2Error) {
		const root = failure.rootCause();
		if (root instanceof SeqNumMismatchError) return root;
	}
	if (failure instanceof AggregateError) {
		for (const error of failure.errors) {
			if (error instanceof S2Error) {
				const root = error.rootCause();
				if (root instanceof SeqNumMismatchError) return root;
			}
		}
	}
	return undefined;
}

export async function persistToS2<T>({
	s2,
	basin,
	stream,
	source,
	fencingToken,
	batchSize,
	lingerDuration,
	toRecord,
	finalRecords,
	matchSeqNumStart,
	onSeqNumMismatch,
	abortSource,
	onAppended,
}: PersistToS2Options<T>): Promise<void> {
	const handle = s2.basin(basin).stream(stream);
	const appendFinalDirect = async (failure: unknown) => {
		const records = finalRecords(failure);
		const appendDirect = async (batch: AppendRecord[]) => {
			await handle.append(AppendInput.create(batch, { fencingToken }));
		};
		// If the error chunk doesn't fit, the fence alone still ends readers.
		await appendDirect([...records])
			.catch(() => appendDirect(records.slice(-1)))
			.catch(() => {});
	};
	try {
		let producer: Producer;
		try {
			producer = await handle.producer({
				lingerMillis: lingerDuration,
				maxBatchRecords: batchSize,
				fencingToken,
				matchSeqNum: matchSeqNumStart ?? 1,
			});
		} catch (err) {
			await appendFinalDirect(err);
			throw err;
		}

		let sourceError: unknown | undefined;
		try {
			for await (const value of source) {
				const ticket = await producer.submit(toRecord(value));
				// A failed append must stop an idle source, not wait for its next chunk.
				ticket.ack().then(
					(ack) => onAppended?.(ack.seqNum),
					() => abortSource?.(),
				);
			}
		} catch (err) {
			sourceError = err;
		}

		let finalizationError: unknown | undefined;
		try {
			for (const record of finalRecords(sourceError)) {
				await producer.submit(record);
			}
		} catch (err) {
			finalizationError = err;
		}

		let closeError: unknown | undefined;
		try {
			await producer.close();
		} catch (err) {
			closeError = err;
		}

		const failure = combineErrors([sourceError, finalizationError, closeError]);
		if (failure !== undefined) {
			// A seq-num mismatch means another writer fenced/advanced this stream;
			// treat it as an expected, handled condition rather than an error.
			const mismatch = findSeqNumMismatch(failure);
			if (mismatch && onSeqNumMismatch) {
				onSeqNumMismatch(mismatch);
				return;
			}
			if (finalizationError !== undefined || closeError !== undefined) {
				await appendFinalDirect(failure);
			}
			throw failure;
		}
	} finally {
		await handle.close();
	}
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
	if (ms <= 0 || signal.aborted) return Promise.resolve();
	return new Promise<void>((resolve) => {
		const finish = () => {
			clearTimeout(timer);
			signal.removeEventListener("abort", finish);
			resolve();
		};
		const timer = setTimeout(finish, ms);
		signal.addEventListener("abort", finish, { once: true });
	});
}

export interface StopWatcher {
	markWrite(): void;
	markAppended(seqNum: number): void;
	stop(): void;
	finish(): Promise<void>;
}

/**
 * Polls the stream tail while a writer is idle so a remote stop or takeover
 * fence aborts the producer without waiting for the next source chunk.
 */
export function startStopWatcher({
	s2,
	basin,
	stream,
	fromSeqNum,
	onStop,
	pollMs = STOP_POLL_MS,
}: {
	s2: S2;
	basin: string;
	stream: string;
	fromSeqNum: number;
	onStop: () => void;
	pollMs?: number;
}): StopWatcher {
	const watchAbort = new AbortController();
	let lastWrite = Date.now();
	let finishing = false;
	let from = fromSeqNum;

	const run = (async () => {
		let watchHandle: S2Stream | undefined;
		try {
			while (!finishing && !watchAbort.signal.aborted) {
				await sleepAbortable(pollMs, watchAbort.signal);
				if (
					finishing ||
					watchAbort.signal.aborted ||
					Date.now() - lastWrite < pollMs
				) {
					continue;
				}
				watchHandle ??= s2.basin(basin).stream(stream);
				if (typeof watchHandle.checkTail === "function") {
					const tail = await watchHandle
						.checkTail({ signal: watchAbort.signal })
						.catch(() => undefined);
					if (tail && tail.tail.seqNum <= from) continue;
				}
				if (finishing || watchAbort.signal.aborted) break;
				const batch = await watchHandle
					.read(
						{ start: { from: { seqNum: from } }, stop: { waitSecs: 0 } },
						{ as: "string", signal: watchAbort.signal },
					)
					.catch(() => undefined);
				const records = batch?.records ?? [];
				if (records.length === 0) continue;
				from = records.at(-1)!.seqNum + 1;
				if (records.some(isFenceRecord) && !finishing) {
					onStop();
					return;
				}
			}
		} finally {
			await watchHandle?.close?.();
		}
	})();

	const stop = () => {
		finishing = true;
		watchAbort.abort();
	};

	return {
		markWrite() {
			lastWrite = Date.now();
		},
		markAppended(seqNum: number) {
			lastWrite = Date.now();
			from = Math.max(from, seqNum + 1);
		},
		stop,
		async finish() {
			stop();
			await run;
		},
	};
}
