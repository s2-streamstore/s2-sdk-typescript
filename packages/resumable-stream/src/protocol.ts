import {
	type AppendAck,
	AppendInput,
	AppendRecord,
	BatchTransform,
	Producer,
	type ReadRecord,
	randomToken,
	S2,
	S2Error,
	type S2Stream,
	SeqNumMismatchError,
	utf8ByteLength,
} from "@s2-dev/streamstore";

const PART_HEADER = "part";
const MAX_PLAIN_BODY_BYTES = AppendRecord.maxBodyBytes();
const MAX_PART_BODY_BYTES = AppendRecord.maxBodyBytes([[PART_HEADER, "first"]]);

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

function splitUtf8(text: string, maxBytes: number): string[] {
	const parts: string[] = [];
	let start = 0;
	let bytes = 0;
	for (let i = 0; i < text.length; ) {
		const code = text.charCodeAt(i);
		let size: number;
		let step = 1;
		if (code <= 0x7f) {
			size = 1;
		} else if (code <= 0x7ff) {
			size = 2;
		} else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
			const next = text.charCodeAt(i + 1);
			if (next >= 0xdc00 && next <= 0xdfff) {
				size = 4;
				step = 2;
			} else {
				size = 3;
			}
		} else {
			size = 3;
		}
		if (bytes + size > maxBytes) {
			parts.push(text.slice(start, i));
			start = i;
			bytes = 0;
		}
		bytes += size;
		i += step;
	}
	parts.push(text.slice(start));
	return parts;
}

export function dataRecords(body: string): AppendRecord[] {
	// Every UTF-16 code unit encodes to at most 3 UTF-8 bytes (surrogate pairs
	// take 2 code units for 4 bytes), so short strings never need a full scan.
	if (body.length * 3 <= MAX_PLAIN_BODY_BYTES) {
		return [AppendRecord.string({ body })];
	}
	const byteLength = utf8ByteLength(body);
	if (byteLength <= MAX_PLAIN_BODY_BYTES) {
		return [AppendRecord.string({ body })];
	}
	// Since utf8ByteLength(s) >= s.length for all JS strings, equality means
	// pure ASCII and we can slice directly in O(parts) instead of scanning.
	const parts =
		byteLength === body.length
			? (() => {
					const out: string[] = [];
					for (let i = 0; i < body.length; i += MAX_PART_BODY_BYTES) {
						out.push(body.slice(i, i + MAX_PART_BODY_BYTES));
					}
					return out;
				})()
			: splitUtf8(body, MAX_PART_BODY_BYTES);
	return parts.map((part, i) =>
		AppendRecord.string({
			body: part,
			headers: [
				[
					PART_HEADER,
					i === 0 ? "first" : i === parts.length - 1 ? "last" : "more",
				],
			],
		}),
	);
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
		let session: Awaited<ReturnType<S2Stream["appendSession"]>>;
		try {
			session = await handle.appendSession();
		} catch (err) {
			await appendFinalDirect(err);
			throw err;
		}
		const transform = new BatchTransform({
			lingerDurationMillis: lingerDuration,
			maxBatchRecords: batchSize,
			fencingToken,
			matchSeqNum: matchSeqNumStart ?? 1,
		});
		const producer = new Producer(transform, session);

		let sourceError: unknown | undefined;
		try {
			for await (const value of source) {
				const ticket = await producer.submit(toRecord(value));
				// A failed append must stop an idle source, not wait for its next chunk.
				ticket.ack().then(
					(ack) => onAppended?.(ack.seqNum()),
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
