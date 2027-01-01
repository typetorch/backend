/**
 * Roles and users (plans/38), in the fleet SQLite file next to `api_keys`:
 *
 *   roles (name PK, description, permissions TEXT JSON, created_at, created_by, updated_at)  custom roles, and the edited
 *                                                                                            permissions of the editable
 *                                                                                            built-in roles
 *   users (user_id PK, roles TEXT JSON, source, note, added_at, added_by)                    Roblox users and their roles
 *   access_meta (key PK, value)                                                              one-time migrations done
 *
 * There are users, roles, permissions and API keys, nothing else: no owner or viewer lists. A user's roles are their row
 * here. Rows come from the explorer (or the CLI's `typetorch users`), from the CLI's owner sync (`PUT /v1/access`, source
 * `cli`: listed owners get the admin role) and, once, from the old Viewers setting and owner list (source `migrated`).
 *
 * The built-in roles (permissions.ts) are code; admin and fleet never change, the others' permissions may be edited (the
 * edit is a row named like the role). Earlier builds of this branch named roles "groups" and users "members": those
 * tables are copied over once and dropped (idempotent).
 */
import type { FleetDb } from "../fleet/db.ts";
import { BUILTIN_NAMES, BUILTIN_ROLES, isPermission, PERMISSIONS, type Permission, type RoleDef } from "./permissions.ts";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS roles (name TEXT PRIMARY KEY, description TEXT NOT NULL, permissions TEXT NOT NULL, created_at INTEGER NOT NULL, created_by TEXT NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS users (user_id INTEGER PRIMARY KEY, roles TEXT NOT NULL, source TEXT NOT NULL, note TEXT NOT NULL DEFAULT '', added_at INTEGER NOT NULL, added_by TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS access_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`;

export const ROLE_NAME = /^[a-z0-9][a-z0-9._-]{0,31}$/;
/** Custom roles a backend keeps. */
export const ROLES_MAX = 100;
/** Users a backend keeps. */
export const USERS_MAX = 1000;
/** Roles one key or user may have. */
export const ROLES_PER_ENTRY = 16;
const DESCRIPTION_MAX = 200;
const NOTE_MAX = 200;

export class RoleError extends Error {
	constructor(
		message: string,
		readonly status: 400 | 403 | 404 | 409,
	) {
		super(message);
	}
}

export interface RoleInfo extends RoleDef {
	createdAt: string | null;
	createdBy: string | null;
	updatedAt: string | null;
}

interface RoleRow {
	name: string;
	description: string;
	permissions: string;
	created_at: number;
	created_by: string;
	updated_at: number;
}

const iso = (ms: number | null | undefined) => (ms === null || ms === undefined ? null : new Date(Number(ms)).toISOString());
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function parseList(text: unknown): string[] {
	if (typeof text !== "string") return [];
	try {
		const parsed = JSON.parse(text) as unknown;
		return Array.isArray(parsed) ? parsed.filter((g): g is string => typeof g === "string") : [];
	} catch {
		return [];
	}
}

async function tableExists(db: FleetDb, name: string): Promise<boolean> {
	return (await db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?", [name])).length > 0;
}

/**
 * Plans/37 v2: `exec` is now a fixed built-in role (fleet:exec, remote exec). A custom role someone made with that name
 * before must not silently become it (its keys and users would get remote exec): it is renamed `exec-custom-<date>`,
 * with every key and user holding it, and logged loudly.
 */
async function renameCustomExec(db: FleetDb, clock: () => number, log: (line: string) => void): Promise<void> {
	if (!(await db.first("SELECT 1 AS found FROM roles WHERE name = 'exec'"))) return;
	const now = clock();
	const day = new Date(now).toISOString().slice(0, 10).replaceAll("-", "");
	// Only scan api_keys when it already has its roles column (older databases get it later, in KeyStore.open).
	const keysTable = (await tableExists(db, "api_keys")) && (await db.all<{ name: string }>("PRAGMA table_info(api_keys)")).some((c) => c.name === "roles");
	// Everything inside one transaction: two backends starting at once (a rolling deploy) rename it once; the second sees
	// no "exec" row, moves nobody and logs nothing.
	const moved = await db.transaction((tx) => {
		let name = `exec-custom-${day}`;
		for (let n = 2; tx.all("SELECT 1 AS found FROM roles WHERE name = ?", [name]).length; n++) name = `exec-custom-${day}-${n}`;
		if (tx.run("UPDATE roles SET name = ?, updated_at = ? WHERE name = 'exec'", [name, now]).changes !== 1) return null;
		const rename = (list: string) => {
			const roles = JSON.parse(list) as unknown;
			return Array.isArray(roles) && roles.includes("exec") ? JSON.stringify(roles.map((r) => (r === "exec" ? name : r))) : undefined;
		};
		let users = 0;
		let keys = 0;
		for (const u of tx.all<{ user_id: number; roles: string }>("SELECT user_id, roles FROM users WHERE roles LIKE '%\"exec\"%'")) {
			const next = rename(u.roles);
			if (next) users += tx.run("UPDATE users SET roles = ? WHERE user_id = ?", [next, u.user_id]).changes;
		}
		if (keysTable)
			for (const k of tx.all<{ id: string; roles: string | null }>("SELECT id, roles FROM api_keys WHERE roles LIKE '%\"exec\"%'")) {
				const next = k.roles ? rename(k.roles) : undefined;
				if (next) keys += tx.run("UPDATE api_keys SET roles = ? WHERE id = ?", [next, k.id]).changes;
			}
		return { name, users, keys };
	});
	if (!moved) return;
	const name = moved.name;
	log(
		`WARNING: a custom role named "exec" existed; "exec" is now the built-in remote exec role (fleet:exec, plans/37). It was renamed "${name}" with the same permissions (${moved.users} user(s) and ${moved.keys} key(s) moved to it), so nobody gained remote exec. Rename it in Access if you like.`,
	);
}

/** A one-time step done (`access_meta`): migrations run once, so removing what they added sticks. */
export async function metaGet(db: FleetDb, key: string): Promise<string | undefined> {
	await db.exec(SCHEMA);
	return (await db.all<{ value: string }>("SELECT value FROM access_meta WHERE key = ?", [key]))[0]?.value;
}
export async function metaSet(db: FleetDb, key: string, value: string): Promise<void> {
	await db.run("INSERT INTO access_meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", [key, value]);
}

/** Checks a permissions array from a request body. */
export function parsePermissions(value: unknown): Permission[] {
	if (!Array.isArray(value) || value.length > 64) throw new RoleError("permissions is an array of permission names", 400);
	const out: Permission[] = [];
	for (const p of value) {
		if (!isPermission(p)) throw new RoleError(`unknown permission ${JSON.stringify(String(p).slice(0, 40))}`, 400);
		if (!out.includes(p)) out.push(p);
	}
	// In the list's order, so answers and audit entries read the same way every time.
	return PERMISSIONS.filter((p) => out.includes(p));
}

export class RoleStore {
	private readonly rows = new Map<string, RoleRow>();

	private constructor(
		private readonly db: FleetDb,
		private readonly clock: () => number,
	) {}

	static async open(db: FleetDb, clock: () => number = Date.now, log: (line: string) => void = console.error): Promise<RoleStore> {
		await db.exec(SCHEMA);
		// The earlier name of this table (unreleased builds of plans/38): copied once, then dropped.
		if (await tableExists(db, "groups")) {
			await db.exec("INSERT OR IGNORE INTO roles (name, description, permissions, created_at, created_by, updated_at) SELECT name, description, permissions, created_at, created_by, updated_at FROM groups; DROP TABLE groups;");
		}
		await renameCustomExec(db, clock, log);
		const store = new RoleStore(db, clock);
		await store.reload();
		return store;
	}

	/** Reads the table again (a deploy's previous server may have changed it while both ran). */
	async reload(): Promise<void> {
		const rows = await this.db.all<RoleRow>("SELECT * FROM roles ORDER BY name LIMIT ?", [ROLES_MAX + BUILTIN_NAMES.length]);
		this.rows.clear();
		for (const r of rows) {
			// A stored row named like a fixed built-in (admin, fleet) is ignored: those never change.
			if (BUILTIN_ROLES.some((b) => b.name === r.name && !b.editable)) continue;
			this.rows.set(r.name, { ...r, created_at: Number(r.created_at), updated_at: Number(r.updated_at) });
		}
	}

	private customCount(): number {
		return [...this.rows.keys()].filter((n) => !BUILTIN_NAMES.includes(n)).length;
	}

	has(name: string): boolean {
		return BUILTIN_NAMES.includes(name) || this.rows.has(name);
	}

	private def(r: RoleRow, builtIn?: RoleDef): RoleInfo {
		return {
			name: r.name,
			description: builtIn ? builtIn.description : r.description,
			permissions: parseList(r.permissions).filter(isPermission),
			builtIn: Boolean(builtIn),
			editable: true,
			createdAt: builtIn ? null : iso(r.created_at),
			createdBy: builtIn ? null : r.created_by,
			updatedAt: iso(r.updated_at),
		};
	}

	get(name: string): RoleInfo | undefined {
		const builtIn = BUILTIN_ROLES.find((g) => g.name === name);
		const row = this.rows.get(name);
		if (builtIn) return row && builtIn.editable ? this.def(row, builtIn) : { ...builtIn, createdAt: null, createdBy: null, updatedAt: null };
		return row ? this.def(row) : undefined;
	}

	/** Built-in roles first (in their fixed order), then custom ones by name. */
	list(): RoleInfo[] {
		const custom = [...this.rows.values()].filter((r) => !BUILTIN_NAMES.includes(r.name)).sort((a, b) => a.name.localeCompare(b.name));
		return [...BUILTIN_ROLES.map((g) => this.get(g.name) as RoleInfo), ...custom.map((r) => this.def(r))];
	}

	/** The union of the permissions of these roles (unknown names give nothing). */
	permissionsOf(roles: readonly string[]): Set<Permission> {
		const held = new Set<Permission>();
		for (const name of roles) for (const p of this.get(name)?.permissions ?? []) held.add(p);
		// In the list's order, so answers and audit entries read the same way every time.
		return new Set(PERMISSIONS.filter((p) => held.has(p)));
	}

	/** Checks a roles array from a request body: known names, no duplicates, 1 to ROLES_PER_ENTRY. */
	parseRoles(value: unknown, field = "roles"): string[] {
		if (!Array.isArray(value) || value.length === 0 || value.length > ROLES_PER_ENTRY) throw new RoleError(`${field} is an array of 1 to ${ROLES_PER_ENTRY} role names`, 400);
		const out: string[] = [];
		for (const g of value) {
			if (typeof g !== "string" || !this.has(g)) throw new RoleError(`no role named ${JSON.stringify(String(g).slice(0, 40))}`, 400);
			if (!out.includes(g)) out.push(g);
		}
		return out;
	}

	async create(input: unknown, by: string): Promise<RoleInfo> {
		const b = isObject(input) ? input : {};
		if (typeof b.name !== "string" || !ROLE_NAME.test(b.name)) throw new RoleError("name is 1-32 characters of a-z 0-9 . _ - (starting with a letter or digit)", 400);
		if (BUILTIN_NAMES.includes(b.name)) throw new RoleError(`${b.name} is a built-in role`, 409);
		if (this.rows.has(b.name)) throw new RoleError(`a role named ${b.name} exists`, 409);
		if (this.customCount() >= ROLES_MAX) throw new RoleError(`at most ${ROLES_MAX} custom roles`, 409);
		const description = b.description === undefined ? "" : b.description;
		if (typeof description !== "string" || description.length > DESCRIPTION_MAX) throw new RoleError(`description is text up to ${DESCRIPTION_MAX} characters`, 400);
		const permissions = parsePermissions(b.permissions);
		const now = this.clock();
		const row: RoleRow = { name: b.name, description, permissions: JSON.stringify(permissions), created_at: now, created_by: by.slice(0, 120), updated_at: now };
		await this.db.run("INSERT INTO roles (name, description, permissions, created_at, created_by, updated_at) VALUES (?, ?, ?, ?, ?, ?)", [row.name, row.description, row.permissions, row.created_at, row.created_by, row.updated_at]);
		this.rows.set(row.name, row);
		return this.def(row);
	}

	/**
	 * Changes a role's permissions (and a custom role's description). admin and fleet are fixed; the other built-in roles
	 * take new permissions (their description stays). Returns before and after.
	 */
	async update(name: string, input: unknown, by: string): Promise<{ before: RoleInfo; after: RoleInfo }> {
		const builtIn = BUILTIN_ROLES.find((g) => g.name === name);
		if (builtIn && !builtIn.editable) throw new RoleError(`${name} is a built-in role whose permissions are fixed`, 400);
		const before = this.get(name);
		if (!before) throw new RoleError("no such role", 404);
		const b = isObject(input) ? input : {};
		const now = this.clock();
		const row: RoleRow = this.rows.get(name) ?? { name, description: "", permissions: JSON.stringify(before.permissions), created_at: now, created_by: by.slice(0, 120), updated_at: now };
		const next = { ...row };
		if (b.description !== undefined) {
			if (builtIn) throw new RoleError(`${name} is a built-in role: its description is fixed (its permissions may change)`, 400);
			if (typeof b.description !== "string" || b.description.length > DESCRIPTION_MAX) throw new RoleError(`description is text up to ${DESCRIPTION_MAX} characters`, 400);
			next.description = b.description;
		}
		if (b.permissions !== undefined) next.permissions = JSON.stringify(parsePermissions(b.permissions));
		next.updated_at = now;
		await this.db.run(
			"INSERT INTO roles (name, description, permissions, created_at, created_by, updated_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (name) DO UPDATE SET description = excluded.description, permissions = excluded.permissions, updated_at = excluded.updated_at",
			[next.name, next.description, next.permissions, next.created_at, next.created_by, next.updated_at],
		);
		this.rows.set(name, next);
		return { before, after: this.get(name) as RoleInfo };
	}

	async delete(name: string): Promise<RoleInfo> {
		if (BUILTIN_NAMES.includes(name)) throw new RoleError(`${name} is a built-in role: it can't be deleted`, 400);
		const row = this.rows.get(name);
		if (!row) throw new RoleError("no such role", 404);
		await this.db.run("DELETE FROM roles WHERE name = ?", [name]);
		this.rows.delete(name);
		return this.def(row);
	}
}

/** Where a user row came from: the explorer (or `typetorch users`), the CLI's owner sync, a one-time migration. */
export type UserSource = "explorer" | "cli" | "migrated";

export interface UserInfo {
	userId: number;
	roles: string[];
	source: UserSource;
	note: string;
	addedAt: string | null;
	addedBy: string | null;
}

interface UserRow {
	user_id: number;
	roles: string;
	source: string;
	note: string;
	added_at: number;
	added_by: string;
}

export function parseUserId(value: unknown): number | undefined {
	const n = typeof value === "string" && /^\d{1,16}$/.test(value) ? Number(value) : value;
	return typeof n === "number" && Number.isSafeInteger(n) && n > 0 ? n : undefined;
}

const SOURCES: readonly UserSource[] = ["explorer", "cli", "migrated"];

export class UserStore {
	private readonly rows = new Map<number, UserRow>();

	private constructor(
		private readonly db: FleetDb,
		private readonly roles: RoleStore,
		private readonly clock: () => number,
	) {}

	static async open(db: FleetDb, roles: RoleStore, clock: () => number = Date.now): Promise<UserStore> {
		await db.exec(SCHEMA);
		// The earlier name of this table (unreleased builds of plans/38): copied once, then dropped.
		if (await tableExists(db, "members")) {
			await db.exec("INSERT OR IGNORE INTO users (user_id, roles, source, note, added_at, added_by) SELECT user_id, groups, 'explorer', note, added_at, added_by FROM members; DROP TABLE members;");
		}
		const store = new UserStore(db, roles, clock);
		await store.reload();
		return store;
	}

	/** Reads the table again (a deploy's previous server may have changed it while both ran). */
	async reload(): Promise<void> {
		const rows = await this.db.all<UserRow>("SELECT * FROM users ORDER BY added_at LIMIT ?", [USERS_MAX]);
		this.rows.clear();
		for (const r of rows) this.rows.set(Number(r.user_id), { ...r, user_id: Number(r.user_id), added_at: Number(r.added_at) });
	}

	/** A user's roles (none for someone who is not a user). */
	rolesOf(userId: number): string[] {
		return parseList(this.rows.get(userId)?.roles);
	}

	/** What a user holds now (nothing: they can't sign in). */
	permissionsOf(userId: number): Set<Permission> {
		return this.roles.permissionsOf(this.rolesOf(userId));
	}

	/** Every user, newest first. */
	list(): UserInfo[] {
		return [...this.rows.values()].sort((a, b) => b.added_at - a.added_at || a.user_id - b.user_id).map((r) => this.info(r));
	}

	ids(): number[] {
		return [...this.rows.keys()];
	}

	get(userId: number): UserInfo | undefined {
		const row = this.rows.get(userId);
		return row ? this.info(row) : undefined;
	}

	/** Users with this role (a role in use can't be deleted). */
	usersOfRole(name: string): number[] {
		return [...this.rows.values()].filter((r) => parseList(r.roles).includes(name)).map((r) => r.user_id);
	}

	private info(r: UserRow): UserInfo {
		const source = (SOURCES as readonly string[]).includes(r.source) ? (r.source as UserSource) : "explorer";
		return { userId: r.user_id, roles: parseList(r.roles), source, note: r.note, addedAt: iso(r.added_at), addedBy: r.added_by };
	}

	private parseNote(value: unknown): string {
		if (value === undefined || value === null) return "";
		if (typeof value !== "string" || value.length > NOTE_MAX) throw new RoleError(`note is text up to ${NOTE_MAX} characters`, 400);
		return value;
	}

	private async write(row: UserRow): Promise<void> {
		await this.db.run(
			"INSERT INTO users (user_id, roles, source, note, added_at, added_by) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (user_id) DO UPDATE SET roles = excluded.roles, note = excluded.note",
			[row.user_id, row.roles, row.source, row.note, row.added_at, row.added_by],
		);
		this.rows.set(row.user_id, row);
	}

	async add(input: unknown, by: string): Promise<UserInfo> {
		const b = isObject(input) ? input : {};
		const userId = parseUserId(b.userId);
		if (userId === undefined) throw new RoleError("userId is a Roblox UserId (a positive whole number)", 400);
		if (this.rows.has(userId)) throw new RoleError("this user exists already: edit their roles instead", 409);
		if (this.rows.size >= USERS_MAX) throw new RoleError(`at most ${USERS_MAX} users`, 409);
		const roles = this.roles.parseRoles(b.roles);
		const note = this.parseNote(b.note);
		const row: UserRow = { user_id: userId, roles: JSON.stringify(roles), source: "explorer", note, added_at: this.clock(), added_by: by.slice(0, 120) };
		await this.write(row);
		return this.info(row);
	}

	/** Changes a user's roles (1 or more: to take all access away, remove the user) and / or note. */
	async update(userId: number, input: unknown): Promise<{ before: UserInfo; after: UserInfo }> {
		const row = this.rows.get(userId);
		if (!row) throw new RoleError("no such user", 404);
		const b = isObject(input) ? input : {};
		const before = this.info(row);
		const next = { ...row };
		if (b.roles !== undefined) {
			if (Array.isArray(b.roles) && b.roles.length === 0) throw new RoleError("a user has at least one role: to take all access away, remove the user", 400);
			next.roles = JSON.stringify(this.roles.parseRoles(b.roles));
		}
		if (b.note !== undefined) next.note = this.parseNote(b.note);
		await this.write(next);
		return { before, after: this.info(next) };
	}

	async remove(userId: number): Promise<UserInfo> {
		const row = this.rows.get(userId);
		if (!row) throw new RoleError("no such user", 404);
		await this.db.run("DELETE FROM users WHERE user_id = ?", [userId]);
		this.rows.delete(userId);
		return this.info(row);
	}

	/**
	 * Gives a user a role (the CLI's owner sync, a migration): adds the user when new (skipped past USERS_MAX). Returns
	 * whether anything changed.
	 */
	async grant(userId: number, role: string, source: UserSource, by: string): Promise<boolean> {
		const row = this.rows.get(userId);
		if (row) {
			const roles = parseList(row.roles);
			if (roles.includes(role)) return false;
			await this.write({ ...row, roles: JSON.stringify([...roles, role].slice(0, ROLES_PER_ENTRY)) });
			return true;
		}
		if (this.rows.size >= USERS_MAX) return false;
		await this.write({ user_id: userId, roles: JSON.stringify([role]), source, note: "", added_at: this.clock(), added_by: by.slice(0, 120) });
		return true;
	}

	/** Takes a role away (the CLI's owner sync); a user left with no role is removed. Returns whether anything changed. */
	async revokeRole(userId: number, role: string): Promise<boolean> {
		const row = this.rows.get(userId);
		if (!row) return false;
		const roles = parseList(row.roles);
		if (!roles.includes(role)) return false;
		const rest = roles.filter((r) => r !== role);
		if (rest.length === 0) {
			await this.db.run("DELETE FROM users WHERE user_id = ?", [userId]);
			this.rows.delete(userId);
		} else await this.write({ ...row, roles: JSON.stringify(rest) });
		return true;
	}
}
