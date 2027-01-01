/**
 * Users, roles, permissions and API keys (plans/38 test 3), through the whole app: /v1/auth/me, keys with roles,
 * custom and edited built-in roles, users (added in the explorer, from the CLI's owner sync, migrated once from the old
 * Viewers list), no granting up, no locking yourself out, a removed user or a revoked key losing access on the next
 * request (a pasted-key session too), the api_keys migration and the TYPETORCH_FLEET_KEY alias. Every token, key and id is made up.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openSqlite } from "../src/fleet/db.ts";
import { loadConfig } from "../src/server/config.ts";
import { RoleStore, UserStore } from "../src/server/roles.ts";
import { KeyStore as LegacyKeyStore } from "./fixtures/legacy-keys-4a41086.ts";
import { KeyStore } from "../src/server/keys.ts";
import { PERMISSIONS } from "../src/server/permissions.ts";
import { ADMIN, API, asJson, bearer, cookieOf, harness, type Harness, setOwners } from "./harness.ts";

const OWNER = 1001;
const VIEWER = 4004;
const MEMBER = 7007;
const call = (method: string, token: string, body?: unknown): RequestInit => ({ method, headers: { "content-type": "application/json", ...bearer(token) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
const XT = { "x-typetorch": "1", "content-type": "application/json" };

test("users by name: the list adds usernames and avatars when asked, a user can be added by username; Roblox down changes neither", async () => {
	let down = false;
	const asked: string[] = [];
	const fake = (async (input: string | URL | Request) => {
		const url = String(input instanceof Request ? input.url : input);
		asked.push(url);
		if (down) return new Response("no", { status: 503 });
		if (url.startsWith("https://users.roblox.com/v1/usernames/users")) return Response.json({ data: [{ requestedUsername: "Some_Builder", id: 7007, name: "Some_Builder", displayName: "Builder" }] });
		const id = Number(url.match(/users\.roblox\.com\/v1\/users\/(\d+)/)?.[1]);
		if (id) return Response.json({ id, name: `Player_${id}`, displayName: "Shown", description: "", created: "2020-01-01T00:00:00Z", isBanned: false });
		return Response.json({ data: [{ targetId: 7007, state: "Completed", imageUrl: "https://tr.rbxcdn.com/made-up/150/150/AvatarHeadshot/Png" }] });
	}) as unknown as typeof fetch;
	const h = await harness({}, { fetch: fake });
	try {
		const add = await h.call("/v1/admin/users", call("POST", ADMIN, { username: "Some_Builder", roles: ["viewer"] }));
		expect(add.status).toBe(201);
		expect((await asJson(add)).user).toMatchObject({ userId: 7007, roles: ["viewer"] });
		asked.length = 0;
		const plain = (await asJson(await h.call("/v1/admin/users", { headers: bearer(ADMIN) }))).users;
		expect(plain[0].name).toBeUndefined();
		expect(asked).toEqual([]);
		const named = (await asJson(await h.call("/v1/admin/users?names=1", { headers: bearer(ADMIN) }))).users;
		expect(named[0]).toMatchObject({ userId: 7007, name: "Player_7007", displayName: "Shown", avatar: "https://tr.rbxcdn.com/made-up/150/150/AvatarHeadshot/Png" });
		down = true;
		expect((await h.call("/v1/admin/users", call("POST", ADMIN, { userId: 8008, roles: ["viewer"] }))).status).toBe(201);
		const missing = await h.call("/v1/admin/users", call("POST", ADMIN, { username: "Nobody_Here", roles: ["viewer"] }));
		expect(missing.status).toBeGreaterThanOrEqual(400);
		const list = (await asJson(await h.call("/v1/admin/users?names=1", { headers: bearer(ADMIN) }))).users as { userId: number; name: string | null }[];
		expect(list.find((u) => u.userId === 8008)?.name).toBeNull();
		expect(list.find((u) => u.userId === 7007)?.name).toBe("Player_7007");
	} finally {
		await h.close();
	}
});

describe("permissions: users, roles, API keys, escalation", () => {
	let h: Harness;
	let n = 0;
	const ip = () => `10.77.${Math.floor(++n / 250)}.${(n % 250) + 1}`;
	const as = (token: string, path: string, init: RequestInit = {}) => h.call(path, { ...init, headers: { ...((init.headers as Record<string, string>) ?? {}), ...bearer(token) }, ip: ip() });
	const key = async (name: string, roles: string[], by = ADMIN) => {
		const res = await h.call("/v1/admin/keys", { ...call("POST", by, { name, roles }), ip: ip() });
		return { res, body: await asJson(res) };
	};
	const session = (userId: number, role: "admin" | "web" = "admin") => ({ cookie: `tt_session=${h.app.sessions.create({ kind: "roblox", userId, name: `User${userId}` }, role)}`, ...XT });

	beforeAll(async () => {
		h = await harness({ TYPETORCH_WEB_VIEWERS: String(VIEWER) }, { ssePingSeconds: 0.05 });
		expect(await setOwners(h, [OWNER])).toBe(200);
	});
	afterAll(() => h.close());

	test("GET /v1/auth/me (and /check): permissions and roles, role kept", async () => {
		const admin = await asJson(await as(ADMIN, "/v1/auth/me"));
		expect(admin).toMatchObject({ ok: true, role: "admin", via: "bearer", roles: ["admin"], key: { origin: "env:admin", builtIn: true, name: "admin (from env)" }, user: { kind: "key", name: "admin (from env)" } });
		expect(admin.permissions).toEqual([...PERMISSIONS]);
		const fleet = await asJson(await as(API, "/v1/auth/me"));
		expect(fleet).toMatchObject({ ok: true, role: "game", permissions: ["ingest:write"], roles: ["fleet"], key: { origin: "env:fleet", name: "fleet (from env)" } });
		const viewer = await asJson(await h.call("/v1/auth/me", { headers: session(VIEWER, "web"), ip: ip() }));
		expect(viewer).toMatchObject({ role: "web", via: "cookie", roles: ["viewer"], permissions: ["explorer:read", "analytics:sql"] });
		// An owner on a read-only session (the cap an Expo Go sign-in gets) holds only what a viewer holds.
		const capped = await asJson(await h.call("/v1/auth/me", { headers: session(OWNER, "web"), ip: ip() }));
		expect(capped).toMatchObject({ role: "web", roles: ["admin"], permissions: ["explorer:read", "analytics:sql"] });
		expect((await h.call("/v1/auth/me", { ip: ip() })).status).toBe(401);
	});

	test("keys in groups: create with groups, edit, a custom group; the role alias still works", async () => {
		const made = await key("ci-reader", ["viewer", "lookup"]);
		expect(made.res.status).toBe(201);
		// Viewer + lookup cover what an old analyst key reached: role analyst (for a rollback).
		expect(made.body).toMatchObject({ roles: ["viewer", "lookup"], permissions: ["identity:resolve", "explorer:read", "analytics:sql"], role: "analyst" });
		expect((await as(made.body.key, "/v1/fleet/servers")).status).toBe(200);
		expect((await as(made.body.key, "/v1/identity/resolve?uid=1")).status).toBe(200);
		expect(await asJson(await as(made.body.key, "/v1/admin/settings"))).toEqual({ error: "forbidden", need: "sensitive:read" });
		// Edit: down to lookup only; it can't read the explorer on its next request.
		const edit = await h.call(`/v1/admin/keys/${made.body.id}`, { ...call("PATCH", ADMIN, { roles: ["lookup"] }), ip: ip() });
		expect(edit.status).toBe(200);
		expect((await asJson(edit)).key).toMatchObject({ roles: ["lookup"], role: "lookup" });
		expect((await as(made.body.key, "/v1/fleet/servers")).status).toBe(403);
		// Unknown group, an old built-in key id (the env tokens are ordinary keys now), bad input.
		expect((await key("bad-group", ["nope"])).res.status).toBe(400);
		expect((await h.call("/v1/admin/keys/env:fleet", { ...call("PATCH", ADMIN, { roles: ["admin"] }), ip: ip() })).status).toBe(404);
		expect((await h.call("/v1/admin/keys", { ...call("POST", ADMIN, { name: "no-groups" }), ip: ip() })).status).toBe(400);
		// The role alias.
		const legacy = await h.call("/v1/admin/keys", { ...call("POST", ADMIN, { name: "legacy-game", role: "game" }), ip: ip() });
		expect(await asJson(legacy)).toMatchObject({ roles: ["fleet"], role: "game" });
		// The audit names groups, never the key.
		const audit = await asJson(await as(ADMIN, "/v1/admin/audit?action=keys.*"));
		const update = audit.entries.find((e: { action: string; outcome: string }) => e.action === "keys.update" && e.outcome === "ok");
		expect(update.details).toMatchObject({ id: made.body.id, before: ["viewer", "lookup"], after: ["lookup"] });
		expect(JSON.stringify(audit)).not.toContain(made.body.key);
	});

	test("custom groups: create, use, edit, refuse delete in use, built-ins fixed", async () => {
		const create = await h.call("/v1/admin/roles", { ...call("POST", ADMIN, { name: "deployers", description: "CI that changes settings", permissions: ["explorer:read", "settings:write"] }), ip: ip() });
		expect(create.status).toBe(201);
		expect((await asJson(create)).role).toMatchObject({ name: "deployers", builtIn: false, permissions: ["explorer:read", "settings:write"], keys: 0, users: 0 });
		expect((await h.call("/v1/admin/roles", { ...call("POST", ADMIN, { name: "admin", permissions: [] }), ip: ip() })).status).toBe(409);
		expect((await h.call("/v1/admin/roles", { ...call("POST", ADMIN, { name: "x", permissions: ["root:all"] }), ip: ip() })).status).toBe(400);
		expect((await h.call("/v1/admin/roles/admin", { ...call("PATCH", ADMIN, { permissions: [] }), ip: ip() })).status).toBe(400);
		expect((await h.call("/v1/admin/roles/fleet", call("DELETE", ADMIN))).status).toBe(400);
		const deployer = await key("deployer", ["deployers"]);
		expect((await as(deployer.body.key, "/v1/admin/settings", call("PATCH", deployer.body.key, { ipPerMinute: 6000 }))).status).toBe(200);
		// The group's permissions change: the key follows on its next request.
		expect((await h.call("/v1/admin/roles/deployers", { ...call("PATCH", ADMIN, { permissions: ["explorer:read"] }), ip: ip() })).status).toBe(200);
		expect((await as(deployer.body.key, "/v1/admin/settings", call("PATCH", deployer.body.key, { ipPerMinute: 6000 }))).status).toBe(403);
		const list = await asJson(await as(ADMIN, "/v1/admin/roles"));
		expect(list.roles.map((g: { name: string }) => g.name)).toEqual(["admin", "fleet", "viewer", "analyst", "support", "lookup", "exec", "deployers"]);
		expect(list.roles.find((g: { name: string }) => g.name === "deployers").keys).toBe(1);
		expect(list.permissions.length).toBe(PERMISSIONS.length);
		expect((await h.call("/v1/admin/roles/deployers", { ...call("DELETE", ADMIN), ip: ip() })).status).toBe(409);
		expect((await h.call(`/v1/admin/keys/${deployer.body.id}`, { ...call("DELETE", ADMIN), ip: ip() })).status).toBe(200);
		expect((await h.call("/v1/admin/roles/deployers", { ...call("DELETE", ADMIN), ip: ip() })).status).toBe(200);
	});

	test("users: one table (explorer, the CLI's owner sync, the old Viewers list migrated once); roles decide request by request; removal ends access", async () => {
		const add = await h.call("/v1/admin/users", { ...call("POST", ADMIN, { userId: MEMBER, roles: ["analyst"], note: "data person" }), ip: ip() });
		expect(add.status).toBe(201);
		expect((await asJson(add)).user).toMatchObject({ userId: MEMBER, roles: ["analyst"], source: "explorer", permissions: ["identity:resolve", "explorer:read", "analytics:sql"] });
		const list = (await asJson(await as(ADMIN, "/v1/admin/users"))).users as { userId: number; source: string; roles: string[] }[];
		expect(list.map((m) => [m.userId, m.source, m.roles]).sort((a, b) => Number(a[0]) - Number(b[0]))).toEqual([
			[OWNER, "explorer", ["admin"]],
			[VIEWER, "migrated", ["viewer"]],
			[MEMBER, "explorer", ["analyst"]],
		]);
		// No list of their own: the migrated viewer and the synced owner are ordinary users (editable here).
		expect((await h.call(`/v1/admin/users/${VIEWER}`, { ...call("PATCH", ADMIN, { note: "was on the Viewers list" }), ip: ip() })).status).toBe(200);
		// At least one role: to take all access away, remove the user.
		expect((await h.call(`/v1/admin/users/${MEMBER}`, { ...call("PATCH", ADMIN, { roles: [] }), ip: ip() })).status).toBe(400);
		// A user with more than read-only signs in uncapped: their roles decide, request by request.
		const s = session(MEMBER, "admin");
		expect((await h.call("/v1/identity/resolve?uid=1", { headers: s, ip: ip() })).status).toBe(200);
		expect((await h.call("/v1/admin/settings", { headers: s, ip: ip() })).status).toBe(403);
		expect((await h.call(`/v1/admin/users/${MEMBER}`, { ...call("PATCH", ADMIN, { roles: ["viewer"] }), ip: ip() })).status).toBe(200);
		expect((await h.call("/v1/identity/resolve?uid=1", { headers: s, ip: ip() })).status).toBe(403);
		const removed = await h.call(`/v1/admin/users/${MEMBER}`, { ...call("DELETE", ADMIN), ip: ip() });
		expect(removed.status).toBe(200);
		// The session ended with the removal (not only on its next request).
		expect((await asJson(removed)).sessionsEnded).toBeGreaterThanOrEqual(1);
		expect((await h.call("/v1/fleet/servers", { headers: s, ip: ip() })).status).toBe(401);
		const audit = await asJson(await as(ADMIN, "/v1/admin/audit?action=users.*"));
		expect(audit.entries.map((e: { action: string }) => e.action)).toEqual(expect.arrayContaining(["users.add", "users.update", "users.remove"]));
		// The old routes are gone.
		expect((await as(ADMIN, "/v1/admin/members")).status).toBe(404);
		expect((await as(ADMIN, "/v1/admin/groups")).status).toBe(404);
	});

	test("the CLI's owner sync is gone: PUT /v1/access answers { ok, ignored } and changes nothing; owners are added once through the users API", async () => {
		const NEW = 5005;
		const before = await asJson(await as(ADMIN, "/v1/access"));
		const ignored = await h.call("/v1/access", { ...call("PUT", ADMIN, { seq: 99, owners: [NEW] }), ip: ip() });
		expect(ignored.status).toBe(200);
		expect(await asJson(ignored)).toMatchObject({ ok: true, ignored: true });
		expect((await asJson(await as(ADMIN, "/v1/admin/users"))).users.some((u: { userId: number }) => u.userId === NEW)).toBe(false);
		// GET keeps answering the last list the CLI sent (released CLIs read it).
		expect(await asJson(await as(ADMIN, "/v1/access"))).toEqual(before);
		// What the new CLI does instead: add the owner once. An owner's session holds fleet:exec (plans/37 v2), so an
		// admin API key (no fleet:exec) can't make one; the admin token (TYPETORCH_ADMIN_TOKEN from env) can.
		const admin = await key("owner-adder", ["admin"]);
		const refused = await h.call("/v1/admin/users", { ...call("POST", admin.body.key, { userId: NEW, roles: ["admin"], note: "owner from typetorch.json" }), ip: ip() });
		expect(refused.status).toBe(403);
		expect((await asJson(refused)).error).toContain("fleet:exec");
		const added = await h.call("/v1/admin/users", { ...call("POST", ADMIN, { userId: NEW, roles: ["admin"], note: "owner from typetorch.json" }), ip: ip() });
		expect(added.status).toBe(201);
		expect((await asJson(added)).user).toMatchObject({ userId: NEW, roles: ["admin"] });
		// Rollback (SC10): access.json's owners (what a build before roles makes admin) are the users holding every
		// permission, so a cut-down user is out of it at once.
		const mirrored = () => (JSON.parse(readFileSync(join(h.dir, "access.json"), "utf8")) as { owners: number[] }).owners;
		expect(mirrored()).toContain(NEW);
		expect((await h.call(`/v1/admin/users/${NEW}`, { ...call("PATCH", ADMIN, { roles: ["viewer"] }), ip: ip() })).status).toBe(200);
		expect(mirrored()).not.toContain(NEW);
		expect((await h.call(`/v1/admin/users/${NEW}`, { ...call("DELETE", ADMIN), ip: ip() })).status).toBe(200);
	});

	test("viewer is an ordinary built-in role: its permissions may change (keys and users follow); admin and fleet may not", async () => {
		const reader = await key("viewer-reader", ["viewer"]);
		expect((await as(reader.body.key, "/v1/identity/resolve?uid=1")).status).toBe(403);
		const edit = await h.call("/v1/admin/roles/viewer", { ...call("PATCH", ADMIN, { permissions: ["explorer:read", "analytics:sql", "identity:resolve"] }), ip: ip() });
		expect(edit.status).toBe(200);
		expect((await asJson(edit)).role).toMatchObject({ name: "viewer", builtIn: true, editable: true, permissions: ["identity:resolve", "explorer:read", "analytics:sql"] });
		expect((await as(reader.body.key, "/v1/identity/resolve?uid=1")).status).toBe(200);
		// Its description is fixed; it can't be deleted; admin and fleet can't be edited.
		expect((await h.call("/v1/admin/roles/viewer", { ...call("PATCH", ADMIN, { description: "x" }), ip: ip() })).status).toBe(400);
		expect((await h.call("/v1/admin/roles/viewer", { ...call("DELETE", ADMIN), ip: ip() })).status).toBe(400);
		expect((await h.call("/v1/admin/roles/fleet", { ...call("PATCH", ADMIN, { permissions: ["ingest:write", "explorer:read"] }), ip: ip() })).status).toBe(400);
		// Back to the default.
		expect((await h.call("/v1/admin/roles/viewer", { ...call("PATCH", ADMIN, { permissions: ["explorer:read", "analytics:sql"] }), ip: ip() })).status).toBe(200);
		expect((await as(reader.body.key, "/v1/identity/resolve?uid=1")).status).toBe(403);
		// A read-only session stays read-only whatever the viewer role holds: the cap is fixed in code.
		expect((await h.call("/v1/admin/roles/viewer", { ...call("PATCH", ADMIN, { permissions: ["explorer:read", "settings:write"] }), ip: ip() })).status).toBe(200);
		const capped = await asJson(await h.call("/v1/auth/me", { headers: session(VIEWER, "web"), ip: ip() }));
		expect(capped.permissions).toEqual(["explorer:read"]);
		expect((await h.call("/v1/admin/roles/viewer", { ...call("PATCH", ADMIN, { permissions: ["explorer:read", "analytics:sql"] }), ip: ip() })).status).toBe(200);
	});

	test("settings:write alone never changes access, notifications or retention (S1); the reply hides the settings without sensitive:read", async () => {
		expect((await h.call("/v1/admin/roles", { ...call("POST", ADMIN, { name: "tuners", permissions: ["explorer:read", "settings:write"] }), ip: ip() })).status).toBe(201);
		const tuner = (await key("tuner", ["tuners"])).body.key as string;
		const patch = (body: unknown) => as(tuner, "/v1/admin/settings", call("PATCH", tuner, body));
		for (const [body, need] of [
			[{ adminAllowIps: [] }, "access:manage"],
			[{ tokenLogin: true }, "access:manage"],
			[{ "keys.ratePerMinute": 100 }, "access:manage"],
			[{ "notify.enabled": false }, "notify:manage"],
			[{ "notify.kinds.daily.enabled": false }, "notify:manage"],
			[{ keepDays: 30 }, "data:manage"],
			[{ auditKeepDays: 30 }, "data:manage"],
			// All or nothing: one key it may not change refuses the whole body.
			[{ ipPerMinute: 7000, rawKeepDays: 5 }, "data:manage"],
		] as const) {
			const res = await patch(body);
			expect([JSON.stringify(body), res.status, (await asJson(res)).permission]).toEqual([JSON.stringify(body), 403, need]);
		}
		const ok = await patch({ ipPerMinute: 7000 });
		expect(ok.status).toBe(200);
		const answer = await asJson(ok);
		expect(answer.changed).toEqual(["ipPerMinute"]);
		expect(answer.settings).toBeUndefined();
		// The Viewers setting is gone.
		expect((await as(ADMIN, "/v1/admin/settings", call("PATCH", ADMIN, { webViewers: [1] }))).status).toBe(400);
		expect((await asJson(await as(ADMIN, "/v1/admin/settings"))).settings.some((d: { key: string }) => d.key === "webViewers")).toBe(false);
		expect((await as(ADMIN, "/v1/admin/settings", call("PATCH", ADMIN, { ipPerMinute: null }))).status).toBe(200);
	});

	test("escalation: no granting up, no acting on what you don't hold; access:manage needed", async () => {
		// A key manager: access:manage and the viewer's reads, nothing else.
		expect((await h.call("/v1/admin/roles", { ...call("POST", ADMIN, { name: "key-managers", permissions: ["access:manage", "explorer:read"] }), ip: ip() })).status).toBe(201);
		const manager = (await key("key-manager", ["key-managers"])).body.key as string;
		// Can make a viewer key (it holds explorer:read) but not an analyst, fleet or admin key.
		expect((await key("made-by-manager", ["key-managers"], manager)).res.status).toBe(201);
		const up = await key("admin-by-manager", ["admin"], manager);
		expect(up.res.status).toBe(403);
		expect(up.body.error).toContain("you don't hold it");
		expect((await key("fleet-by-manager", ["fleet"], manager)).res.status).toBe(403);
		// Can't make a group with more, can't add an admin member, can't revoke an admin key or edit an admin group's member.
		expect((await as(manager, "/v1/admin/roles", call("POST", manager, { name: "sneaky", permissions: ["data:manage"] }))).status).toBe(403);
		expect((await as(manager, "/v1/admin/users", call("POST", manager, { userId: 9009, roles: ["admin"] }))).status).toBe(403);
		const adminKey = (await key("an-admin-key", ["admin"])).body;
		expect((await as(manager, `/v1/admin/keys/${adminKey.id}`, call("DELETE", manager))).status).toBe(403);
		// A viewer key has no access:manage at all.
		const viewer = (await key("plain-viewer", ["viewer"])).body.key as string;
		expect(await asJson(await as(viewer, "/v1/admin/keys"))).toEqual({ error: "forbidden", need: "access:manage" });
		expect((await as(viewer, "/v1/admin/users")).status).toBe(403);
		const refused = await asJson(await as(ADMIN, "/v1/admin/audit?action=keys.create"));
		expect(refused.entries.some((e: { outcome: string }) => e.outcome === "refused")).toBe(true);
	});

	test("no locking yourself out: your own key, your own admin membership; the admin token always stays", async () => {
		const adminKey = (await key("self-admin", ["admin"])).body;
		const self = await as(adminKey.key, `/v1/admin/keys/${adminKey.id}`, call("DELETE", adminKey.key));
		expect(self.status).toBe(403);
		expect((await as(adminKey.key, `/v1/admin/keys/${adminKey.id}`, call("PATCH", adminKey.key, { roles: ["viewer"] }))).status).toBe(403);
		// Another admin may revoke it: the env admin token keeps the admin group's way in.
		expect((await as(ADMIN, `/v1/admin/keys/${adminKey.id}`, call("DELETE", ADMIN))).status).toBe(200);
		// A member who is an admin through the explorer can't remove or demote themselves.
		expect((await h.call("/v1/admin/users", { ...call("POST", ADMIN, { userId: 8008, roles: ["admin"] }), ip: ip() })).status).toBe(201);
		const me = session(8008);
		expect((await h.call("/v1/admin/users/8008", { method: "DELETE", headers: me, ip: ip() })).status).toBe(403);
		expect((await h.call("/v1/admin/users/8008", { method: "PATCH", body: JSON.stringify({ roles: ["viewer"] }), headers: me, ip: ip() })).status).toBe(403);
		expect((await h.call("/v1/admin/users/8008", { method: "PATCH", body: JSON.stringify({ note: "still me" }), headers: me, ip: ip() })).status).toBe(200);
		expect((await as(ADMIN, "/v1/admin/users/8008", call("DELETE", ADMIN))).status).toBe(200);
		// The env tokens are listed as keys with what they are (and where they came from); the old env:* ids are gone.
		const keys = (await asJson(await as(ADMIN, "/v1/admin/keys"))).keys as { id: string; builtIn: boolean; origin?: string; about?: string }[];
		expect(keys.filter((k) => k.origin).map((k) => k.origin).sort()).toEqual(["env:admin", "env:fleet"]);
		expect(keys.filter((k) => k.origin).every((k) => (k.about ?? "").length > 20 && !k.builtIn)).toBe(true);
		expect((await as(ADMIN, "/v1/admin/keys/env:admin", call("DELETE", ADMIN))).status).toBe(404);
	});

	test("a pasted key opens an explorer session that follows the key; a fleet key can't", async () => {
		const reader = (await key("pasted-reader", ["analyst"])).body;
		const login = await h.call("/v1/auth/login", { method: "POST", body: JSON.stringify({ token: reader.key }), headers: XT, ip: ip() });
		expect(login.status).toBe(200);
		expect(await asJson(login)).toMatchObject({ role: "web", user: { kind: "key", id: reader.id, name: "pasted-reader" }, roles: ["analyst"] });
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
			expect((await h.call("/v1/admin/roles", { ...call("POST", ADMIN, { name: group, permissions }), ip: ip() })).status).toBe(201);
			const made = (await key(`${group}-key`, [group])).body.key as string;
			const res = await as(made, path, call(method, made, body));
			expect(`${group} ${method} ${path} ${res.status}`).toBe(`${group} ${method} ${path} 200`);
			// And nothing it doesn't hold.
			expect((await as(made, "/v1/fleet/servers")).status).toBe(403);
		}
		expect((await as(ADMIN, "/v1/admin/settings", call("PATCH", ADMIN, { ipPerMinute: null }))).status).toBe(200);
	});

	test("an open stream closes when its caller loses a permission it held at the start (owner-only fields were decided then)", async () => {
		expect((await h.call("/v1/admin/users", { ...call("POST", ADMIN, { userId: 6006, roles: ["admin"] }), ip: ip() })).status).toBe(201);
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
		expect((await h.call("/v1/admin/users/6006", { ...call("PATCH", ADMIN, { roles: ["viewer"] }), ip: ip() })).status).toBe(200);
		expect(await read(demoted, 2000)).toBe(true);
		expect(await read(kept, 300)).toBe(false);
		expect((await h.call("/v1/fleet/servers", { headers: s, ip: ip() })).status).toBe(200);
		expect((await as(ADMIN, "/v1/admin/users/6006", call("DELETE", ADMIN))).status).toBe(200);
	});

	test("GET /v1/admin/permissions: the list, the groups and the route table", async () => {
		const body = await asJson(await as(ADMIN, "/v1/admin/permissions"));
		expect(body.permissions.map((p: { name: string }) => p.name)).toEqual([...PERMISSIONS]);
		expect(body.routes.find((r: { path: string; method: string }) => r.path === "/v1/ingest")).toEqual({ method: "POST", path: "/v1/ingest", permission: "ingest:write", only: "key" });
	});
});

describe("storage and config", () => {
	test("api_keys from before roles get their roles from the role column, once; an unreleased build's groups / members tables move over", async () => {
		const dir = mkdtempSync(join(tmpdir(), "tt-perm-"));
		try {
			const db = await openSqlite(join(dir, "fleet.sqlite"));
			await db.exec("CREATE TABLE api_keys (id TEXT PRIMARY KEY, name TEXT NOT NULL, role TEXT NOT NULL, hash TEXT NOT NULL, created_at INTEGER NOT NULL, created_by TEXT NOT NULL, expires_at INTEGER, last_used_at INTEGER, revoked_at INTEGER)");
			await db.run("INSERT INTO api_keys VALUES ('aaaaaaaaaa', 'old-game', 'game', 'x', 1, 'cli', NULL, NULL, NULL)");
			await db.run("INSERT INTO api_keys VALUES ('bbbbbbbbbb', 'old-support', 'support', 'x', 2, 'cli', 4102444800000, NULL, NULL)");
			// What an unreleased build of plans/38 left: a groups column, groups and members tables.
			await db.exec("ALTER TABLE api_keys ADD COLUMN groups TEXT");
			await db.run("INSERT INTO api_keys VALUES ('cccccccccc', 'grouped', 'none', 'x', 3, 'cli', NULL, NULL, NULL, '[\"readers\"]')");
			await db.exec("CREATE TABLE groups (name TEXT PRIMARY KEY, description TEXT NOT NULL, permissions TEXT NOT NULL, created_at INTEGER NOT NULL, created_by TEXT NOT NULL, updated_at INTEGER NOT NULL)");
			await db.run(`INSERT INTO groups VALUES ('readers', 'r', '["explorer:read"]', 1, 'x', 1)`);
			await db.exec("CREATE TABLE members (user_id INTEGER PRIMARY KEY, groups TEXT NOT NULL, source TEXT NOT NULL, note TEXT NOT NULL DEFAULT '', added_at INTEGER NOT NULL, added_by TEXT NOT NULL)");
			await db.run(`INSERT INTO members VALUES (777, '["readers"]', 'explorer', '', 1, 'x')`);
			for (let round = 0; round < 2; round++) {
				const roles = await RoleStore.open(db);
				const users = await UserStore.open(db, roles);
				const keys = await KeyStore.open(db, roles);
				expect(roles.get("readers")?.permissions).toEqual(["explorer:read"]);
				expect(users.get(777)).toMatchObject({ roles: ["readers"], source: "explorer" });
				expect(keys.get("aaaaaaaaaa")).toMatchObject({ roles: ["fleet"], role: "game", permissions: ["ingest:write"] });
				expect(keys.get("bbbbbbbbbb")).toMatchObject({ roles: ["support"], role: "support", expiresAt: "2100-01-01T00:00:00.000Z" });
				expect(keys.get("cccccccccc")).toMatchObject({ roles: ["readers"], role: "none" });
				expect(await db.all("SELECT id, roles, role, expires_at, access_expires_at FROM api_keys ORDER BY id")).toEqual([
					{ id: "aaaaaaaaaa", roles: '["fleet"]', role: "game", expires_at: null, access_expires_at: null },
					{ id: "bbbbbbbbbb", roles: '["support"]', role: "support", expires_at: 4102444800000, access_expires_at: 4102444800000 },
					// No old role fits explorer:read alone: a valid old value, expired for an older build.
					{ id: "cccccccccc", roles: '["readers"]', role: "lookup", expires_at: 1, access_expires_at: null },
				]);
				expect((await db.all("SELECT name FROM sqlite_master WHERE name IN ('groups', 'members')")).length).toBe(0);
			}
			await db.close();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("rollback (SC10): the backend before roles reads rows this build wrote without a 500, never grants a key more than it holds here, and can still make keys", async () => {
		const dir = mkdtempSync(join(tmpdir(), "tt-perm-"));
		try {
			const db = await openSqlite(join(dir, "fleet.sqlite"));
			const roles = await RoleStore.open(db);
			const keys = await KeyStore.open(db, roles);
			const allow = () => undefined;
			await roles.create({ name: "ops", permissions: [...PERMISSIONS] }, "test");
			const admin = await keys.create({ name: "admin-key", roles: ["admin"] }, "test", allow);
			const fleet = await keys.create({ name: "fleet-key", roles: ["fleet"], expiresDays: 30 }, "test", allow);
			const viewer = await keys.create({ name: "viewer-key", roles: ["viewer"] }, "test", allow);
			const analyst = await keys.create({ name: "analyst-key", roles: ["analyst"] }, "test", allow);
			const ops = await keys.create({ name: "ops-key", roles: ["ops"] }, "test", allow);
			expect(ops.info.role).toBe("admin");
			// SC10b: the custom role is cut down to reading only; the key must not come back as admin after a rollback.
			await roles.update("ops", { permissions: ["explorer:read"] }, "test");
			await keys.syncLegacy();

			const old = await LegacyKeyStore.open(db);
			// SC10a: the old list and resolve never throw (every row has a role the old build knows).
			const listed = old.list(true, { api: true, apiPrevious: false, lookup: false });
			expect(listed.filter((k) => !k.builtIn).length).toBe(5);
			const scopes = (token: string) => old.resolve(token)?.scopes ?? [];
			expect(scopes(admin.key)).toContain("admin");
			expect(old.resolve(fleet.key)?.role).toBe("game");
			expect(old.resolve(analyst.key)?.role).toBe("analyst");
			// No old role fits: refused there (a 401 like an unknown key), not a 500, and never admin.
			expect(old.resolve(viewer.key)).toBeUndefined();
			expect(old.resolve(ops.key)).toBeUndefined();
			expect(listed.find((k) => k.id === ops.info.id)?.role).not.toBe("admin");

			// An older build can still create a key (the new columns are nullable); this build picks it up at its next start.
			const madeThere = await old.create({ name: "made-after-rollback", role: "support" }, "old build");
			const again = await KeyStore.open(db, await RoleStore.open(db));
			expect(again.resolve(madeThere.key)).toMatchObject({ roles: ["support"] });
			expect(again.resolve(viewer.key)).toMatchObject({ roles: ["viewer"] });
			expect(again.get(fleet.info.id)?.expiresAt).toBe(fleet.info.expiresAt);
			await db.close();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("TYPETORCH_FLEET_KEY (+ _PREVIOUS), an alias that was never released, stops the start naming TYPETORCH_API_KEY", () => {
		const base = { TYPETORCH_ADMIN_TOKEN: ADMIN, TYPETORCH_DATA_DIR: "/tmp/never-used", TYPETORCH_EXPLORER: "off" };
		const previous = "previous-fleet-key-for-tests-0123456789ab";
		expect(() => loadConfig([], { ...base, TYPETORCH_FLEET_KEY: API, TYPETORCH_FLEET_KEY_PREVIOUS: previous })).toThrow(/TYPETORCH_FLEET_KEY is no longer read: rename it to TYPETORCH_API_KEY/);
		expect(loadConfig([], { ...base, TYPETORCH_API_KEY: API }).apiKeys).toEqual([API]);
		// Next to its new name it is only a warning.
		const both = loadConfig([], { ...base, TYPETORCH_API_KEY: API, TYPETORCH_FLEET_KEY: previous });
		expect(both.apiKeys).toEqual([API]);
		expect(both.warnings.join("\n")).toContain("TYPETORCH_FLEET_KEY is ignored");
	});
});
