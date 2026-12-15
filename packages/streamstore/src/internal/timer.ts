// Node and browsers can fire delays above 2^31 - 1 ms immediately.
const MAX_DELAY = 0x7fffffff;

export function scheduleTimeout(
	callback: () => void,
	delay: number,
): () => void {
	let timer: ReturnType<typeof setTimeout>;
	function schedule() {
		if (delay > MAX_DELAY) {
			delay -= MAX_DELAY;
			timer = setTimeout(schedule, MAX_DELAY);
		} else {
			timer = setTimeout(callback, delay);
		}
	}
	schedule();
	return () => clearTimeout(timer);
}
