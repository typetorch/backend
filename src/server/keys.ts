/**
 * Named API keys (plans/31, groups from plans/38). A key is `ttk_<id>_<secret>`: `id` 10 chars [0-9a-z] (public: lists,
 * audit), `secret` base64url of 32 random bytes, shown once at creation and never stored or logged. The table lives in
 * the fleet SQLite file:
 *
 *   api_keys (id PK, name, role, hash, created_at, created_by, expires_at, last_used_at, revoked_at, groups)
 *
 * `hash` = SHA-256 hex of the whole key string. A request's key is parsed for its id, the row is found in memory (every
 * active key is cached: the server is one process and creates / revokes through this store), and the hash is compared
 * in constant time. Revoked or expired keys answer like unknown ones (401). `last_used_at` is written at most once a
 * minute per key.
 *
 * A key is in one or more groups (`groups`, a JSON array; permissions.ts / groups.ts). `role` (plans/31) is still
 * written, as the widest old role the key's permissions cover (`none` when none does), so an older build after a
 * rollback reads the row without granting more; a request may still send `role` instead of `groups` (game = fleet). Rows
 * from before groups get `groups` from their role when the store opens. The env tokens are listed as built-in keys
 * (`env:admin`, `env:fleet`, `env:fleet-previous`, `env:lookup`), not revocable or editable here.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { FleetDb } from "../fleet/db.ts";
import type { GroupStore } from "./groups.ts";
import { ROLE_GROUP, roleFor, type KeyRole, type Permission } from "./permissions.ts";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS api_keys (id TEXT PRIMARY KEY, name TEXT NOT NULL, role TEXT NOT NULL, hash TEXT NOT NULL, created_at INTEGER NOT NULL, created_by TEXT NOT NULL, expires_at INTEGER, last_used_at INTEGER, revoked_at INTEGER);
CREATE INDEX IF NOT EXISTS api_keys_name ON api_keys (name, revoked_at);
`;

export const ROLES = Object.keys(ROLE_GROUP) as KeyRole[];
export type { KeyRole };

export const KEY_PATTERN = /^ttk_([0-9a-z]{10})_([A-Za-z0-9_-]{43})$/;
export const NAME_PATTERN = /^[a-z0-9._-]{1,48}$/;
/** Keys a backend keeps (active and revoked): a bound on the table and the cache. */
export const KEYS_MAX = 1000;
const LAST_USED_EVERY_MS = 60_000;
const DAY_MS = 86_400_000;

export interface KeyInfo {
	id: string;
	name: string;
	groups: string[];
	permissions: Permission[];
	/** The old role kept for older clients and a rollback (`none`: no old role fits). */
	role: KeyRole | "none";
	/** Old name of `permissions` (plans/31 clients print it). */
	scopes: Permission[];
	createdAt: string;
	createdBy: string;
	expiresAt: string | null;
	lastUsedAt: string | null;
	revokedAt: string | null;
	builtIn: boolean;
	/** For a built-in key: what it is, in plain words. */
	about?: string;
}

/** A key that authenticated a request (a named key, or an env token as a built-in key). */
export interface CallerKey {
	id: string;
	name: string;
	groups: readonly string[];
	builtIn: boolean;
}

interface Row {
	id: string;
	name: string;
	role: string;
	hash: string;
	created_at: number;
	created_by: string;
	expires_at: number | null;
	last_used_at: number | null;
	revoked_at: number | null;
	groups: string | null;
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

export function isRole(value: unknown): value is KeyRole {
	return typeof value === "string" && (ROLES as readonly string[]).includes(value);
}

function groupsOfRow(r: Row): string[] {
	if (typeof r.groups === "string") {
		try {
			const parsed = JSON.parse(r.groups) as unknown;
			if (Array.isArray(parsed)) return parsed.filter((g): g is string => typeof g === "string");
		} catch {}
		return [];
	}
	return isRole(r.role) ? [ROLE_GROUP[r.role]] : [];
}

/** A built-in key (an env token): its id, the env name it comes from, its group and what it is. */
export interface BuiltInKey {
	id: string;
	name: string;
	groups: string[];
	about: string;
}

/** Checks the groups a create or an edit asks for; throws (KeyError 403) when the caller may not give them. */
export type GrantCheck = (groups: string[]) => void;

export class KeyStore {
	private readonly rows = new Map<string, Row>();

	private constructor(
		private readonly db: FleetDb,
		private readonly groups: GroupStore,
		private readonly clock: () => number,
	) {}

	static async open(db: FleetDb, groups: GroupStore, clock: () => number = Date.now): Promise<KeyStore> {
		await db.exec(SCHEMA);
		// Plans/38 (additive): the groups column, filled from the role for rows made before it.
		const columns = await db.all<{ name: string }>("PRAGMA table_info(api_keys)");
		if (!columns.some((c) => c.name === "groups")) await db.exec("ALTER TABLE api_keys ADD COLUMN groups TEXT");
		const store = new KeyStore(db, groups, clock);
		for (const r of await db.all<Row>("SELECT * FROM api_keys ORDER BY created_at LIMIT ?", [KEYS_MAX])) {
			const row = store.normal(r);
			if (row.groups === null) {
				row.groups = JSON.stringify(groupsOfRow(row));
				await db.run("UPDATE api_keys SET groups = ? WHERE id = ?", [row.groups, row.id]);
			}
			store.rows.set(row.id, row);
		}
		return store;
	}

	private normal(r: Row): Row {
		const n = (v: unknown) => (v === null || v === undefined ? null : Number(v));
		return { ...r, created_at: Number(r.created_at), expires_at: n(r.expires_at), last_used_at: n(r.last_used_at), revoked_at: n(r.revoked_at), groups: r.groups ?? null };
	}

	private active(r: Row, now: number): boolean {
		return r.revoked_at === null && (r.expires_at === null || r.expires_at > now);
	}

	/** `groups`, or `role` as its alias (one of them). */
	private groupsOfInput(b: Record<string, unknown>, required: boolean): string[] | undefined {
		if (b.groups !== undefined) return this.groups.parseGroups(b.groups);
		if (b.role !== undefined) {
			if (!isRole(b.role)) throw new KeyError(`role is one of ${ROLES.join(", ")} (or send groups)`, 400);
			return [ROLE_GROUP[b.role]];
		}
		if (required) throw new KeyError("groups is an array of group names (or role: one of game, lookup, support, analyst, admin)", 400);
		return undefined;
	}

	/** Creates a key. Returns the key string (only here) and its info. Throws KeyError / GroupError on bad input. */
	async create(input: unknown, createdBy: string, check: GrantCheck): Promise<{ key: string; info: KeyInfo }> {
		const b = (typeof input === "object" && input !== null && !Array.isArray(input) ? input : {}) as Record<string, unknown>;
		if (typeof b.name !== "string" || !NAME_PATTERN.test(b.name)) throw new KeyError("name is 1-48 characters of a-z 0-9 . _ -", 400);
		const groups = this.groupsOfInput(b, true) as string[];
		let expiresDays: number | undefined;
		if (b.expiresDays !== undefined && b.expiresDays !== null) {
			if (typeof b.expiresDays !== "number" || !Number.isSafeInteger(b.expiresDays) || b.expiresDays < 1 || b.expiresDays > 3650) throw new KeyError("expiresDays is a whole number from 1 to 3650", 400);
			expiresDays = b.expiresDays;
		}
		check(groups);
		const now = this.clock();
		if ([...this.rows.values()].some((r) => r.name === b.name && r.revoked_at === null)) throw new KeyError(`a key named ${b.name} exists: revoke it first, or pick another name`, 409);
		if (this.rows.size >= KEYS_MAX) throw new KeyError(`at most ${KEYS_MAX} keys (revoked ones count)`, 409);
		let id = newId();
		while (this.rows.has(id)) id = newId();
		const key = `ttk_${id}_${randomBytes(32).toString("base64url")}`;
		const row: Row = {
			id,
			name: b.name,
			role: roleFor(this.groups.permissionsOf(groups)),
			hash: sha256(key),
			created_at: now,
			created_by: createdBy.slice(0, 120),
			expires_at: expiresDays !== undefined ? now + expiresDays * DAY_MS : null,
			last_used_at: null,
			revoked_at: null,
			groups: JSON.stringify(groups),
		};
		await this.db.run("INSERT INTO api_keys (id, name, role, hash, created_at, created_by, expires_at, last_used_at, revoked_at, groups) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?)", [
			row.id,
			row.name,
			row.role,
			row.hash,
			row.created_at,
			row.created_by,
			row.expires_at,
			row.groups,
		]);
		this.rows.set(id, row);
		return { key, info: this.info(row) };
	}

	/** Changes an active key's groups (or `role`). Returns before and after. */
	async update(id: string, input: unknown, check: GrantCheck): Promise<{ before: KeyInfo; after: KeyInfo }> {
		if (id.startsWith("env:")) throw new KeyError("built-in keys are the environment's tokens: their groups are fixed", 400);
		const row = this.rows.get(id);
		if (!row || row.revoked_at !== null) throw new KeyError("no such key", 404);
		const b = (typeof input === "object" && input !== null && !Array.isArray(input) ? input : {}) as Record<string, unknown>;
		const groups = this.groupsOfInput(b, true) as string[];
		check(groups);
		const before = this.info(row);
		const next: Row = { ...row, groups: JSON.stringify(groups), role: roleFor(this.groups.permissionsOf(groups)) };
		await this.db.run("UPDATE api_keys SET groups = ?, role = ? WHERE id = ?", [next.groups, next.role, id]);
		this.rows.set(id, next);
		return { before, after: this.info(next) };
	}

	/** The keys, newest first (revoked ones with `all`); never a hash or a secret. Built-ins first. */
	list(all: boolean, builtIns: readonly BuiltInKey[]): KeyInfo[] {
		const env = builtIns.map((k): KeyInfo => {
			const permissions = [...this.groups.permissionsOf(k.groups)];
			return { id: k.id, name: k.name, groups: [...k.groups], permissions, role: roleFor(new Set(permissions)), scopes: permissions, createdAt: new Date(0).toISOString(), createdBy: "environment", expiresAt: null, lastUsedAt: null, revokedAt: null, builtIn: true, about: k.about };
		});
		const rows = [...this.rows.values()].filter((r) => all || r.revoked_at === null).sort((a, b) => b.created_at - a.created_at);
		return [...env, ...rows.map((r) => this.info(r))];
	}

	get(id: string): KeyInfo | undefined {
		const row = this.rows.get(id);
		return row ? this.info(row) : undefined;
	}

	/** Active keys in a group (a group in use can't be deleted). */
	inGroup(name: string): string[] {
		const now = this.clock();
		return [...this.rows.values()].filter((r) => this.active(r, now) && groupsOfRow(r).includes(name)).map((r) => r.id);
	}

	async revoke(id: string): Promise<{ id: string; revokedAt: string }> {
		if (id.startsWith("env:")) throw new KeyError("built-in keys are the environment's tokens: rotate them on Coolify", 400);
		const row = this.rows.get(id);
		if (!row) throw new KeyError("no such key", 404);
		if (row.revoked_at === null) {
			row.revoked_at = this.clock();
			await this.db.run("UPDATE api_keys SET revoked_at = ? WHERE id = ?", [row.revoked_at, id]);
		}
		return { id, revokedAt: iso(row.revoked_at) as string };
	}

	/** The active key behind a bearer string, or undefined (not a key, unknown, wrong secret, revoked, expired). */
	resolve(token: string | undefined): CallerKey | undefined {
		if (!token) return undefined;
		const m = KEY_PATTERN.exec(token);
		if (!m) return undefined;
		const row = this.rows.get(m[1] as string);
		if (!row) return undefined;
		const given = Buffer.from(sha256(token), "hex");
		const stored = Buffer.from(row.hash, "hex");
		if (given.length !== stored.length || !timingSafeEqual(given, stored)) return undefined;
		const now = this.clock();
		if (!this.active(row, now)) return undefined;
		if (row.last_used_at === null || now - row.last_used_at >= LAST_USED_EVERY_MS) {
			row.last_used_at = now;
			void this.db.run("UPDATE api_keys SET last_used_at = ? WHERE id = ?", [now, row.id]).catch(() => undefined);
		}
		return { id: row.id, name: row.name, groups: groupsOfRow(row), builtIn: false };
	}

	/** The active key with this id (a pasted-key explorer session re-checks its key on every request), or undefined. */
	byId(id: string): CallerKey | undefined {
		const row = this.rows.get(id);
		if (!row || !this.active(row, this.clock())) return undefined;
		return { id: row.id, name: row.name, groups: groupsOfRow(row), builtIn: false };
	}

	/** Whether a bearer looks like a named key (`ttk_...`), right or wrong. */
	static looksLikeKey(token: string | undefined): boolean {
		return typeof token === "string" && token.startsWith("ttk_");
	}

	private info(r: Row): KeyInfo {
		const groups = groupsOfRow(r);
		const permissions = [...this.groups.permissionsOf(groups)];
		return {
			id: r.id,
			name: r.name,
			groups,
			permissions,
			role: isRole(r.role) ? r.role : "none",
			scopes: permissions,
			createdAt: iso(r.created_at) as string,
			createdBy: r.created_by,
			expiresAt: iso(r.expires_at),
			lastUsedAt: iso(r.last_used_at),
			revokedAt: iso(r.revoked_at),
			builtIn: false,
		};
	}
}
