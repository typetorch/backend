/**
 * Groups, members and the escalation rules (plans/38 test 3), through the whole app: /v1/auth/me, keys in groups, custom
 * groups, members from the explorer and the derived owners / viewers, no granting up, no locking yourself out, a removed
 * member or a revoked key losing access on the next request (a pasted-key session too), the api_keys migration and the
 * TYPETORCH_FLEET_KEY alias. Every token, key and id is made up.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openSqlite } from "../src/fleet/db.ts";
import { loadConfig } from "../src/server/config.ts";
import { GroupStore } from "../src/server/groups.ts";
import { KeyStore } from "../src/server/keys.ts";
import { PERMISSIONS } from "../src/server/permissions.ts";
import { ADMIN, API, asJson, bearer, cookieOf, harness, type Harness } from "./harness.ts";

const OWNER = 1001;
const VIEWER = 4004;
const MEMBER = 7007;
const call = (method: string, token: string, body?: unknown): RequestInit => ({ method, headers: { "content-type": "application/json", ...bearer(token) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
const XT = { "x-typetorch": "1", "content-type": "application/json" };

describe("permissions: groups, members, escalation", () => {
	let h: Harness;
	let n = 0;
	const ip = () => `10.77.${Math.floor(++n / 250)}.${(n % 250) + 1}`;
	const as = (token: string, path: string, init: RequestInit = {}) => h.call(path, { ...init, headers: { ...((init.headers as Record<string, string>) ?? {}), ...bearer(token) }, ip: ip() });
	const key = async (name: string, groups: string[], by = ADMIN) => {
		const res = await h.call("/v1/admin/keys", { ...call("POST", by, { name, groups }), ip: ip() });
		return { res, body: await asJson(res) };
	};
	const session = (userId: number, role: "admin" | "web" = "admin") => ({ cookie: `tt_session=${h.app.sessions.create({ kind: "roblox", userId, name: `User${userId}` }, role)}`, ...XT });

	beforeAll(async () => {
		h = await harness({ TYPETORCH_WEB_VIEWERS: String(VIEWER) }, { ssePingSeconds: 0.05 });
		expect((await h.call("/v1/access", call("PUT", ADMIN, { seq: 1, owners: [OWNER] }))).status).toBe(200);
	});
	afterAll(() => h.close());

	test("GET /v1/auth/me (and /check): permissions and groups, role kept", async () => {
		const admin = await asJson(await as(ADMIN, "/v1/auth/me"));
		expect(admin).toMatchObject({ ok: true, role: "admin", via: "bearer", groups: ["admin"], key: { id: "env:admin", builtIn: true }, user: { kind: "token" } });
		expect(admin.permissions).toEqual([...PERMISSIONS]);
		const fleet = await asJson(await as(API, "/v1/auth/me"));
		expect(fleet).toMatchObject({ ok: true, role: "game", permissions: ["ingest:write"], groups: ["fleet"], key: { id: "env:fleet" } });
		const viewer = await asJson(await h.call("/v1/auth/me", { headers: session(VIEWER, "web"), ip: ip() }));
		expect(viewer).toMatchObject({ role: "web", via: "cookie", groups: ["viewer"], permissions: ["explorer:read", "analytics:sql"] });
		// An owner on a read-only session (an unblessed typetorch.dev device) holds only what a viewer holds.
		const capped = await asJson(await h.call("/v1/auth/me", { headers: session(OWNER, "web"), ip: ip() }));
		expect(capped).toMatchObject({ role: "web", groups: ["admin"], permissions: ["explorer:read", "analytics:sql"] });
		expect((await h.call("/v1/auth/me", { ip: ip() })).status).toBe(401);
	});

	test("keys in groups: create with groups, edit, a custom group; the role alias still works", async () => {
		const made = await key("ci-reader", ["viewer", "lookup"]);
		expect(made.res.status).toBe(201);
		// Viewer + lookup cover what an old analyst key reached: role analyst (for a rollback).
		expect(made.body).toMatchObject({ groups: ["viewer", "lookup"], permissions: ["identity:resolve", "explorer:read", "analytics:sql"], role: "analyst" });
		expect((await as(made.body.key, "/v1/fleet/servers")).status).toBe(200);
		expect((await as(made.body.key, "/v1/identity/resolve?uid=1")).status).toBe(200);
		expect(await asJson(await as(made.body.key, "/v1/admin/settings"))).toEqual({ error: "forbidden", need: "sensitive:read" });
		// Edit: down to lookup only; it can't read the explorer on its next request.
		const edit = await h.call(`/v1/admin/keys/${made.body.id}`, { ...call("PATCH", ADMIN, { groups: ["lookup"] }), ip: ip() });
		expect(edit.status).toBe(200);
		expect((await asJson(edit)).key).toMatchObject({ groups: ["lookup"], role: "lookup" });
		expect((await as(made.body.key, "/v1/fleet/servers")).status).toBe(403);
		// Unknown group, built-in key, bad input.
		expect((await key("bad-group", ["nope"])).res.status).toBe(400);
		expect((await h.call("/v1/admin/keys/env:fleet", { ...call("PATCH", ADMIN, { groups: ["admin"] }), ip: ip() })).status).toBe(400);
		expect((await h.call("/v1/admin/keys", { ...call("POST", ADMIN, { name: "no-groups" }), ip: ip() })).status).toBe(400);
		// The role alias.
		const legacy = await h.call("/v1/admin/keys", { ...call("POST", ADMIN, { name: "legacy-game", role: "game" }), ip: ip() });
		expect(await asJson(legacy)).toMatchObject({ groups: ["fleet"], role: "game" });
		// The audit names groups, never the key.
		const audit = await asJson(await as(ADMIN, "/v1/admin/audit?action=keys.*"));
		const update = audit.entries.find((e: { action: string; outcome: string }) => e.action === "keys.update" && e.outcome === "ok");
		expect(update.details).toMatchObject({ id: made.body.id, before: ["viewer", "lookup"], after: ["lookup"] });
		expect(JSON.stringify(audit)).not.toContain(made.body.key);
	});

	test("custom groups: create, use, edit, refuse delete in use, built-ins fixed", async () => {
		const create = await h.call("/v1/admin/groups", { ...call("POST", ADMIN, { name: "deployers", description: "CI that changes settings", permissions: ["explorer:read", "settings:write"] }), ip: ip() });
		expect(create.status).toBe(201);
		expect((await asJson(create)).group).toMatchObject({ name: "deployers", builtIn: false, permissions: ["explorer:read", "settings:write"], keys: 0, members: 0 });
		expect((await h.call("/v1/admin/groups", { ...call("POST", ADMIN, { name: "admin", permissions: [] }), ip: ip() })).status).toBe(409);
		expect((await h.call("/v1/admin/groups", { ...call("POST", ADMIN, { name: "x", permissions: ["root:all"] }), ip: ip() })).status).toBe(400);
		expect((await h.call("/v1/admin/groups/admin", { ...call("PATCH", ADMIN, { permissions: [] }), ip: ip() })).status).toBe(400);
		expect((await h.call("/v1/admin/groups/fleet", call("DELETE", ADMIN))).status).toBe(400);
		const deployer = await key("deployer", ["deployers"]);
		expect((await as(deployer.body.key, "/v1/admin/settings", call("PATCH", deployer.body.key, { ipPerMinute: 6000 }))).status).toBe(200);
		// The group's permissions change: the key follows on its next request.
		expect((await h.call("/v1/admin/groups/deployers", { ...call("PATCH", ADMIN, { permissions: ["explorer:read"] }), ip: ip() })).status).toBe(200);
		expect((await as(deployer.body.key, "/v1/admin/settings", call("PATCH", deployer.body.key, { ipPerMinute: 6000 }))).status).toBe(403);
		const list = await asJson(await as(ADMIN, "/v1/admin/groups"));
		expect(list.groups.map((g: { name: string }) => g.name)).toEqual(["admin", "fleet", "viewer", "analyst", "support", "lookup", "deployers"]);
		expect(list.groups.find((g: { name: string }) => g.name === "deployers").keys).toBe(1);
		expect(list.permissions.length).toBe(PERMISSIONS.length);
		expect((await h.call("/v1/admin/groups/deployers", { ...call("DELETE", ADMIN), ip: ip() })).status).toBe(409);
		expect((await h.call(`/v1/admin/keys/${deployer.body.id}`, { ...call("DELETE", ADMIN), ip: ip() })).status).toBe(200);
		expect((await h.call("/v1/admin/groups/deployers", { ...call("DELETE", ADMIN), ip: ip() })).status).toBe(200);
	});

	test("members: add from the explorer, sign-in role follows the groups, removal ends access on the next request", async () => {
		const add = await h.call("/v1/admin/members", { ...call("POST", ADMIN, { userId: MEMBER, groups: ["analyst"], note: "data person" }), ip: ip() });
		expect(add.status).toBe(201);
		expect((await asJson(add)).member).toMatchObject({ userId: MEMBER, groups: ["analyst"], source: "explorer", readOnly: false, permissions: ["identity:resolve", "explorer:read", "analytics:sql"] });
		const list = (await asJson(await as(ADMIN, "/v1/admin/members"))).members as { userId: number; source: string; groups: string[]; readOnly: boolean }[];
		expect(list.map((m) => [m.userId, m.source, m.groups, m.readOnly])).toEqual([
			[MEMBER, "explorer", ["analyst"], false],
			[OWNER, "settings", ["admin"], true],
			[VIEWER, "env", ["viewer"], true],
		]);
		// Derived rows are managed where they come from.
		expect((await h.call(`/v1/admin/members/${OWNER}`, { ...call("DELETE", ADMIN), ip: ip() })).status).toBe(400);
		// A member with more than a viewer signs in uncapped: their groups decide, request by request.
		const s = session(MEMBER, "admin");
		expect((await h.call("/v1/identity/resolve?uid=1", { headers: s, ip: ip() })).status).toBe(200);
		expect((await h.call("/v1/admin/settings", { headers: s, ip: ip() })).status).toBe(403);
		expect((await h.call(`/v1/admin/members/${MEMBER}`, { ...call("PATCH", ADMIN, { groups: ["viewer"] }), ip: ip() })).status).toBe(200);
		expect((await h.call("/v1/identity/resolve?uid=1", { headers: s, ip: ip() })).status).toBe(403);
		expect((await h.call(`/v1/admin/members/${MEMBER}`, { ...call("DELETE", ADMIN), ip: ip() })).status).toBe(200);
		expect((await h.call("/v1/fleet/servers", { headers: s, ip: ip() })).status).toBe(401);
		const audit = await asJson(await as(ADMIN, "/v1/admin/audit?action=members.*"));
		expect(audit.entries.map((e: { action: string }) => e.action)).toEqual(expect.arrayContaining(["members.add", "members.update", "members.remove"]));
	});

	test("escalation: no granting up, no acting on what you don't hold; access:manage needed", async () => {
		// A key manager: access:manage and the viewer's reads, nothing else.
		expect((await h.call("/v1/admin/groups", { ...call("POST", ADMIN, { name: "key-managers", permissions: ["access:manage", "explorer:read"] }), ip: ip() })).status).toBe(201);
		const manager = (await key("key-manager", ["key-managers"])).body.key as string;
		// Can make a viewer key (it holds explorer:read) but not an analyst, fleet or admin key.
		expect((await key("made-by-manager", ["key-managers"], manager)).res.status).toBe(201);
		const up = await key("admin-by-manager", ["admin"], manager);
		expect(up.res.status).toBe(403);
		expect(up.body.error).toContain("you don't hold it");
		expect((await key("fleet-by-manager", ["fleet"], manager)).res.status).toBe(403);
		// Can't make a group with more, can't add an admin member, can't revoke an admin key or edit an admin group's member.
		expect((await as(manager, "/v1/admin/groups", call("POST", manager, { name: "sneaky", permissions: ["data:manage"] }))).status).toBe(403);
		expect((await as(manager, "/v1/admin/members", call("POST", manager, { userId: 9009, groups: ["admin"] }))).status).toBe(403);
		const adminKey = (await key("an-admin-key", ["admin"])).body;
		expect((await as(manager, `/v1/admin/keys/${adminKey.id}`, call("DELETE", manager))).status).toBe(403);
		// A viewer key has no access:manage at all.
		const viewer = (await key("plain-viewer", ["viewer"])).body.key as string;
		expect(await asJson(await as(viewer, "/v1/admin/keys"))).toEqual({ error: "forbidden", need: "access:manage" });
		expect((await as(viewer, "/v1/admin/members")).status).toBe(403);
		const refused = await asJson(await as(ADMIN, "/v1/admin/audit?action=keys.create"));
		expect(refused.entries.some((e: { outcome: string }) => e.outcome === "refused")).toBe(true);
	});

	test("no locking yourself out: your own key, your own admin membership; the admin token always stays", async () => {
		const adminKey = (await key("self-admin", ["admin"])).body;
		const self = await as(adminKey.key, `/v1/admin/keys/${adminKey.id}`, call("DELETE", adminKey.key));
		expect(self.status).toBe(403);
		expect((await as(adminKey.key, `/v1/admin/keys/${adminKey.id}`, call("PATCH", adminKey.key, { groups: ["viewer"] }))).status).toBe(403);
		// Another admin may revoke it: the env admin token keeps the admin group's way in.
		expect((await as(ADMIN, `/v1/admin/keys/${adminKey.id}`, call("DELETE", ADMIN))).status).toBe(200);
		// A member who is an admin through the explorer can't remove or demote themselves.
		expect((await h.call("/v1/admin/members", { ...call("POST", ADMIN, { userId: 8008, groups: ["admin"] }), ip: ip() })).status).toBe(201);
		const me = session(8008);
		expect((await h.call("/v1/admin/members/8008", { method: "DELETE", headers: me, ip: ip() })).status).toBe(403);
		expect((await h.call("/v1/admin/members/8008", { method: "PATCH", body: JSON.stringify({ groups: ["viewer"] }), headers: me, ip: ip() })).status).toBe(403);
		expect((await h.call("/v1/admin/members/8008", { method: "PATCH", body: JSON.stringify({ note: "still me" }), headers: me, ip: ip() })).status).toBe(200);
		expect((await as(ADMIN, "/v1/admin/members/8008", call("DELETE", ADMIN))).status).toBe(200);
		// The env keys are listed with what they are; they can't be revoked here.
		const keys = (await asJson(await as(ADMIN, "/v1/admin/keys"))).keys as { id: string; builtIn: boolean; about?: string }[];
		expect(keys.filter((k) => k.builtIn).every((k) => (k.about ?? "").length > 20)).toBe(true);
		expect((await as(ADMIN, "/v1/admin/keys/env:admin", call("DELETE", ADMIN))).status).toBe(400);
	});

	test("a pasted key opens an explorer session that follows the key; a fleet key can't", async () => {
		const reader = (await key("pasted-reader", ["analyst"])).body;
		const login = await h.call("/v1/auth/login", { method: "POST", body: JSON.stringify({ token: reader.key }), headers: XT, ip: ip() });
		expect(login.status).toBe(200);
		expect(await asJson(login)).toMatchObject({ role: "web", user: { kind: "key", id: reader.id, name: "pasted-reader" }, groups: ["analyst"] });
		const cookie = { cookie: cookieOf(login) as string, ...XT };
		expect(JSON.stringify(cookie)).not.toContain(reader.key);
		expect((await h.call("/v1/fleet/servers", { headers: cookie, ip: ip() })).status).toBe(200);
		expect((await h.call("/v1/admin/settings", { headers: cookie, ip: ip() })).status).toBe(403);
		// Revoking the key ends the session on its next request.
		expect((await as(ADMIN, `/v1/admin/keys/${reader.id}`, call("DELETE", ADMIN))).status).toBe(200);
		expect((await h.call("/v1/fleet/servers", { headers: cookie, ip: ip() })).status).toBe(401);
		const fleet = (await key("pasted-fleet", ["fleet"])).body.key;
		expect((await h.call("/v1/auth/login", { method: "POST", body: JSON.stringify({ token: fleet }), headers: XT, ip: ip() })).status).toBe(403);
	});

	test("a key in a custom group without explorer:read still reaches the routes it holds", async () => {
		for (const [group, permissions, method, path, body] of [
			["settings-only", ["settings:write"], "PATCH", "/v1/admin/settings", { ipPerMinute: 6000 }],
			["access-only", ["access:manage"], "GET", "/v1/admin/keys", undefined],
			["debug-only", ["fleet:debug"], "GET", "/v1/fleet/debug/audit", undefined],
			["data-only", ["data:manage"], "GET", "/v1/admin/backups", undefined],
		] as const) {
			expect((await h.call("/v1/admin/groups", { ...call("POST", ADMIN, { name: group, permissions }), ip: ip() })).status).toBe(201);
			const made = (await key(`${group}-key`, [group])).body.key as string;
			const res = await as(made, path, call(method, made, body));
			expect(`${group} ${method} ${path} ${res.status}`).toBe(`${group} ${method} ${path} 200`);
			// And nothing it doesn't hold.
			expect((await as(made, "/v1/fleet/servers")).status).toBe(403);
		}
		expect((await as(ADMIN, "/v1/admin/settings", call("PATCH", ADMIN, { ipPerMinute: null }))).status).toBe(200);
	});

	test("an open stream closes when its caller loses a permission it held at the start (owner-only fields were decided then)", async () => {
		expect((await h.call("/v1/admin/members", { ...call("POST", ADMIN, { userId: 6006, groups: ["admin"] }), ip: ip() })).status).toBe(201);
		const s = session(6006);
		const read = async (res: Response, ms: number) => {
			const reader = (res.body as ReadableStream<Uint8Array>).getReader();
			const deadline = Date.now() + ms;
			while (Date.now() < deadline) {
				const next = await Promise.race([reader.read(), new Promise<"wait">((r) => setTimeout(() => r("wait"), Math.max(1, deadline - Date.now())))]);
				if (next === "wait") break;
				if (next.done) return true;
			}
			await reader.cancel().catch(() => {});
			return false;
		};
		const demoted = await h.call("/v1/fleet/stream", { headers: s, ip: ip() });
		const kept = await h.call("/v1/fleet/stream", { headers: bearer(ADMIN), ip: ip() });
		expect([demoted.status, kept.status]).toEqual([200, 200]);
		// Down to a viewer: still signed in and reading, but without sensitive:read the stream (with IPs) closes.
		expect((await h.call("/v1/admin/members/6006", { ...call("PATCH", ADMIN, { groups: ["viewer"] }), ip: ip() })).status).toBe(200);
		expect(await read(demoted, 2000)).toBe(true);
		expect(await read(kept, 300)).toBe(false);
		expect((await h.call("/v1/fleet/servers", { headers: s, ip: ip() })).status).toBe(200);
		expect((await as(ADMIN, "/v1/admin/members/6006", call("DELETE", ADMIN))).status).toBe(200);
	});

	test("GET /v1/admin/permissions: the list, the groups and the route table", async () => {
		const body = await asJson(await as(ADMIN, "/v1/admin/permissions"));
		expect(body.permissions.map((p: { name: string }) => p.name)).toEqual([...PERMISSIONS]);
		expect(body.routes.find((r: { path: string; method: string }) => r.path === "/v1/ingest")).toEqual({ method: "POST", path: "/v1/ingest", permission: "ingest:write", only: "key" });
	});
});

describe("storage and config", () => {
	test("api_keys from before groups get their groups from the role; role keeps the widest old role that fits", async () => {
		const dir = mkdtempSync(join(tmpdir(), "tt-perm-"));
		try {
			const db = await openSqlite(join(dir, "fleet.sqlite"));
			await db.exec("CREATE TABLE api_keys (id TEXT PRIMARY KEY, name TEXT NOT NULL, role TEXT NOT NULL, hash TEXT NOT NULL, created_at INTEGER NOT NULL, created_by TEXT NOT NULL, expires_at INTEGER, last_used_at INTEGER, revoked_at INTEGER)");
			await db.run("INSERT INTO api_keys VALUES ('aaaaaaaaaa', 'old-game', 'game', 'x', 1, 'cli', NULL, NULL, NULL)");
			await db.run("INSERT INTO api_keys VALUES ('bbbbbbbbbb', 'old-support', 'support', 'x', 2, 'cli', NULL, NULL, NULL)");
			const groups = await GroupStore.open(db);
			const keys = await KeyStore.open(db, groups);
			expect(keys.get("aaaaaaaaaa")).toMatchObject({ groups: ["fleet"], role: "game", permissions: ["ingest:write"] });
			expect(keys.get("bbbbbbbbbb")).toMatchObject({ groups: ["support"], role: "support" });
			expect(await db.all("SELECT id, groups FROM api_keys ORDER BY id")).toEqual([
				{ id: "aaaaaaaaaa", groups: '["fleet"]' },
				{ id: "bbbbbbbbbb", groups: '["support"]' },
			]);
			// A key in the viewer group fits no old role: `none` (an older build refuses it).
			const made = await keys.create({ name: "viewer-key", groups: ["viewer"] }, "test", () => undefined);
			expect((await db.first<{ role: string }>("SELECT role FROM api_keys WHERE id = ?", [made.info.id]))?.role).toBe("none");
			await db.close();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("TYPETORCH_FLEET_KEY (+ _PREVIOUS) are aliases of TYPETORCH_API_KEY (+ _PREVIOUS)", () => {
		const base = { TYPETORCH_ADMIN_TOKEN: ADMIN, TYPETORCH_DATA_DIR: "/tmp/never-used", TYPETORCH_EXPLORER: "off" };
		const previous = "previous-fleet-key-for-tests-0123456789ab";
		expect(loadConfig([], { ...base, TYPETORCH_FLEET_KEY: API, TYPETORCH_FLEET_KEY_PREVIOUS: previous }).apiKeys).toEqual([API, previous]);
		expect(loadConfig([], { ...base, TYPETORCH_API_KEY: API }).apiKeys).toEqual([API]);
		expect(loadConfig([], { ...base, TYPETORCH_API_KEY: API, TYPETORCH_FLEET_KEY: API }).apiKeys).toEqual([API]);
		expect(() => loadConfig([], { ...base, TYPETORCH_API_KEY: API, TYPETORCH_FLEET_KEY: previous })).toThrow(/two names of one setting/);
	});
});
