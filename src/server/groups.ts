/**
 * Groups and members (plans/38), in the fleet SQLite file next to `api_keys`:
 *
 *   groups  (name PK, description, permissions TEXT JSON, created_at, created_by, updated_at)  custom groups only
 *   members (user_id PK, groups TEXT JSON, source, note, added_at, added_by)                      rows added in the explorer
 *
 * The built-in groups (permissions.ts) are not stored: they are code, so they never drift. Members come from three
 * sources: `explorer` rows are stored here; `settings` rows are the owners of the CLI's access list (access.json, group
 * admin) and `env` rows are the Viewers setting (TYPETORCH_WEB_VIEWERS or the General tab, group viewer). Those two are
 * derived on every read, so the CLI and the setting stay where they are managed, and the Members tab shows them
 * read-only. A user's groups are the union over the sources.
 */
import type { FleetDb } from "../fleet/db.ts";
import { BUILTIN_GROUPS, BUILTIN_NAMES, isPermission, PERMISSIONS, type GroupDef, type Permission } from "./permissions.ts";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS groups (name TEXT PRIMARY KEY, description TEXT NOT NULL, permissions TEXT NOT NULL, created_at INTEGER NOT NULL, created_by TEXT NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS members (user_id INTEGER PRIMARY KEY, groups TEXT NOT NULL, source TEXT NOT NULL, note TEXT NOT NULL DEFAULT '', added_at INTEGER NOT NULL, added_by TEXT NOT NULL);
`;

export const GROUP_NAME = /^[a-z0-9][a-z0-9._-]{0,31}$/;
/** Custom groups a backend keeps. */
export const GROUPS_MAX = 100;
/** Members added in the explorer. */
export const MEMBERS_MAX = 1000;
/** Groups one key or member may be in. */
export const GROUPS_PER_ENTRY = 16;
const DESCRIPTION_MAX = 200;
const NOTE_MAX = 200;

export class GroupError extends Error {
	constructor(
		message: string,
		readonly status: 400 | 403 | 404 | 409,
	) {
		super(message);
	}
}

export interface GroupInfo extends GroupDef {
	createdAt: string | null;
	createdBy: string | null;
	updatedAt: string | null;
}

interface GroupRow {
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

/** Checks a permissions array from a request body. */
export function parsePermissions(value: unknown): Permission[] {
	if (!Array.isArray(value) || value.length > 64) throw new GroupError("permissions is an array of permission names", 400);
	const out: Permission[] = [];
	for (const p of value) {
		if (!isPermission(p)) throw new GroupError(`unknown permission ${JSON.stringify(String(p).slice(0, 40))}`, 400);
		if (!out.includes(p)) out.push(p);
	}
	return out;
}

export class GroupStore {
	private readonly custom = new Map<string, GroupRow>();

	private constructor(
		private readonly db: FleetDb,
		private readonly clock: () => number,
	) {}

	static async open(db: FleetDb, clock: () => number = Date.now): Promise<GroupStore> {
		await db.exec(SCHEMA);
		const store = new GroupStore(db, clock);
		for (const r of await db.all<GroupRow>("SELECT * FROM groups ORDER BY name LIMIT ?", [GROUPS_MAX])) store.custom.set(r.name, { ...r, created_at: Number(r.created_at), updated_at: Number(r.updated_at) });
		return store;
	}

	has(name: string): boolean {
		return BUILTIN_NAMES.includes(name) || this.custom.has(name);
	}

	private customDef(r: GroupRow): GroupInfo {
		return { name: r.name, description: r.description, permissions: parseList(r.permissions).filter(isPermission), builtIn: false, createdAt: iso(r.created_at), createdBy: r.created_by, updatedAt: iso(r.updated_at) };
	}

	get(name: string): GroupInfo | undefined {
		const builtIn = BUILTIN_GROUPS.find((g) => g.name === name);
		if (builtIn) return { ...builtIn, createdAt: null, createdBy: null, updatedAt: null };
		const row = this.custom.get(name);
		return row ? this.customDef(row) : undefined;
	}

	/** Built-in groups first (in their fixed order), then custom ones by name. */
	list(): GroupInfo[] {
		return [...BUILTIN_GROUPS.map((g) => this.get(g.name) as GroupInfo), ...[...this.custom.values()].sort((a, b) => a.name.localeCompare(b.name)).map((r) => this.customDef(r))];
	}

	/** The union of the permissions of these groups (unknown names give nothing). */
	permissionsOf(groups: readonly string[]): Set<Permission> {
		const held = new Set<Permission>();
		for (const name of groups) for (const p of this.get(name)?.permissions ?? []) held.add(p);
		// In the list's order, so answers and audit entries read the same way every time.
		return new Set(PERMISSIONS.filter((p) => held.has(p)));
	}

	/** Checks a groups array from a request body: known names, no duplicates, at most GROUPS_PER_ENTRY. */
	parseGroups(value: unknown, field = "groups"): string[] {
		if (!Array.isArray(value) || value.length === 0 || value.length > GROUPS_PER_ENTRY) throw new GroupError(`${field} is an array of 1 to ${GROUPS_PER_ENTRY} group names`, 400);
		const out: string[] = [];
		for (const g of value) {
			if (typeof g !== "string" || !this.has(g)) throw new GroupError(`no group named ${JSON.stringify(String(g).slice(0, 40))}`, 400);
			if (!out.includes(g)) out.push(g);
		}
		return out;
	}

	async create(input: unknown, by: string): Promise<GroupInfo> {
		const b = isObject(input) ? input : {};
		if (typeof b.name !== "string" || !GROUP_NAME.test(b.name)) throw new GroupError("name is 1-32 characters of a-z 0-9 . _ - (starting with a letter or digit)", 400);
		if (BUILTIN_NAMES.includes(b.name)) throw new GroupError(`${b.name} is a built-in group`, 409);
		if (this.custom.has(b.name)) throw new GroupError(`a group named ${b.name} exists`, 409);
		if (this.custom.size >= GROUPS_MAX) throw new GroupError(`at most ${GROUPS_MAX} custom groups`, 409);
		const description = b.description === undefined ? "" : b.description;
		if (typeof description !== "string" || description.length > DESCRIPTION_MAX) throw new GroupError(`description is text up to ${DESCRIPTION_MAX} characters`, 400);
		const permissions = parsePermissions(b.permissions);
		const now = this.clock();
		const row: GroupRow = { name: b.name, description, permissions: JSON.stringify(permissions), created_at: now, created_by: by.slice(0, 120), updated_at: now };
		await this.db.run("INSERT INTO groups (name, description, permissions, created_at, created_by, updated_at) VALUES (?, ?, ?, ?, ?, ?)", [row.name, row.description, row.permissions, row.created_at, row.created_by, row.updated_at]);
		this.custom.set(row.name, row);
		return this.customDef(row);
	}

	/** Changes a custom group's description and / or permissions. Returns before and after. */
	async update(name: string, input: unknown): Promise<{ before: GroupInfo; after: GroupInfo }> {
		if (BUILTIN_NAMES.includes(name)) throw new GroupError(`${name} is a built-in group: its permissions are fixed`, 400);
		const row = this.custom.get(name);
		if (!row) throw new GroupError("no such group", 404);
		const b = isObject(input) ? input : {};
		const before = this.customDef(row);
		const next = { ...row };
		if (b.description !== undefined) {
			if (typeof b.description !== "string" || b.description.length > DESCRIPTION_MAX) throw new GroupError(`description is text up to ${DESCRIPTION_MAX} characters`, 400);
			next.description = b.description;
		}
		if (b.permissions !== undefined) next.permissions = JSON.stringify(parsePermissions(b.permissions));
		next.updated_at = this.clock();
		await this.db.run("UPDATE groups SET description = ?, permissions = ?, updated_at = ? WHERE name = ?", [next.description, next.permissions, next.updated_at, name]);
		this.custom.set(name, next);
		return { before, after: this.customDef(next) };
	}

	async delete(name: string): Promise<GroupInfo> {
		if (BUILTIN_NAMES.includes(name)) throw new GroupError(`${name} is a built-in group: it can't be deleted`, 400);
		const row = this.custom.get(name);
		if (!row) throw new GroupError("no such group", 404);
		await this.db.run("DELETE FROM groups WHERE name = ?", [name]);
		this.custom.delete(name);
		return this.customDef(row);
	}
}

export type MemberSource = "explorer" | "settings" | "env";

export interface MemberInfo {
	userId: number;
	groups: string[];
	source: MemberSource;
	note: string;
	addedAt: string | null;
	addedBy: string | null;
	/** Rows of the access list and the Viewers setting are managed there. */
	readOnly: boolean;
}

interface MemberRow {
	user_id: number;
	groups: string;
	source: string;
	note: string;
	added_at: number;
	added_by: string;
}

/** The derived rows: the owners (access.json) and the viewers (the Viewers setting). */
export interface MemberSources {
	owners(): readonly number[];
	viewers(): readonly number[];
}

export function parseUserId(value: unknown): number | undefined {
	const n = typeof value === "string" && /^\d{1,16}$/.test(value) ? Number(value) : value;
	return typeof n === "number" && Number.isSafeInteger(n) && n > 0 ? n : undefined;
}

export class MemberStore {
	private readonly rows = new Map<number, MemberRow>();

	private constructor(
		private readonly db: FleetDb,
		private readonly groups: GroupStore,
		private readonly sources: MemberSources,
		private readonly clock: () => number,
	) {}

	static async open(db: FleetDb, groups: GroupStore, sources: MemberSources, clock: () => number = Date.now): Promise<MemberStore> {
		await db.exec(SCHEMA);
		const store = new MemberStore(db, groups, sources, clock);
		for (const r of await db.all<MemberRow>("SELECT * FROM members ORDER BY added_at LIMIT ?", [MEMBERS_MAX])) store.rows.set(Number(r.user_id), { ...r, user_id: Number(r.user_id), added_at: Number(r.added_at) });
		return store;
	}

	/** Every group a Roblox user is in, over every source. */
	groupsOf(userId: number): string[] {
		const out: string[] = [];
		const add = (g: string) => {
			if (!out.includes(g)) out.push(g);
		};
		if (this.sources.owners().includes(userId)) add("admin");
		if (this.sources.viewers().includes(userId)) add("viewer");
		for (const g of parseList(this.rows.get(userId)?.groups)) add(g);
		return out;
	}

	/** Whether any group of a user still exists with any permission: a user with none can't sign in. */
	permissionsOf(userId: number): Set<Permission> {
		return this.groups.permissionsOf(this.groupsOf(userId));
	}

	/** One row per user and source: explorer rows first (newest first), then the owners, then the viewers. */
	list(): MemberInfo[] {
		const stored = [...this.rows.values()].sort((a, b) => b.added_at - a.added_at).map((r) => this.info(r));
		const derived = (ids: readonly number[], source: MemberSource, group: string): MemberInfo[] => ids.map((userId) => ({ userId, groups: [group], source, note: "", addedAt: null, addedBy: null, readOnly: true }));
		return [...stored, ...derived(this.sources.owners(), "settings", "admin"), ...derived(this.sources.viewers(), "env", "viewer")];
	}

	get(userId: number): MemberInfo | undefined {
		const row = this.rows.get(userId);
		return row ? this.info(row) : undefined;
	}

	/** Groups that stored rows use (a group in use can't be deleted). */
	usersOfGroup(name: string): number[] {
		return [...this.rows.values()].filter((r) => parseList(r.groups).includes(name)).map((r) => r.user_id);
	}

	private info(r: MemberRow): MemberInfo {
		return { userId: r.user_id, groups: parseList(r.groups), source: "explorer", note: r.note, addedAt: iso(r.added_at), addedBy: r.added_by, readOnly: false };
	}

	private parseNote(value: unknown): string {
		if (value === undefined || value === null) return "";
		if (typeof value !== "string" || value.length > NOTE_MAX) throw new GroupError(`note is text up to ${NOTE_MAX} characters`, 400);
		return value;
	}

	async add(input: unknown, by: string): Promise<MemberInfo> {
		const b = isObject(input) ? input : {};
		const userId = parseUserId(b.userId);
		if (userId === undefined) throw new GroupError("userId is a Roblox UserId (a positive whole number)", 400);
		if (this.rows.has(userId)) throw new GroupError("this user is a member already: edit their groups instead", 409);
		if (this.rows.size >= MEMBERS_MAX) throw new GroupError(`at most ${MEMBERS_MAX} members`, 409);
		const groups = this.groups.parseGroups(b.groups);
		const note = this.parseNote(b.note);
		const row: MemberRow = { user_id: userId, groups: JSON.stringify(groups), source: "explorer", note, added_at: this.clock(), added_by: by.slice(0, 120) };
		await this.db.run("INSERT INTO members (user_id, groups, source, note, added_at, added_by) VALUES (?, ?, ?, ?, ?, ?)", [row.user_id, row.groups, row.source, row.note, row.added_at, row.added_by]);
		this.rows.set(userId, row);
		return this.info(row);
	}

	async update(userId: number, input: unknown): Promise<{ before: MemberInfo; after: MemberInfo }> {
		const row = this.rows.get(userId);
		if (!row) throw new GroupError(this.derivedNote(userId) ?? "no such member", this.derivedNote(userId) ? 400 : 404);
		const b = isObject(input) ? input : {};
		const before = this.info(row);
		const next = { ...row };
		if (b.groups !== undefined) next.groups = JSON.stringify(this.groups.parseGroups(b.groups));
		if (b.note !== undefined) next.note = this.parseNote(b.note);
		await this.db.run("UPDATE members SET groups = ?, note = ? WHERE user_id = ?", [next.groups, next.note, userId]);
		this.rows.set(userId, next);
		return { before, after: this.info(next) };
	}

	async remove(userId: number): Promise<MemberInfo> {
		const row = this.rows.get(userId);
		if (!row) throw new GroupError(this.derivedNote(userId) ?? "no such member", this.derivedNote(userId) ? 400 : 404);
		await this.db.run("DELETE FROM members WHERE user_id = ?", [userId]);
		this.rows.delete(userId);
		return this.info(row);
	}

	/** Why a user without a stored row can't be changed here (they come from the access list or the Viewers setting). */
	private derivedNote(userId: number): string | undefined {
		if (this.sources.owners().includes(userId)) return "this owner comes from the CLI's access list (typetorch settings): change it there";
		if (this.sources.viewers().includes(userId)) return "this viewer comes from the Viewers setting (TYPETORCH_WEB_VIEWERS or the General tab): change it there";
		return undefined;
	}
}
