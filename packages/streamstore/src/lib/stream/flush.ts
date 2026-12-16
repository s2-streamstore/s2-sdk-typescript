import { abortedError, attachErrorContext, type OpScope } from "../../error.js";

/** Cancel only this caller's wait. The flush still runs to completion. */
export async function waitForFlush(
	work: Promise<unknown>,
	signal?: AbortSignal,
	op?: OpScope,
): Promise<void> {
	if (!signal) {
		await work;
		return;
	}

	let cancel!: (error: Error) => void;
	const canceled = new Promise<never>((_, reject) => {
		cancel = reject;
	});
	const onAbort = () =>
		cancel(
			attachErrorContext(abortedError("Flush canceled", signal.reason), op),
		);
	if (signal.aborted) onAbort();
	else signal.addEventListener("abort", onAbort, { once: true });
	try {
		await Promise.race([canceled, work]);
	} finally {
		signal.removeEventListener("abort", onAbort);
	}
}
