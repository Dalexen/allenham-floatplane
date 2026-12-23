/** Allows `count` starts in any `windowMs`; the rest wait their turn. */
export class Limiter {
	private readonly starts: number[] = [];
	private queue: Promise<void> = Promise.resolve();

	constructor(
		private readonly count: number,
		private readonly windowMs: number,
	) {}

	public next(signal: AbortSignal): Promise<void> {
		const turn = this.queue.then(async () => {
			while (!signal.aborted) {
				const now = Date.now();
				while (this.starts.length > 0 && now - this.starts[0] >= this.windowMs) this.starts.shift();
				if (this.starts.length < this.count) {
					this.starts.push(now);
					return;
				}
				await new Promise((resolve) => setTimeout(resolve, Math.min(1000, this.windowMs - (now - this.starts[0]))));
			}
		});
		this.queue = turn;
		return turn.then(() => signal.throwIfAborted());
	}
}
