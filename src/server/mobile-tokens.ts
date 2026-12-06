/**
 * Mobile app tokens: long-lived Bearer tokens for the TypeTorch app (README "Mobile app"). The app signs in once in the
 * phone's browser (GET /auth/mobile/start, the backend's own Roblox or typetorch.dev login, a consent page, a one-time
 * code with PKCE) or by pasting an API key once, and keeps a token in the phone's secure store.
 *
 * Format `ttm_<id>_<secret>` (plans/31's key format with its own prefix): `id` 10 chars [0-9a-z], `secret` base64url of
 * 32 random bytes. Only SHA-256 of the whole token is kept (SQLite `mobile_tokens` in the backend's file), compared in
 * constant time. A token carries the role its sign-in gave (admin or web) and its user; a Roblox user's token is
 * re-checked on every request (Auth.principal) and revoked when the user no longer holds anything; a token made by
 * pasting an API key (`user_kind` key, `key_id`) has that key's roles and dies when the key is revoked. Tokens made with
 * the admin token before API keys (`user_kind` token) become tokens of the key saved from that token, once, at start
 * (`adoptAdminTokenRows`); the old columns stay for a rollback. Lifetime TYPETORCH_MOBILE_TOKEN_DAYS (30 to 90, default
 * 60); `last_used_at` is written at most once a minute. Refreshing (POST /v1/auth/mobile/refresh) claims the token before
 * anything else runs (a parallel refresh gets 409), keeps the sign-in's time and its family (every token one sign-in led
 * to), and stops TYPETORCH_MOBILE_TOKEN_MAX_DAYS (default 180) after the sign-in: no token of a family outlives that. A
 * refreshed token presented again later than REUSE_GRACE_MS after its refresh revokes its family (reuse detection: one of
 * the two holders is not the app). Bounded: MOBILE_TOKENS_PER_USER active tokens per user (the one
 * used longest ago is revoked past it), MOBILE_TOKENS_MAX active in all (a new one is refused past it); revoked and
 * expired rows are deleted MOBILE_TOKENS_KEEP_DAYS after.
 *
 * The active tokens live in memory as well (Auth.principal is synchronous); the table is the source at start.
 */
import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import type { FleetDb } from "../fleet/db.ts";
import type { AccessRole, SessionUser } from "./auth.ts";

export const MOBILE_TOKEN_PREFIX = "ttm_";
export const MOBILE_TOKEN_PATTERN = /^ttm_([0-9a-z]{10})_([A-Za-z0-9_-]{43})$/;
export const MOBILE_ID_PATTERN = /^[0-9a-z]{10}$/;
export const MOBILE_TOKENS_PER_USER = 20;
export const MOBILE_TOKENS_MAX = 2000;
export const MOBILE_TOKENS_KEEP_DAYS = 30;
export const MOBILE_DEVICE_MAX = 64;
const DAY = 86_400_000;
const TOUCH_MS = 60_000;
const DEAD_MAX = 5000;
/** A refreshed token presented this soon after its refresh is a request that was already on its way, not a reuse. */
export const REUSE_GRACE_MS = 10_000;
export const MOBILE_REFRESHED = "refreshed";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS mobile_tokens (
	id TEXT PRIMARY KEY, hash TEXT NOT NULL, user_kind TEXT NOT NULL, user_id INTEGER, user_name TEXT, login TEXT, role TEXT NOT NULL,
	device_name TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, last_used_at INTEGER, revoked_at INTEGER,
	revoke_reason TEXT, admin_token_hash TEXT, blessed_device TEXT, signed_in_at INTEGER, family TEXT, key_id TEXT);
CREATE INDEX IF NOT EXISTS mobile_tokens_user ON mobile_tokens (user_kind, user_id);
`;
/** Columns added after the first release (a table made before them gets them; old rows read signed_in_at = created_at, family = id). */
const ADDED_COLUMNS: [string, string][] = [
	["signed_in_at", "INTEGER"],
	["family", "TEXT"],
	["key_id", "TEXT"],
];

/** Who a mobile app token belongs to: a Roblox user, or the API key pasted into the app. */
export type MobileUser = SessionUser;

/** One token as the server keeps it (no secret; `hash` never leaves this module's callers). */
export interface MobileTokenRecord {
	id: string;
	hash: string;
	user: MobileUser;
	role: AccessRole;
	device: string;
	created: number;
	expires: number;
	lastUsed: number | null;
	revoked: number | null;
	revokeReason: string | null;
	/** When the sign-in this token comes from happened (kept across refreshes), unix ms. */
	signedIn: number;
	/** The id of the sign-in's first token: every token its refreshes made shares it. */
	family: string;
}

/** What the explorer and the app see: no hash. */
export interface MobileTokenView {
	id: string;
	device: string;
	user: { kind: "key"; id: string; name: string } | { kind: "roblox"; userId: number; name: string; login?: "typetorch.dev" };
	role: AccessRole;
	createdAt: string;
	expiresAt: string;
	lastUsedAt: string | null;
	revokedAt?: string;
	revokeReason?: string;
	/** The token of this request. */
	current?: true;
}

export class MobileTokenError extends Error {
	constructor(
		message: string,
		readonly status: number,
		readonly code?: string,
	) {
		super(message);
	}
}

interface Row {
	id: string;
	hash: string;
	user_kind: string;
	user_id: number | null;
	user_name: string | null;
	login: string | null;
	role: string;
	device_name: string;
	created_at: number;
	expires_at: number;
	last_used_at: number | null;
	revoked_at: number | null;
	revoke_reason: string | null;
	admin_token_hash: string | null;
	blessed_device: string | null;
	signed_in_at: number | null;
	family: string | null;
	key_id: string | null;
}

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
const ALPHABET = "0123456789abcdefghijklmnopqrstuvwxyz";

function newId(): string {
	let id = "";
	for (let i = 0; i < 10; i++) id += ALPHABET[randomInt(ALPHABET.length)];
	return id;
}

/** A device name for the list: printable, trimmed, at most MOBILE_DEVICE_MAX characters; "Mobile app" when empty. */
export function deviceName(raw: unknown): string {
	if (typeof raw !== "string") return "Mobile app";
	const clean = raw.replace(/[\u0000-\u001f\u007f<>]/g, " ").replace(/\s+/g, " ").trim().slice(0, MOBILE_DEVICE_MAX);
	return clean || "Mobile app";
}

function toRecord(r: Row): MobileTokenRecord {
	// A row with no key id (an admin-token row that was never adopted) belongs to no key: it is refused on use.
	const user: MobileUser =
		r.user_kind === "roblox" && r.user_id !== null
			? { kind: "roblox", userId: Number(r.user_id), name: r.user_name ?? `Roblox user ${r.user_id}`, ...(r.login === "typetorch.dev" ? { login: "typetorch.dev" as const } : {}) }
			: { kind: "key", id: r.key_id ?? "", name: r.user_name ?? "admin token" };
	return {
		id: r.id,
		hash: r.hash,
		user,
		role: r.role === "admin" ? "admin" : "web",
		device: r.device_name,
		created: Number(r.created_at),
		expires: Number(r.expires_at),
		lastUsed: r.last_used_at === null ? null : Number(r.last_used_at),
		revoked: r.revoked_at === null ? null : Number(r.revoked_at),
		revokeReason: r.revoke_reason,
		signedIn: r.signed_in_at === null || r.signed_in_at === undefined ? Number(r.created_at) : Number(r.signed_in_at),
		family: r.family ?? r.id,
	};
}

/** The list view of a record. */
export function viewOf(t: MobileTokenRecord, currentId?: string): MobileTokenView {
	const u = t.user;
	return {
		id: t.id,
		device: t.device,
		user: u.kind === "roblox" ? { kind: "roblox", userId: u.userId, name: u.name, ...(u.login ? { login: u.login } : {}) } : { kind: "key", id: u.id, name: u.name },
		role: t.role,
		createdAt: new Date(t.created).toISOString(),
		expiresAt: new Date(t.expires).toISOString(),
		lastUsedAt: t.lastUsed === null ? null : new Date(t.lastUsed).toISOString(),
		...(t.revoked !== null ? { revokedAt: new Date(t.revoked).toISOString() } : {}),
		...(t.revokeReason ? { revokeReason: t.revokeReason } : {}),
		...(currentId === t.id ? { current: true as const } : {}),
	};
}

/** The same user (an API key counts as one user). */
export function sameUser(a: SessionUser, b: SessionUser): boolean {
	if (a.kind === "key") return b.kind === "key" && a.id === b.id;
	return b.kind === "roblox" && a.userId === b.userId;
}

export interface MobileTokensOptions {
	/** Lifetime of a new token, days (30 to 90). */
	days: number;
	/** How long after its sign-in a token family may still be refreshed, days (default 180); no token outlives it. */
	maxDays?: number;
	/** A refreshed token was presented again: its family (`revoked` tokens) was revoked. For the audit log. */
	onReuse?: (info: { id: string; family: string; revoked: number; user: MobileUser }) => void;
	/**
	 * A token stopped working in this process (revoked, refreshed, expired): its push registration goes (mobile-push.ts;
	 * a refresh moves it instead). Called synchronously; must not throw.
	 */
	onGone?: (id: string, reason: string) => void;
	clock?: () => number;
	log?: (line: string) => void;
	perUser?: number;
	max?: number;
}

/** A token that worked and does not any more: enough to tell its holder why, and to spot a refreshed token used again. */
interface DeadToken {
	hash: string;
	reason: string;
	family: string;
	/** When it was revoked (or expired), unix ms. */
	at: number;
	user?: MobileUser;
}

export interface MintInput {
	user: MobileUser;
	role: AccessRole;
	device: string;
}

export class MobileTokens {
	/** The active tokens (not revoked, not expired at the last look), by id. */
	private readonly active = new Map<string, MobileTokenRecord>();
	/**
	 * Tokens that were real and are not any more (revoked, expired), by id: their hash and why, so a phone presenting one
	 * hears "sign in again" instead of counting toward the wrong-token lockout. Bounded (DEAD_MAX, oldest go first).
	 */
	private readonly dead = new Map<string, DeadToken>();
	/** Tokens a refresh has claimed and not finished (a second refresh of one gets 409). Bounded by `active`. */
	private readonly refreshing = new Set<string>();
	/**
	 * Bumped by revokeAll: a mint that started before it (its INSERT still running) revokes the token it made instead of
	 * handing it out, so "Revoke all" leaves nothing live behind it.
	 */
	private generation = 0;
	private generationReason = "revoked";
	private readonly clock: () => number;
	private readonly log: (line: string) => void;
	private readonly perUser: number;
	private readonly max: number;
	private lastPrune = 0;

	private constructor(
		private readonly db: FleetDb,
		private readonly options: MobileTokensOptions,
	) {
		this.clock = options.clock ?? Date.now;
		this.log = options.log ?? (() => {});
		this.perUser = options.perUser ?? MOBILE_TOKENS_PER_USER;
		this.max = options.max ?? MOBILE_TOKENS_MAX;
	}

	static async open(db: FleetDb, options: MobileTokensOptions): Promise<MobileTokens> {
		await db.exec(SCHEMA);
		const have = new Set((await db.all<{ name: string }>("PRAGMA table_info(mobile_tokens)")).map((c) => c.name));
		for (const [name, type] of ADDED_COLUMNS) if (!have.has(name)) await db.exec(`ALTER TABLE mobile_tokens ADD COLUMN ${name} ${type}`);
		const store = new MobileTokens(db, options);
		const rows = await db.all<Row>("SELECT * FROM mobile_tokens WHERE revoked_at IS NULL AND expires_at > ? ORDER BY created_at LIMIT ?", [store.clock(), store.max]);
		for (const row of rows) store.active.set(row.id, toRecord(row));
		// The newest DEAD_MAX, oldest first (bury keeps insertion order).
		const dead = await db.all<Row>("SELECT * FROM (SELECT * FROM mobile_tokens WHERE revoked_at IS NOT NULL OR expires_at <= ? ORDER BY created_at DESC LIMIT ?) ORDER BY created_at", [store.clock(), DEAD_MAX]);
		for (const row of dead) store.bury(toRecord(row), row.revoked_at !== null ? (row.revoke_reason ?? "revoked") : "expired", row.revoked_at !== null ? Number(row.revoked_at) : Number(row.expires_at), false);
		return store;
	}

	/**
	 * Once per start: the live tokens made with the admin token before API keys (`user_kind` token) become tokens of the key
	 * saved from that token (`adminTokenHash` = Sessions.hashToken of the current TYPETORCH_ADMIN_TOKEN, `key` its key).
	 * Tokens made with another admin token, or with none set now, are revoked ("the admin token changed"), as before.
	 * `admin_token_hash` stays, so an older build after a rollback still checks them its way. Returns how many of each.
	 */
	async adoptAdminTokenRows(adminTokenHash: string | undefined, key: { id: string; name: string } | undefined): Promise<{ adopted: number; revoked: number }> {
		const now = this.clock();
		let adopted = 0;
		if (adminTokenHash && key) {
			adopted = (await this.db.run("UPDATE mobile_tokens SET user_kind = 'key', key_id = ?, user_name = ? WHERE user_kind = 'token' AND admin_token_hash = ? AND revoked_at IS NULL", [key.id, key.name, adminTokenHash])).changes;
		}
		const revoked = (await this.db.run("UPDATE mobile_tokens SET revoked_at = ?, revoke_reason = ? WHERE user_kind = 'token' AND revoked_at IS NULL", [now, "the admin token changed"])).changes;
		if (adopted || revoked) await this.reload();
		return { adopted, revoked };
	}

	/**
	 * Reads the table again: a rolling deploy's other process may have made, refreshed or revoked tokens while both ran
	 * (the handover calls this once the previous process is gone).
	 */
	async reload(): Promise<void> {
		const now = this.clock();
		const rows = await this.db.all<Row>("SELECT * FROM mobile_tokens WHERE revoked_at IS NULL AND expires_at > ? ORDER BY created_at LIMIT ?", [now, this.max]);
		const seen = new Set<string>();
		for (const row of rows) {
			seen.add(row.id);
			const mine = this.active.get(row.id);
			const record = toRecord(row);
			// Keep the newer last-used mark this process may not have written yet.
			if (mine && mine.lastUsed !== null && (record.lastUsed === null || mine.lastUsed > record.lastUsed)) record.lastUsed = mine.lastUsed;
			this.active.set(row.id, record);
		}
		for (const [id, t] of this.active) {
			// A refresh in flight has claimed its row in the table (revoked_at set): it finishes or gives the claim back.
			if (seen.has(id) || this.refreshing.has(id)) continue;
			this.active.delete(id);
			const row = await this.db.first<Row>("SELECT revoked_at, revoke_reason FROM mobile_tokens WHERE id = ?", [id]);
			this.bury(t, row && row.revoked_at !== null ? (row.revoke_reason ?? "revoked") : "expired", row && row.revoked_at !== null ? Number(row.revoked_at) : now);
		}
	}

	get lifetimeMs(): number {
		return this.options.days * DAY;
	}

	/** How long after its sign-in a token family may live, ms (never less than one token's lifetime). */
	get maxMs(): number {
		return Math.max(this.options.days, this.options.maxDays ?? 180) * DAY;
	}

	get size(): number {
		return this.active.size;
	}

	/** A new token: returns the token string (shown once) and its record. Revokes the user's oldest past the per-user cap. */
	async mint(input: MintInput, replacing?: string, chain?: { signedIn: number; family: string; expires: number; generation: number }): Promise<{ token: string; record: MobileTokenRecord }> {
		const now = this.clock();
		// Before the first await (a refresh's, before its own): a revokeAll from here on refuses this mint.
		const generation = chain?.generation ?? this.generation;
		this.sweep(now);
		const mine = [...this.active.values()].filter((t) => t.id !== replacing && sameUser(t.user, input.user));
		const others = this.active.size - (replacing && this.active.has(replacing) ? 1 : 0);
		// Past the per-user cap the user's token used longest ago goes; past the server's cap one more of theirs, or none is made.
		let over = Math.max(0, mine.length + 1 - this.perUser);
		if (others - over >= this.max) {
			if (mine.length > over) over++;
			else throw new MobileTokenError("too many mobile app tokens on this server: revoke some on the Settings page", 429);
		}
		if (over > 0) {
			const oldest = mine.sort((a, b) => (a.lastUsed ?? a.created) - (b.lastUsed ?? b.created)).slice(0, over);
			for (const t of oldest) await this.revoke(t.id, "replaced by a newer sign-in");
		}
		let id = newId();
		while (this.active.has(id) || (await this.db.first("SELECT id FROM mobile_tokens WHERE id = ?", [id]))) id = newId();
		const token = `${MOBILE_TOKEN_PREFIX}${id}_${randomBytes(32).toString("base64url")}`;
		const u = input.user;
		const record: MobileTokenRecord = {
			id,
			hash: sha256(token),
			user: u.kind === "roblox" ? { kind: "roblox", userId: u.userId, name: u.name.slice(0, 64), ...(u.login ? { login: u.login } : {}) } : { kind: "key", id: u.id, name: u.name.slice(0, 64) },
			role: input.role,
			device: deviceName(input.device),
			created: now,
			expires: chain?.expires ?? now + this.lifetimeMs,
			lastUsed: null,
			revoked: null,
			revokeReason: null,
			signedIn: chain?.signedIn ?? now,
			family: chain?.family ?? id,
		};
		await this.db.run(
			"INSERT INTO mobile_tokens (id, hash, user_kind, user_id, user_name, login, role, device_name, created_at, expires_at, last_used_at, revoked_at, revoke_reason, admin_token_hash, blessed_device, signed_in_at, family, key_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, NULL, ?, ?, ?)",
			[
				id,
				record.hash,
				record.user.kind,
				record.user.kind === "roblox" ? record.user.userId : null,
				record.user.name,
				record.user.kind === "roblox" ? (record.user.login ?? "roblox") : null,
				record.role,
				record.device,
				record.created,
				record.expires,
				record.signedIn,
				record.family,
				record.user.kind === "key" ? record.user.id : null,
			],
		);
		if (generation !== this.generation) {
			// Every token was revoked while this one was being written: it goes too, never handed out.
			const why = this.generationReason;
			record.revoked = this.clock();
			record.revokeReason = why;
			this.bury(record, why, record.revoked, false);
			await this.db.run("UPDATE mobile_tokens SET revoked_at = ?, revoke_reason = ? WHERE id = ? AND revoked_at IS NULL", [record.revoked, why, id]);
			throw new MobileTokenError("every mobile app token was just revoked: sign in again", 401, "mobile_revoked_all");
		}
		this.active.set(id, record);
		return { token, record };
	}

	/**
	 * Refreshes an active token: a new one in its family, with a fresh expiry (never past the family's
	 * TYPETORCH_MOBILE_TOKEN_MAX_DAYS), and the old one revoked ("refreshed"). The old token is claimed twice before
	 * anything is made: in memory before the first await (a parallel refresh in this process gets 409), then in the table
	 * with a conditional UPDATE (a rolling deploy's other process sharing the SQLite file: only the UPDATE that changes
	 * the row wins, the other gets 409), so one sign-in never has two live tokens. A failed mint gives both claims back.
	 * Throws MobileTokenError: 401 not active, 409 already being refreshed, 403 `mobile_signin_too_old` (sign in again),
	 * 429 caps.
	 */
	async refresh(id: string): Promise<{ token: string; record: MobileTokenRecord; replaced: MobileTokenRecord }> {
		const now = this.clock();
		const parent = this.active.get(id);
		if (!parent || now >= parent.expires) throw new MobileTokenError("a mobile app token is required (Authorization: Bearer ttm_...)", 401);
		if (this.refreshing.has(id)) throw new MobileTokenError("this token is already being refreshed: use the new one", 409, "mobile_refresh_in_progress");
		const cap = parent.signedIn + this.maxMs;
		const expires = Math.min(now + this.lifetimeMs, cap);
		// Past the family's maximum (or once a token already lives to it: a refresh can't move it) the phone signs in again.
		if (now >= cap || parent.expires >= cap) throw new MobileTokenError(`this sign-in is ${Math.round(this.maxMs / DAY)} days old: sign in again`, 403, "mobile_signin_too_old");
		this.refreshing.add(id);
		const generation = this.generation;
		let made: { token: string; record: MobileTokenRecord };
		try {
			const claimed = await this.db.run("UPDATE mobile_tokens SET revoked_at = ?, revoke_reason = ? WHERE id = ? AND revoked_at IS NULL", [now, MOBILE_REFRESHED, id]);
			if (claimed.changes !== 1) {
				// Another process refreshed or revoked it: this one stops honouring it too.
				const row = await this.db.first<Row>("SELECT revoked_at, revoke_reason FROM mobile_tokens WHERE id = ?", [id]);
				const reason = row && row.revoked_at !== null ? (row.revoke_reason ?? "revoked") : "revoked";
				const live = this.active.get(id);
				if (live) {
					this.active.delete(id);
					this.bury(live, reason, row && row.revoked_at !== null ? Number(row.revoked_at) : now);
				}
				if (reason === MOBILE_REFRESHED) throw new MobileTokenError("this token is already being refreshed: use the new one", 409, "mobile_refresh_in_progress");
				throw new MobileTokenError("a mobile app token is required (Authorization: Bearer ttm_...)", 401);
			}
			try {
				const u = parent.user;
				made = await this.mint(
					{ user: u, role: parent.role, device: parent.device },
					id,
					{ signedIn: parent.signedIn, family: parent.family, expires, generation },
				);
			} catch (error) {
				await this.releaseClaim(id, now);
				throw error;
			}
		} finally {
			this.refreshing.delete(id);
		}
		// Revoked while the new one was being made (Settings, a role check, revoke all): the new one goes too.
		if (!this.active.has(id)) {
			await this.releaseClaim(id, now);
			await this.revoke(made.record.id, "the token it replaced was revoked");
			throw new MobileTokenError("a mobile app token is required (Authorization: Bearer ttm_...)", 401);
		}
		// The table already says "refreshed" (the claim): only memory is left.
		this.takeOut((t) => t.id === id, MOBILE_REFRESHED);
		return { ...made, replaced: parent };
	}

	/**
	 * Gives a refresh's table claim back: the row is live again when the token still is in memory, else it keeps the
	 * reason it was revoked for meanwhile (that revoke's own UPDATE found the row already claimed). Only touches the
	 * claim this refresh wrote.
	 */
	private async releaseClaim(id: string, claimedAt: number): Promise<void> {
		const still = this.active.has(id);
		const reason = still ? null : (this.dead.get(id)?.reason ?? "revoked");
		await this.db
			.run(`UPDATE mobile_tokens SET revoked_at = ${still ? "NULL" : "revoked_at"}, revoke_reason = ? WHERE id = ? AND revoked_at = ? AND revoke_reason = ?`, [reason, id, claimedAt, MOBILE_REFRESHED])
			.catch((e) => this.log(`mobile tokens: could not give a refresh claim back (${(e as Error).message.slice(0, 120)})`));
	}

	/**
	 * The live record behind a presented token, or undefined: unknown, wrong secret, revoked, expired. Marks it used
	 * (written at most once a minute). Whether its user or key still holds anything is Auth's check.
	 */
	resolve(token: string): MobileTokenRecord | undefined {
		if (token.length > 80) return undefined;
		const m = MOBILE_TOKEN_PATTERN.exec(token);
		if (!m) return undefined;
		const record = this.active.get(m[1] as string);
		if (!record) return undefined;
		const given = createHash("sha256").update(token).digest();
		const stored = Buffer.from(record.hash, "hex");
		if (stored.length !== given.length || !timingSafeEqual(stored, given)) return undefined;
		const now = this.clock();
		if (now >= record.expires) {
			this.active.delete(record.id);
			this.bury(record, "expired", record.expires);
			return undefined;
		}
		if (record.lastUsed === null || now - record.lastUsed >= TOUCH_MS) {
			record.lastUsed = now;
			void this.db.run("UPDATE mobile_tokens SET last_used_at = ? WHERE id = ?", [now, record.id]).catch((e) => this.log(`mobile tokens: could not mark a token used (${(e as Error).message.slice(0, 120)})`));
		}
		return record;
	}

	/**
	 * Why a presented token no longer works (revoked: the reason; or "expired"), when it is a real token that did (the
	 * secret matches); undefined for anything else, which counts as a wrong token. Reuse detection: a refreshed token
	 * presented more than REUSE_GRACE_MS after its refresh revokes every active token of its family (whoever refreshed
	 * it, the app or a thief, loses the new one; the phone signs in again).
	 */
	deadReason(token: string): string | undefined {
		if (token.length > 80) return undefined;
		const m = MOBILE_TOKEN_PATTERN.exec(token);
		if (!m) return undefined;
		const id = m[1] as string;
		const live = this.active.get(id);
		const now = this.clock();
		const entry: DeadToken | undefined = live && now >= live.expires ? { hash: live.hash, reason: "expired", family: live.family, at: live.expires } : this.dead.get(id);
		if (!entry) return undefined;
		const given = createHash("sha256").update(token).digest();
		const stored = Buffer.from(entry.hash, "hex");
		if (stored.length !== given.length || !timingSafeEqual(stored, given)) return undefined;
		if (entry.reason === MOBILE_REFRESHED && now - entry.at > REUSE_GRACE_MS) {
			const revoked = this.revokeFamily(entry.family, "a refreshed token was used again");
			if (revoked.length) {
				this.log(`mobile tokens: refreshed token ${id} was used again: revoked ${revoked.length} token(s) of its sign-in`);
				const user = entry.user ?? revoked[0]?.user;
				if (user) this.options.onReuse?.({ id, family: entry.family, revoked: revoked.length, user });
			}
		}
		return entry.reason;
	}

	private bury(record: MobileTokenRecord, reason: string, at = this.clock(), notify = true): void {
		this.dead.delete(record.id);
		this.dead.set(record.id, { hash: record.hash, reason, family: record.family, at, user: record.user });
		while (this.dead.size > DEAD_MAX) this.dead.delete(this.dead.keys().next().value as string);
		if (notify) {
			try {
				this.options.onGone?.(record.id, reason);
			} catch (error) {
				this.log(`mobile tokens: the onGone listener failed (${(error as Error).message.slice(0, 120)})`);
			}
		}
	}

	/**
	 * Takes the matching active tokens out at once (synchronously: nothing can use them after this returns), then marks
	 * them revoked in the table. Returns the records taken out.
	 */
	private takeOut(match: (t: MobileTokenRecord) => boolean, reason: string): MobileTokenRecord[] {
		const why = reason.slice(0, 80);
		const now = this.clock();
		const taken = [...this.active.values()].filter(match);
		for (const t of taken) {
			this.active.delete(t.id);
			this.bury(t, why, now);
		}
		return taken;
	}

	private persistRevoked(ids: string[], reason: string): Promise<void> {
		if (!ids.length) return Promise.resolve();
		const now = this.clock();
		const why = reason.slice(0, 80);
		return this.db
			.transaction((tx) => {
				for (const id of ids) tx.run("UPDATE mobile_tokens SET revoked_at = ?, revoke_reason = ? WHERE id = ? AND revoked_at IS NULL", [now, why, id]);
			})
			.catch((e) => this.log(`mobile tokens: could not mark ${ids.length} token(s) revoked (${(e as Error).message.slice(0, 120)})`));
	}

	/** Revokes every active token of a family (the memory part at once, the table after); returns them. */
	private revokeFamily(family: string, reason: string): MobileTokenRecord[] {
		const taken = this.takeOut((t) => t.family === family, reason);
		void this.persistRevoked(
			taken.map((t) => t.id),
			reason,
		);
		return taken;
	}

	/**
	 * Revokes every active token (the Settings page's "Revoke all"): the ones in memory at once, then every row the table
	 * still has live (also those another process made during a rolling deploy). A mint still writing its row when this
	 * runs revokes what it made (the generation check). Returns how many.
	 */
	async revokeAll(reason: string): Promise<number> {
		this.generation++;
		this.generationReason = reason.slice(0, 80);
		const taken = this.takeOut(() => true, reason);
		const now = this.clock();
		const r = await this.db.run("UPDATE mobile_tokens SET revoked_at = ?, revoke_reason = ? WHERE revoked_at IS NULL AND expires_at > ?", [now, reason.slice(0, 80), now]);
		return Math.max(taken.length, r.changes);
	}

	/** An active token by id (no secret check: for routes that already know the caller). */
	get(id: string): MobileTokenRecord | undefined {
		const t = this.active.get(id);
		return t && this.clock() < t.expires ? t : undefined;
	}

	/** Revokes one token; true when it was active. */
	async revoke(id: string, reason: string): Promise<boolean> {
		const live = this.active.get(id);
		const was = this.active.delete(id);
		if (live) this.bury(live, reason.slice(0, 80));
		const now = this.clock();
		const r = await this.db.run("UPDATE mobile_tokens SET revoked_at = ?, revoke_reason = ? WHERE id = ? AND revoked_at IS NULL", [now, reason.slice(0, 80), id]);
		return was || r.changes > 0;
	}

	/** Revokes every active token the predicate matches; returns how many. */
	async revokeWhere(match: (t: MobileTokenRecord) => boolean, reason: string): Promise<number> {
		const ids = [...this.active.values()].filter(match).map((t) => t.id);
		for (const id of ids) await this.revoke(id, reason);
		return ids.length;
	}

	/**
	 * The tokens for a list: the active ones (or, with `all`, also revoked and expired ones still kept), newest first,
	 * 200 at most; only `owner`'s when given.
	 */
	async list(o: { owner?: SessionUser; all?: boolean } = {}): Promise<MobileTokenRecord[]> {
		const where: string[] = [];
		const params: (string | number)[] = [];
		if (!o.all) {
			where.push("revoked_at IS NULL AND expires_at > ?");
			params.push(this.clock());
		}
		if (o.owner) {
			if (o.owner.kind === "key") {
				where.push("user_kind = 'key' AND key_id = ?");
				params.push(o.owner.id);
			} else {
				where.push("user_kind = 'roblox' AND user_id = ?");
				params.push(o.owner.userId);
			}
		}
		const rows = await this.db.all<Row>(`SELECT * FROM mobile_tokens${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at DESC LIMIT 200`, params);
		return rows.map((r) => {
			const live = this.active.get(r.id);
			return live ?? toRecord(r);
		});
	}

	/** One token by id from the table (any state), or undefined. */
	async find(id: string): Promise<MobileTokenRecord | undefined> {
		if (!MOBILE_ID_PATTERN.test(id)) return undefined;
		const live = this.active.get(id);
		if (live) return live;
		const row = await this.db.first<Row>("SELECT * FROM mobile_tokens WHERE id = ?", [id]);
		return row ? toRecord(row) : undefined;
	}

	/** Deletes revoked and expired rows older than MOBILE_TOKENS_KEEP_DAYS (at most hourly unless `force`). */
	async prune(force = false): Promise<number> {
		const now = this.clock();
		this.sweep(now);
		if (!force && now - this.lastPrune < 3_600_000) return 0;
		this.lastPrune = now;
		const before = now - MOBILE_TOKENS_KEEP_DAYS * DAY;
		return (await this.db.run("DELETE FROM mobile_tokens WHERE (revoked_at IS NOT NULL AND revoked_at < ?) OR expires_at < ?", [before, before])).changes;
	}

	private sweep(now: number): void {
		for (const [id, t] of this.active) {
			if (now >= t.expires) {
				this.active.delete(id);
				this.bury(t, "expired", t.expires);
			}
		}
	}
}
