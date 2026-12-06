/**
 * Limits for CPU-heavy reads (replay frames, contact sheets, the UI lint): a token bucket per caller, and a global
 * number of jobs running at once with a short, bounded wait line. Callers that can't get in get a 429 with a
 * retry-after instead of piling work onto the one event loop.
 *
 *   take(who, cost)  charge `cost` tokens to the caller (`who`: a key id, a user, an address; never a secret)
 *   run(fn)          run `fn` in one of the slots, waiting in line (at most `queue` waiters, `waitMs` each)
 *
 * Take tokens once where a request enters; run() only around the leaf work (a render, one session's lint), never
 * around something that itself calls run(): the slots are few and nesting would wait on itself.
 */
import { RateLimiter } from "./http.ts";

export class WorkRefused extends Error {
	constructor(
		readonly status: 429 | 503,
		readonly retryAfter: number,
		message: string,
	) {
		super(message);
	}
}

export interface WorkGateOptions {
	/** Tokens per caller per minute (default 60). */
	perMinute?: number | (() => number);
	/** Jobs at once, server-wide (default 2). */
	concurrency?: number;
	/** Jobs waiting for a slot (default 8); past it run() refuses. */
	queue?: number;
	/** How long a job waits for a slot before it is refused (default 20 s). */
	waitMs?: number;
	clock?: () => number;
}

export class WorkGate {
	private readonly limiter: RateLimiter;
	private readonly concurrency: number;
	private readonly queueMax: number;
	private readonly waitMs: number;
	private running = 0;
	private readonly waiting: { start: () => void; timer: ReturnType<typeof setTimeout> }[] = [];

	constructor(o: WorkGateOptions = {}) {
		this.limiter = new RateLimiter(o.perMinute ?? 60, o.clock ?? Date.now);
		this.concurrency = Math.max(1, o.concurrency ?? 2);
		this.queueMax = Math.max(0, o.queue ?? 8);
		this.waitMs = Math.max(1, o.waitMs ?? 20_000);
	}

	/** Charges `cost` tokens to `who`; throws WorkRefused (429) when the caller is out of them. */
	take(who: string, cost = 1): void {
		if (cost <= 0) return;
		const max = this.limiter.perMinute;
		// a cost over the whole bucket could never pass: refuse it outright rather than wait forever
		if (cost > max || !this.limiter.take(who, cost)) throw new WorkRefused(429, cost > max ? 60 : this.limiter.retryAfter(who, cost), `rate limited: this costs ${cost} of ${max} per minute`);
	}

	/** Runs `fn` in a slot (FIFO); throws WorkRefused (429) when the line is full or the wait ran out. */
	async run<T>(fn: () => Promise<T> | T): Promise<T> {
		if (this.running >= this.concurrency) {
			if (this.waiting.length >= this.queueMax) throw new WorkRefused(429, 5, "busy: too many renders or lints running, try again shortly");
			await new Promise<void>((resolve, reject) => {
				const entry = {
					start: () => {
						clearTimeout(entry.timer);
						resolve();
					},
					timer: setTimeout(() => {
						const at = this.waiting.indexOf(entry);
						if (at >= 0) this.waiting.splice(at, 1);
						reject(new WorkRefused(429, 5, "busy: waited too long for a render or lint slot, try again shortly"));
					}, this.waitMs),
				};
				this.waiting.push(entry);
			});
		} else this.running++;
		try {
			return await fn();
		} finally {
			const next = this.waiting.shift();
			// the slot passes straight to the next in line (running stays the same), else it frees
			if (next) next.start();
			else this.running--;
		}
	}

	/** Jobs running and waiting now (for tests and /v1/health-style views). */
	get load(): { running: number; waiting: number } {
		return { running: this.running, waiting: this.waiting.length };
	}
}
