/**
 * Read-only over the routes: a user with the viewer role (or a read-only capped session) reads everything the explorer
 * shows and is refused (403) on everything that changes something or is sensitive. The sign-in itself is in
 * oauth.test.ts; here the session is made directly (sessions.create), with no Roblox in the loop. Also the one-time move
 * of the removed Viewers list (TYPETORCH_WEB_VIEWERS and the Settings page's list) into users. Every token is made up.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startApp } from "../src/server/app.ts";
import { loadConfig } from "../src/server/config.ts";
import { ADMIN, API, T0, asJson, bearer, harness, json, post, type Harness } from "./harness.ts";

const XT = { "x-typetorch": "1" };
const JSON_TYPE = { "content-type": "application/json" };
const JOB = "web-role-job-1";
const VIEWER = 4004;

describe("the web role", () => {
	let h: Harness;
	let web: Record<string, string>;

	beforeAll(async () => {
		h = await harness({ TYPETORCH_WEB_VIEWERS: String(VIEWER) });
		web = { cookie: `tt_session=${h.app.sessions.create({ kind: "roblox", userId: VIEWER, name: "ViewerName" }, "web")}` };
		// One live server, so the fleet routes have something to show.
		expect((await h.call("/v1/fleet/heartbeat", post(API, { j: JOB, pv: 1, players: 3, tps: 60, mem: 100, up: 10 }))).status).toBe(202);
	});
	afterAll(() => h.close());

	test("the config reads TYPETORCH_WEB_VIEWERS only for its one-time move; a bad entry is a warning, not a stop", () => {
		const base = { TYPETORCH_API_KEY: API, TYPETORCH_ADMIN_TOKEN: ADMIN, TYPETORCH_DATA_DIR: "/tmp/never-used", TYPETORCH_EXPLORER: "off" };
		const bad = loadConfig([], { ...base, TYPETORCH_WEB_VIEWERS: "12, abc" });
		expect(bad.legacyWebViewers).toEqual([]);
		expect(bad.warnings.join(" ")).toContain("TYPETORCH_WEB_VIEWERS is ignored");
		expect(loadConfig([], { ...base, TYPETORCH_WEB_VIEWERS: "30, 10,10 20" }).legacyWebViewers).toEqual([10, 20, 30]);
		expect(loadConfig([], base).legacyWebViewers).toEqual([]);
	});

	test("GET /v1/auth/check says role web; no token logs in as web (the admin token stays admin)", async () => {
		expect(await asJson(await h.call("/v1/auth/check", { headers: web }))).toMatchObject({ ok: true, role: "web", via: "cookie", user: { kind: "roblox", userId: VIEWER } });
		const res = await h.call("/v1/auth/login", { method: "POST", ...json({ token: ADMIN }), headers: { ...JSON_TYPE, ...XT } });
		expect(await asJson(res)).toMatchObject({ role: "admin" });
		// Sign-out ends a web session like any other.
		const gone = { cookie: `tt_session=${h.app.sessions.create({ kind: "roblox", userId: VIEWER, name: "ViewerName" }, "web")}` };
		expect((await h.call("/v1/auth/logout", { method: "POST", headers: { ...gone, ...XT } })).status).toBe(200);
		expect((await h.call("/v1/queries", { headers: gone })).status).toBe(401);
	});

	test("reads work: queries, SQL, storage, identity, errors, the live stream, fleet lists and a server's view", async () => {
		expect((await h.call("/v1/queries", { headers: web })).status).toBe(200);
		expect((await h.call("/v1/identity", { headers: web })).status).toBe(200);
		expect((await h.call("/v1/errors", { headers: web })).status).toBe(200);
		expect((await h.call("/v1/fleet/servers", { headers: web })).status).toBe(200);
		expect((await h.call("/v1/fleet/alerts", { headers: web })).status).toBe(200);
		expect(await asJson(await h.call(`/v1/fleet/servers/${JOB}`, { headers: web }))).toMatchObject({ state: "live", debug: { watched: false } });
		expect((await h.call("/v1/rollups/daily?from=2026-10-01&to=2026-10-09", { headers: web })).status).toBe(200);
		expect((await h.call("/v1/query/overview", { method: "POST", ...json({ filters: { from: T0 - 86_400_000, to: T0 } }), headers: { ...JSON_TYPE, ...web, ...XT } })).status).toBe(200);
		expect((await h.call("/v1/sql", { method: "POST", ...json({ sql: "select 1 as one" }), headers: { ...JSON_TYPE, ...web, ...XT } })).status).toBe(200);
		// The live stream opens (and is closed here at once).
		const live = await h.call("/v1/live", { headers: web });
		expect(live.status).toBe(200);
		await live.body?.cancel();
	});

	test("changes and owner routes answer 403 read-only", async () => {
		const session = { ...web, ...XT, origin: "http://backend.test" };
		const refused = async (path: string, init: RequestInit) => {
			const res = await h.call(path, { ...init, headers: { ...(init.headers as Record<string, string>), ...session } });
			expect(`${path} ${res.status}`).toBe(`${path} 403`);
			expect((await asJson(res)).error).toContain("read-only");
		};
		// The server's own configuration, even as reads.
		await refused("/v1/settings", {});
		await refused("/v1/storage", {});
		await refused("/v1/fleet/debug/audit", {});
		await refused(`/v1/fleet/servers/${JOB}/commands/nope`, {});
		await refused("/v1/admin/settings", {});
		await refused("/v1/admin/settings", { method: "PATCH", ...json({ ipPerMinute: 5000 }), headers: JSON_TYPE });
		await refused("/v1/admin/settings/test-alert", { method: "POST" });
		await refused("/v1/access", {});
		await refused("/v1/access", { method: "PUT", ...json({ seq: 1, owners: [1] }), headers: JSON_TYPE });
		await refused("/v1/identity/backfill", { method: "POST", ...json({}), headers: JSON_TYPE });
		await refused("/v1/fleet/alerts/1/ack", { method: "POST", ...json({}), headers: JSON_TYPE });
		await refused(`/v1/fleet/servers/${JOB}/watch`, { method: "POST" });
		await refused(`/v1/fleet/servers/${JOB}/commands`, { method: "POST", ...json({ op: "status" }), headers: JSON_TYPE });
		await refused("/v1/erasure", { method: "POST", ...json({ pid: "p1" }), headers: JSON_TYPE });
		// Nothing changed: no watch was opened, the settings are untouched.
		expect(await asJson(await h.call(`/v1/fleet/servers/${JOB}`, { headers: web }))).toMatchObject({ debug: { watched: false } });
		expect((await asJson(await h.call("/v1/admin/settings", { headers: bearer(ADMIN) }))).settings.find((s: { key: string }) => s.key === "ipPerMinute")).toMatchObject({ source: "default" });
		// /healthz gives the web role the plain answer, not the admin view.
		expect(await asJson(await h.call("/healthz", { headers: web }))).toEqual({ ok: true });
	});

	test("a web session still needs the X-TypeTorch header on a change (it is refused by the role either way)", async () => {
		const res = await h.call("/v1/fleet/alerts/1/ack", { method: "POST", ...json({}), headers: { ...JSON_TYPE, ...web } });
		expect(res.status).toBe(403);
		expect((await asJson(res)).error).toContain("x-typetorch");
	});

	test("by method: every POST / PUT / PATCH / DELETE under /v1 is refused to the web role, known route or not; only the two query POSTs pass", async () => {
		const session = { ...web, ...XT, origin: "http://backend.test", ...JSON_TYPE };
		const paths = [
			"/v1/queries",
			"/v1/identity/backfill",
			"/v1/identity/p1/profile",
			"/v1/errors/fp",
			"/v1/live",
			"/v1/rollups/daily",
			"/v1/storage",
			"/v1/settings",
			"/v1/access",
			"/v1/admin/settings",
			"/v1/admin/settings/test-alert",
			"/v1/fleet/servers",
			"/v1/fleet/alerts",
			"/v1/fleet/alerts/1/ack",
			"/v1/fleet/stream",
			`/v1/fleet/servers/${JOB}`,
			`/v1/fleet/servers/${JOB}/watch`,
			`/v1/fleet/servers/${JOB}/commands`,
			`/v1/fleet/servers/${JOB}/commands/x`,
			"/v1/fleet/debug/audit",
			"/v1/no-such-route",
			"/api/v1/fleet/alerts/1/ack",
		];
		for (const path of paths) {
			for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
				const res = await h.call(path, { method, ...json({}), headers: session });
				expect(`${method} ${path} ${res.status}`).toBe(`${method} ${path} 403`);
				expect((await asJson(res)).error).toContain("read-only");
			}
		}
		// The game's own write routes (POST /v1/identity, /v1/errors, ...) never take a session (the API key only): 401.
		for (const path of ["/v1/ingest", "/v1/errors", "/v1/identity", "/v1/fleet/heartbeat"]) expect((await h.call(path, { method: "POST", ...json({}), headers: session })).status).toBe(401);
		// The two read-only POSTs pass the method rule (and are the only ones that do).
		expect((await h.call("/v1/query/overview", { method: "POST", ...json({ filters: { from: T0 - 86_400_000, to: T0 } }), headers: session })).status).toBe(200);
		expect((await h.call("/v1/sql", { method: "POST", ...json({ sql: "select 1 as one" }), headers: session })).status).toBe(200);
		// And the SQL route reads no file for anyone (DuckDB's file functions are refused before the query runs).
		const file = await h.call("/v1/sql", { method: "POST", ...json({ sql: "select * from read_text('/etc/passwd')" }), headers: session });
		expect(file.status).toBe(400);
		expect((await asJson(file)).error).not.toContain("root:");
	});

	test("a viewer is a user with the viewer role: removing them ends the session at once", async () => {
		const mine = { cookie: `tt_session=${h.app.sessions.create({ kind: "roblox", userId: VIEWER, name: "ViewerName" }, "admin")}` };
		expect((await h.call("/v1/queries", { headers: mine })).status).toBe(200);
		const removed = await h.call(`/v1/admin/users/${VIEWER}`, { method: "DELETE", headers: bearer(ADMIN) });
		expect((await asJson(removed)).sessionsEnded).toBeGreaterThanOrEqual(1);
		expect((await h.call("/v1/queries", { headers: mine })).status).toBe(401);
		expect((await h.call("/v1/admin/users", { method: "POST", ...json({ userId: VIEWER, roles: ["viewer"] }), headers: { ...JSON_TYPE, ...bearer(ADMIN) } })).status).toBe(201);
	});
});

describe("the removed Viewers list", () => {
	test("its UserIds (env and the Settings page's file) become users with the viewer role once; a removal sticks across restarts", async () => {
		const dir = mkdtempSync(join(tmpdir(), "tt-viewers-"));
		const logs: string[] = [];
		const env = { TYPETORCH_API_KEY: API, TYPETORCH_ADMIN_TOKEN: ADMIN, TYPETORCH_DATA_DIR: dir, PORT: "0", TYPETORCH_MEMORY_LIMIT: "256MB", TYPETORCH_EXPLORER: "off", TYPETORCH_CENTRAL_LOGIN: "off", TYPETORCH_WEB_VIEWERS: "11,12" };
		// What a backend before plans/38 saved from its Settings page.
		writeFileSync(join(dir, "runtime-settings.json"), JSON.stringify({ version: 1, values: { webViewers: [12, 13], ipPerMinute: 7000 }, audit: [] }));
		const start = async () => {
			const app = await startApp(loadConfig([], env), { manualJobs: true, log: (l) => logs.push(l) });
			const call = (path: string, init: RequestInit = {}) => app.handle(new Request(`http://backend.test${path}`, init), "127.0.0.1");
			return { app, call };
		};
		try {
			const first = await start();
			const users = async (call: (p: string, i?: RequestInit) => Promise<Response>) => ((await asJson(await call("/v1/admin/users", { headers: bearer(ADMIN) }))).users as { userId: number; roles: string[]; source: string }[]).map((u) => [u.userId, u.roles, u.source]).sort();
			expect(await users(first.call)).toEqual([
				[11, ["viewer"], "migrated"],
				[12, ["viewer"], "migrated"],
				[13, ["viewer"], "migrated"],
			]);
			// The other saved settings stay; the list is gone from the file and from the settings.
			expect(first.app.settings.get("ipPerMinute")).toBe(7000);
			const file = await Bun.file(join(dir, "runtime-settings.json")).text();
			expect(file).not.toContain("webViewers");
			expect(logs.some((l) => l.includes("the old Viewers list became users with the viewer role (3 of 3)"))).toBe(true);
			expect((await first.call(`/v1/admin/users/12`, { method: "DELETE", headers: bearer(ADMIN) })).status).toBe(200);
			await first.app.stop();
			// Started again with the variable still set: no re-add, a warning to remove it.
			const second = await start();
			expect((await users(second.call)).map((u) => u[0])).toEqual([11, 13]);
			expect(logs.some((l) => l.includes("TYPETORCH_WEB_VIEWERS is set but no longer read"))).toBe(true);
			await second.app.stop();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}, 30_000);
});
