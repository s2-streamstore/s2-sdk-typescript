import {
	type AppendAck,
	AppendInput,
	AppendRecord,
	FencingTokenMismatchError,
	IndefiniteAppendError,
	type Producer,
	type ReadRecord,
	ReadUnwrittenError,
	type RecordSubmitTicket,
	randomToken,
	S2,
	S2Error,
	type S2Stream,
	SeqNumMismatchError,
	SessionClosedError,
	utf8ByteLength,
} from "@s2-dev/streamstore";

const PART_HEADER = "part";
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

/**
 * Splits a payload into records within S2's limits. `spareBytes` leaves room
 * for a record of that metered size in the same append as the last one.
 */
export function dataRecords(body: string, spareBytes = 0): AppendRecord[] {
	// Every UTF-16 code unit encodes to at most 3 UTF-8 bytes (surrogate pairs
	// take 2 code units for 4 bytes), so small strings never need a full scan.
	if (body.length * 3 <= BINARY_RECORD_BYTES) {
		return [AppendRecord.string({ body })];
	}
	const byteLength = utf8ByteLength(body);
	if (byteLength <= BINARY_RECORD_BYTES) {
		return [AppendRecord.string({ body })];
	}
	if (byteLength <= MAX_PLAIN_BODY_BYTES - spareBytes) {
		return [AppendRecord.bytes({ body: textEncoder.encode(body) })];
	}
	// TextEncoder.encodeInto never splits a UTF-8 code point or surrogate pair;
	// AppendRecord.bytes copies each subarray before the next iteration reuses partBuf.
	const partBuf = new Uint8Array(MAX_PART_BODY_BYTES - spareBytes);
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

/** Which part of a multipart payload a record is, if it is one. */
export function partOf(
	record: Pick<ReadRecord<"string">, "headers">,
): "first" | "more" | "last" | undefined {
	const header = record.headers?.[0];
	if (record.headers?.length !== 1 || header?.[0] !== PART_HEADER) {
		return undefined;
	}
	const part = header[1];
	return part === "first" || part === "more" || part === "last"
		? part
		: undefined;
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
	/** Called when an append fails while the source is still running. */
	abortSource?: () => void;
	/** Called with a source record's sequence number once it is durable. */
	onAppended?: (seqNum: number) => void;
}

type TrackedRecord = {
	seqNum: number;
	record: AppendRecord;
	isSource: boolean;
	notified: boolean;
	/** The token this record sets, if it is a fence command. */
	fenceToken: string | undefined;
};

/** The token a fence record sets, or `undefined` for any other record. */
export function fenceTokenOf(record: AppendRecord): string | undefined {
	const header = record.headers?.[0];
	return typeof record.body === "string" &&
		record.headers?.length === 1 &&
		header?.[0] === "" &&
		header[1] === "fence"
		? record.body
		: undefined;
}

function bytesOf(value: string | Uint8Array): Uint8Array {
	return typeof value === "string" ? textEncoder.encode(value) : value;
}

function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
	return a.length === b.length && a.every((byte, i) => byte === b[i]);
}

function isSameRecord(
	stored: ReadRecord<"bytes">,
	sent: AppendRecord,
): boolean {
	const sentHeaders = sent.headers ?? [];
	return (
		equalBytes(stored.body, bytesOf(sent.body)) &&
		stored.headers.length === sentHeaders.length &&
		sentHeaders.every(
			([name, value], i) =>
				equalBytes(stored.headers[i]![0], bytesOf(name)) &&
				equalBytes(stored.headers[i]![1], bytesOf(value)),
		)
	);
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
 * The final attempt's error when a failed append may still have landed in an
 * earlier attempt. A definite error, such as a bare {@link SeqNumMismatchError},
 * means nothing landed and another writer moved the stream.
 */
/**
 * The conflict an append failed on, if any: the final attempt of an indefinite
 * append, or a bare one, which a re-send the SDK never saw leaves, as with
 * Bun's fetch. Either can follow an earlier attempt that landed.
 */
function appendConflict(
	failure: unknown,
): SeqNumMismatchError | FencingTokenMismatchError | undefined {
	if (failure instanceof AggregateError) {
		for (const error of failure.errors) {
			const found = appendConflict(error);
			if (found) return found;
		}
		return undefined;
	}
	let error = failure;
	while (error instanceof SessionClosedError && error.failure) {
		error = error.failure;
	}
	if (error instanceof IndefiniteAppendError) error = error.finalAttemptError;
	return error instanceof SeqNumMismatchError ||
		error instanceof FencingTokenMismatchError
		? error
		: undefined;
}

function indefiniteFinalError(failure: unknown): S2Error | undefined {
	if (failure instanceof AggregateError) {
		for (const error of failure.errors) {
			const found = indefiniteFinalError(error);
			if (found) return found;
		}
		return undefined;
	}
	let error = failure;
	while (error instanceof SessionClosedError && error.failure) {
		error = error.failure;
	}
	return error instanceof IndefiniteAppendError
		? error.finalAttemptError
		: undefined;
}

/** Whether the records stored from `firstSeqNum` on are exactly `records`. */
export async function storedRecordsMatch(
	stream: S2Stream,
	firstSeqNum: number,
	records: ReadonlyArray<AppendRecord>,
): Promise<boolean> {
	let i = 0;
	while (i < records.length) {
		let stored: ReadonlyArray<ReadRecord<"bytes">>;
		try {
			({ records: stored } = await stream.read(
				{
					start: { from: { seqNum: firstSeqNum + i } },
					stop: { limits: { count: records.length - i }, waitSecs: 0 },
				},
				{ as: "bytes" },
			));
		} catch (err) {
			if (err instanceof ReadUnwrittenError) return false;
			throw err;
		}
		if (stored.length === 0) return false;
		for (const record of stored) {
			const sent = records[i];
			if (
				!sent ||
				record.seqNum !== firstSeqNum + i ||
				!isSameRecord(record, sent)
			) {
				return false;
			}
			i += 1;
		}
	}
	return true;
}

/**
 * Appends `records` at `matchSeqNum` under `fencingToken` and returns the next
 * sequence number. If a lost reply leaves the outcome unknown, it reads the
 * records back and succeeds only when they are exactly the ones sent.
 */
export async function appendExactly(
	stream: S2Stream,
	records: ReadonlyArray<AppendRecord>,
	options: { fencingToken: string; matchSeqNum: number },
): Promise<number> {
	const end = options.matchSeqNum + records.length;
	try {
		const ack = await stream.append(AppendInput.create([...records], options));
		return ack.end.seqNum;
	} catch (error) {
		const indefinite = indefiniteFinalError(error);
		// A conflict that matches what this append would have left can be its
		// own earlier attempt, re-sent by the SDK or below it: Bun's fetch
		// re-sends a POST whose keep-alive connection reset, and the SDK never
		// sees the first one. Reading back tells the two apart.
		const final = indefinite ?? error;
		let mayHaveLanded =
			(final instanceof SeqNumMismatchError && final.assignableSeqNum >= end) ||
			(final instanceof FencingTokenMismatchError &&
				records.some(
					(record) => fenceTokenOf(record) === final.currentFencingToken,
				));
		// Any other error that may have had side effects, such as a connection
		// lost after the SDK's last retry, leaves the outcome unknown: look.
		const unknown =
			indefinite !== undefined ||
			(error instanceof S2Error && !error.hasNoSideEffects());
		try {
			if (!mayHaveLanded && unknown) {
				const { tail } = await stream.checkTail();
				mayHaveLanded = tail.seqNum >= end;
			}
			if (
				mayHaveLanded &&
				(await storedRecordsMatch(stream, options.matchSeqNum, records))
			) {
				return end;
			}
		} catch {
			// S2 cannot be read either: the outcome stays unknown.
		}
		throw error;
	}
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

	const startSeqNum = matchSeqNumStart ?? 1;
	let ackedNextSeqNum = startSeqNum;
	let nextSeqNum = startSeqNum;
	const unacked: TrackedRecord[] = [];
	let producer: Producer | undefined;
	let finished = false;
	let backgroundRecoveryError: unknown | undefined;
	let opChain: Promise<void> = Promise.resolve();

	const serialized = <R>(fn: () => Promise<R>): Promise<R> => {
		const next = opChain.then(fn, fn);
		opChain = next.then(
			() => {},
			() => {},
		);
		return next;
	};

	const advanceAcked = (upToSeqNum: number, notify: boolean) => {
		if (upToSeqNum <= ackedNextSeqNum) return;
		ackedNextSeqNum = upToSeqNum;
		while (unacked.length > 0 && unacked[0]!.seqNum < ackedNextSeqNum) {
			const entry = unacked.shift()!;
			if (notify && entry.isSource && !entry.notified) {
				entry.notified = true;
				onAppended?.(entry.seqNum);
			}
		}
	};

	/**
	 * Where our records would end if an append that may have landed did, or
	 * undefined when the failure rules that out. Another writer can also move
	 * the stream, so recovery checks the stored records before trusting this.
	 */
	const landedUpTo = (error: unknown): number | undefined => {
		const final = appendConflict(error);
		if (final instanceof SeqNumMismatchError) {
			const assignable = final.assignableSeqNum;
			return assignable > ackedNextSeqNum && assignable <= nextSeqNum
				? assignable
				: undefined;
		}
		// A retry after our own fence landed fails on the token that fence set.
		if (final instanceof FencingTokenMismatchError) {
			const fence = unacked.find(
				(entry) => entry.fenceToken === final.currentFencingToken,
			);
			return fence ? fence.seqNum + 1 : undefined;
		}
		return undefined;
	};

	const openProducer = (matchSeqNum: number): Promise<Producer> =>
		handle.producer({
			lingerMillis: lingerDuration,
			maxBatchRecords: batchSize,
			fencingToken,
			matchSeqNum,
		});

	const closeProducer = async (): Promise<unknown> => {
		const current = producer;
		producer = undefined;
		if (!current) return undefined;
		try {
			await current.close();
			return undefined;
		} catch (err) {
			return err;
		}
	};

	// The producer whose failure is already being recovered.
	let recovering: Producer | undefined;

	const trackTicket = (
		ticket: RecordSubmitTicket,
		entry: TrackedRecord,
		owner: Producer,
	) => {
		ticket.ack().then(
			(ack) => {
				if (entry.isSource && !entry.notified) {
					entry.notified = true;
					onAppended?.(ack.seqNum);
				}
				advanceAcked(ack.seqNum + 1, false);
			},
			(err) => {
				// A replaced producer's records were already recovered or resent.
				if (owner !== producer || recovering === owner) return;
				if (landedUpTo(err) === undefined) {
					// A failed append must stop an idle source, not wait for its next chunk.
					abortSource?.();
					return;
				}
				// Recover once per producer, right away, so queued records flush
				// even while the source is idle.
				recovering = owner;
				void serialized(async () => {
					if (
						finished ||
						backgroundRecoveryError !== undefined ||
						producer !== owner
					) {
						return;
					}
					await recoverFromAmbiguousAppend(err);
				}).catch((recoveryErr) => {
					backgroundRecoveryError ??= recoveryErr;
					abortSource?.();
				});
			},
		);
	};

	/** Whether every record before `upTo` that S2 has not confirmed is ours. */
	const storedAsSent = async (upTo: number): Promise<boolean> => {
		const expected = unacked.filter((entry) => entry.seqNum < upTo);
		if (expected.length === 0) return true;
		return await storedRecordsMatch(
			handle,
			expected[0]!.seqNum,
			expected.map((entry) => entry.record),
		);
	};

	const recoverFromAmbiguousAppend = async (
		error: unknown,
	): Promise<boolean> => {
		let cause = error;
		let landed = landedUpTo(cause);
		if (landed === undefined) return false;

		await closeProducer();
		while (true) {
			if (!(await storedAsSent(landed))) {
				// Not an S2Error, so callers never mistake it for a takeover.
				throw new Error(
					"[resumable-stream] Another writer appended to the stream while an append's outcome was unknown.",
					{ cause },
				);
			}
			advanceAcked(landed, true);
			if (unacked.length === 0) return true;

			const nextProducer = await openProducer(ackedNextSeqNum);
			producer = nextProducer;
			let replayErr: unknown;
			for (const entry of [...unacked]) {
				if (entry.seqNum < ackedNextSeqNum) continue;
				try {
					trackTicket(
						await nextProducer.submit(entry.record),
						entry,
						nextProducer,
					);
				} catch (err) {
					replayErr = err;
					break;
				}
			}
			if (replayErr === undefined) return true;

			const replayCloseErr = await closeProducer();
			const nextLanded = landedUpTo(replayErr) ?? landedUpTo(replayCloseErr);
			cause = combineErrors([replayErr, replayCloseErr]);
			if (nextLanded === undefined) throw cause;
			landed = nextLanded;
		}
	};

	const submitRecord = (
		record: AppendRecord,
		isSource: boolean,
	): Promise<void> =>
		serialized(async () => {
			if (backgroundRecoveryError !== undefined) {
				throw backgroundRecoveryError;
			}
			while (true) {
				producer ??= await openProducer(ackedNextSeqNum);
				const current = producer;
				try {
					const ticket = await current.submit(record);
					const entry: TrackedRecord = {
						seqNum: nextSeqNum++,
						record,
						isSource,
						notified: false,
						fenceToken: fenceTokenOf(record),
					};
					unacked.push(entry);
					trackTicket(ticket, entry, current);
					return;
				} catch (err) {
					if (await recoverFromAmbiguousAppend(err)) continue;
					throw err;
				}
			}
		});

	try {
		try {
			producer = await openProducer(startSeqNum);
		} catch (err) {
			await appendFinalDirect(err);
			throw err;
		}

		let sourceError: unknown | undefined;
		try {
			for await (const value of source) {
				await submitRecord(toRecord(value), true);
			}
		} catch (err) {
			sourceError = err;
		}

		let finalizationError: unknown | undefined;
		try {
			for (const record of finalRecords(sourceError)) {
				await submitRecord(record, false);
			}
		} catch (err) {
			finalizationError = err;
		}

		let closeError: unknown | undefined;
		await serialized(async () => {
			if (backgroundRecoveryError !== undefined) {
				closeError = backgroundRecoveryError;
				await closeProducer();
				return;
			}
			while (producer) {
				const err = await closeProducer();
				if (err === undefined) break;
				try {
					if (await recoverFromAmbiguousAppend(err)) continue;
				} catch (recoveryErr) {
					closeError = recoveryErr;
					break;
				}
				closeError = err;
				break;
			}
		});

		const failure = combineErrors([sourceError, finalizationError, closeError]);
		if (failure !== undefined) {
			if (finalizationError !== undefined || closeError !== undefined) {
				await appendFinalDirect(failure);
			}
			throw failure;
		}
	} finally {
		finished = true;
		await opChain;
		await handle.close();
	}
}
