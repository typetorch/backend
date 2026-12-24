/**
 * notify.db (plans/29 "Backend"): the intents, the per-user state, the sends and the pushed config, next to the fleet
 * SQLite file (same wrapper, WAL), plus the durable layer's kv / zset tables in the same file (src/store/durable.ts).
 *
 *   notify_intents (user_id, kind, key) PK   at / until (unix ms), params JSON, data, template, rev, status
 *                                            pending | sent | dropped | expired | superseded, nid (the planned send)
 *   notify_users   user_id PK                online, presence_at, left_at, last_seen, hours JSON (last 20 session-start
 *                                            UTC hours), sent_at, unopened, backoff_at, mute_until, capped_until, optin,
 *                                            optin_at, next_check (the planner skips the user until then), busy (the
 *                                            outstanding send's nid)
 *   notify_sends   nid PK                    user_id, kind, key, rev, template, category, params, data, planned_at,
 *                                            sent_at, status planned | sending | sent | dry | failed | cancelled, http,
 *                                            code, roblox_id, try, opened_at, played_secs, test, error (Roblox's
 *                                            refusal text on a failed send, up to 1000 chars)
 *   notify_prefs   user_id PK                off JSON (the kinds the player switched off, sorted), rev, updated: the
 *                                            planner skips their intents (`pref_off`) but keeps them
 *   notify_config  id = 1                    the pushed `notifications` object, updated_at, by
 *   notify_releases (seq, kind) PK           a deploy / promote that fanned out a `release` kind's intents (key
 *                                            rel:<seq>): branch, artifact, intents, and the rollback's cancel counts
 *
 * Added 2026-12-24: notify_users.optin_via (check = Roblox's opt-in endpoint said so, inferred = a send's answer),
 * notify_sends.handoff (1 = handed to Roblox ahead with payload.scheduleTime = planned_at; status `scheduled` until
 * planned_at passes, then `sent`), status `scheduled`.
 *   notify_outbox  id                        backend rows (uid, t, name, props) written in the same transaction as the
 *                                            state change they describe, deleted once published to the events
 *
 * The UserId is player data: it never leaves this file except to Roblox's send API; rows in `events` carry the pid.
 */
import type { FleetDb, SyncTx } from "../fleet/db.ts";
import type { NotifyConfig } from "./config.ts";

export const NOTIFY_SCHEMA = `
CREATE TABLE IF NOT EXISTS notify_intents (user_id INTEGER NOT NULL, kind TEXT NOT NULL, key TEXT NOT NULL, at INTEGER NOT NULL, until INTEGER NOT NULL, params TEXT, data TEXT, template TEXT, rev INTEGER NOT NULL, status TEXT NOT NULL, updated INTEGER NOT NULL, nid TEXT, PRIMARY KEY (user_id, kind, key));
CREATE INDEX IF NOT EXISTS notify_intents_due ON notify_intents (status, at);
CREATE INDEX IF NOT EXISTS notify_intents_until ON notify_intents (status, until);
CREATE INDEX IF NOT EXISTS notify_intents_updated ON notify_intents (updated);
-- (user_id, status, at): the planner's candidates query checks "this user has a pending intent that is due" per user.
-- With only (user_id, status) SQLite picked notify_intents_due (status, at) for that EXISTS and scanned every due
-- pending intent for every user: 34 s per tick on 11k users / 23k pending (2026-11-20), the event loop blocked every
-- 30 s. This one answers it from the index alone (29 ms); it replaces the (user_id, status) index, its prefix.
DROP INDEX IF EXISTS notify_intents_user;
CREATE INDEX IF NOT EXISTS notify_intents_user_due ON notify_intents (user_id, status, at);
CREATE TABLE IF NOT EXISTS notify_users (user_id INTEGER PRIMARY KEY, online INTEGER NOT NULL DEFAULT 0, presence_at INTEGER NOT NULL DEFAULT 0, left_at INTEGER, last_seen INTEGER, hours TEXT NOT NULL DEFAULT '[]', sent_at INTEGER, unopened INTEGER NOT NULL DEFAULT 0, backoff_at INTEGER, mute_until INTEGER, capped_until INTEGER, optin TEXT, optin_at INTEGER, next_check INTEGER NOT NULL DEFAULT 0, busy TEXT, created INTEGER NOT NULL DEFAULT 0);
CREATE INDEX IF NOT EXISTS notify_users_check ON notify_users (next_check);
CREATE INDEX IF NOT EXISTS notify_users_seen ON notify_users (last_seen);
CREATE INDEX IF NOT EXISTS notify_users_optin ON notify_users (optin, optin_at);
CREATE INDEX IF NOT EXISTS notify_users_mute ON notify_users (mute_until);
CREATE TABLE IF NOT EXISTS notify_sends (nid TEXT PRIMARY KEY, user_id INTEGER NOT NULL, kind TEXT NOT NULL, key TEXT NOT NULL, rev INTEGER NOT NULL DEFAULT 0, template TEXT, category TEXT, params TEXT, data TEXT, planned_at INTEGER NOT NULL, sent_at INTEGER, status TEXT NOT NULL, http INTEGER, code TEXT, roblox_id TEXT, try INTEGER NOT NULL DEFAULT 0, opened_at INTEGER, played_secs INTEGER, test INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL, updated INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS notify_sends_user ON notify_sends (user_id, created);
CREATE INDEX IF NOT EXISTS notify_sends_status ON notify_sends (status, updated);
CREATE INDEX IF NOT EXISTS notify_sends_created ON notify_sends (created);
CREATE TABLE IF NOT EXISTS notify_outbox (id INTEGER PRIMARY KEY AUTOINCREMENT, uid INTEGER NOT NULL, t INTEGER NOT NULL, name TEXT NOT NULL, props TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS notify_outbox_uid ON notify_outbox (uid);
CREATE TABLE IF NOT EXISTS notify_prefs (user_id INTEGER PRIMARY KEY, off TEXT NOT NULL DEFAULT '[]', rev INTEGER NOT NULL, updated INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS notify_config (id INTEGER PRIMARY KEY CHECK (id = 1), config TEXT NOT NULL, updated_at INTEGER NOT NULL, by TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS notify_releases (seq INTEGER NOT NULL, kind TEXT NOT NULL, branch TEXT NOT NULL, artifact TEXT, deploy_kind TEXT NOT NULL, at INTEGER NOT NULL, intents INTEGER NOT NULL DEFAULT 0, cancelled_at INTEGER, cancel_why TEXT, cancelled_intents INTEGER NOT NULL DEFAULT 0, cancelled_sends INTEGER NOT NULL DEFAULT 0, cancel_queued INTEGER NOT NULL DEFAULT 0, cancel_failed INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (seq, kind));
CREATE INDEX IF NOT EXISTS notify_releases_branch ON notify_releases (branch, at);
`;

export const DUE_SET = "notify:due";
/** Scheduled sends (handed to Roblox) whose release was rolled back: the sender cancels them on Roblox (cloud.ts). */
export const CANCEL_SET = "notify:cancel";
/** Fewer presence hours than this: the analytics' session-start hours (when more) pick the usual hour instead. */
export const HOURS_FEW = 3;
/** Roblox keeps at most this many scheduled notifications pending per player per experience. */
export const SCHEDULED_MAX = 3;
/** Session-start hours kept per user (the preferred hour is their mode). */
export const HOURS_KEPT = 20;
/** Sends kept, finished intents kept (prune). */
export const SENDS_KEEP_MS = 120 * 86_400_000;
export const INTENTS_KEEP_MS = 30 * 86_400_000;
/** Pending intents the backend holds at most (a leaked game key can't fill the disk). */
export const PENDING_MAX = 2_000_000;
/** notify_users rows unseen this long, with nothing pending or outstanding, are pruned. */
export const USERS_KEEP_MS = 180 * 86_400_000;
/** Rows waiting in the outbox at most (the oldest go past it, counted). */
export const OUTBOX_MAX = 200_000;
/** Kinds a player can switch off at most (one `prefs` item). */
export const PREFS_OFF_MAX = 32;
/** Presence `at` under this is unix seconds (older senders); at or over it, unix ms. */
export const SECONDS_BELOW = 1e11;
/**
 * How far a `rev` may run ahead of the clock. The framework's rev is `os.time() * 1000 + seq` (unix ms, then +1 per
 * item past 1000 in a second), so it stays near now. A later one is refused at the door (bad_rev), and a stored one past
 * it (written before this check, or by a fast clock) counts as 0: it can't block a player's later items forever.
 */
export const REV_AHEAD_MS = 3_600_000;

/** A backend row waiting for the events table: the UserId stays in notify.db, the pid is looked up at publish. */
export interface OutRow {
	uid: number;
	name: string;
	props: Record<string, unknown>;
}

/** `failed`: Roblox refused it for good (a 400 other than not-opted-in, ...): never planned again. */
export type IntentStatus = "pending" | "sent" | "dropped" | "expired" | "superseded" | "failed";
/** `scheduled`: handed to Roblox with a scheduleTime (planned_at) still ahead; it becomes `sent` once that passes. */
export type SendStatus = "planned" | "sending" | "sent" | "dry" | "failed" | "cancelled" | "scheduled";

export interface IntentRow {
	user_id: number;
	kind: string;
	key: string;
	at: number;
	until: number;
	params: string | null;
	data: string | null;
	template: string | null;
	rev: number;
	status: IntentStatus;
	updated: number;
	nid: string | null;
}

export interface UserRow {
	user_id: number;
	online: number;
	presence_at: number;
	left_at: number | null;
	last_seen: number | null;
	hours: string;
	sent_at: number | null;
	unopened: number;
	backoff_at: number | null;
	mute_until: number | null;
	capped_until: number | null;
	optin: string | null;
	optin_at: number | null;
	/** How optin was learned: check (Roblox's opt-in endpoint) or inferred (a send's answer); null = never. */
	optin_via?: string | null;
	next_check: number;
	busy: string | null;
}

export interface SendRow {
	nid: string;
	user_id: number;
	kind: string;
	key: string;
	rev: number;
	template: string | null;
	category: string | null;
	params: string | null;
	data: string | null;
	planned_at: number;
	sent_at: number | null;
	status: SendStatus;
	http: number | null;
	code: string | null;
	roblox_id: string | null;
	try: number;
	opened_at: number | null;
	played_secs: number | null;
	test: number;
	error?: string | null;
	/** 1 = handed to Roblox ahead with payload.scheduleTime = planned_at. */
	handoff?: number;
	created: number;
	updated: number;
}

export interface ReleaseRow {
	seq: number;
	kind: string;
	branch: string;
	artifact: string | null;
	deploy_kind: string;
	at: number;
	intents: number;
	cancelled_at: number | null;
	cancel_why: string | null;
	cancelled_intents: number;
	cancelled_sends: number;
	cancel_queued: number;
	cancel_failed: number;
}

/** One intent item, checked (routes.ts). Times unix ms. */
export type IntentOp =
	| { op: "want"; u: number; k: string; key: string; at: number; until: number; params: Record<string, string> | null; data: string | null; template: string | null; rev: number }
	| { op: "drop"; u: number; k: string; key: string | null; why: string | null; rev: number }
	| { op: "presence"; u: number; online: boolean; at: number; staleMs: number }
	/** Replaces the user's switched-off kinds (sorted, unique). */
	| { op: "prefs"; u: number; off: string[]; rev: number };

export interface ApplyOptions {
	quietMs: number;
	/** A kind's priority number (lower wins), for cancelling a still-planned lower-priority send. */
	priority(kind: string): number | undefined;
}

export interface ApplyResult {
	accepted: number;
	stale: number;
	/** Planned sends cancelled by a drop or a newer want (their zset members are removed already). */
	cancelled: { nid: string; userId: number; kind: string; dropped: boolean }[];
}

/** The opt-in list's filters: the inferred answer (null = unknown), or muted (a refused send mutes for 7 days). */
export const OPTIN_STATES = ["subscribed", "not_subscribed", "unknown", "muted"] as const;
export type OptinState = (typeof OPTIN_STATES)[number];
export interface OptinCursor {
	/** optin_at or mute_until of the last row (0 for unknown). */
	at: number;
	uid: number;
}
export interface OptinCounts {
	subscribed: number;
	notSubscribed: number;
	unknown: number;
	muted: number;
	/** Subscribed (learned) in the last 7 days. */
	newThisWeek: number;
}

const num = (v: unknown): number => Number(v ?? 0);
/** A stored rev as the comparisons see it: one beyond now + REV_AHEAD_MS counts as 0 (see REV_AHEAD_MS). */
const liveRev = (v: unknown, now: number): number => {
	const rev = num(v);
	return rev > now + REV_AHEAD_MS ? 0 : rev;
};

export class NotifyStore {
	private configCache: { config: NotifyConfig; updatedAt: number; by: string } | null | undefined;
	private pendingCache: { at: number; n: number } | undefined;
	/** Rows dropped because the outbox was full (status shows it). */
	outboxDropped = 0;

	private constructor(
		readonly db: FleetDb,
		private readonly clock: () => number,
	) {}

	static async open(db: FleetDb, clock: () => number = Date.now): Promise<NotifyStore> {
		await db.exec(NOTIFY_SCHEMA);
		// Added 2026-11-08 (Roblox's refusal text on a failed send): older databases lack the column
		const cols = await db.all<{ name: string }>("PRAGMA table_info(notify_sends)", []);
		if (!cols.some((c) => c.name === "error")) await db.exec("ALTER TABLE notify_sends ADD COLUMN error TEXT");
		// Added 2026-12-24 (scheduled sends, the opt-in check)
		if (!cols.some((c) => c.name === "handoff")) await db.exec("ALTER TABLE notify_sends ADD COLUMN handoff INTEGER NOT NULL DEFAULT 0");
		await db.exec("CREATE INDEX IF NOT EXISTS notify_sends_kindkey ON notify_sends (kind, key, status)");
		await db.exec("CREATE INDEX IF NOT EXISTS notify_sends_planned ON notify_sends (status, planned_at)");
		const ucols = await db.all<{ name: string }>("PRAGMA table_info(notify_users)", []);
		if (!ucols.some((c) => c.name === "optin_via")) await db.exec("ALTER TABLE notify_users ADD COLUMN optin_via TEXT");
		return new NotifyStore(db, clock);
	}

	// Config ----------------------------------------------------------------------------------------------------------

	async config(): Promise<{ config: NotifyConfig; updatedAt: number; by: string } | null> {
		if (this.configCache !== undefined) return this.configCache;
		const row = await this.db.first<{ config: string; updated_at: number; by: string }>("SELECT config, updated_at, by FROM notify_config WHERE id = 1");
		this.configCache = row ? { config: JSON.parse(row.config) as NotifyConfig, updatedAt: num(row.updated_at), by: row.by } : null;
		return this.configCache;
	}

	async setConfig(config: NotifyConfig, by: string): Promise<void> {
		const at = this.clock();
		await this.db.run("INSERT INTO notify_config (id, config, updated_at, by) VALUES (1, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET config = excluded.config, updated_at = excluded.updated_at, by = excluded.by", [
			JSON.stringify(config),
			at,
			by,
		]);
		this.configCache = { config, updatedAt: at, by };
		// A new config can make kinds plannable again: everyone is looked at on the next tick.
		await this.db.run("UPDATE notify_users SET next_check = 0 WHERE next_check > ?", [at]);
	}

	// Intents ---------------------------------------------------------------------------------------------------------

	/** Pending intents (cached 10 s: the intents route checks it against PENDING_MAX). */
	async pendingCount(): Promise<number> {
		const now = this.clock();
		if (this.pendingCache && now - this.pendingCache.at < 10_000) return this.pendingCache.n;
		const n = num((await this.db.first<{ n: number }>("SELECT COUNT(*) AS n FROM notify_intents WHERE status = 'pending'"))?.n);
		this.pendingCache = { at: now, n };
		return n;
	}

	/** Applies checked items in one transaction (last write wins per (user, kind, key) by `rev`). */
	async apply(items: IntentOp[], o: ApplyOptions): Promise<ApplyResult> {
		const now = this.clock();
		const out: ApplyResult = { accepted: 0, stale: 0, cancelled: [] };
		await this.db.transaction((tx) => {
			for (const item of items) {
				ensureUser(tx, item.u, now);
				if (item.op === "presence") {
					presence(tx, item, now, o.quietMs);
					out.accepted++;
					continue;
				}
				if (item.op === "prefs") {
					if (prefs(tx, item, now, out)) out.accepted++;
					else out.stale++;
					continue;
				}
				if (item.op === "want") {
					const old = tx.first<{ rev: number; nid: string | null }>("SELECT rev, nid FROM notify_intents WHERE user_id = ? AND kind = ? AND key = ?", [item.u, item.k, item.key]);
					if (old && liveRev(old.rev, now) >= item.rev) {
						out.stale++;
						continue;
					}
					if (old?.nid) cancelPlanned(tx, old.nid, now, out, false);
					tx.run(
						"INSERT INTO notify_intents (user_id, kind, key, at, until, params, data, template, rev, status, updated, nid) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, NULL) " +
							"ON CONFLICT(user_id, kind, key) DO UPDATE SET at = excluded.at, until = excluded.until, params = excluded.params, data = excluded.data, template = excluded.template, rev = excluded.rev, status = 'pending', updated = excluded.updated, nid = NULL",
						[item.u, item.k, item.key, item.at, item.until, item.params ? JSON.stringify(item.params) : null, item.data, item.template, item.rev, now],
					);
					// Someone to look at again soon (a want may beat what held them back).
					tx.run("UPDATE notify_users SET next_check = MIN(next_check, ?) WHERE user_id = ?", [Math.max(now, item.at), item.u]);
					// Priority: a send still planned for later, of a kind this one outranks, is cancelled; the planner decides again.
					const mine = o.priority(item.k);
					const busy = tx.first<{ busy: string | null }>("SELECT busy FROM notify_users WHERE user_id = ?", [item.u])?.busy;
					if (busy && mine !== undefined) {
						const planned = tx.first<{ kind: string; planned_at: number; status: string }>("SELECT kind, planned_at, status FROM notify_sends WHERE nid = ?", [busy]);
						const theirs = planned ? o.priority(planned.kind) : undefined;
						if (planned && planned.status === "planned" && num(planned.planned_at) > now && planned.kind !== item.k && theirs !== undefined && mine < theirs) {
							if (cancelPlanned(tx, busy, now, out, false)) {
								tx.run("UPDATE notify_intents SET nid = NULL WHERE user_id = ? AND nid = ?", [item.u, busy]);
								tx.run("UPDATE notify_users SET next_check = 0 WHERE user_id = ?", [item.u]);
								outbox(tx, [{ uid: item.u, name: "skipped", props: { k: planned.kind, why: "outranked" } }], now);
							}
						}
					}
					out.accepted++;
					continue;
				}
				// drop: one key, or every key of the kind (only rows older than this rev). A missing key leaves a tombstone so
				// an older want arriving later is stale.
				const rows =
					item.key !== null
						? tx.all<{ key: string; rev: number; nid: string | null; status: string }>("SELECT key, rev, nid, status FROM notify_intents WHERE user_id = ? AND kind = ? AND key = ?", [item.u, item.k, item.key])
						: tx.all<{ key: string; rev: number; nid: string | null; status: string }>("SELECT key, rev, nid, status FROM notify_intents WHERE user_id = ? AND kind = ?", [item.u, item.k]);
				if (item.key !== null && !rows.length) {
					tx.run("INSERT INTO notify_intents (user_id, kind, key, at, until, params, data, template, rev, status, updated, nid) VALUES (?, ?, ?, ?, ?, NULL, NULL, NULL, ?, 'dropped', ?, NULL)", [item.u, item.k, item.key, now, now, item.rev, now]);
					out.accepted++;
					continue;
				}
				let any = false;
				for (const r of rows) {
					if (liveRev(r.rev, now) >= item.rev) continue;
					any = true;
					if (r.nid && cancelPlanned(tx, r.nid, now, out, true)) outbox(tx, [{ uid: item.u, name: "skipped", props: { k: item.k, why: "dropped" } }], now);
					tx.run("UPDATE notify_intents SET status = CASE WHEN status = 'pending' THEN 'dropped' ELSE status END, rev = ?, updated = ?, nid = NULL WHERE user_id = ? AND kind = ? AND key = ?", [item.rev, now, item.u, item.k, r.key]);
				}
				if (any || !rows.length) out.accepted++;
				else out.stale++;
			}
		});
		this.pendingCache = undefined;
		return out;
	}

	/** Pending intents whose `until` passed: marked expired (at most `limit` per call). */
	async expire(now: number, limit: number): Promise<{ userId: number; kind: string; nid: string | null }[]> {
		return this.db.transaction((tx) => {
			const rows = tx.all<{ user_id: number; kind: string; nid: string | null }>(
				"UPDATE notify_intents SET status = 'expired', updated = ? WHERE rowid IN (SELECT rowid FROM notify_intents WHERE status = 'pending' AND until <= ? LIMIT ?) RETURNING user_id, kind, nid",
				[now, now, limit],
			);
			outbox(tx, rows.map((r) => ({ uid: num(r.user_id), name: "skipped", props: { k: r.kind, why: "expired" } })), now);
			return rows.map((r) => ({ userId: num(r.user_id), kind: r.kind, nid: r.nid }));
		});
	}

	/** Users with a pending intent whose window opened, no outstanding send, and next_check passed. */
	async candidates(now: number, limit: number): Promise<number[]> {
		const rows = await this.db.all<{ user_id: number }>(
			"SELECT u.user_id AS user_id FROM notify_users u WHERE u.next_check <= ? AND u.busy IS NULL AND EXISTS (SELECT 1 FROM notify_intents i WHERE i.user_id = u.user_id AND i.status = 'pending' AND i.at <= ?) ORDER BY u.next_check, u.user_id LIMIT ?",
			[now, now, limit],
		);
		return rows.map((r) => num(r.user_id));
	}

	/** The kinds the user switched off (empty when none). */
	async prefsOff(userId: number): Promise<string[]> {
		return (await this.prefs(userId))?.off ?? [];
	}

	async prefs(userId: number): Promise<{ off: string[]; rev: number; updated: number } | undefined> {
		const row = await this.db.first<{ off: string; rev: number; updated: number }>("SELECT off, rev, updated FROM notify_prefs WHERE user_id = ?", [userId]);
		return row ? { off: parseOff(row.off), rev: num(row.rev), updated: num(row.updated) } : undefined;
	}

	async user(userId: number): Promise<UserRow | undefined> {
		return this.db.first<UserRow>("SELECT * FROM notify_users WHERE user_id = ?", [userId]);
	}

	async pendingIntents(userId: number): Promise<IntentRow[]> {
		return this.db.all<IntentRow>("SELECT * FROM notify_intents WHERE user_id = ? AND status = 'pending' ORDER BY kind, key LIMIT 500", [userId]);
	}

	async intent(userId: number, kind: string, key: string): Promise<IntentRow | undefined> {
		return this.db.first<IntentRow>("SELECT * FROM notify_intents WHERE user_id = ? AND kind = ? AND key = ?", [userId, kind, key]);
	}

	/** The user's sends since `since` that went out (sent, dry, or scheduled with Roblox at sent_at = its time; test sends too: Roblox counts them). */
	async recentSends(userId: number, since: number): Promise<{ kind: string; key: string; at: number; status: string }[]> {
		const rows = await this.db.all<{ kind: string; key: string; sent_at: number; status: string }>(
			"SELECT kind, key, sent_at, status FROM notify_sends WHERE user_id = ? AND status IN ('sent', 'dry', 'scheduled') AND sent_at >= ? ORDER BY sent_at LIMIT 1000",
			[userId, since],
		);
		return rows.map((r) => ({ kind: r.kind, key: r.key, at: num(r.sent_at), status: r.status }));
	}

	/** (kind, key) pairs ever really sent to the user (once_ever / per_key). */
	async sentKeys(userId: number, kinds: string[]): Promise<{ kind: string; key: string }[]> {
		if (!kinds.length) return [];
		return this.db.all<{ kind: string; key: string }>(`SELECT DISTINCT kind, key FROM notify_sends WHERE user_id = ? AND status IN ('sent', 'scheduled') AND test = 0 AND kind IN (${kinds.map(() => "?").join(", ")}) LIMIT 5000`, [
			userId,
			...kinds,
		]);
	}

	async setNextCheck(userId: number, at: number): Promise<void> {
		await this.db.run("UPDATE notify_users SET next_check = ? WHERE user_id = ?", [Math.round(at), userId]);
	}

	/** The planner's "not now": superseded intents, the next look and the skip rows, in one transaction. */
	async decided(userId: number, o: { nextCheck: number; superseded: { kind: string; key: string }[]; rows: OutRow[] }): Promise<void> {
		const now = this.clock();
		await this.db.transaction((tx) => {
			for (const i of o.superseded) tx.run("UPDATE notify_intents SET status = 'superseded', updated = ?, nid = NULL WHERE user_id = ? AND kind = ? AND key = ? AND status = 'pending'", [now, userId, i.kind, i.key]);
			tx.run("UPDATE notify_users SET next_check = ? WHERE user_id = ?", [Math.round(o.nextCheck), userId]);
			outbox(tx, o.rows, now);
		});
	}

	async markIntents(userId: number, items: { kind: string; key: string }[], status: IntentStatus): Promise<void> {
		const now = this.clock();
		await this.db.transaction((tx) => {
			for (const i of items) tx.run("UPDATE notify_intents SET status = ?, updated = ?, nid = NULL WHERE user_id = ? AND kind = ? AND key = ? AND status = 'pending'", [status, now, userId, i.kind, i.key]);
		});
	}

	/** Writes a planned send, links it to its intent (if any) and the user, in one transaction. */
	async plan(
		send: { nid: string; userId: number; kind: string; key: string; rev: number; template: string | null; category: string; params: string | null; data: string | null; plannedAt: number; test: boolean; handoffAt?: number },
		extra: { rows?: OutRow[]; superseded?: { kind: string; key: string }[] } = {},
	): Promise<void> {
		const now = this.clock();
		await this.db.transaction((tx) => {
			ensureUser(tx, send.userId, now);
			for (const i of extra.superseded ?? []) tx.run("UPDATE notify_intents SET status = 'superseded', updated = ?, nid = NULL WHERE user_id = ? AND kind = ? AND key = ? AND status = 'pending'", [now, send.userId, i.kind, i.key]);
			outbox(tx, extra.rows ?? [], now);
			tx.run(
				"INSERT INTO notify_sends (nid, user_id, kind, key, rev, template, category, params, data, planned_at, status, test, handoff, created, updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'planned', ?, ?, ?, ?)",
				[send.nid, send.userId, send.kind, send.key, send.rev, send.template, send.category, send.params, send.data, Math.round(send.plannedAt), send.test ? 1 : 0, send.handoffAt !== undefined ? 1 : 0, now, now],
			);
			if (!send.test) {
				tx.run("UPDATE notify_intents SET nid = ? WHERE user_id = ? AND kind = ? AND key = ?", [send.nid, send.userId, send.kind, send.key]);
				// Busy until the send is over; looked at again right after (the sender clears `busy`).
				tx.run("UPDATE notify_users SET busy = ?, next_check = 0 WHERE user_id = ?", [send.nid, send.userId]);
			}
			// A handoff goes to Roblox now (with scheduleTime = plannedAt); any other send waits for its time.
			tx.run("INSERT INTO zset (name, member, score, lease_until) VALUES (?, ?, ?, 0) ON CONFLICT(name, member) DO UPDATE SET score = excluded.score, lease_until = 0", [DUE_SET, send.nid, Math.round(send.handoffAt ?? send.plannedAt)]);
		});
	}

	async send(nid: string): Promise<SendRow | undefined> {
		return this.db.first<SendRow>("SELECT * FROM notify_sends WHERE nid = ?", [nid]);
	}

	/** Marks a send `sending` with its try number (before the POST). */
	async sending(nid: string, attempt: number): Promise<void> {
		await this.db.run("UPDATE notify_sends SET status = 'sending', try = ?, updated = ? WHERE nid = ?", [attempt, this.clock(), nid]);
	}

	/**
	 * A send's last word: its row, the intent, the user (busy cleared; `user` fields set), the zset member removed.
	 * `intent` = the intent's new status (sent), or undefined to leave it pending.
	 */
	async finish(
		nid: string,
		o: { status: SendStatus; http?: number | null; code?: string | null; error?: string | null; robloxId?: string | null; sentAt?: number; intent?: IntentStatus; user?: Partial<Pick<UserRow, "mute_until" | "optin" | "optin_at" | "optin_via" | "capped_until" | "next_check" | "sent_at">>; unopenedInc?: boolean; backoffAfter?: number; rows?: OutRow[] },
	): Promise<void> {
		const now = this.clock();
		await this.db.transaction((tx) => {
			outbox(tx, o.rows ?? [], now);
			const s = tx.first<{ user_id: number; kind: string; key: string; test: number }>("SELECT user_id, kind, key, test FROM notify_sends WHERE nid = ?", [nid]);
			tx.run("UPDATE notify_sends SET status = ?, http = COALESCE(?, http), code = COALESCE(?, code), roblox_id = COALESCE(?, roblox_id), sent_at = COALESCE(?, sent_at), error = COALESCE(?, error), updated = ? WHERE nid = ?", [
				o.status,
				o.http ?? null,
				o.code ?? null,
				o.robloxId ?? null,
				o.sentAt ?? null,
				o.error ?? null,
				now,
				nid,
			]);
			tx.run("DELETE FROM zset WHERE name = ? AND member = ?", [DUE_SET, nid]);
			if (!s) return;
			const uid = num(s.user_id);
			if (!s.test) {
				tx.run("UPDATE notify_intents SET status = COALESCE(?, status), nid = NULL, updated = ? WHERE user_id = ? AND kind = ? AND key = ? AND nid = ?", [o.intent ?? null, now, uid, s.kind, s.key, nid]);
			}
			tx.run("UPDATE notify_users SET busy = NULL WHERE user_id = ? AND busy = ?", [uid, nid]);
			const u = o.user ?? {};
			for (const [field, value] of Object.entries(u)) {
				if (!["mute_until", "optin", "optin_at", "optin_via", "capped_until", "next_check", "sent_at"].includes(field)) continue;
				tx.run(`UPDATE notify_users SET ${field} = ? WHERE user_id = ?`, [value as number | string | null, uid]);
			}
			if (o.unopenedInc) {
				tx.run("UPDATE notify_users SET unopened = unopened + 1 WHERE user_id = ?", [uid]);
				if (o.backoffAfter !== undefined) tx.run("UPDATE notify_users SET backoff_at = ? WHERE user_id = ? AND unopened >= ? AND backoff_at IS NULL", [now, uid, o.backoffAfter]);
			}
		});
	}

	/** Puts a send back in the queue at `at` (a retry), keeping it outstanding. */
	async retryAt(nid: string, at: number, rows: OutRow[] = []): Promise<void> {
		const now = this.clock();
		await this.db.transaction((tx) => {
			outbox(tx, rows, now);
			tx.run("UPDATE notify_sends SET status = 'planned', updated = ? WHERE nid = ?", [now, nid]);
			tx.run("INSERT INTO zset (name, member, score, lease_until) VALUES (?, ?, ?, 0) ON CONFLICT(name, member) DO UPDATE SET score = excluded.score, lease_until = 0", [DUE_SET, nid, Math.round(at)]);
		});
	}

	async userField(userId: number, fields: Partial<Pick<UserRow, "next_check" | "unopened" | "backoff_at">>): Promise<void> {
		for (const [field, value] of Object.entries(fields)) {
			if (!["next_check", "unopened", "backoff_at"].includes(field)) continue;
			await this.db.run(`UPDATE notify_users SET ${field} = ? WHERE user_id = ?`, [value as number | null, userId]);
		}
	}

	// Scheduled sends, the opt-in check, releases (2026-12-24) ----------------------------------------------------------

	/** The user's sends Roblox still holds for later (handed off, their time not yet come). */
	async scheduledPending(userId: number, now: number): Promise<number> {
		return num((await this.db.first<{ n: number }>("SELECT COUNT(*) AS n FROM notify_sends WHERE user_id = ? AND status = 'scheduled' AND planned_at > ?", [userId, now]))?.n);
	}

	/** Everyone's sends Roblox still holds (status page). */
	async scheduledCount(now: number): Promise<number> {
		return num((await this.db.first<{ n: number }>("SELECT COUNT(*) AS n FROM notify_sends WHERE status = 'scheduled' AND planned_at > ?", [now]))?.n);
	}

	async scheduledOf(userId: number, now: number): Promise<SendRow[]> {
		return this.db.all<SendRow>("SELECT * FROM notify_sends WHERE user_id = ? AND status = 'scheduled' AND planned_at > ? ORDER BY planned_at LIMIT 50", [userId, now]);
	}

	/** A handoff that can't go ahead (Roblox's 3-pending cap, scheduling off): it waits for its time and goes the old way. */
	async unschedule(nid: string, rows: OutRow[] = []): Promise<void> {
		const now = this.clock();
		await this.db.transaction((tx) => {
			outbox(tx, rows, now);
			const s = tx.first<{ planned_at: number }>("SELECT planned_at FROM notify_sends WHERE nid = ?", [nid]);
			if (!s) return;
			tx.run("UPDATE notify_sends SET status = 'planned', handoff = 0, updated = ? WHERE nid = ?", [now, nid]);
			tx.run("INSERT INTO zset (name, member, score, lease_until) VALUES (?, ?, ?, 0) ON CONFLICT(name, member) DO UPDATE SET score = excluded.score, lease_until = 0", [DUE_SET, nid, num(s.planned_at)]);
		});
	}

	/** Scheduled sends whose time passed: Roblox delivered them (or dropped them at delivery, which it doesn't tell): `sent`. */
	async reconcileScheduled(now: number): Promise<number> {
		return (await this.db.run("UPDATE notify_sends SET status = 'sent', updated = ? WHERE rowid IN (SELECT rowid FROM notify_sends WHERE status = 'scheduled' AND planned_at <= ? LIMIT 5000)", [now, now])).changes;
	}

	/** A scheduled send Roblox cancelled (or no longer had): `cancelled` with the code, plus the release's count. */
	async cancelledScheduled(nid: string, o: { code: string; error?: string | null; rows: OutRow[]; counted: boolean }): Promise<void> {
		const now = this.clock();
		await this.db.transaction((tx) => {
			outbox(tx, o.rows, now);
			const s = tx.first<{ kind: string; key: string }>("SELECT kind, key FROM notify_sends WHERE nid = ?", [nid]);
			tx.run("UPDATE notify_sends SET status = 'cancelled', code = ?, error = COALESCE(?, error), updated = ? WHERE nid = ? AND status = 'scheduled'", [o.code, o.error ?? null, now, nid]);
			if (s) tx.run(`UPDATE notify_releases SET cancelled_sends = cancelled_sends + ?, cancel_queued = MAX(cancel_queued - 1, 0) WHERE kind = ? AND 'rel:' || seq = ?`, [o.counted ? 1 : 0, s.kind, s.key]);
		});
	}

	/** A scheduled send Roblox would not cancel (after the retries): left `scheduled`, the code says why, counted. */
	async cancelFailed(nid: string, error: string): Promise<void> {
		const now = this.clock();
		await this.db.transaction((tx) => {
			const s = tx.first<{ kind: string; key: string }>("SELECT kind, key FROM notify_sends WHERE nid = ?", [nid]);
			tx.run("UPDATE notify_sends SET code = 'cancel_failed', error = ?, updated = ? WHERE nid = ?", [error.slice(0, 1000), now, nid]);
			if (s) tx.run(`UPDATE notify_releases SET cancel_failed = cancel_failed + 1, cancel_queued = MAX(cancel_queued - 1, 0) WHERE kind = ? AND 'rel:' || seq = ?`, [s.kind, s.key]);
		});
	}

	/**
	 * A queued cancel dropped without asking Roblox: `late` = its time passed (delivered: counted as not cancelled),
	 * else the send is no longer held (gone). Either way it no longer waits.
	 */
	async cancelSkipped(nid: string, late: boolean): Promise<void> {
		await this.db.transaction((tx) => {
			const s = tx.first<{ kind: string; key: string }>("SELECT kind, key FROM notify_sends WHERE nid = ?", [nid]);
			if (s) tx.run(`UPDATE notify_releases SET cancel_failed = cancel_failed + ?, cancel_queued = MAX(cancel_queued - 1, 0) WHERE kind = ? AND 'rel:' || seq = ?`, [late ? 1 : 0, s.kind, s.key]);
		});
	}

	/** A send that came back scheduled after its release was rolled back: queued for a cancel, counted as waiting. */
	async queueCancel(nid: string, kind: string, key: string): Promise<void> {
		const now = this.clock();
		await this.db.transaction((tx) => {
			const added = tx.run("INSERT INTO zset (name, member, score, lease_until) VALUES (?, ?, ?, 0) ON CONFLICT(name, member) DO NOTHING", [CANCEL_SET, nid, now]).changes;
			if (added) tx.run(`UPDATE notify_releases SET cancel_queued = cancel_queued + 1 WHERE kind = ? AND 'rel:' || seq = ?`, [kind, key]);
		});
	}

	/** Records Roblox's opt-in answer for a player (the opt-in check), with the rows. */
	async setOptin(userId: number, o: { state: "subscribed" | "not_subscribed"; at: number; muteUntil?: number; rows?: OutRow[] }): Promise<void> {
		await this.db.transaction((tx) => {
			ensureUser(tx, userId, o.at);
			outbox(tx, o.rows ?? [], o.at);
			tx.run("UPDATE notify_users SET optin = ?, optin_at = ?, optin_via = 'check' WHERE user_id = ?", [o.state, o.at, userId]);
			if (o.muteUntil !== undefined) tx.run("UPDATE notify_users SET mute_until = ?, next_check = MAX(next_check, ?) WHERE user_id = ?", [o.muteUntil, o.muteUntil, userId]);
			// Opted in again (the check said so): a mute from an old refusal no longer holds.
			else if (o.state === "subscribed") tx.run("UPDATE notify_users SET mute_until = NULL WHERE user_id = ? AND mute_until IS NOT NULL", [userId]);
		});
	}

	/**
	 * Players worth an opt-in check (filling the opt-in list): seen within `seenSince`, not checked since `staleBefore`,
	 * nothing outstanding. The most recently seen first.
	 */
	async optinCheckDue(o: { seenSince: number; staleBefore: number; limit: number }): Promise<number[]> {
		const rows = await this.db.all<{ user_id: number }>(
			"SELECT user_id FROM notify_users WHERE last_seen >= ? AND busy IS NULL AND (optin_via IS NULL OR optin_via <> 'check' OR optin_at IS NULL OR optin_at < ?) ORDER BY last_seen DESC LIMIT ?",
			[o.seenSince, o.staleBefore, o.limit],
		);
		return rows.map((r) => num(r.user_id));
	}

	/** Players seen since `seenSince` with fewer than HOURS_FEW session-start hours (the analytics fill them). */
	async withoutHours(limit: number, seenSince: number): Promise<number[]> {
		const rows = await this.db.all<{ user_id: number }>("SELECT user_id FROM notify_users WHERE json_array_length(hours) < ? AND last_seen >= ? ORDER BY last_seen DESC LIMIT ?", [HOURS_FEW, seenSince, limit]);
		return rows.map((r) => num(r.user_id));
	}

	/** Session-start hours from the analytics, for players with fewer than HOURS_FEW of their own (when it knows more). */
	async fillHours(hours: Map<number, number[]>): Promise<number> {
		let n = 0;
		await this.db.transaction((tx) => {
			for (const [uid, list] of hours) {
				const clean = list.filter((h) => Number.isInteger(h) && h >= 0 && h < 24).slice(-HOURS_KEPT);
				if (clean.length) n += tx.run("UPDATE notify_users SET hours = ? WHERE user_id = ? AND json_array_length(hours) < ? AND json_array_length(hours) < ?", [JSON.stringify(clean), uid, HOURS_FEW, clean.length]).changes;
			}
		});
		return n;
	}

	async release(seq: number, kind: string): Promise<ReleaseRow | undefined> {
		return this.db.first<ReleaseRow>("SELECT * FROM notify_releases WHERE seq = ? AND kind = ?", [seq, kind]);
	}

	async releases(limit: number): Promise<ReleaseRow[]> {
		return this.db.all<ReleaseRow>("SELECT * FROM notify_releases ORDER BY at DESC, seq DESC LIMIT ?", [limit]);
	}

	/**
	 * A release: one `want` intent of `kind` (key rel:<seq>) for every player seen since `seenSince` who isn't known to
	 * be opted out, at most `max`. Idempotent: a second call for the same (seq, kind) does nothing and returns null.
	 */
	async fanOut(r: { seq: number; kind: string; branch: string; artifact: string | null; deployKind: string; at: number; until: number; seenSince: number; max: number }): Promise<number | null> {
		const now = this.clock();
		const key = `rel:${r.seq}`;
		const n = await this.db.transaction((tx) => {
			if (tx.first("SELECT 1 AS x FROM notify_releases WHERE seq = ? AND kind = ?", [r.seq, r.kind])) return null;
			const added = tx.run(
				"INSERT INTO notify_intents (user_id, kind, key, at, until, params, data, template, rev, status, updated, nid) " +
					"SELECT user_id, ?, ?, ?, ?, NULL, NULL, NULL, ?, 'pending', ?, NULL FROM notify_users WHERE last_seen >= ? AND (optin IS NULL OR optin = 'subscribed') ORDER BY last_seen DESC LIMIT ? " +
					"ON CONFLICT(user_id, kind, key) DO NOTHING",
				[r.kind, key, r.at, r.until, now, now, r.seenSince, r.max],
			).changes;
			tx.run("UPDATE notify_users SET next_check = MIN(next_check, ?) WHERE user_id IN (SELECT user_id FROM notify_intents WHERE kind = ? AND key = ? AND status = 'pending')", [r.at, r.kind, key]);
			tx.run("INSERT INTO notify_releases (seq, kind, branch, artifact, deploy_kind, at, intents) VALUES (?, ?, ?, ?, ?, ?, ?)", [r.seq, r.kind, r.branch, r.artifact, r.deployKind, now, added]);
			return added;
		});
		this.pendingCache = undefined;
		return n;
	}

	/**
	 * A rollback away from `from` (the build rolled back from; null = anything but `to`) on `branch`: every release of it
	 * not yet cancelled has its pending intents dropped, its waiting sends cancelled, and its sends Roblox holds for
	 * later queued for a cancel on Roblox (CANCEL_SET). Returns the releases it touched.
	 */
	async rollback(o: { branch: string; from: string | null; to: string | null; why: string; since: number }): Promise<{ seq: number; kind: string; intents: number; sends: number; queued: number }[]> {
		const now = this.clock();
		const out: { seq: number; kind: string; intents: number; sends: number; queued: number }[] = [];
		await this.db.transaction((tx) => {
			const rels = tx.all<{ seq: number; kind: string; artifact: string | null }>("SELECT seq, kind, artifact FROM notify_releases WHERE branch = ? AND cancelled_at IS NULL AND at >= ? ORDER BY at", [o.branch, o.since]);
			for (const rel of rels) {
				if (o.from !== null ? rel.artifact !== o.from : rel.artifact === null || rel.artifact === o.to) continue;
				const key = `rel:${num(rel.seq)}`;
				const intents = tx.run("UPDATE notify_intents SET status = 'dropped', nid = NULL, updated = ? WHERE kind = ? AND key = ? AND status = 'pending'", [now, rel.kind, key]).changes;
				let sends = 0;
				const planned = tx.all<{ nid: string; user_id: number }>("SELECT nid, user_id FROM notify_sends WHERE kind = ? AND key = ? AND status = 'planned'", [rel.kind, key]);
				const sink: ApplyResult = { accepted: 0, stale: 0, cancelled: [] };
				for (const p of planned) {
					if (!cancelPlanned(tx, p.nid, now, sink, true)) continue;
					tx.run("UPDATE notify_sends SET code = 'rollback' WHERE nid = ?", [p.nid]);
					outbox(tx, [{ uid: num(p.user_id), name: "cancelled", props: { nid: p.nid, k: rel.kind, why: "rollback" } }], now);
					sends++;
				}
				const held = tx.all<{ nid: string }>("SELECT nid FROM notify_sends WHERE kind = ? AND key = ? AND status = 'scheduled' AND planned_at > ?", [rel.kind, key, now]);
				for (const h of held) tx.run("INSERT INTO zset (name, member, score, lease_until) VALUES (?, ?, ?, 0) ON CONFLICT(name, member) DO NOTHING", [CANCEL_SET, h.nid, now]);
				tx.run(
					"UPDATE notify_releases SET cancelled_at = ?, cancel_why = ?, cancelled_intents = ?, cancelled_sends = cancelled_sends + ?, cancel_queued = ? WHERE seq = ? AND kind = ?",
					[now, o.why, intents, sends, held.length, rel.seq, rel.kind],
				);
				out.push({ seq: num(rel.seq), kind: rel.kind, intents, sends, queued: held.length });
			}
		});
		this.pendingCache = undefined;
		return out;
	}

	/** Whether the release a send belongs to (kind, key rel:<seq>) was rolled back. */
	async releaseCancelled(kind: string, key: string): Promise<boolean> {
		if (!key.startsWith("rel:")) return false;
		return Boolean(await this.db.first("SELECT 1 AS x FROM notify_releases WHERE kind = ? AND 'rel:' || seq = ? AND cancelled_at IS NOT NULL", [kind, key]));
	}

	// Opens and plays -------------------------------------------------------------------------------------------------

	/** POST /v1/notify/opened: first | repeat | unknown (an unknown nid, or one for another user). */
	async opened(nid: string, userId: number): Promise<{ state: "first" | "repeat" | "unknown"; kind?: string }> {
		const now = this.clock();
		return this.db.transaction((tx) => {
			const s = tx.first<{ user_id: number; opened_at: number | null; kind: string }>("SELECT user_id, opened_at, kind FROM notify_sends WHERE nid = ?", [nid]);
			if (!s || num(s.user_id) !== userId) return { state: "unknown" as const };
			if (s.opened_at !== null) return { state: "repeat" as const, kind: s.kind };
			tx.run("UPDATE notify_sends SET opened_at = ?, updated = ? WHERE nid = ?", [now, now, nid]);
			tx.run("UPDATE notify_users SET unopened = 0, backoff_at = NULL WHERE user_id = ?", [userId]);
			return { state: "first" as const, kind: s.kind };
		});
	}

	async played(nid: string, userId: number, secs: number): Promise<boolean> {
		return (await this.db.run("UPDATE notify_sends SET played_secs = MAX(COALESCE(played_secs, 0), ?), updated = ? WHERE nid = ? AND user_id = ?", [secs, this.clock(), nid, userId])).changes > 0;
	}

	// Status, prune, erasure ------------------------------------------------------------------------------------------

	async pendingByKind(): Promise<Map<string, number>> {
		const rows = await this.db.all<{ kind: string; n: number }>("SELECT kind, COUNT(*) AS n FROM notify_intents WHERE status = 'pending' GROUP BY kind LIMIT 1000");
		return new Map(rows.map((r) => [r.kind, num(r.n)]));
	}

	async sendCounts(since: number): Promise<{ sent: number; failed: number; dry: number }> {
		const rows = await this.db.all<{ status: string; n: number }>("SELECT status, COUNT(*) AS n FROM notify_sends WHERE updated >= ? AND status IN ('sent', 'failed', 'dry', 'scheduled') GROUP BY status", [since]);
		const by = new Map(rows.map((r) => [r.status, num(r.n)]));
		return { sent: (by.get("sent") ?? 0) + (by.get("scheduled") ?? 0), failed: by.get("failed") ?? 0, dry: by.get("dry") ?? 0 };
	}

	async mutes(now: number): Promise<number> {
		return num((await this.db.first<{ n: number }>("SELECT COUNT(*) AS n FROM notify_users WHERE mute_until > ?", [now]))?.n);
	}

	async sendingCount(): Promise<number> {
		return num((await this.db.first<{ n: number }>("SELECT COUNT(*) AS n FROM notify_sends WHERE status = 'sending'"))?.n);
	}

	/** Old sends and finished intents (in chunks, so a big prune never holds the loop long). */
	async prune(now: number): Promise<{ sends: number; intents: number; users: number }> {
		let sends = 0;
		let intents = 0;
		let users = 0;
		for (let i = 0; i < 50; i++) {
			const a = (await this.db.run("DELETE FROM notify_sends WHERE rowid IN (SELECT rowid FROM notify_sends WHERE status IN ('sent', 'dry', 'failed', 'cancelled') AND updated < ? LIMIT 2000)", [now - SENDS_KEEP_MS])).changes;
			const b = (await this.db.run("DELETE FROM notify_intents WHERE rowid IN (SELECT rowid FROM notify_intents WHERE status <> 'pending' AND updated < ? LIMIT 2000)", [now - INTENTS_KEEP_MS])).changes;
			// Users unseen for 180 days with nothing pending or outstanding (their consent state goes with them).
			const c = (
				await this.db.run(
					"DELETE FROM notify_users WHERE rowid IN (SELECT u.rowid FROM notify_users u WHERE COALESCE(u.last_seen, u.created) < ? AND u.busy IS NULL AND (u.mute_until IS NULL OR u.mute_until < ?) " +
						"AND NOT EXISTS (SELECT 1 FROM notify_intents i WHERE i.user_id = u.user_id AND i.status = 'pending') LIMIT 2000)",
					[now - USERS_KEEP_MS, now],
				)
			).changes;
			// Prefs of users pruned above (their consent state went with them).
			await this.db.run("DELETE FROM notify_releases WHERE rowid IN (SELECT rowid FROM notify_releases WHERE at < ? LIMIT 2000)", [now - SENDS_KEEP_MS]);
			const p = (await this.db.run("DELETE FROM notify_prefs WHERE rowid IN (SELECT p.rowid FROM notify_prefs p WHERE NOT EXISTS (SELECT 1 FROM notify_users u WHERE u.user_id = p.user_id) LIMIT 2000)")).changes;
			// Revs beyond now + REV_AHEAD_MS (they already count as 0) are set to 0 for good.
			await this.db.run("UPDATE notify_intents SET rev = 0 WHERE rowid IN (SELECT rowid FROM notify_intents WHERE rev > ? LIMIT 2000)", [now + REV_AHEAD_MS]);
			await this.db.run("UPDATE notify_prefs SET rev = 0 WHERE rowid IN (SELECT rowid FROM notify_prefs WHERE rev > ? LIMIT 2000)", [now + REV_AHEAD_MS]);
			sends += a;
			intents += b;
			users += c;
			if (a < 2000 && b < 2000 && c < 2000 && p < 2000) break;
			await new Promise((done) => setTimeout(done, 0));
		}
		return { sends, intents, users };
	}

	// The outbox -----------------------------------------------------------------------------------------------------

	async outboxTake(limit: number): Promise<{ id: number; uid: number; t: number; name: string; props: string }[]> {
		return (await this.db.all<{ id: number; uid: number; t: number; name: string; props: string }>("SELECT id, uid, t, name, props FROM notify_outbox ORDER BY id LIMIT ?", [limit])).map((r) => ({
			...r,
			id: num(r.id),
			uid: num(r.uid),
			t: num(r.t),
		}));
	}

	async outboxDelete(maxId: number): Promise<void> {
		await this.db.run("DELETE FROM notify_outbox WHERE id <= ?", [maxId]);
	}

	async outboxCount(): Promise<number> {
		return num((await this.db.first<{ n: number }>("SELECT COUNT(*) AS n FROM notify_outbox"))?.n);
	}

	/** Keeps the outbox under OUTBOX_MAX (the oldest rows go; counted). */
	async outboxTrim(): Promise<number> {
		const n = await this.outboxCount();
		if (n <= OUTBOX_MAX) return 0;
		const gone = (await this.db.run("DELETE FROM notify_outbox WHERE id IN (SELECT id FROM notify_outbox ORDER BY id LIMIT ?)", [n - OUTBOX_MAX])).changes;
		this.outboxDropped += gone;
		return gone;
	}

	// The per-player view -------------------------------------------------------------------------------------------

	async userSends(userId: number, limit: number): Promise<SendRow[]> {
		return this.db.all<SendRow>("SELECT * FROM notify_sends WHERE user_id = ? ORDER BY created DESC LIMIT ?", [userId, limit]);
	}

	/** The newest sends of everyone (the Notifications page's live table), optionally one kind. */
	async latestSends(limit: number, kind?: string): Promise<SendRow[]> {
		if (kind) return this.db.all<SendRow>("SELECT * FROM notify_sends WHERE kind = ? ORDER BY created DESC LIMIT ?", [kind, limit]);
		return this.db.all<SendRow>("SELECT * FROM notify_sends ORDER BY created DESC LIMIT ?", [limit]);
	}

	async userIntents(userId: number, limit: number): Promise<IntentRow[]> {
		return this.db.all<IntentRow>("SELECT * FROM notify_intents WHERE user_id = ? ORDER BY CASE WHEN status = 'pending' THEN 0 ELSE 1 END, updated DESC LIMIT ?", [userId, limit]);
	}

	// The opt-in list (GET /v1/notify/users) ---------------------------------------------------------------------------

	/** How many players are in each opt-in state (index-only counts; the route caches them). */
	async optinCounts(now: number): Promise<OptinCounts> {
		const rows = await this.db.all<{ optin: string | null; n: number }>("SELECT optin, COUNT(*) AS n FROM notify_users GROUP BY optin", []);
		const by = new Map(rows.map((r) => [r.optin, num(r.n)]));
		const newThisWeek = num((await this.db.first<{ n: number }>("SELECT COUNT(*) AS n FROM notify_users WHERE optin = 'subscribed' AND optin_at >= ?", [now - 7 * 86_400_000]))?.n);
		const muted = num((await this.db.first<{ n: number }>("SELECT COUNT(*) AS n FROM notify_users WHERE mute_until > ?", [now]))?.n);
		return { subscribed: by.get("subscribed") ?? 0, notSubscribed: by.get("not_subscribed") ?? 0, unknown: by.get(null) ?? 0, muted, newThisWeek };
	}

	/**
	 * One page of players in an opt-in state, newest first, by keyset: subscribed / not_subscribed by (optin_at, user_id),
	 * unknown by user_id, muted by (mute_until, user_id). Each walks an index, so a page costs O(limit). `uids` narrows to
	 * those players (a search).
	 */
	async optinPage(state: OptinState, o: { now: number; limit: number; after?: OptinCursor; uids?: number[] }): Promise<UserRow[]> {
		const where: string[] = [];
		const args: (string | number)[] = [];
		let order: string;
		if (state === "muted") {
			where.push("mute_until > ?");
			args.push(o.now);
			if (o.after) {
				where.push("(mute_until < ? OR (mute_until = ? AND user_id < ?))");
				args.push(o.after.at, o.after.at, o.after.uid);
			}
			order = "mute_until DESC, user_id DESC";
		} else if (state === "unknown") {
			where.push("optin IS NULL AND optin_at IS NULL");
			if (o.after) {
				where.push("user_id < ?");
				args.push(o.after.uid);
			}
			order = "optin_at DESC, user_id DESC";
		} else {
			where.push("optin = ?");
			args.push(state);
			if (o.after) {
				where.push("(optin_at < ? OR (optin_at = ? AND user_id < ?))");
				args.push(o.after.at, o.after.at, o.after.uid);
			}
			order = "optin_at DESC, user_id DESC";
		}
		if (o.uids) {
			if (!o.uids.length) return [];
			where.push(`user_id IN (${o.uids.map(() => "?").join(", ")})`);
			args.push(...o.uids);
		}
		args.push(o.limit);
		return this.db.all<UserRow>(`SELECT * FROM notify_users WHERE ${where.join(" AND ")} ORDER BY ${order} LIMIT ?`, args);
	}

	/** Real sends (not tests) and opens per player, for a page of players (notify_sends keeps 120 days). */
	async sendTotals(uids: number[]): Promise<Map<number, { sends: number; opened: number }>> {
		const out = new Map<number, { sends: number; opened: number }>();
		for (let i = 0; i < uids.length; i += 500) {
			const chunk = uids.slice(i, i + 500);
			const rows = await this.db.all<{ user_id: number; sends: number; opened: number }>(
				`SELECT user_id, SUM(CASE WHEN status IN ('sent', 'scheduled') THEN 1 ELSE 0 END) AS sends, SUM(CASE WHEN opened_at IS NOT NULL THEN 1 ELSE 0 END) AS opened FROM notify_sends WHERE test = 0 AND user_id IN (${chunk.map(() => "?").join(", ")}) GROUP BY user_id`,
				chunk,
			);
			for (const r of rows) out.set(num(r.user_id), { sends: num(r.sends), opened: num(r.opened) });
		}
		return out;
	}

	/** The opt-in state of a few players (the recent table's Subscribers filter). */
	async optinOf(uids: number[]): Promise<Map<number, string | null>> {
		const out = new Map<number, string | null>();
		const unique = [...new Set(uids)];
		for (let i = 0; i < unique.length; i += 500) {
			const chunk = unique.slice(i, i + 500);
			const rows = await this.db.all<{ user_id: number; optin: string | null }>(`SELECT user_id, optin FROM notify_users WHERE user_id IN (${chunk.map(() => "?").join(", ")})`, chunk);
			for (const r of rows) out.set(num(r.user_id), r.optin);
		}
		return out;
	}

	/** Right to erasure: every row of the user in the three tables (and their queued sends). */
	/**
	 * Clears one player's revs (intents and prefs back to 0), so the next item from a game server wins whatever rev was
	 * stored (an owner's fix for a player whose notifications a forged rev held back). Returns the rows changed.
	 */
	async resetRevs(userId: number): Promise<{ intents: number; prefs: number }> {
		return this.db.transaction((tx) => ({
			intents: tx.run("UPDATE notify_intents SET rev = 0 WHERE user_id = ? AND rev <> 0", [userId]).changes,
			prefs: tx.run("UPDATE notify_prefs SET rev = 0 WHERE user_id = ? AND rev <> 0", [userId]).changes,
		}));
	}

	async eraseUser(userId: number): Promise<number> {
		this.pendingCache = undefined;
		return this.db.transaction((tx) => {
			const nids = tx.all<{ nid: string }>("SELECT nid FROM notify_sends WHERE user_id = ?", [userId]);
			for (const { nid } of nids) tx.run("DELETE FROM zset WHERE name IN (?, ?) AND member = ?", [DUE_SET, CANCEL_SET, nid]);
			let n = tx.run("DELETE FROM notify_sends WHERE user_id = ?", [userId]).changes;
			n += tx.run("DELETE FROM notify_intents WHERE user_id = ?", [userId]).changes;
			n += tx.run("DELETE FROM notify_users WHERE user_id = ?", [userId]).changes;
			n += tx.run("DELETE FROM notify_prefs WHERE user_id = ?", [userId]).changes;
			n += tx.run("DELETE FROM notify_outbox WHERE uid = ?", [userId]).changes;
			return n;
		});
	}
}

function ensureUser(tx: SyncTx, userId: number, now: number): void {
	tx.run("INSERT INTO notify_users (user_id, created) VALUES (?, ?) ON CONFLICT(user_id) DO NOTHING", [userId, now]);
}

/**
 * One presence item (`at` unix ms). Ordered per user by `at`; on a tie online wins (a server hop leaves and joins in the
 * same moment). An `online` older than the stale window counts as offline, so a refresh after it starts a new session.
 */
function presence(tx: SyncTx, item: { u: number; online: boolean; at: number; staleMs: number }, now: number, quietMs: number): void {
	const u = tx.first<{ presence_at: number; hours: string; online: number }>("SELECT presence_at, hours, online FROM notify_users WHERE user_id = ?", [item.u]);
	const last = u ? num(u.presence_at) : 0;
	if (u && (last > item.at || (last === item.at && !item.online && num(u.online)))) return;
	if (item.online) {
		let hours: number[] = [];
		try {
			hours = (JSON.parse(u?.hours ?? "[]") as unknown[]).filter((h): h is number => typeof h === "number");
		} catch {}
		// A session start (not a refresh while online).
		const wasOnline = Boolean(u && num(u.online) && item.at - last < item.staleMs);
		if (!wasOnline) hours = [...hours, new Date(item.at).getUTCHours()].slice(-HOURS_KEPT);
		tx.run("UPDATE notify_users SET online = 1, presence_at = ?, last_seen = ?, hours = ?, next_check = ? WHERE user_id = ?", [item.at, item.at, JSON.stringify(hours), Math.max(now, item.at + item.staleMs), item.u]);
	} else {
		tx.run("UPDATE notify_users SET online = 0, presence_at = ?, left_at = ?, last_seen = ?, next_check = ? WHERE user_id = ?", [item.at, item.at, item.at, item.at + quietMs, item.u]);
	}
}

/**
 * One prefs item: replaces the user's off set when `rev` is newer (false = stale). A send still planned for a kind now
 * off is cancelled (`skipped` pref_off; its intent stays pending); any change makes the planner look again at once, so
 * a kind switched back on resumes its intents.
 */
function prefs(tx: SyncTx, item: { u: number; off: string[]; rev: number }, now: number, out: ApplyResult): boolean {
	const old = tx.first<{ off: string; rev: number }>("SELECT off, rev FROM notify_prefs WHERE user_id = ?", [item.u]);
	if (old && liveRev(old.rev, now) >= item.rev) return false;
	const off = JSON.stringify(item.off);
	tx.run("INSERT INTO notify_prefs (user_id, off, rev, updated) VALUES (?, ?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET off = excluded.off, rev = excluded.rev, updated = excluded.updated", [item.u, off, item.rev, now]);
	if (old && old.off === off) return true;
	const busy = tx.first<{ busy: string | null }>("SELECT busy FROM notify_users WHERE user_id = ?", [item.u])?.busy;
	if (busy) {
		const planned = tx.first<{ kind: string; test: number }>("SELECT kind, test FROM notify_sends WHERE nid = ?", [busy]);
		if (planned && !num(planned.test) && item.off.includes(planned.kind) && cancelPlanned(tx, busy, now, out, false)) {
			tx.run("UPDATE notify_intents SET nid = NULL WHERE user_id = ? AND nid = ?", [item.u, busy]);
			outbox(tx, [{ uid: item.u, name: "skipped", props: { k: planned.kind, why: "pref_off" } }], now);
		}
	}
	tx.run("UPDATE notify_users SET next_check = 0 WHERE user_id = ?", [item.u]);
	return true;
}

/** A stored off set (a JSON list of kind names); anything else reads as none. */
export function parseOff(text: string | null | undefined): string[] {
	try {
		const v = JSON.parse(text ?? "[]") as unknown;
		return Array.isArray(v) ? v.filter((k): k is string => typeof k === "string") : [];
	} catch {
		return [];
	}
}

/** Cancels a send still waiting (not one being sent right now: it finishes, its holder sees the change). */
function cancelPlanned(tx: SyncTx, nid: string, now: number, out: ApplyResult, dropped: boolean): boolean {
	const s = tx.first<{ status: string; user_id: number; kind: string }>("SELECT status, user_id, kind FROM notify_sends WHERE nid = ?", [nid]);
	if (!s || s.status !== "planned") return false;
	const leased = tx.first<{ lease_until: number }>("SELECT lease_until FROM zset WHERE name = ? AND member = ?", [DUE_SET, nid]);
	if (leased && num(leased.lease_until) > now) return false;
	tx.run("UPDATE notify_sends SET status = 'cancelled', updated = ? WHERE nid = ?", [now, nid]);
	tx.run("DELETE FROM zset WHERE name = ? AND member = ?", [DUE_SET, nid]);
	tx.run("UPDATE notify_users SET busy = NULL WHERE user_id = ? AND busy = ?", [s.user_id, nid]);
	out.cancelled.push({ nid, userId: num(s.user_id), kind: s.kind, dropped });
	return true;
}

/** Backend rows into the outbox, inside the caller's transaction. */
export function outbox(tx: SyncTx, rows: OutRow[], now: number): void {
	for (const r of rows) tx.run("INSERT INTO notify_outbox (uid, t, name, props) VALUES (?, ?, ?, ?)", [r.uid, now, r.name, JSON.stringify(r.props)]);
}

/** Whether a user's last `online` presence still holds (not older than the stale window). */
export function isOnline(u: { online: number; presence_at: number } | undefined, now: number, staleMs: number): boolean {
	return Boolean(u && num(u.online) && now - num(u.presence_at) < staleMs);
}
