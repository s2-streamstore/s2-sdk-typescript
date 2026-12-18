import {
	type AppendAck,
	AppendInput,
	AppendRecord,
	FencingTokenMismatchError,
	IndefiniteAppendError,
	MAX_APPEND_RECORDS,
	type Producer,
	type ReadRecord,
	ReadUnwrittenError,
	type RecordSubmitTicket,
	randomToken,
	S2,
	S2Error,
	type S2Stream,
	SeqNumMismatchError,
	ServerError,
	SessionClosedError,
	utf8ByteLength,
} from "@s2-dev/streamstore";

const PART_HEADER = "part";
export const HEARTBEAT_HEADER = "s2-heartbeat";
export const CANCEL_HEADER = "s2-cancel";
const STOP_POLL_MAX_MS = 1_000;
const MAX_RECOVERY_ATTEMPTS = 32;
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
		AppendInput.create([AppendRecord.fence(newToken)], {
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
	/**
	 * Idle lease duration (ms). When set, an idle writer polls for remote stops
	 * or takeovers every `min(1000, leaseDurationMs / 3)` and appends an
	 * `s2-heartbeat` record once idle for `leaseDurationMs / 3`.
	 */
	leaseDurationMs?: number;
	/** Called when an append fails or a remote stop/takeover fences the writer. */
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

const TRIM_HEADER_VALUE = textEncoder.encode("trim");
const CANCEL_HEADER_NAME = textEncoder.encode(CANCEL_HEADER);

function bytesOf(value: string | Uint8Array): Uint8Array {
	return typeof value === "string" ? textEncoder.encode(value) : value;
}

function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
	return a.length === b.length && a.every((byte, i) => byte === b[i]);
}

function isForeignBytesRecord(record: ReadRecord<"bytes">): boolean {
	if (record.headers.length !== 1) return false;
	const [name, value] = record.headers[0]!;
	// Trim command: ["", "trim"].
	if (name.length === 0 && equalBytes(value, TRIM_HEADER_VALUE)) return true;
	// Empty-body cancel request: ["s2-cancel", ""].
	if (
		record.body.length === 0 &&
		value.length === 0 &&
		equalBytes(name, CANCEL_HEADER_NAME)
	) {
		return true;
	}
	return false;
}

/** A write failed because another writer fenced the stream: a stop or a takeover. */
export function isFencingTakeover(error: unknown): boolean {
	return (
		error instanceof S2Error &&
		error.rootCause() instanceof FencingTokenMismatchError
	);
}

/** A fencing takeover, alone or among the failures of a batch. */
export function isExpectedTakeover(error: unknown): boolean {
	return (
		isFencingTakeover(error) ||
		(error instanceof AggregateError && error.errors.some(isFencingTakeover))
	);
}

/** A conditional write lost a race: its fencing token or sequence number moved. */
export function isFencingOrSeqConflict(error: unknown): boolean {
	const root = error instanceof S2Error ? error.rootCause() : error;
	return (
		root instanceof FencingTokenMismatchError ||
		root instanceof SeqNumMismatchError
	);
}

export function isMissingStreamError(error: unknown): boolean {
	if (!(error instanceof ServerError)) return false;
	return (
		error.hasErrorCode("stream_not_found") ||
		error.hasErrorCode("stream_deletion_pending") ||
		(error.status === 404 && error.code === undefined)
	);
}

export function sleepAbortable(
	ms: number,
	signal?: AbortSignal,
): Promise<void> {
	if (ms <= 0 || signal?.aborted) return Promise.resolve();
	return new Promise<void>((resolve) => {
		const finish = () => {
			clearTimeout(timer);
			signal?.removeEventListener("abort", finish);
			resolve();
		};
		const timer = setTimeout(finish, ms);
		(timer as { unref?: () => void }).unref?.();
		signal?.addEventListener("abort", finish, { once: true });
	});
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

/** The final attempt's error, if a failed append may have landed earlier. */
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
	leaseDurationMs,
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
	let checkedSeqNum = startSeqNum;
	const unacked: TrackedRecord[] = [];
	let producer: Producer | undefined;
	let finished = false;
	let finishing = false;
	let backgroundRecoveryError: unknown | undefined;
	let opChain: Promise<void> = Promise.resolve();
	let lastWriteAt = Date.now();
	const watchAbort = new AbortController();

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
		checkedSeqNum = Math.max(checkedSeqNum, upToSeqNum);
		while (unacked.length > 0 && unacked[0]!.seqNum < ackedNextSeqNum) {
			const entry = unacked.shift()!;
			if (notify && entry.isSource && !entry.notified) {
				entry.notified = true;
				onAppended?.(entry.seqNum);
			}
		}
	};

	/**
	 * Target sequence number to reconcile up to when a conflict may reflect
	 * our own earlier append or interleaved foreign records (trims/cancels),
	 * or `undefined` when the failure rules recovery out.
	 */
	const landedUpTo = (error: unknown): number | undefined => {
		const final = appendConflict(error);
		if (final instanceof SeqNumMismatchError) {
			const assignable = final.assignableSeqNum;
			return assignable > ackedNextSeqNum &&
				assignable - ackedNextSeqNum <= unacked.length + MAX_APPEND_RECORDS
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
				lastWriteAt = Date.now();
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
					watchAbort.abort();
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
					watchAbort.abort();
					abortSource?.();
				});
			},
		);
	};

	/**
	 * Reads `[ackedNextSeqNum, targetSeqNum)` byte-for-byte, crediting any
	 * matching prefix of `unacked` and skipping interleaved foreign records
	 * (trims and empty-body cancel requests). Returns false on any gap or
	 * unexpected record from another writer.
	 */
	const reconcileStoredRecords = async (
		targetSeqNum: number,
	): Promise<boolean> => {
		const count = targetSeqNum - ackedNextSeqNum;
		if (count <= 0) return true;

		const stored: ReadRecord<"bytes">[] = [];
		let readFrom = ackedNextSeqNum;
		while (readFrom < targetSeqNum) {
			let batch: ReadonlyArray<ReadRecord<"bytes">>;
			try {
				({ records: batch } = await handle.read(
					{
						start: { from: { seqNum: readFrom } },
						stop: { limits: { count: targetSeqNum - readFrom }, waitSecs: 0 },
					},
					{ as: "bytes" },
				));
			} catch (err) {
				if (err instanceof ReadUnwrittenError) return false;
				throw err;
			}
			if (batch.length === 0) return false;
			for (const rec of batch) {
				if (rec.seqNum !== readFrom) return false;
				stored.push(rec);
				readFrom += 1;
				if (readFrom >= targetSeqNum) break;
			}
		}

		// Verify every stored record is either the next unacked record of ours or a foreign record.
		let matched = 0;
		const matchedSeqNums: number[] = [];
		for (const rec of stored) {
			const nextUnacked = unacked[matched];
			if (nextUnacked && isSameRecord(rec, nextUnacked.record)) {
				matchedSeqNums.push(rec.seqNum);
				matched += 1;
			} else if (isForeignBytesRecord(rec)) {
				continue;
			} else {
				return false;
			}
		}

		// Commit reconciliation state only after the entire range is verified.
		for (let i = 0; i < matched; i += 1) {
			const entry = unacked.shift()!;
			if (entry.isSource && !entry.notified) {
				entry.notified = true;
				onAppended?.(matchedSeqNums[i]!);
			}
		}
		ackedNextSeqNum = targetSeqNum;
		checkedSeqNum = Math.max(checkedSeqNum, targetSeqNum);
		for (let i = 0; i < unacked.length; i += 1) {
			unacked[i]!.seqNum = targetSeqNum + i;
		}
		nextSeqNum = targetSeqNum + unacked.length;
		lastWriteAt = Date.now();
		return true;
	};

	const recoverFromAmbiguousAppend = async (
		error: unknown,
	): Promise<boolean> => {
		let cause = error;
		let landed = landedUpTo(cause);
		if (landed === undefined) return false;

		await closeProducer();
		for (let attempt = 0; attempt < MAX_RECOVERY_ATTEMPTS; attempt += 1) {
			if (!(await reconcileStoredRecords(landed))) {
				// Not an S2Error, so callers never mistake it for a takeover.
				throw new Error(
					"[resumable-stream] Another writer appended to the stream while an append's outcome was unknown.",
					{ cause },
				);
			}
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
			if (nextLanded === undefined || nextLanded <= ackedNextSeqNum) {
				throw cause;
			}
			landed = nextLanded;
		}
		throw cause;
	};

	const submitRecord = (
		record: AppendRecord,
		isSource: boolean,
		guard?: () => boolean,
	): Promise<void> =>
		serialized(async () => {
			if (guard && !guard()) return;
			if (backgroundRecoveryError !== undefined) {
				throw backgroundRecoveryError;
			}
			while (true) {
				if (guard && !guard()) return;
				producer ??= await openProducer(ackedNextSeqNum);
				const current = producer;
				try {
					const ticket = await current.submit(record);
					lastWriteAt = Date.now();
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

	const runIdleWatcher = async (leaseMs: number): Promise<void> => {
		const heartbeatMs = leaseMs / 3;
		const pollMs = Math.min(STOP_POLL_MAX_MS, heartbeatMs);
		let lastPollAt = lastWriteAt;
		while (!finishing && !watchAbort.signal.aborted) {
			const now = Date.now();
			const nextPollAt = Math.max(lastWriteAt, lastPollAt) + pollMs;
			const nextHeartbeatAt = lastWriteAt + heartbeatMs;
			const waitMs = Math.max(1, Math.min(nextPollAt, nextHeartbeatAt) - now);
			await sleepAbortable(waitMs, watchAbort.signal);
			if (finishing || watchAbort.signal.aborted) return;

			const ts = Date.now();
			// Poll for remote stop/takeover fences while idle (SPEC 6.2, I12).
			if (ts - Math.max(lastWriteAt, lastPollAt) >= pollMs) {
				lastPollAt = ts;
				let shouldRead = true;
				if (typeof handle.checkTail === "function") {
					const tail = await handle
						.checkTail({ signal: watchAbort.signal })
						.catch((err: unknown) =>
							isMissingStreamError(err) ? ("missing" as const) : undefined,
						);
					if (finishing || watchAbort.signal.aborted) return;
					if (tail === "missing") {
						abortSource?.();
						return;
					}
					if (tail && tail.tail.seqNum <= checkedSeqNum) {
						shouldRead = false;
					}
				}
				if (shouldRead && typeof handle.read === "function") {
					const batch = await handle
						.read(
							{
								start: { from: { seqNum: checkedSeqNum } },
								stop: { waitSecs: 0 },
							},
							{ as: "string", signal: watchAbort.signal },
						)
						.catch((err: unknown) =>
							isMissingStreamError(err) ? ("missing" as const) : undefined,
						);
					if (finishing || watchAbort.signal.aborted) return;
					if (batch === "missing") {
						abortSource?.();
						return;
					}
					const records = batch?.records ?? [];
					if (records.length > 0) {
						checkedSeqNum = Math.max(checkedSeqNum, records.at(-1)!.seqNum + 1);
						if (records.some(isFenceRecord) && !finishing) {
							abortSource?.();
							return;
						}
					}
				}
			}

			// Append a heartbeat once idle for lease / 3 so the tail stays fresh (SPEC 6.2, 6.6, I8).
			if (
				!finishing &&
				!watchAbort.signal.aborted &&
				Date.now() - lastWriteAt >= heartbeatMs
			) {
				try {
					await submitRecord(
						AppendRecord.string({
							body: "",
							headers: [[HEARTBEAT_HEADER, ""]],
						}),
						false,
						() => !finishing && !watchAbort.signal.aborted,
					);
				} catch (err) {
					if (finishing || watchAbort.signal.aborted) return;
					if (isExpectedTakeover(err)) {
						abortSource?.();
						return;
					}
					backgroundRecoveryError ??= err;
					abortSource?.();
					return;
				}
			}
		}
	};

	let watchPromise: Promise<void> = Promise.resolve();
	try {
		try {
			producer = await openProducer(startSeqNum);
		} catch (err) {
			await appendFinalDirect(err);
			throw err;
		}

		if (leaseDurationMs !== undefined && leaseDurationMs > 0) {
			watchPromise = runIdleWatcher(leaseDurationMs);
		}

		let sourceError: unknown | undefined;
		try {
			for await (const value of source) {
				lastWriteAt = Date.now();
				await submitRecord(toRecord(value), true);
			}
		} catch (err) {
			sourceError = err;
		}

		finishing = true;
		watchAbort.abort();
		await watchPromise;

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
		finishing = true;
		finished = true;
		watchAbort.abort();
		await watchPromise;
		await opChain;
		await handle.close();
	}
}
