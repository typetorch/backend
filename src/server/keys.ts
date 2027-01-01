/**
 * API keys (plans/31; roles from plans/38). A key is `ttk_<id>_<secret>`: `id` 10 chars [0-9a-z] (public: lists, audit),
 * `secret` base64url of 32 random bytes, shown once at creation and never stored or logged. The table lives in the
 * fleet SQLite file:
 *
 *   api_keys (id PK, name, role, hash, created_at, created_by, expires_at, last_used_at, revoked_at,  <- plans/31 columns
 *             roles, access_expires_at, origin, replaced_by)                                         <- this build's
 *
 * `hash` = SHA-256 hex of the whole key string. A request's key is parsed for its id, the row is found in memory (every
 * active key is cached), and the hash is compared in constant time. Revoked or expired keys answer like unknown ones
 * (401). `last_used_at` is written at most once a minute per key.
 *
 * A key has one or more roles (`roles`, a JSON array; permissions.ts / roles.ts) and expires at `access_expires_at`.
 *
 * Rollback safety (an older build reading this table after a rollback): `role` and `expires_at` are kept for it only,
 * recomputed from the key's permissions now whenever a key or a role changes and at every start (`syncLegacy`):
 *   - `role` is the widest plans/31 role whose whole reach the key holds now, so an older build never grants more than
 *     this one does (a key whose role was cut down can't come back as admin);
 *   - when no old role fits (e.g. a key with only the viewer role), `role` is `lookup` (a value older builds know: any
 *     other answers 500 there) and `expires_at` is 1 (1970), so an older build refuses the key with a 401 (fail closed);
 *   - the new columns are nullable, so an older build can still create keys; its rows (`roles` NULL) get their roles
 *     from `role` and their expiry from `expires_at` at the next start of this build.
 * A request may still send `role` (one name) instead of `roles`: a role name, or a plans/31 name (game = fleet).
 *
 * Keys from the environment (`origin`): at every start each env token that is set is saved here as an ordinary key
 * (`importEnv`): TYPETORCH_ADMIN_TOKEN -> "admin (from env)" with the admin role, TYPETORCH_API_KEY (+ _PREVIOUS) ->
 * "fleet (from env)" / "fleet previous (from env)" with the fleet role, TYPETORCH_LOOKUP_TOKEN -> "lookup (from env)"
 * with the lookup role. Its `hash` is SHA-256 of the value, like a `ttk_` key's. A value whose hash is already in the
 * table, active or revoked, is never saved again, so revoking such a key locks its value out even while it is still
 * set in the environment. A bearer that is not `ttk_<id>_...` is looked up by its hash among these keys (constant time).
 * Changing an env token rotates it, as it did before API keys: at start, an active key saved from an earlier value of the
 * same variable (admin; fleet with its previous; lookup) is revoked once that variable holds another value. Unsetting a
 * variable revokes nothing (its key stays until revoked in the explorer).
 *
 * Regenerating (`regenerate`): a NEW row with the old one's name, roles and expiry; the old row gets `replaced_by` = the new
 * id and is revoked at once, or keeps working for a set time (its expiry shortened, never lengthened). The old row is never
 * deleted, so an env variable still holding its value can't bring it back.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { FleetDb } from "../fleet/db.ts";
import type { RoleStore } from "./roles.ts";
import { LEGACY_ROLE, legacyRoleFor, type KeyRole, type Permission } from "./permissions.ts";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS api_keys (id TEXT PRIMARY KEY, name TEXT NOT NULL, role TEXT NOT NULL, hash TEXT NOT NULL, created_at INTEGER NOT NULL, created_by TEXT NOT NULL, expires_at INTEGER, last_used_at INTEGER, revoked_at INTEGER);
CREATE INDEX IF NOT EXISTS api_keys_name ON api_keys (name, revoked_at);
`;

/** What a start found for an env token; `replaced`: it holds the old value of a regenerated key. */
export type EnvState = "saved" | "active" | "revoked" | "rotated" | "replaced";

/** Where a key from the environment comes from (`api_keys.origin`); null for a key made with the API. */
export type EnvOrigin = "env:admin" | "env:fleet" | "env:fleet-previous" | "env:lookup";

/** The env tokens saved as keys: their name in the list, their roles and what they are in plain words. */
export const ENV_KEYS: Readonly<Record<EnvOrigin, { env: string; name: string; roles: readonly string[]; about: string }>> = {
	"env:admin": { env: "TYPETORCH_ADMIN_TOKEN", name: "admin (from env)", roles: ["admin"], about: "Saved from TYPETORCH_ADMIN_TOKEN: everything, including who gets in. Your CLI (.env) holds it. Revoke it here to lock that value out; a new value set in the environment is saved as a new key at the next start." },
	"env:fleet": { env: "TYPETORCH_API_KEY", name: "fleet (from env)", roles: ["fleet"], about: "Saved from TYPETORCH_API_KEY: game servers use it to send data (events, heartbeats, errors). It reads nothing." },
	"env:fleet-previous": { env: "TYPETORCH_API_KEY_PREVIOUS", name: "fleet previous (from env)", roles: ["fleet"], about: "Saved from TYPETORCH_API_KEY_PREVIOUS: the previous fleet key, while game servers move to the new one. Revoke it once they all have." },
	"env:lookup": { env: "TYPETORCH_LOOKUP_TOKEN", name: "lookup (from env)", roles: ["lookup"], about: "Saved from TYPETORCH_LOOKUP_TOKEN: maps player ids to Roblox UserIds and nothing else, for scripts and LLM agents." },
};
const ORIGINS = Object.keys(ENV_KEYS) as EnvOrigin[];
const isOrigin = (v: unknown): v is EnvOrigin => typeof v === "string" && (ORIGINS as string[]).includes(v);
/** A bearer longer than this is never a key (nothing is hashed for it). */
export const BEARER_MAX = 512;

/** The plans/31 role names (still accepted as `role`). */
export const LEGACY_ROLES = Object.keys(LEGACY_ROLE) as KeyRole[];
export type { KeyRole };

export const KEY_PATTERN = /^ttk_([0-9a-z]{10})_([A-Za-z0-9_-]{43})$/;
export const NAME_PATTERN = /^[a-z0-9._-]{1,48}$/;
/** Keys a backend keeps (active and revoked; a regenerated key counts once, however often): the bound on `create`. */
export const KEYS_MAX = 1000;
/** Every row, the old values of regenerated keys too (they are never deleted): the bound on the table and the cache. */
export const ROWS_MAX = 5000;
/** How long a regenerated key's old value may keep working. */
export const KEEP_OLD_MAX_HOURS = 168;
const HOUR_MS = 3_600_000;
const LAST_USED_EVERY_MS = 60_000;
const DAY_MS = 86_400_000;
/** The `expires_at` an older build sees for a key it must refuse (no plans/31 role fits it). */
export const LEGACY_OFF = 1;

export interface KeyInfo {
	id: string;
	name: string;
	roles: string[];
	permissions: Permission[];
	/** Deprecated: the plans/31 role, for clients from before roles (`none`: no old role fits). */
	role: KeyRole | "none";
	/** Deprecated: old name of `permissions` (plans/31 clients print it). */
	scopes: Permission[];
	createdAt: string;
	createdBy: string;
	expiresAt: string | null;
	lastUsedAt: string | null;
	revokedAt: string | null;
	/** Deprecated: always false (the env tokens are ordinary keys now; see `origin`). */
	builtIn: boolean;
	/** For a key saved from the environment: which env token it came from. */
	origin?: EnvOrigin;
	/** For a key saved from the environment: what it is, in plain words. */
	about?: string;
	/** The old value of a regenerated key: the new key's id. It stopped at `revokedAt`, or stops at `expiresAt`. */
	replacedBy?: string;
}

/** What `regenerate` did: the new key (the secret only here) and the old one. */
export interface Regenerated {
	key: string;
	info: KeyInfo;
	old: KeyInfo;
	/** When the old value stops (or stopped) working. */
	stopsAt: string;
}

/** A key that authenticated a request. */
export interface CallerKey {
	id: string;
	name: string;
	roles: readonly string[];
	/** Saved from an env token (`origin` set): the CLI's admin token, the games' fleet key. Not rate limited per key. */
	builtIn: boolean;
	origin?: EnvOrigin;
}

interface Row {
	id: string;
	name: string;
	/** Legacy (rollback): see the header. */
	role: string;
	hash: string;
	created_at: number;
	created_by: string;
	/** Legacy (rollback): see the header. */
	expires_at: number | null;
	last_used_at: number | null;
	revoked_at: number | null;
	roles: string | null;
	access_expires_at: number | null;
	origin: string | null;
	/** Regenerated: the id of the key that replaced this one. */
	replaced_by: string | null;
}

export class KeyError extends Error {
	constructor(
		message: string,
		readonly status: 400 | 403 | 404 | 409,
	) {
		super(message);
	}
}

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
const iso = (ms: number | null | undefined) => (ms === null || ms === undefined ? null : new Date(Number(ms)).toISOString());

/** A fresh id: 10 characters [0-9a-z] (rejection sampling, no modulo bias). */
function newId(): string {
	const alphabet = "0123456789abcdefghijklmnopqrstuvwxyz";
	let out = "";
	while (out.length < 10) for (const b of randomBytes(16)) if (b < 252 && out.length < 10) out += alphabet[b % 36];
	return out;
}

export function isLegacyRole(value: unknown): value is KeyRole {
	return typeof value === "string" && (LEGACY_ROLES as readonly string[]).includes(value);
}

function parseRoleList(text: string | null): string[] | undefined {
	if (typeof text !== "string") return undefined;
	try {
		const parsed = JSON.parse(text) as unknown;
		if (Array.isArray(parsed)) return parsed.filter((g): g is string => typeof g === "string");
	} catch {}
	return [];
}

function rolesOfRow(r: Row): string[] {
	return parseRoleList(r.roles) ?? (isLegacyRole(r.role) ? [LEGACY_ROLE[r.role]] : []);
}

/** Checks the roles a create or an edit asks for; throws (403) when the caller may not give them. */
export type GrantCheck = (roles: string[]) => void;

export class KeyStore {
	private readonly rows = new Map<string, Row>();
	/** Rows whose roles were filled in memory and are not written yet (syncLegacy writes them). */
	private readonly unsaved = new Set<string>();

	private constructor(
		private readonly db: FleetDb,
		private readonly roles: RoleStore,
		private readonly clock: () => number,
	) {}

	static async open(db: FleetDb, roles: RoleStore, clock: () => number = Date.now): Promise<KeyStore> {
		await db.exec(SCHEMA);
		// Plans/38 (additive, nullable: an older build's INSERT names its columns and still works after a rollback).
		const columns = (await db.all<{ name: string }>("PRAGMA table_info(api_keys)")).map((c) => c.name);
		if (!columns.includes("roles")) await db.exec("ALTER TABLE api_keys ADD COLUMN roles TEXT");
		if (!columns.includes("access_expires_at")) await db.exec("ALTER TABLE api_keys ADD COLUMN access_expires_at INTEGER");
		// Keys saved from the environment (nullable: an older build's INSERT still works).
		if (!columns.includes("origin")) await db.exec("ALTER TABLE api_keys ADD COLUMN origin TEXT");
		if (!columns.includes("replaced_by")) await db.exec("ALTER TABLE api_keys ADD COLUMN replaced_by TEXT");
		// One row per value: two processes of a rolling deploy saving the same env token make one key. (A table with equal
		// hashes already, which real keys never have, keeps a plain index.)
		try {
			await db.exec("CREATE UNIQUE INDEX IF NOT EXISTS api_keys_hash ON api_keys (hash)");
		} catch {
			await db.exec("CREATE INDEX IF NOT EXISTS api_keys_hash_plain ON api_keys (hash)");
		}
		// Rows an older build wrote (or an unreleased build of this branch, which named roles "groups"): their roles from
		// that column or the plans/31 role, their expiry from expires_at. Idempotent: only rows with no roles yet.
		const fromGroups = columns.includes("groups") ? "groups" : "NULL";
		await db.exec(`UPDATE api_keys SET roles = ${fromGroups}, access_expires_at = expires_at WHERE roles IS NULL`);
		const store = new KeyStore(db, roles, clock);
		await store.reload();
		return store;
	}

	/** Reads the table again (a deploy's previous server may have changed it while both ran), then the legacy columns. */
	async reload(): Promise<void> {
		// Every row (create is bound by KEYS_MAX): a limit here could drop a recovery env key saved past it.
		const rows = await this.db.all<Row>("SELECT * FROM api_keys ORDER BY created_at");
		this.rows.clear();
		for (const r of rows) {
			const row = this.normal(r);
			if (row.roles === null) {
				// Written by an older build since this one started: the same fill as at open.
				row.roles = JSON.stringify(isLegacyRole(row.role) ? [LEGACY_ROLE[row.role]] : []);
				row.access_expires_at = row.expires_at;
				this.unsaved.add(row.id);
			}
			this.rows.set(row.id, row);
		}
		await this.syncLegacy();
	}

	private normal(r: Row): Row {
		const n = (v: unknown) => (v === null || v === undefined ? null : Number(v));
		return {
			id: r.id,
			name: r.name,
			role: r.role,
			hash: r.hash,
			created_at: Number(r.created_at),
			created_by: r.created_by,
			expires_at: n(r.expires_at),
			last_used_at: n(r.last_used_at),
			revoked_at: n(r.revoked_at),
			roles: r.roles ?? null,
			access_expires_at: n(r.access_expires_at),
			origin: r.origin ?? null,
			replaced_by: r.replaced_by ?? null,
		};
	}

	/** The legacy `role` and `expires_at` for a row from its permissions now (see the header). */
	private legacyOf(r: Row): { role: KeyRole; expires_at: number | null } {
		const { role, faithful } = legacyRoleFor(this.roles.permissionsOf(rolesOfRow(r)));
		return { role, expires_at: faithful ? r.access_expires_at : LEGACY_OFF };
	}

	/**
	 * Recomputes the legacy columns of every key (after a role's permissions change or it is deleted, and at start), so an
	 * older build after a rollback never grants a key more than it holds here. Returns how many rows changed.
	 */
	async syncLegacy(): Promise<number> {
		let changed = 0;
		for (const r of this.rows.values()) {
			const want = this.legacyOf(r);
			if (r.role === want.role && r.expires_at === want.expires_at && !this.unsaved.has(r.id)) continue;
			r.role = want.role;
			r.expires_at = want.expires_at;
			// The real roles and expiry only for a row that lacks them: a regenerate running now may be changing the expiry.
			if (this.unsaved.has(r.id)) await this.db.run("UPDATE api_keys SET role = ?, expires_at = ?, roles = ?, access_expires_at = ? WHERE id = ?", [r.role, r.expires_at, r.roles, r.access_expires_at, r.id]);
			else await this.db.run("UPDATE api_keys SET role = ?, expires_at = ? WHERE id = ?", [r.role, r.expires_at, r.id]);
			this.unsaved.delete(r.id);
			changed++;
		}
		return changed;
	}

	private active(r: Row, now: number): boolean {
		return r.revoked_at === null && (r.access_expires_at === null || r.access_expires_at > now);
	}

	/** `roles`, or `role` as its alias (one name: a role, or a plans/31 name). */
	private rolesOfInput(b: Record<string, unknown>): string[] {
		if (b.roles !== undefined) return this.roles.parseRoles(b.roles);
		if (b.role !== undefined) {
			if (typeof b.role === "string" && this.roles.has(b.role)) return [b.role];
			if (isLegacyRole(b.role)) return [LEGACY_ROLE[b.role]];
			throw new KeyError(`role is a role name (or one of ${LEGACY_ROLES.join(", ")}); or send roles: [...]`, 400);
		}
		throw new KeyError("roles is an array of role names (or role: one role name)", 400);
	}

	/** Whether a key keeps its name from others: not revoked, and not the old value of a regenerated key. */
	private holdsName(r: Row): boolean {
		return r.revoked_at === null && r.replaced_by === null;
	}

	/** Creates a key. Returns the key string (only here) and its info. Throws KeyError / RoleError on bad input. */
	async create(input: unknown, createdBy: string, check: GrantCheck): Promise<{ key: string; info: KeyInfo }> {
		const b = (typeof input === "object" && input !== null && !Array.isArray(input) ? input : {}) as Record<string, unknown>;
		if (typeof b.name !== "string" || !NAME_PATTERN.test(b.name)) throw new KeyError("name is 1-48 characters of a-z 0-9 . _ -", 400);
		const roles = this.rolesOfInput(b);
		let expiresDays: number | undefined;
		if (b.expiresDays !== undefined && b.expiresDays !== null) {
			if (typeof b.expiresDays !== "number" || !Number.isSafeInteger(b.expiresDays) || b.expiresDays < 1 || b.expiresDays > 3650) throw new KeyError("expiresDays is a whole number from 1 to 3650", 400);
			expiresDays = b.expiresDays;
		}
		check(roles);
		const now = this.clock();
		if ([...this.rows.values()].some((r) => r.name === b.name && this.holdsName(r))) throw new KeyError(`a key named ${b.name} exists: revoke it first, or pick another name`, 409);
		const kept = [...this.rows.values()].filter((r) => r.replaced_by === null).length;
		if (kept >= KEYS_MAX || this.rows.size >= ROWS_MAX) throw new KeyError(`at most ${KEYS_MAX} keys (revoked ones count)`, 409);
		let id = newId();
		while (this.rows.has(id)) id = newId();
		const key = `ttk_${id}_${randomBytes(32).toString("base64url")}`;
		const row: Row = {
			id,
			name: b.name,
			role: "lookup",
			hash: sha256(key),
			created_at: now,
			created_by: createdBy.slice(0, 120),
			expires_at: null,
			last_used_at: null,
			revoked_at: null,
			roles: JSON.stringify(roles),
			access_expires_at: expiresDays !== undefined ? now + expiresDays * DAY_MS : null,
			origin: null,
			replaced_by: null,
		};
		Object.assign(row, this.legacyOf(row));
		await this.db.run("INSERT INTO api_keys (id, name, role, hash, created_at, created_by, expires_at, last_used_at, revoked_at, roles, access_expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?)", [
			row.id,
			row.name,
			row.role,
			row.hash,
			row.created_at,
			row.created_by,
			row.expires_at,
			row.roles,
			row.access_expires_at,
		]);
		this.rows.set(id, row);
		return { key, info: this.info(row) };
	}

	/**
	 * Saves the env tokens that are set as keys (see the header). A value already in the table (active or revoked) is left
	 * alone: a revoked one stays revoked. Not bound by KEYS_MAX (a recovery admin key always gets in). Returns what
	 * happened to each, by key id only (never a value).
	 */
	async importEnv(values: readonly { origin: EnvOrigin; value: string }[]): Promise<{ origin: EnvOrigin; id: string; state: EnvState }[]> {
		const out: { origin: EnvOrigin; id: string; state: EnvState }[] = [];
		type Found = { id: string; revoked_at: number | null; replaced_by: string | null };
		const stateOf = (r: Found): EnvState => (r.replaced_by !== null ? "replaced" : r.revoked_at === null ? "active" : "revoked");
		for (const { origin, value } of values) {
			if (!value) continue;
			const hash = sha256(value);
			const found = await this.db.first<Found>("SELECT id, revoked_at, replaced_by FROM api_keys WHERE hash = ?", [hash]);
			if (found) {
				out.push({ origin, id: found.id, state: stateOf(found) });
				continue;
			}
			const def = ENV_KEYS[origin];
			const now = this.clock();
			let id = newId();
			while (this.rows.has(id) || (await this.db.first("SELECT id FROM api_keys WHERE id = ?", [id]))) id = newId();
			const row: Row = { id, name: def.name, role: "lookup", hash, created_at: now, created_by: `environment (${def.env})`, expires_at: null, last_used_at: null, revoked_at: null, roles: JSON.stringify(def.roles), access_expires_at: null, origin, replaced_by: null };
			Object.assign(row, this.legacyOf(row));
			// OR IGNORE: the other process of a rolling deploy may save the same value at the same moment (unique hash).
			const r = await this.db.run(
				"INSERT OR IGNORE INTO api_keys (id, name, role, hash, created_at, created_by, expires_at, last_used_at, revoked_at, roles, access_expires_at, origin) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, NULL, ?)",
				[row.id, row.name, row.role, row.hash, row.created_at, row.created_by, row.expires_at, row.roles, row.origin],
			);
			if (r.changes === 1) {
				this.rows.set(id, row);
				out.push({ origin, id, state: "saved" });
			} else {
				const again = await this.db.first<Found>("SELECT id, revoked_at, replaced_by FROM api_keys WHERE hash = ?", [hash]);
				if (again) out.push({ origin, id: again.id, state: stateOf(again) });
			}
		}
		if (out.some((o) => o.state !== "saved")) await this.reload();
		// Rotation: an earlier value of a variable that now holds another one is revoked. Not when the variable holds what
		// that key was regenerated as: then the old value keeps the time it was given.
		const groups: EnvOrigin[][] = [["env:admin"], ["env:fleet", "env:fleet-previous"], ["env:lookup"]];
		for (const group of groups) {
			const current = values.filter((v) => v.value && group.includes(v.origin)).map((v) => sha256(v.value));
			if (!current.length) continue;
			for (const r of this.rows.values()) {
				if (r.revoked_at !== null || !isOrigin(r.origin) || !group.includes(r.origin) || current.includes(r.hash) || this.newerIsOneOf(r, current)) continue;
				await this.revoke(r.id);
				out.push({ origin: r.origin, id: r.id, state: "rotated" });
			}
		}
		return out;
	}

	/** Whether a regenerated key's newer value (any number of times newer) is one of these hashes. */
	private newerIsOneOf(r: Row, hashes: readonly string[]): boolean {
		const seen = new Set<string>();
		let next = r.replaced_by;
		while (next !== null && !seen.has(next)) {
			seen.add(next);
			const row = this.rows.get(next);
			if (!row) return false;
			if (hashes.includes(row.hash)) return true;
			next = row.replaced_by;
		}
		return false;
	}

	/** The key (any state) whose hash is SHA-256 of this value, or undefined: which record an env value is. */
	idOfValue(value: string): string | undefined {
		const hash = sha256(value);
		for (const r of this.rows.values()) if (r.hash === hash) return r.id;
		return undefined;
	}

	/** Changes an active key's roles (or `role`). Returns before and after. */
	async update(id: string, input: unknown, check: GrantCheck): Promise<{ before: KeyInfo; after: KeyInfo }> {
		const row = this.rows.get(id);
		if (!row || row.revoked_at !== null) throw new KeyError("no such key", 404);
		const b = (typeof input === "object" && input !== null && !Array.isArray(input) ? input : {}) as Record<string, unknown>;
		const roles = this.rolesOfInput(b);
		check(roles);
		const before = this.info(row);
		const next = JSON.stringify(roles);
		const legacy = this.legacyOf({ ...row, roles: next });
		await this.db.run("UPDATE api_keys SET roles = ?, role = ?, expires_at = ? WHERE id = ?", [next, legacy.role, legacy.expires_at, id]);
		// In place: a revoke or a regenerate that ran meanwhile changed this row and must not be undone.
		row.roles = next;
		Object.assign(row, this.legacyOf(row));
		return { before, after: this.info(row) };
	}

	/**
	 * Regenerates an active key: a new key with its name, roles and expiry, in one transaction with the old one's end (now,
	 * or after `keepOldHours`, never later than its own expiry). A key saved from the environment becomes an ordinary one
	 * ("admin (from env)" -> "admin"). `check` sees the key and the hours and throws (403) when the caller may not.
	 */
	/**
	 * `rolesFor`: the new key's roles when they differ from the old key's (plans/37 v2: the env admin key's exec, which
	 * came from its origin, becomes the `exec` role of the new key); the caller has checked they are grantable.
	 */
	async regenerate(id: string, input: unknown, createdBy: string, check: (key: KeyInfo, keepOldHours: number) => void, rolesFor?: (key: KeyInfo) => readonly string[] | undefined): Promise<Regenerated> {
		if (input !== undefined && (typeof input !== "object" || input === null || Array.isArray(input))) throw new KeyError("body is { keepOldHours? }", 400);
		const hours = (input as { keepOldHours?: unknown } | undefined)?.keepOldHours ?? 0;
		if (typeof hours !== "number" || !Number.isSafeInteger(hours) || hours < 0 || hours > KEEP_OLD_MAX_HOURS) throw new KeyError(`keepOldHours is a whole number from 0 to ${KEEP_OLD_MAX_HOURS}`, 400);
		const row = this.rows.get(id);
		if (!row) throw new KeyError("no such key", 404);
		check(this.info(row), hours);
		const newRoles = rolesFor?.(this.info(row));
		const now = this.clock();
		const again = (newer: string) => new KeyError(`this key was already regenerated: its new id is ${newer}`, 409);
		if (row.replaced_by !== null) throw again(row.replaced_by);
		if (row.revoked_at !== null) throw new KeyError("this key is revoked: create a new one", 409);
		if (!this.active(row, now)) throw new KeyError("this key has expired: create a new one", 409);
		if (this.rows.size >= ROWS_MAX) throw new KeyError(`at most ${ROWS_MAX} keys, the old values of regenerated ones included`, 409);

		let newKeyId = newId();
		while (this.rows.has(newKeyId)) newKeyId = newId();
		const key = `ttk_${newKeyId}_${randomBytes(32).toString("base64url")}`;
		const made: Row = {
			id: newKeyId,
			name: this.nameFor(row),
			role: "lookup",
			hash: sha256(key),
			created_at: now,
			created_by: createdBy.slice(0, 120),
			expires_at: null,
			last_used_at: null,
			revoked_at: null,
			roles: newRoles ? JSON.stringify(newRoles) : row.roles,
			access_expires_at: row.access_expires_at,
			origin: null,
			replaced_by: null,
		};
		Object.assign(made, this.legacyOf(made));
		const revoked = hours === 0 ? now : null;
		const ends = hours === 0 ? row.access_expires_at : Math.min(row.access_expires_at ?? Number.POSITIVE_INFINITY, now + hours * HOUR_MS);
		// The old value's end for an older build too (rollback): its expires_at.
		const legacy = this.legacyOf({ ...row, access_expires_at: ends });
		await this.db.transaction((tx) => {
			// Only a key nobody changed, revoked or regenerated meanwhile (another request, or the other server of a rolling deploy).
			const done = tx.run("UPDATE api_keys SET replaced_by = ?, revoked_at = ?, access_expires_at = ?, role = ?, expires_at = ? WHERE id = ? AND revoked_at IS NULL AND replaced_by IS NULL AND roles IS ?", [made.id, revoked, ends, legacy.role, legacy.expires_at, id, row.roles]);
			if (done.changes !== 1) throw new KeyError("this key was just changed, revoked or regenerated: list the keys again", 409);
			tx.run("INSERT INTO api_keys (id, name, role, hash, created_at, created_by, expires_at, last_used_at, revoked_at, roles, access_expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?)", [
				made.id,
				made.name,
				made.role,
				made.hash,
				made.created_at,
				made.created_by,
				made.expires_at,
				made.roles,
				made.access_expires_at,
			]);
		});
		row.replaced_by = made.id;
		// A revoke that ran meanwhile stays.
		row.revoked_at ??= revoked;
		row.access_expires_at = ends;
		Object.assign(row, this.legacyOf(row));
		this.rows.set(made.id, made);
		return { key, info: this.info(made), old: this.info(row), stopsAt: iso(revoked ?? ends) as string };
	}

	/** A regenerated key's name: its own, or for one saved from the environment (no name the API takes) a free one like it. */
	private nameFor(row: Row): string {
		if (NAME_PATTERN.test(row.name)) return row.name;
		const base = isOrigin(row.origin) ? row.origin.slice("env:".length) : "key";
		const taken = new Set([...this.rows.values()].filter((r) => this.holdsName(r)).map((r) => r.name));
		let name = base;
		for (let n = 2; taken.has(name); n++) name = `${base}-${n}`;
		return name;
	}

	/** The keys, newest first (revoked ones, and old values that stopped working, with `all`); never a hash or a secret. */
	list(all: boolean): KeyInfo[] {
		const now = this.clock();
		const rows = [...this.rows.values()].filter((r) => all || (r.revoked_at === null && (r.replaced_by === null || this.active(r, now)))).sort((a, b) => b.created_at - a.created_at);
		return rows.map((r) => this.info(r));
	}

	get(id: string): KeyInfo | undefined {
		const row = this.rows.get(id);
		return row ? this.info(row) : undefined;
	}

	/** Active keys with a role (a role in use can't be deleted). */
	withRole(name: string): string[] {
		const now = this.clock();
		return [...this.rows.values()].filter((r) => this.active(r, now) && rolesOfRow(r).includes(name)).map((r) => r.id);
	}

	async revoke(id: string): Promise<{ id: string; revokedAt: string }> {
		const row = this.rows.get(id);
		if (!row) throw new KeyError("no such key", 404);
		if (row.revoked_at === null) {
			row.revoked_at = this.clock();
			await this.db.run("UPDATE api_keys SET revoked_at = ? WHERE id = ?", [row.revoked_at, id]);
		}
		return { id, revokedAt: iso(row.revoked_at) as string };
	}

	/**
	 * The active key behind a bearer string, or undefined (unknown, wrong secret, revoked, expired). A `ttk_<id>_...` key
	 * is found by its id; any other value is hashed and compared with every key saved from the environment, in constant
	 * time each.
	 */
	resolve(token: string | undefined): CallerKey | undefined {
		if (!token || token.length > BEARER_MAX) return undefined;
		const given = Buffer.from(sha256(token), "hex");
		const same = (row: Row) => {
			const stored = Buffer.from(row.hash, "hex");
			return given.length === stored.length && timingSafeEqual(given, stored);
		};
		const m = KEY_PATTERN.exec(token);
		let row = m ? this.rows.get(m[1] as string) : undefined;
		if (row && !same(row)) row = undefined;
		if (!row) {
			for (const r of this.rows.values()) if (r.origin !== null && same(r)) row = r;
		}
		if (!row) return undefined;
		const now = this.clock();
		if (!this.active(row, now)) return undefined;
		if (row.last_used_at === null || now - row.last_used_at >= LAST_USED_EVERY_MS) {
			row.last_used_at = now;
			void this.db.run("UPDATE api_keys SET last_used_at = ? WHERE id = ?", [now, row.id]).catch(() => undefined);
		}
		return this.caller(row);
	}

	/** The active key with this id (a pasted-key session or app token re-checks its key on every request), or undefined. */
	byId(id: string): CallerKey | undefined {
		const row = this.rows.get(id);
		if (!row || !this.active(row, this.clock())) return undefined;
		return this.caller(row);
	}

	/**
	 * Whether any active key holds every permission of these (the admin role keeps a way in). `lasting`: the key `except`
	 * doesn't count (it is about to go), nor does a regenerated key's old value (it stops soon).
	 */
	anyActiveWith(permissions: readonly Permission[], lasting?: { except?: string }): boolean {
		const now = this.clock();
		for (const r of this.rows.values()) {
			if (!this.active(r, now) || (lasting && (r.id === lasting.except || r.replaced_by !== null))) continue;
			const held = this.roles.permissionsOf(rolesOfRow(r));
			if (permissions.every((p) => held.has(p))) return true;
		}
		return false;
	}

	private caller(row: Row): CallerKey {
		const origin = isOrigin(row.origin) ? row.origin : undefined;
		return { id: row.id, name: row.name, roles: rolesOfRow(row), builtIn: origin !== undefined, ...(origin ? { origin } : {}) };
	}

	/** Whether a bearer looks like a named key (`ttk_...`), right or wrong. */
	static looksLikeKey(token: string | undefined): boolean {
		return typeof token === "string" && token.startsWith("ttk_");
	}

	private info(r: Row): KeyInfo {
		const roles = rolesOfRow(r);
		const permissions = [...this.roles.permissionsOf(roles)];
		const legacy = legacyRoleFor(new Set(permissions));
		const origin = isOrigin(r.origin) ? r.origin : undefined;
		return {
			id: r.id,
			name: r.name,
			roles,
			permissions,
			role: legacy.faithful ? legacy.role : "none",
			scopes: permissions,
			createdAt: iso(r.created_at) as string,
			createdBy: r.created_by,
			expiresAt: iso(r.access_expires_at),
			lastUsedAt: iso(r.last_used_at),
			revokedAt: iso(r.revoked_at),
			builtIn: false,
			...(origin ? { origin, about: ENV_KEYS[origin].about } : {}),
			...(r.replaced_by !== null ? { replacedBy: r.replaced_by } : {}),
		};
	}
}
