/**
 * The sender (plans/29 "Sender"): due sends are leased from the durable queue (`notify:due`), each goes to Roblox's
 * Open Cloud send API behind one token bucket, and its outcome lands in notify_sends, the user's state and the rows.
 *
 *   POST https://apis.roblox.com/cloud/v2/users/{userId}/notifications   x-api-key: OPENCLOUD_NOTIFY_KEY ?? OPENCLOUD_API_KEY
 *   { source: { universe: "universes/<id>" },
 *     payload: { message_id, type: "MOMENT", parameters, join_experience: { launch_data }, analytics_data: { category } } }  ->  { path, id }
 *
 * Dry run (`notify.dryRun`, on by default, and any kind without a template): everything but the POST. The send ends
 * with status `dry` and a `sent` row with `dry: true`; it counts toward the day / week caps like a real one (the dry run
 * is a rehearsal of the schedule), but not toward once_ever / per_key, so the real send still happens once it's off.
 *
 * Retries (network, 5xx, 429): 30 s, 2 min, 8 min, then failed. A 429 also halves the bucket's rate and honours
 * Retry-After; the rate climbs back 10 % a minute. Keys and tokens are never logged.
 */
import { signToken, type NotifyKeys } from "./token.ts";
import type { Durable } from "../store/durable.ts";
import { CANCEL_SET, DUE_SET, SCHEDULED_MAX, isOnline, type NotifyStore, type OutRow, type SendRow } from "./store.ts";
import type { NotifyCloud } from "./cloud.ts";
import { DAY_MS, type DayClock } from "./planner.ts";

export const SEND_URL = (userId: number) => `https://apis.roblox.com/cloud/v2/users/${userId}/notifications`;
/**
 * S2: Roblox allows 4000 requests per 1 s window per key and says so on every answer (x-ratelimit-limit / -remaining /
 * -reset); the bucket follows those headers. `notify.rate` (default 50 / s) is only our own lower ceiling.
 */
export const DEFAULT_RATE = 50;
export const RETRY_DELAYS_MS = [30_000, 120_000, 480_000] as const;
/** First try + the retries. */
export const MAX_TRIES = RETRY_DELAYS_MS.length + 1;
/** A leased send must finish (or be put back) within this; a crash returns it after it. */
export const LEASE_MS = 120_000;
export const WORKERS = 4;
export const SEND_TIMEOUT_MS = 30_000;
/** S1: a user who isn't opted in is left alone this long (when opt-in is only learned from a send's answer). */
export const MUTE_MS = 7 * DAY_MS;
/** With the opt-in check working, a player who isn't opted in is asked again after this (no 7-day guess). */
export const OPTIN_RECHECK_MS = DAY_MS;
/** A player's opt-in answer from the check is trusted this long before a send asks again. */
export const OPTIN_FRESH_MS = DAY_MS;
/** A handoff needs its time at least this far ahead (Roblox refuses a scheduleTime in the past). */
export const HANDOFF_MIN_LEAD_MS = 60_000;
/** Roblox said scheduling is off for the universe (or refused the pending cap): handoffs stop this long. */
export const SCHEDULE_OFF_MS = 6 * 3_600_000;
export const SCHEDULE_OFF_KEY = "notify:schedule_off";
/** A rollback's cancels on Roblox: per sender tick (Roblox allows 1000 a minute), and the tries before giving up. */
export const CANCELS_PER_TICK = 10;
export const CANCEL_TRIES = 5;
export const CANCEL_RETRY_MS = 30_000;
/** A scheduled send's refusal that is about scheduling itself (not enabled, too many pending, a bad time). */
export const SCHEDULE_REFUSED = /schedul|pending notifications?/i;
/** The per-player pending cap (3 per experience): only that send waits. */
export const SCHEDULE_CAP = /pending notifications?/i;
/** Failed for good (a fatal answer): the user is looked at again after this. */
export const FATAL_RECHECK_MS = 3_600_000;

/**
 * S3: Roblox's per-recipient limit answers at send time with 429 RESOURCE_EXHAUSTED and a per-recipient message
 * (`daily_limit`: no retry, no backoff, re-planned for the user's next day); any other 429 is `rate_limited`.
 * Our `dailyCap` (planner) stays the first guard.
 */
export type Outcome = "ok" | "not_subscribed" | "bad_template" | "daily_limit" | "rate_limited" | "retry" | "forbidden" | "fatal";

/**
 * 403s in a row (no answer in between that proves the key works: a 2xx, 400, 404 or 429) before every send stops.
 * One recipient's 403 (an account Roblox won't notify) is that send's alone (2026-11-12: one 403 halted everything
 * while the same key's next sends were answered 400 not-opted-in, which Roblox only checks after the key).
 */
export const AUTH_HALT_AFTER_403 = 3;

// TODO(S3): the exact per-recipient message is to be confirmed on a non-owner account (the owner skips the throttle).
export const DAILY_LIMIT_MESSAGE = /per recipient|recipient.*(limit|throttl)|notifications? per (user|day)/i;

/** Roblox's answer -> what to do. `http` 0 = no answer (network error, timeout). */
/** Roblox's refusal as the explorer shows it: its message, plus the details when there are any (up to 1000 chars). */
export function refusalText(body: unknown, raw?: string): string | null {
	const b = (typeof body === "object" && body !== null ? body : {}) as { message?: unknown; details?: unknown; errors?: unknown };
	// The legacy shape: { errors: [{ code, message }] }.
	const legacy = Array.isArray(b.errors) ? b.errors.map((e) => (typeof e?.message === "string" ? e.message : "")).filter(Boolean).join("; ") : "";
	const parts = [typeof b.message === "string" ? b.message : "", legacy, b.details !== undefined ? JSON.stringify(b.details) : ""].filter(Boolean);
	if (parts.length) return parts.join(" ").slice(0, 1000);
	// No message field (an empty or non-JSON body, a proxy's page): Roblox's reply as it came, cut short.
	const text = raw?.replace(/\s+/g, " ").trim();
	return text ? text.slice(0, 300) : null;
}

/** The request body a send posts (sendBody) without the signed launch data, which only the send itself makes. */
export function requestBody(send: Pick<SendRow, "template" | "params" | "category" | "kind">, universeId: string | number, launchData?: string, scheduleAt?: number) {
	const parameters: Record<string, { string_value: string }> = {};
	if (send.params) {
		try {
			for (const [k, v] of Object.entries(JSON.parse(send.params) as Record<string, unknown>)) if (typeof v === "string") parameters[k] = { string_value: v };
		} catch {}
	}
	return {
		source: { universe: `universes/${universeId}` },
		payload: {
			message_id: send.template,
			type: "MOMENT",
			...(Object.keys(parameters).length ? { parameters } : {}),
			...(launchData ? { join_experience: { launch_data: launchData } } : {}),
			analytics_data: { category: send.category ?? send.kind },
			// Roblox holds it and delivers at this time (RFC 3339; it must be in the future).
			...(scheduleAt !== undefined ? { scheduleTime: new Date(scheduleAt).toISOString() } : {}),
		},
	};
}

export function classify(http: number, body: unknown): Outcome {
	const b = (typeof body === "object" && body !== null ? body : {}) as { code?: unknown; message?: unknown };
	const code = typeof b.code === "string" ? b.code : "";
	const message = typeof b.message === "string" ? b.message : "";
	if (http >= 200 && http < 300) return "ok";
	if (http === 0 || http === 408 || http >= 500) return "retry";
	// S1: not opted in (checked by Roblox before the template).
	if (http === 400 && code === "FAILED_PRECONDITION" && /not opted in/i.test(message)) return "not_subscribed";
	// S1b: an opted-in user and a message id that doesn't exist: the kind's config is wrong.
	if (http === 404 && code === "NOT_FOUND" && /message id/i.test(message)) return "bad_template";
	if (http === 429) return code === "RESOURCE_EXHAUSTED" && DAILY_LIMIT_MESSAGE.test(message) ? "daily_limit" : "rate_limited";
	// One recipient refused (a restricted account), or the key lacks the scope: the sender tells them apart by a run of 403s.
	if (http === 403) return "forbidden";
	return "fatal";
}

/** Retry-After: seconds, or an HTTP date. Returns ms (0 when absent or odd), at most an hour. */
export function retryAfterMs(header: string | null, now: number): number {
	if (!header) return 0;
	const s = header.trim();
	if (/^\d{1,6}$/.test(s)) return Math.min(3_600_000, Number(s) * 1000);
	const t = Date.parse(s);
	return Number.isFinite(t) ? Math.min(3_600_000, Math.max(0, t - now)) : 0;
}

/** What Roblox's x-ratelimit-* headers say: requests per window, left in this window, seconds until it resets. */
export interface RateHeaders {
	limit?: number;
	windowMs?: number;
	remaining?: number;
	resetMs?: number;
}

/**
 * S2: `x-ratelimit-limit: 4000, 4000;w=1, 4000;w=1` (the first number, its window from the first `w=`, default 1 s),
 * `x-ratelimit-remaining: n`, `x-ratelimit-reset: seconds`. Missing or odd values are left out.
 */
export function parseRateHeaders(get: (name: string) => string | null): RateHeaders {
	const out: RateHeaders = {};
	const limit = get("x-ratelimit-limit");
	if (limit) {
		const first = /^\s*(\d{1,9})/.exec(limit);
		if (first) out.limit = Number(first[1]);
		const w = /;\s*w=(\d{1,6})/.exec(limit);
		out.windowMs = (w ? Math.max(1, Number(w[1])) : 1) * 1000;
	}
	const remaining = get("x-ratelimit-remaining");
	if (remaining && /^\s*\d{1,9}\s*$/.test(remaining)) out.remaining = Number(remaining);
	const reset = get("x-ratelimit-reset");
	if (reset && /^\s*\d{1,6}(\.\d+)?\s*$/.test(reset)) out.resetMs = Math.min(3_600_000, Math.round(Number(reset) * 1000));
	return out;
}

/**
 * The token bucket. Its rate is the lowest of: our ceiling (`notify.rate`), Roblox's (x-ratelimit-limit / its window,
 * once an answer said it), and the 429 fallback (halved on each 429, +10 % a minute back). Capacity: one second's worth.
 * On top, Roblox's window: never more requests in it than the last x-ratelimit-remaining said; at 0, wait for the reset.
 * A 429 blocks until its Retry-After.
 */
export class TokenBucket {
	rate: number;
	tokens: number;
	last429At: number | null = null;
	/** Roblox's own limit per second, from the headers (undefined until an answer carried them). */
	robloxRate: number | undefined;
	private blockedUntil = 0;
	private refilledAt: number;
	private recoveredAt: number;
	/** The 429 fallback's rate (Infinity = no 429 lately). */
	private backoffRate = Number.POSITIVE_INFINITY;
	private window: { remaining: number; endsAt: number } | undefined;

	constructor(
		private readonly target: () => number,
		private readonly clock: () => number,
	) {
		this.rate = Math.max(0.1, target());
		this.tokens = Math.max(1, this.rate);
		this.refilledAt = clock();
		this.recoveredAt = clock();
	}

	private ceiling(): number {
		return Math.max(0.1, Math.min(this.target(), this.robloxRate ?? Number.POSITIVE_INFINITY));
	}

	private refresh(now: number): void {
		const ceiling = this.ceiling();
		// +10 % per whole minute since the last 429 or step, until the fallback no longer limits.
		while (Number.isFinite(this.backoffRate) && now - this.recoveredAt >= 60_000) {
			this.recoveredAt += 60_000;
			this.backoffRate *= 1.1;
			if (this.backoffRate >= ceiling) this.backoffRate = Number.POSITIVE_INFINITY;
		}
		this.rate = Math.min(ceiling, this.backoffRate);
		const cap = Math.max(1, this.rate);
		this.tokens = Math.min(cap, this.tokens + ((now - this.refilledAt) / 1000) * this.rate);
		this.refilledAt = now;
		if (this.window && now >= this.window.endsAt) this.window = undefined;
	}

	/** Takes a token now (0), or says how long to wait (ms) before asking again. */
	take(): number {
		const now = this.clock();
		this.refresh(now);
		if (now < this.blockedUntil) return this.blockedUntil - now;
		if (this.window && this.window.remaining <= 0) return Math.max(1, this.window.endsAt - now);
		if (this.tokens >= 1) {
			this.tokens -= 1;
			if (this.window) this.window.remaining--;
			return 0;
		}
		return Math.max(1, Math.ceil(((1 - this.tokens) / this.rate) * 1000));
	}

	/** An answer's x-ratelimit-* headers. */
	onHeaders(h: RateHeaders): void {
		const now = this.clock();
		if (h.limit !== undefined && h.limit > 0) this.robloxRate = h.limit / ((h.windowMs ?? 1000) / 1000);
		if (h.remaining !== undefined) this.window = { remaining: h.remaining, endsAt: now + (h.resetMs ?? h.windowMs ?? 1000) };
		this.refresh(now);
	}

	on429(retryAfter: number): void {
		const now = this.clock();
		this.refresh(now);
		this.backoffRate = Math.max(0.1, this.rate / 2);
		this.rate = this.backoffRate;
		this.tokens = 0;
		this.last429At = now;
		this.recoveredAt = now;
		this.blockedUntil = Math.max(this.blockedUntil, now + retryAfter);
	}

	view(): { rate: number; tokens: number; last429At: number | null; blockedUntil: number | null; robloxRate: number | null; windowRemaining: number | null } {
		this.refresh(this.clock());
		return {
			rate: Math.round(this.rate * 100) / 100,
			tokens: Math.round(this.tokens * 100) / 100,
			last429At: this.last429At,
			blockedUntil: this.blockedUntil > this.clock() ? this.blockedUntil : null,
			robloxRate: this.robloxRate ?? null,
			windowRemaining: this.window?.remaining ?? null,
		};
	}

	/** The state worth keeping across a deploy (kv). */
	snapshot(): { backoffRate: number | null; last429At: number | null; blockedUntil: number; robloxRate: number | null } {
		return { backoffRate: Number.isFinite(this.backoffRate) ? this.backoffRate : null, last429At: this.last429At, blockedUntil: this.blockedUntil, robloxRate: this.robloxRate ?? null };
	}

	restore(s: { backoffRate?: unknown; last429At?: unknown; blockedUntil?: unknown; robloxRate?: unknown }): void {
		if (typeof s.backoffRate === "number" && s.backoffRate > 0) this.backoffRate = s.backoffRate;
		if (typeof s.robloxRate === "number" && s.robloxRate > 0) this.robloxRate = s.robloxRate;
		if (typeof s.last429At === "number") this.last429At = s.last429At;
		if (typeof s.blockedUntil === "number") this.blockedUntil = s.blockedUntil;
		this.recoveredAt = this.last429At ?? this.clock();
		this.refresh(this.clock());
	}
}

export interface SenderOptions {
	store: NotifyStore;
	durable: Durable;
	clock: () => number;
	fetch?: typeof fetch;
	sleep?: (ms: number) => Promise<void>;
	enabled(): boolean;
	dryRun(): boolean;
	rate(): number;
	dayClock(): DayClock;
	kindOn(kind: string): boolean;
	/** S1b: a kind's template doesn't exist on Roblox: stop the kind (app.ts sets the switch, audits, alerts). */
	halt(kind: string, why: "bad_template"): void;
	/** S1b for a game-supplied template (allowTemplate): only that template stops. */
	haltTemplate(template: string): void;
	/** 401, or AUTH_HALT_AFTER_403 403s in a row: the API key is wrong or lacks the scope: every send stops until an owner turns notifications back on. */
	haltAll(why: "auth"): void;
	/** Every send stopped (the auth halt). */
	allHalted(): boolean;
	/** `notify.presenceStaleHours` in ms. */
	presenceStaleMs(): number;
	keys(): NotifyKeys | undefined;
	apiKey(): string | undefined;
	universeId(): number | undefined;
	/** Roblox's opt-in / list / cancel endpoints (cloud.ts). */
	cloud?: NotifyCloud;
	/** Ask Roblox's opt-in endpoint before a real send (off in tests that don't mock it). */
	optinCheck?(): boolean;
	log?: (line: string) => void;
	workers?: number;
}

const BUCKET_KEY = "notify:bucket";

export class Sender {
	readonly bucket: TokenBucket;
	private running: Promise<number> | undefined;
	private readonly sleep: (ms: number) => Promise<void>;
	private readonly log: (line: string) => void;
	private restored = false;
	/** A send's POST in flight (the stop waits for them; their leases cover a kill). */
	private inflight = 0;
	/** 403s in a row with no answer in between that proves the key works (AUTH_HALT_AFTER_403). */
	private forbiddenRun = 0;

	constructor(private readonly o: SenderOptions) {
		this.bucket = new TokenBucket(() => o.rate(), o.clock);
		this.sleep = o.sleep ?? ((ms) => new Promise((done) => setTimeout(done, ms)));
		this.log = o.log ?? (() => {});
	}

	/** Real sends are possible: an API key and the universe. Without them only dry runs go. */
	configured(): { apiKey: boolean; universe: boolean } {
		return { apiKey: Boolean(this.o.apiKey()), universe: Boolean(this.o.universeId()) };
	}

	get busy(): number {
		return this.inflight;
	}

	/** One pass (never two at once): lease the due sends and work them off with N workers. Returns sends handled. */
	tick(): Promise<number> {
		this.running ??= this.pass().finally(() => (this.running = undefined));
		return this.running;
	}

	private async pass(): Promise<number> {
		if (!this.restored) {
			this.restored = true;
			const saved = await this.o.durable.getJson<Record<string, unknown>>(BUCKET_KEY);
			if (saved) this.bucket.restore(saved);
		}
		// A rollback's cancels go on while sending is paused or halted: a paused backend must still take back the invites.
		await this.cancels();
		if (!this.o.enabled() || this.o.allHalted()) return 0;
		const now = this.o.clock();
		// No more than about a minute's worth at the current rate, so leases never run out while waiting for tokens.
		const limit = Math.max(1, Math.min(500, Math.floor(this.bucket.rate * 60)));
		const leased = await this.o.durable.lease(DUE_SET, now, LEASE_MS, limit);
		if (!leased.length) return 0;
		let next = 0;
		const work = async () => {
			while (next < leased.length) {
				const item = leased[next++] as { member: string };
				try {
					await this.one(item.member);
				} catch (error) {
					this.log(`notify: send ${item.member} failed: ${((error as Error).message ?? String(error)).slice(0, 200)}`);
				}
			}
		};
		await Promise.all(Array.from({ length: Math.min(this.o.workers ?? WORKERS, leased.length) }, work));
		return leased.length;
	}

	/** Roblox said scheduling is off (or refused the cap) lately: handoffs wait (SCHEDULE_OFF_MS). */
	async scheduleOff(): Promise<{ why: string; at: number } | undefined> {
		const v = await this.o.durable.getJson<{ why?: unknown; at?: unknown }>(SCHEDULE_OFF_KEY);
		return v && typeof v.why === "string" ? { why: v.why, at: Number(v.at) || 0 } : undefined;
	}

	/** Cancel tries per send (in memory: a restart starts the count again). */
	private cancelTries = new Map<string, number>();

	/**
	 * A rollback's cancels: scheduled sends Roblox still holds, cancelled there (POST notifications/{id}:cancel), a few per
	 * tick. A send whose time passed is left as it is (too late); a refusal after CANCEL_TRIES is logged as an alert.
	 */
	async cancels(): Promise<number> {
		const cloud = this.o.cloud;
		if (!cloud) return 0;
		const now = this.o.clock();
		const leased = await this.o.durable.lease(CANCEL_SET, now, LEASE_MS, CANCELS_PER_TICK);
		for (const item of leased) {
			const nid = item.member;
			const send = await this.o.store.send(nid);
			if (!send || send.status !== "scheduled" || Number(send.planned_at) <= this.o.clock() || !send.roblox_id) {
				if (send) await this.o.store.cancelSkipped(nid, send.status === "scheduled" || send.status === "sent");
				await this.o.durable.zrem(CANCEL_SET, nid);
				this.cancelTries.delete(nid);
				continue;
			}
			const uid = Number(send.user_id);
			const answer = await cloud.cancel(send.roblox_id);
			if ("ok" in answer || "gone" in answer) {
				const gone = "gone" in answer;
				await this.o.store.cancelledScheduled(nid, {
					code: gone ? "cancel_gone" : "rollback",
					error: gone ? `HTTP ${answer.http}: ${answer.message}` : null,
					counted: !gone,
					rows: [{ uid, name: "cancelled", props: { nid, k: send.kind, why: "rollback", ...(gone ? { gone: true } : {}) } }],
				});
				await this.o.durable.zrem(CANCEL_SET, nid);
				this.cancelTries.delete(nid);
				continue;
			}
			const tries = (this.cancelTries.get(nid) ?? 0) + 1;
			if (tries >= CANCEL_TRIES) {
				await this.o.store.cancelFailed(nid, `HTTP ${answer.http}: ${answer.message}`);
				await this.o.durable.zrem(CANCEL_SET, nid);
				this.cancelTries.delete(nid);
				this.log(`alert: notify could not cancel a scheduled notification on Roblox after a rollback (HTTP ${answer.http}${answer.error === "scope" ? ": the key lacks user.user-notification:write" : ""}); it will still be delivered`);
				continue;
			}
			this.cancelTries.set(nid, tries);
			await this.o.durable.zadd(CANCEL_SET, nid, this.o.clock() + CANCEL_RETRY_MS * tries);
		}
		return leased.length;
	}

	/**
	 * The opt-in check before a real send: "go" (opted in, or the check can't answer: the send's own answer decides, the
	 * old way), or "no" (Roblox says not opted in: no POST).
	 */
	private async optinGate(send: SendRow, now: number): Promise<"go" | "no"> {
		const cloud = this.o.cloud;
		if (!cloud || !this.o.optinCheck?.() || cloud.optinSkipped()) return "go";
		const userId = Number(send.user_id);
		const user = await this.o.store.user(userId);
		if (user?.optin_via === "check" && user.optin === "subscribed" && Number(user.optin_at ?? 0) > now - OPTIN_FRESH_MS) return "go";
		const answer = await cloud.optin(userId);
		const at = this.o.clock();
		if ("error" in answer) return "go";
		const changed = user?.optin !== answer.state || user?.optin_via !== "check";
		const rows: OutRow[] = changed ? [{ uid: userId, name: "optin_checked", props: { state: answer.state } }] : [];
		if (answer.state === "subscribed") {
			await this.o.store.setOptin(userId, { state: "subscribed", at, rows });
			return "go";
		}
		await this.o.store.setOptin(userId, { state: "not_subscribed", at, muteUntil: at + OPTIN_RECHECK_MS, rows });
		// The intent stays pending: the player may opt in; they are asked again after OPTIN_RECHECK_MS.
		await this.o.store.finish(send.nid, { status: "cancelled", code: "not_opted_in", user: { next_check: at + OPTIN_RECHECK_MS }, rows: [{ uid: userId, name: "skipped", props: { k: send.kind, why: "not_opted_in" } }] });
		return "no";
	}

	private async cancel(send: SendRow, why: string | null, user: { next_check?: number } = {}): Promise<void> {
		const rows: OutRow[] = why ? [{ uid: Number(send.user_id), name: "skipped", props: { k: send.kind, why } }] : [];
		await this.o.store.finish(send.nid, { status: "cancelled", user, rows });
	}

	private async one(nid: string): Promise<void> {
		const { store } = this.o;
		const send = await store.send(nid);
		if (!send || (send.status !== "planned" && send.status !== "sending")) {
			await this.o.durable.zrem(DUE_SET, nid);
			return;
		}
		const now = this.o.clock();
		const userId = Number(send.user_id);
		const test = Boolean(Number(send.test));
		// Look again at send time: the reason may be gone, the player may be in game, the kind switched off.
		if (!test && send.kind !== "custom") {
			const intent = await store.intent(userId, send.kind, send.key);
			if (!intent || intent.status !== "pending" || intent.nid !== nid) return this.cancel(send, intent && intent.status === "dropped" ? "dropped" : null);
			if (Number(intent.until) <= now) return this.cancel(send, "expired");
			if (!this.o.kindOn(send.kind)) return this.cancel(send, null, { next_check: now + 600_000 });
			// The player switched the kind off since it was planned: the intent stays pending (back on = it resumes).
			if ((await store.prefsOff(userId)).includes(send.kind)) return this.cancel(send, "pref_off");
		}
		// A handoff: Roblox holds it until planned_at. Too close (or past) by now: it goes as a plain send.
		let scheduleAt = Number(send.handoff ?? 0) && !test && Number(send.planned_at) > now + HANDOFF_MIN_LEAD_MS ? Number(send.planned_at) : undefined;
		if (!test) {
			const user = await store.user(userId);
			// Online now says nothing about the time Roblox delivers a handoff.
			if (scheduleAt === undefined && user && isOnline(user, now, this.o.presenceStaleMs())) return this.cancel(send, "online", { next_check: Number(user.presence_at) + this.o.presenceStaleMs() });
			if (user?.mute_until && Number(user.mute_until) > now) return this.cancel(send, "muted", { next_check: Number(user.mute_until) });
		}
		const dry = this.o.dryRun() || !send.template;
		if (!dry && !(this.o.apiKey() && this.o.universeId())) {
			// Not set up for real sends: back in the queue in a minute (the status page says why).
			await store.retryAt(nid, now + 60_000);
			return;
		}
		if (scheduleAt !== undefined && !dry) {
			// Roblox keeps 3 pending per player per experience; scheduling refused lately: the send waits for its time instead.
			const off = await this.scheduleOff();
			if ((off && now - off.at < SCHEDULE_OFF_MS) || (await store.scheduledPending(userId, now)) >= SCHEDULED_MAX) return store.unschedule(nid);
		}
		if (Number(send.handoff ?? 0) && scheduleAt === undefined && Number(send.planned_at) > now) return store.unschedule(nid);
		const attempt = Number(send.try) + 1;
		const category = send.category ?? send.kind;
		const row = (name: string, props: Record<string, unknown>): OutRow => ({ uid: userId, name, props });
		if (dry && scheduleAt !== undefined) {
			// A rehearsal of a handoff: nothing goes to Roblox; it waits for its time and rehearses there.
			return store.unschedule(nid);
		}
		if (dry) {
			// A rehearsal: the intent stays pending (the real send goes out once dry run is off); the dry row counts for the caps.
			await store.finish(nid, { status: "dry", sentAt: now, rows: [row("sent", { nid, k: send.kind, try: attempt, category, dry: true, ...(test ? { test: true } : {}) })] });
			return;
		}
		// The token bucket (a wait ends early only when the stop runs out the lease, which returns the send).
		for (;;) {
			if (this.o.allHalted()) return store.retryAt(nid, this.o.clock() + 60_000);
			const wait = this.bucket.take();
			if (wait <= 0) break;
			await this.sleep(Math.min(wait, 5000));
		}
		if (!test && (await this.optinGate(send, now)) === "no") return;
		if (scheduleAt !== undefined && scheduleAt <= this.o.clock() + HANDOFF_MIN_LEAD_MS) scheduleAt = undefined;
		await store.sending(nid, attempt);
		const { http, body, retryAfter, raw } = await this.post(send, scheduleAt);
		const outcome = classify(http, body);
		if (scheduleAt !== undefined && (http === 400 || http === 429) && outcome !== "not_subscribed" && outcome !== "daily_limit" && SCHEDULE_REFUSED.test(refusalText(body, raw) ?? "")) {
			// Roblox refused the scheduling itself ("Notification scheduling is not enabled", the pending cap): handoffs stop
			// for SCHEDULE_OFF_MS; this one waits for its time and goes the old way.
			const why = (refusalText(body, raw) ?? `HTTP ${http}`).slice(0, 300);
			// One player's pending cap is that send's alone; anything else about scheduling turns handoffs off for everyone.
			if (!SCHEDULE_CAP.test(why)) {
				await this.o.durable.setJson(SCHEDULE_OFF_KEY, { why, at: this.o.clock() }, 7 * DAY_MS);
				this.log(`notify: Roblox refused a scheduled send (HTTP ${http}: ${why.slice(0, 120)}); sends wait for their time for ${SCHEDULE_OFF_MS / 3_600_000} h`);
			}
			await store.unschedule(nid, [row("failed", { nid, k: send.kind, http, code: "schedule_refused", final: false })]);
			return;
		}
		// Answers that prove the key and its scope work (Roblox checks auth before opt-in, the template or its limits).
		// Counted right after the answer (before any await), so parallel workers see the true run.
		if ((http >= 200 && http < 300) || http === 400 || http === 404 || http === 429) this.forbiddenRun = 0;
		const keyRefused = outcome === "forbidden" && ++this.forbiddenRun >= AUTH_HALT_AFTER_403;
		const at = this.o.clock();
		const user = await store.user(userId);
		const subscribed = user?.optin === "subscribed";
		const inferred = subscribed ? [] : [row("optin_inferred", { state: "subscribed" })];
		const code = typeof (body as { code?: unknown })?.code === "string" ? String((body as { code: string }).code).slice(0, 64) : http ? String(http) : "network";
		const failed = (c: string, final: boolean) => row("failed", { nid, k: send.kind, http, code: c, final });
		const error = refusalText(body, raw);
		switch (outcome) {
			case "ok": {
				// Roblox's id only: its `path` names the user (users/<UserId>/...), never stored or sent to the events.
				const id = (body as { id?: unknown }) ?? {};
				const robloxId = typeof id.id === "string" ? id.id.slice(0, 128) : "";
				const cfg = await store.config();
				// A handoff counts at its time (the caps, the user's last send); Roblox holds it until then.
				const when = scheduleAt ?? at;
				await store.finish(nid, {
					status: scheduleAt !== undefined ? "scheduled" : "sent",
					http,
					robloxId,
					sentAt: when,
					intent: test ? undefined : "sent",
					user: { sent_at: when, ...(subscribed ? {} : { optin: "subscribed", optin_at: at, optin_via: "inferred" }) },
					unopenedInc: true,
					...(cfg ? { backoffAfter: cfg.config.unopenedBackoff.after } : {}),
					rows: [...inferred, row("sent", { nid, k: send.kind, try: attempt, roblox_id: robloxId, category, ...(scheduleAt !== undefined ? { scheduled: Math.floor(scheduleAt / 1000) } : {}), ...(test ? { test: true } : {}) })],
				});
				// Rolled back while the POST was in flight: cancel it on Roblox too.
				if (scheduleAt !== undefined && (await store.releaseCancelled(send.kind, send.key))) await store.queueCancel(nid, send.kind, send.key);
				break;
			}
			case "not_subscribed": {
				// With the opt-in check working, the player is asked again in a day; without it, the old 7-day guess.
				const mute = this.o.optinCheck?.() && this.o.cloud?.scope === "ok" ? OPTIN_RECHECK_MS : MUTE_MS;
				await store.finish(nid, {
					status: "failed", error,
					http,
					code: "not_subscribed",
					user: { mute_until: at + mute, optin: "not_subscribed", optin_at: at, optin_via: "inferred", next_check: at + mute },
					rows: [row("optin_inferred", { state: "not_subscribed" }), failed("not_subscribed", true)],
				});
				break;
			}
			case "bad_template": {
				// The config is wrong, not the user: stop the kind (or only a game-supplied template), keep the intent pending.
				await store.finish(nid, { status: "failed", error, http, code: "bad_template", user: subscribed ? {} : { optin: "subscribed", optin_at: at, optin_via: "inferred" }, rows: [...inferred, failed("bad_template", true)] });
				const kind = (await store.config())?.config.kinds[send.kind];
				if (send.kind === "custom") this.log("notify: a one-off send's template (message id) does not exist on Roblox");
				else if (kind?.allowTemplate && send.template && send.template !== kind.template) this.o.haltTemplate(send.template);
				else this.o.halt(send.kind, "bad_template");
				break;
			}
			case "daily_limit": {
				// A retry after a send that may have left (a crash or a timeout mid-POST): Roblox refusing it means the first
				// one most likely went out. Counted as delivered (caps, repeat), code dup_refused.
				if (attempt > 1) {
					await store.finish(nid, { status: "sent", http, code: "dup_refused", sentAt: at, intent: test ? undefined : "sent", user: { sent_at: at }, rows: [failed("dup_refused", true)] });
					break;
				}
				// Roblox's per-recipient limit: the intent stays pending for the user's next day (the clock's), no backoff.
				const free = this.o.dayClock() === "utc_day" ? Math.floor(at / DAY_MS) * DAY_MS + DAY_MS : at + DAY_MS;
				await store.finish(nid, { status: "failed", error, http, code: "daily_limit", user: { capped_until: free, next_check: free }, rows: [failed("daily_limit", true)] });
				break;
			}
			case "rate_limited":
			case "retry": {
				if (outcome === "rate_limited") {
					this.bucket.on429(retryAfter);
					await this.o.durable.setJson(BUCKET_KEY, this.bucket.snapshot(), 7 * DAY_MS);
				}
				const final = attempt >= MAX_TRIES;
				if (final) await store.finish(nid, { status: "failed", error, http, code, user: { next_check: at + FATAL_RECHECK_MS }, rows: [failed(code, true)] });
				else await store.retryAt(nid, at + Math.max(RETRY_DELAYS_MS[attempt - 1] as number, retryAfter), [failed(code, false)]);
				break;
			}
			case "forbidden": {
				if (!keyRefused) {
					// This recipient, not the key: the intent fails for good and the user is muted (no retry every plan).
					await store.finish(nid, {
						status: "failed", error, http,
						code: "forbidden",
						intent: test ? undefined : "failed",
						user: { mute_until: at + MUTE_MS, next_check: at + MUTE_MS },
						rows: [failed("forbidden", true)],
					});
					this.log(`notify: Roblox refused one recipient (HTTP 403${error ? `: ${error.slice(0, 120)}` : ""})`);
					break;
				}
				// A run of 403s with nothing in between: the key's scope is gone. Same as a 401.
				await store.finish(nid, { status: "cancelled", http, code, error, rows: [failed(code, false)] });
				this.o.haltAll("auth");
				break;
			}
			case "fatal":
				if (http === 401) {
					// The key, not the user: put the send back untouched and stop every send until an owner turns them back on.
					await store.finish(nid, { status: "cancelled", http, code, error, rows: [failed(code, false)] });
					this.o.haltAll("auth");
					break;
				}
				// Anything else Roblox refuses for good (a 400 INVALID_ARGUMENT, ...): this intent is done, never planned again.
				await store.finish(nid, { status: "failed", error, http, code, intent: test ? undefined : "failed", rows: [failed(code, true)] });
				this.log(`notify: Roblox refused a send for good (HTTP ${http}, ${code})`);
				break;
		}
	}

	private async post(send: SendRow, scheduleAt?: number): Promise<{ http: number; body: unknown; retryAfter: number; raw: string }> {
		const userId = Number(send.user_id);
		const keys = this.o.keys();
		let launchData: string | undefined;
		if (keys) {
			try {
				launchData = signToken(keys.current, { nid: send.nid, kind: send.kind, userId, t: Math.floor(this.o.clock() / 1000), data: send.data ?? "" });
			} catch {
				launchData = undefined;
			}
		}
		// joinExperience / analyticsData live INSIDE payload (the API reference, UserNotification_Payload). The Open Cloud guide's curl
		// example puts them at the top level, where Roblox accepts the request (200) and silently drops both: no launch data on Join,
		// no category in the dashboard (found 2026-11-07).
		const body = requestBody(send, this.o.universeId() as number, launchData, scheduleAt);
		this.inflight++;
		try {
			const res = await (this.o.fetch ?? fetch)(SEND_URL(userId), {
				method: "POST",
				headers: { "content-type": "application/json", "x-api-key": this.o.apiKey() as string },
				body: JSON.stringify(body),
				signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
			});
			const text = (await res.text()).slice(0, 4096);
			let parsed: unknown = {};
			try {
				parsed = JSON.parse(text);
			} catch {}
			this.bucket.onHeaders(parseRateHeaders((name) => res.headers.get(name)));
			return { http: res.status, body: parsed, retryAfter: retryAfterMs(res.headers.get("retry-after"), this.o.clock()), raw: res.ok ? "" : text };
		} catch {
			return { http: 0, body: {}, retryAfter: 0, raw: "" };
		} finally {
			this.inflight--;
		}
	}

	/** Waits (up to `ms`) for the POSTs in flight; the rest keep their lease and come back to the next server. */
	async idle(ms: number): Promise<void> {
		const until = Date.now() + ms;
		while (this.inflight > 0 && Date.now() < until) await new Promise((done) => setTimeout(done, 20));
	}
}
