/**
 * POST /v1/admin/keys/<id>/regenerate: a new secret for a key with its name, roles and expiry; the old value stops at once or
 * after keepOldHours (never later than its own expiry), with its sessions and app tokens; who may; a key saved from the
 * environment, over restarts with the variable still set; the key limits. Every token and key is made up.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openSqlite } from "../src/fleet/db.ts";
import { startApp } from "../src/server/app.ts";
import { loadConfig } from "../src/server/config.ts";
import { KEYS_MAX, KeyStore, ROWS_MAX } from "../src/server/keys.ts";
import { RoleStore } from "../src/server/roles.ts";
import { ADMIN, API, asJson, bearer, cookieOf, harness, T0, type Harness } from "./harness.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const XT = { "x-typetorch": "1", "content-type": "application/json" };
const KEY = /^ttk_[0-9a-z]{10}_[A-Za-z0-9_-]{43}$/;
const init = (method: string, token: string, body?: unknown): RequestInit => ({ method, headers: { "content-type": "application/json", ...bearer(token) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });

describe("regenerate a key", () => {
	let h: Harness;
	let n = 0;
	const ip = () => `10.88.${Math.floor(++n / 250)}.${(n % 250) + 1}`;
	const call = (method: string, path: string, token = ADMIN, body?: unknown) => h.call(path, { ...init(method, token, body), ip: ip() });
	const create = async (name: string, roles: string[], extra: object = {}) => asJson(await call("POST", "/v1/admin/keys", ADMIN, { name, roles, ...extra }));
	const regenerate = (id: string, body: unknown = {}, token = ADMIN) => call("POST", `/v1/admin/keys/${id}/regenerate`, token, body);
	const works = async (key: string) => (await h.call("/v1/auth/check", { headers: bearer(key), ip: ip() })).status === 200;
	const listed = async (id: string, all = true) => ((await asJson(await call("GET", `/v1/admin/keys${all ? "?all=1" : ""}`))).keys as Record<string, any>[]).find((k) => k.id === id);

	beforeAll(async () => {
		h = await harness();
	});
	afterAll(() => h.close());

	test("a new secret with the same name, roles and expiry; the old one stops at once; the secret is nowhere else", async () => {
		const old = await create("bot", ["support", "viewer"], { expiresDays: 30 });
		h.setNow(T0 + 5 * DAY);
		const res = await regenerate(old.id);
		expect(res.status).toBe(201);
		expect(res.headers.get("cache-control")).toBe("no-store");
		const made = await asJson(res);
		expect(made.key).toMatch(KEY);
		expect(made.key.startsWith(`ttk_${made.id}_`)).toBe(true);
		expect(made.id).not.toBe(old.id);
		expect(made).toMatchObject({ name: "bot", roles: old.roles, permissions: old.permissions, expiresAt: old.expiresAt, createdAt: new Date(h.now()).toISOString() });
		expect(made.replaced).toEqual({ id: old.id, name: "bot", stopsAt: new Date(h.now()).toISOString() });
		expect(made.note).toBeUndefined();
		expect(await works(old.key)).toBe(false);
		expect(await works(made.key)).toBe(true);
		expect(await listed(old.id, false)).toBeUndefined();
		expect(await listed(old.id)).toMatchObject({ revokedAt: made.replaced.stopsAt, replacedBy: made.id });
		expect((await listed(made.id, false))?.replacedBy).toBeUndefined();
		const audit = await asJson(await call("GET", "/v1/admin/audit?action=keys.regenerate"));
		expect(audit.entries[0]).toMatchObject({ outcome: "ok", details: { id: made.id, name: "bot", replaced: old.id, oldStopsAt: made.replaced.stopsAt } });
		const secret = made.key.slice(15);
		const db = await openSqlite(join(h.dir, "fleet.sqlite"));
		const rows = JSON.stringify(await db.all("SELECT * FROM api_keys"));
		await db.close();
		for (const text of [rows, JSON.stringify(audit), h.logs.join("\n"), JSON.stringify(await listed(made.id))]) expect(text).not.toContain(secret);
		h.setNow(T0);
	});

	test("keepOldHours: both work until then; the list says so; the name stays taken once; the old one can't be regenerated again", async () => {
		const old = await create("graced", ["viewer"]);
		const made = await asJson(await regenerate(old.id, { keepOldHours: 24 }));
		const stopsAt = new Date(T0 + DAY).toISOString();
		expect(made).toMatchObject({ expiresAt: null, replaced: { id: old.id, stopsAt } });
		expect([await works(old.key), await works(made.key)]).toEqual([true, true]);
		expect(await listed(old.id, false)).toMatchObject({ replacedBy: made.id, expiresAt: stopsAt, revokedAt: null });
		const again = await regenerate(old.id);
		expect(again.status).toBe(409);
		expect((await asJson(again)).error).toContain(made.id);
		expect(await works(old.key)).toBe(true);
		expect((await call("POST", "/v1/admin/keys", ADMIN, { name: "graced", roles: ["viewer"] })).status).toBe(409);
		// A second regenerate, of the new one; the first old value keeps its own time.
		const third = await asJson(await regenerate(made.id));
		expect([await works(old.key), await works(made.key), await works(third.key)]).toEqual([true, false, true]);
		// With the newest revoked, the name is free although the first old value still works.
		expect((await call("DELETE", `/v1/admin/keys/${third.id}`)).status).toBe(200);
		expect((await call("POST", "/v1/admin/keys", ADMIN, { name: "graced", roles: ["viewer"] })).status).toBe(201);
		// The old value can be ended sooner.
		expect((await call("DELETE", `/v1/admin/keys/${old.id}`)).status).toBe(200);
		expect(await works(old.key)).toBe(false);
		// Or ends on its own.
		const other = await create("graced-2", ["viewer"]);
		const next = await asJson(await regenerate(other.id, { keepOldHours: 1 }));
		h.setNow(T0 + HOUR);
		expect([await works(other.key), await works(next.key)]).toEqual([false, true]);
		expect(await listed(other.id, false)).toBeUndefined();
		h.setNow(T0);
	});

	test("an older build after a rollback sees the same ends (its role and expires_at columns)", async () => {
		const old = await create("rolled", ["support"]);
		const made = await asJson(await regenerate(old.id, { keepOldHours: 3 }));
		const viewer = await create("rolled-viewer", ["viewer"]);
		const madeViewer = await asJson(await regenerate(viewer.id, { keepOldHours: 3 }));
		const db = await openSqlite(join(h.dir, "fleet.sqlite"));
		const legacy = async (id: string) => await db.first("SELECT role, expires_at FROM api_keys WHERE id = ?", [id]);
		expect(await legacy(old.id)).toEqual({ role: "support", expires_at: T0 + 3 * HOUR });
		expect(await legacy(made.id)).toEqual({ role: "support", expires_at: null });
		// No old role fits a viewer: refused there (expired in 1970), never revived by the grace time.
		for (const id of [viewer.id, madeViewer.id]) expect(await legacy(id)).toEqual({ role: "lookup", expires_at: 1 });
		await db.close();
	});

	test("the old value's time is never lengthened past its own expiry", async () => {
		const old = await create("short", ["viewer"], { expiresDays: 1 });
		const made = await asJson(await regenerate(old.id, { keepOldHours: 168 }));
		expect(made.expiresAt).toBe(old.expiresAt);
		expect(made.replaced.stopsAt).toBe(old.expiresAt);
		expect((await listed(old.id))?.expiresAt).toBe(old.expiresAt);
	});

	test("bad input, unknown, revoked and expired keys; nothing changes", async () => {
		const k = await create("checks", ["viewer"], { expiresDays: 1 });
		for (const bad of [-1, 169, 1.5, "1", true]) expect((await regenerate(k.id, { keepOldHours: bad })).status).toBe(400);
		for (const bad of [[], "x", null]) expect((await regenerate(k.id, bad)).status).toBe(400);
		expect((await h.call(`/v1/admin/keys/${k.id}/regenerate`, { method: "POST", headers: bearer(ADMIN) })).status).toBe(415);
		expect((await call("GET", `/v1/admin/keys/${k.id}/regenerate`)).status).toBe(405);
		expect((await regenerate("zzzzzzzzzz")).status).toBe(404);
		expect((await regenerate("env:admin")).status).toBe(400);
		expect(await works(k.key)).toBe(true);
		h.setNow(T0 + DAY);
		expect((await regenerate(k.id)).status).toBe(409);
		h.setNow(T0);
		expect((await call("DELETE", `/v1/admin/keys/${k.id}`)).status).toBe(200);
		expect((await regenerate(k.id)).status).toBe(409);
	});

	test("two at once: one new key", async () => {
		const k = await create("racing", ["viewer"]);
		const all = await Promise.all([regenerate(k.id), regenerate(k.id), regenerate(k.id)]);
		expect(all.map((r) => r.status).sort()).toEqual([201, 409, 409]);
		const active = ((await asJson(await call("GET", "/v1/admin/keys"))).keys as { name: string }[]).filter((x) => x.name === "racing");
		expect(active).toHaveLength(1);
	});

	test("who may: access:manage, and every permission of the key", async () => {
		expect((await call("POST", "/v1/admin/roles", ADMIN, { name: "key-managers", permissions: ["access:manage", "explorer:read"] })).status).toBe(201);
		const manager = await create("manager", ["key-managers"]);
		const viewer = await create("a-viewer", ["viewer"]);
		const admin = await create("an-admin", ["admin"]);
		expect(await asJson(await regenerate(manager.id, {}, viewer.key))).toEqual({ error: "forbidden", need: "access:manage" });
		const up = await regenerate(admin.id, {}, manager.key);
		expect(up.status).toBe(403);
		expect(JSON.stringify(await asJson(up))).not.toContain("ttk_");
		expect(await works(admin.key)).toBe(true);
		expect((await regenerate(admin.id, {}, API)).status).toBe(401);
		const audit = await asJson(await call("GET", "/v1/admin/audit?action=keys.regenerate"));
		expect(audit.entries.some((e: { outcome: string; details: { id?: string } }) => e.outcome === "refused" && e.details.id === admin.id)).toBe(true);
	});

	test("your own key: only with keepOldHours, so a lost answer locks nobody out; a pasted-key session too", async () => {
		const me = await create("myself", ["admin"]);
		const refused = await regenerate(me.id, {}, me.key);
		expect(refused.status).toBe(403);
		expect((await asJson(refused)).error).toContain("keepOldHours");
		const login = await h.call("/v1/auth/login", { method: "POST", body: JSON.stringify({ token: me.key }), headers: XT, ip: ip() });
		const cookie = { cookie: cookieOf(login) as string, ...XT };
		expect((await h.call(`/v1/admin/keys/${me.id}/regenerate`, { method: "POST", body: "{}", headers: cookie, ip: ip() })).status).toBe(403);
		const lost = await asJson(await regenerate(me.id, { keepOldHours: 1 }, me.key));
		expect(await works(me.key)).toBe(true);
		// The answer got lost: the old value, still working, regenerates the new key.
		const found = await asJson(await regenerate(lost.id, {}, me.key));
		expect([await works(lost.key), await works(found.key)]).toEqual([false, true]);
	});

	test("sessions and app tokens made with the old key end when it does", async () => {
		const open = async (name: string, hours: number) => {
			const key = await create(name, ["admin"]);
			const login = await h.call("/v1/auth/login", { method: "POST", body: JSON.stringify({ token: key.key }), headers: XT, ip: ip() });
			const minted = await asJson(await h.call("/v1/auth/mobile/token", { method: "POST", body: JSON.stringify({ device: "x" }), headers: { "content-type": "application/json", ...bearer(key.key) }, ip: ip() }));
			const session = async () => (await h.call("/v1/fleet/servers", { headers: { cookie: cookieOf(login) as string, ...XT }, ip: ip() })).status;
			const app = async () => (await h.call("/v1/fleet/servers", { headers: bearer(minted.token), ip: ip() })).status;
			expect([await session(), await app()]).toEqual([200, 200]);
			expect((await regenerate(key.id, { keepOldHours: hours })).status).toBe(201);
			return async () => [await session(), await app()];
		};
		expect(await (await open("ends-now", 0))()).toEqual([401, 401]);
		const later = await open("ends-later", 2);
		expect(await later()).toEqual([200, 200]);
		h.setNow(T0 + 2 * HOUR);
		expect(await later()).toEqual([401, 401]);
		h.setNow(T0);
	});
});

describe("keys saved from the environment, over restarts", () => {
	const dirs: string[] = [];
	afterAll(() => {
		for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
	});
	const dataDir = () => {
		const dir = mkdtempSync(join(tmpdir(), "tt-regenerate-"));
		dirs.push(dir);
		return dir;
	};
	async function start(dir: string, env: Record<string, string>, now = T0) {
		const logs: string[] = [];
		const config = loadConfig([], { TYPETORCH_DATA_DIR: dir, PORT: "0", TYPETORCH_MEMORY_LIMIT: "256MB", TYPETORCH_EXPLORER: "off", TYPETORCH_CENTRAL_LOGIN: "off", TYPETORCH_PARTS: "fleet", ...env });
		const app = await startApp(config, { clock: () => now, manualJobs: true, log: (l) => logs.push(l) });
		const call = (path: string, i: RequestInit = {}) => app.handle(new Request(`http://backend.test${path}`, i), "127.0.0.1");
		const keys = async (token: string) => (await asJson(await call("/v1/admin/keys?all=1", { headers: bearer(token) }))).keys as Record<string, any>[];
		return {
			logs,
			keys,
			call,
			envId: async (token: string, origin: string) => ((await keys(token)).find((k) => k.origin === origin) as { id: string }).id,
			admin: async (token: string) => (await call("/v1/admin/settings", { headers: bearer(token) })).status,
			ingest: async (token: string) => (await call("/v1/fleet/alert", init("POST", token, { level: "info", code: "regen", message: "m", j: "job-1" }))).status,
			regenerate: async (id: string, token: string, body: object = {}) => asJson(await call(`/v1/admin/keys/${id}/regenerate`, init("POST", token, body))),
			stop: () => app.stop(),
		};
	}

	test("the admin key: an ordinary key named admin; the old value, still set, never comes back; the way-in warning stays right", async () => {
		const dir = dataDir();
		const env = { TYPETORCH_ADMIN_TOKEN: ADMIN, TYPETORCH_API_KEY: API };
		let s = await start(dir, env);
		const oldId = await s.envId(ADMIN, "env:admin");
		// The only admin key, regenerating itself: with time to switch.
		expect((await s.call(`/v1/admin/keys/${oldId}/regenerate`, init("POST", ADMIN, {}))).status).toBe(403);
		const made = await s.regenerate(oldId, ADMIN, { keepOldHours: 2 });
		// Plans/37 v2: the env key's remote exec came from its origin; the new key keeps it as the exec role.
		expect(made).toMatchObject({ name: "admin", roles: ["admin", "exec"], replaced: { id: oldId, name: "admin (from env)", origin: "env:admin", env: "TYPETORCH_ADMIN_TOKEN" } });
		expect(made.note).toContain("TYPETORCH_ADMIN_TOKEN");
		expect(made.note).not.toContain("ttk_");
		expect((await s.keys(made.key)).find((k) => k.id === made.id)?.origin).toBeUndefined();
		// The last lasting way in can't be revoked by the value that is about to stop.
		expect((await s.call(`/v1/admin/keys/${made.id}`, init("DELETE", ADMIN))).status).toBe(409);
		expect((await s.call(`/v1/admin/keys/${made.id}`, init("PATCH", ADMIN, { roles: ["viewer"] }))).status).toBe(409);
		await s.stop();

		// Restart inside the two hours, the variable unchanged: still the same key, same end.
		s = await start(dir, env, T0 + HOUR);
		expect(s.logs.some((l) => l.includes(`TYPETORCH_ADMIN_TOKEN holds the old value of API key ${oldId}, which was regenerated as ${made.id}`) && l.includes("stops working at"))).toBe(true);
		expect(s.logs.some((l) => / saved as API key | revoked: /.test(l))).toBe(false);
		expect([await s.admin(ADMIN), await s.admin(made.key)]).toEqual([200, 200]);
		await s.stop();

		// And after them, twice.
		for (let i = 0; i < 2; i++) {
			s = await start(dir, env, T0 + 2 * HOUR + i);
			expect(s.logs.some((l) => l.includes("TYPETORCH_ADMIN_TOKEN holds the old value") && l.includes("no longer works"))).toBe(true);
			expect(s.logs.join("\n")).not.toContain("no admin user and no admin API key");
			expect(s.logs.some((l) => / saved as API key /.test(l))).toBe(false);
			expect([await s.admin(ADMIN), await s.admin(made.key)]).toEqual([401, 200]);
			expect((await s.keys(made.key)).filter((k) => k.roles.includes("admin"))).toHaveLength(2);
			await s.stop();
		}

		// The variable holding the new key: nothing is saved or revoked.
		s = await start(dir, { ...env, TYPETORCH_ADMIN_TOKEN: made.key }, T0 + 3 * HOUR);
		expect(s.logs.some((l) => / saved as API key |warning: TYPETORCH_ADMIN_TOKEN/.test(l))).toBe(false);
		expect([await s.admin(ADMIN), await s.admin(made.key)]).toEqual([401, 200]);
		await s.stop();
	});

	test("the fleet key, stopped at once: locked out over a restart; the new one works", async () => {
		const dir = dataDir();
		const env = { TYPETORCH_ADMIN_TOKEN: ADMIN, TYPETORCH_API_KEY: API };
		let s = await start(dir, env);
		const made = await s.regenerate(await s.envId(ADMIN, "env:fleet"), ADMIN);
		expect(made).toMatchObject({ name: "fleet", roles: ["fleet"] });
		expect([await s.ingest(API), await s.ingest(made.key)]).toEqual([401, 202]);
		await s.stop();
		s = await start(dir, env);
		expect(s.logs.some((l) => l.includes("TYPETORCH_API_KEY holds the old value"))).toBe(true);
		expect([await s.ingest(API), await s.ingest(made.key)]).toEqual([401, 202]);
		await s.stop();
	});

	test("rotation at start: the variable holding the new key leaves the old value its time; holding something else revokes it", async () => {
		const dir = dataDir();
		let s = await start(dir, { TYPETORCH_ADMIN_TOKEN: ADMIN, TYPETORCH_API_KEY: API });
		const oldId = await s.envId(ADMIN, "env:fleet");
		const first = await s.regenerate(oldId, ADMIN, { keepOldHours: 24 });
		const second = await s.regenerate(first.id, ADMIN, { keepOldHours: 24 });
		await s.stop();
		// Two regenerations later the variable holds the newest key.
		s = await start(dir, { TYPETORCH_ADMIN_TOKEN: ADMIN, TYPETORCH_API_KEY: second.key }, T0 + HOUR);
		expect([await s.ingest(API), await s.ingest(first.key), await s.ingest(second.key)]).toEqual([202, 202, 202]);
		await s.stop();
		s = await start(dir, { TYPETORCH_ADMIN_TOKEN: ADMIN, TYPETORCH_API_KEY: "an-unrelated-new-fleet-key-0123456789abc" }, T0 + HOUR);
		expect(s.logs.some((l) => l.includes(`API key ${oldId} (fleet (from env)) revoked`))).toBe(true);
		expect([await s.ingest(API), await s.ingest(second.key)]).toEqual([401, 202]);
		await s.stop();
	});

	test("an env key's new name avoids one that is taken", async () => {
		const s = await start(dataDir(), { TYPETORCH_ADMIN_TOKEN: ADMIN, TYPETORCH_API_KEY: API });
		expect((await s.call("/v1/admin/keys", init("POST", ADMIN, { name: "fleet", roles: ["fleet"] }))).status).toBe(201);
		expect((await s.regenerate(await s.envId(ADMIN, "env:fleet"), ADMIN)).name).toBe("fleet-2");
		await s.stop();
	});
});

describe("the limits", () => {
	async function full(rows: number, replaced: boolean) {
		const db = await openSqlite(":memory:");
		const roles = await RoleStore.open(db, () => T0);
		let keys = await KeyStore.open(db, roles, () => T0);
		const live = await keys.create({ name: "live", roles: ["viewer"] }, "test", () => undefined);
		await db.transaction((tx) => {
			for (let i = 1; i < rows; i++) tx.run("INSERT INTO api_keys (id, name, role, hash, created_at, created_by, expires_at, revoked_at, roles, replaced_by) VALUES (?, ?, 'lookup', ?, 1, 'test', 1, 2, '[]', ?)", [`k${String(i).padStart(9, "0")}`, `n${i}`, `h${i}`, replaced ? "gone" : null]);
		});
		await keys.reload();
		return { db, keys, live };
	}
	const create = (keys: KeyStore) => keys.create({ name: "one-more", roles: ["viewer"] }, "test", () => undefined);
	const regenerate = (keys: KeyStore, id: string) => keys.regenerate(id, {}, "test", () => undefined);

	test("a table full of revoked keys refuses new ones but still regenerates, again and again", async () => {
		const { db, keys, live } = await full(KEYS_MAX, false);
		await expect(create(keys)).rejects.toThrow("at most");
		let id = live.info.id;
		for (let i = 0; i < 5; i++) id = (await regenerate(keys, id)).info.id;
		await expect(create(keys)).rejects.toThrow("at most");
		await db.close();
	});

	test("old values of regenerated keys don't use up the key limit; the table stays bounded", async () => {
		const many = await full(KEYS_MAX + 500, true);
		expect((await create(many.keys)).info.name).toBe("one-more");
		await many.db.close();
		const { db, keys, live } = await full(ROWS_MAX, true);
		await expect(regenerate(keys, live.info.id)).rejects.toThrow("at most");
		await expect(create(keys)).rejects.toThrow("at most");
		expect(keys.byId(live.info.id)).toBeDefined();
		await db.close();
	});

	test("a key revoked while it is regenerated stays revoked", async () => {
		const { db, keys, live } = await full(1, false);
		const [done] = await Promise.all([keys.regenerate(live.info.id, { keepOldHours: 5 }, "test", () => undefined), keys.revoke(live.info.id)]).catch(() => []);
		expect(keys.resolve(live.key)).toBeUndefined();
		expect(keys.list(false).map((k) => k.id)).toEqual(done ? [done.info.id] : []);
		await db.close();
	});

	test("a failed transaction changes nothing", async () => {
		const { db, keys, live } = await full(1, false);
		// Another process revoked it since this one read the table.
		await db.run("UPDATE api_keys SET revoked_at = 5 WHERE id = ?", [live.info.id]);
		await expect(regenerate(keys, live.info.id)).rejects.toThrow("just changed, revoked or regenerated");
		expect(await db.all("SELECT id, replaced_by FROM api_keys")).toEqual([{ id: live.info.id, replaced_by: null }]);
		expect(keys.list(true)).toHaveLength(1);
		await db.close();
	});
});
