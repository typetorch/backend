/**
 * Plans/37 remote exec (contract v2), backend side: op `exec` (shape only, v2 args; the kernel checks the signature), its
 * 128 KB args cap and expiry; the `fleet:exec` permission (in no role by default: the admin token and owners' browser
 * sessions hold it, an API key through the exec role); POST /v1/fleet/servers/<job>/exec as the only way in (the generic
 * .../commands refuses op exec); the append-only SQLite exec audit (written before the server can pick the command up,
 * fail closed) and its routes; an alert on every exec (webhook without dedup, a push); heartbeat `rules` / `xr` on server
 * rows. Keys, signatures and bytecode are made up.
 */
import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { wrapSync } from "../src/fleet/db.ts";
import { ExecAuditStore } from "../src/fleet/exec-audit.ts";
import { createNotifier } from "../src/fleet/notify.ts";
import {
	ARGS_MAX,
	checkCommand,
	EXEC_ARGS_MAX,
	EXEC_BYTECODE_MAX,
	execExpiry,
	QUEUED_TTL_MS,
	RemoteDebugHub,
	RemoteDebugInputError,
	RESULT_TTL_MS,
} from "../src/fleet/remote-debug.ts";
import type { Alert } from "../src/fleet/service.ts";
import { parseAlert, parseHeartbeat } from "../src/fleet/service.ts";
import { KeyStore } from "../src/server/keys.ts";
import { EXPO_PUSH_URL } from "../src/server/mobile-push.ts";
import { openApiSpec } from "../src/server/openapi.ts";
import { ADMIN_PERMISSIONS, BUILTIN_ROLES, legacyRole, legacyRoleFor, PERMISSIONS, ruleFor } from "../src/server/permissions.ts";
import { RoleStore, UserStore } from "../src/server/roles.ts";
import { ADMIN, API, asJson, bearer, harness, post, setOwners, T0, type Harness } from "./harness.ts";

const JOB = "7d1e0c2a-2222-4b3c-8d4e-abcdefabcdef";
const DEV_JOB = "dev-job-0000-1111";
/** Text that rides only in the result: it must never reach an audit (memory, files, the SQLite audit, log lines). */
const RESULT_MARKER = "EXEC-RESULT-MARKER-4d2b";
const BYTECODE_MARKER = "BYTECODE-MARKER-91ac";

const b64 = (bytes: number | string) => Buffer.from(typeof bytes === "string" ? bytes : "x".repeat(bytes)).toString("base64");
const SIG = Buffer.alloc(64, 7).toString("base64");
const BYTECODE = b64(`${BYTECODE_MARKER}-luau-bytecode`);
let seq = 0;
/** A well-formed v2 exec args object (a fresh id each call). */
function execArgs(over: Record<string, unknown> = {}): Record<string, unknown> {
	seq++;
	return { v: 2, id: seq.toString(16).padStart(32, "0"), h: "ab".repeat(32), exp: Math.floor(T0 / 1000) + 120, engine: "vm", timeout: 10, rules: "prod", bytecode: BYTECODE, sig: SIG, label: "probe.luau", ...over };
}

const refused = (args: unknown) => {
	try {
		checkCommand("exec", args);
	} catch (error) {
		return error instanceof RemoteDebugInputError ? error.message : `other: ${String(error)}`;
	}
	return undefined;
};

describe("op exec: shape (contract v2)", () => {
	test("a good request passes as sent; label optional; rules dev or prod", () => {
		const args = execArgs();
		expect(checkCommand("exec", args)).toEqual({ op: "exec", args });
		expect(refused(execArgs({ rules: "dev" }))).toBeUndefined();
		const { label: _l, ...bare } = execArgs();
		expect(refused(bare)).toBeUndefined();
	});

	test("v1 requests (v 1, sigF) and every wrong field are refused", () => {
		expect(refused(execArgs({ v: 1 }))).toContain("v must be 2");
		expect(refused(execArgs({ sigF: SIG }))).toContain("sigF");
		const bad: Record<string, unknown>[] = [
			{ v: "2" },
			{ id: "A".repeat(32) },
			{ id: "ab".repeat(15) },
			{ h: "AB".repeat(32) },
			{ exp: 1.5 },
			{ exp: 0 },
			{ engine: "loadstring" },
			{ timeout: 0 },
			{ timeout: 31 },
			{ timeout: undefined },
			{ rules: undefined },
			{ rules: "staging" },
			{ rules: "PROD" },
			{ bytecode: "" },
			{ bytecode: "not base64!" },
			{ bytecode: undefined },
			{ sig: undefined },
			{ sig: Buffer.alloc(63).toString("base64") },
			{ label: "x".repeat(81) },
			{ label: "a\nb" },
			{ label: "a\u009bb" },
			{ label: 5 },
			{ j: JOB },
			{ extra: true },
		];
		for (const over of bad) {
			const args = execArgs(over);
			for (const [k, v] of Object.entries(over)) if (v === undefined) delete args[k];
			expect([over, refused(args)]).toEqual([over, expect.any(String)]);
		}
	});

	test("the 128 KB args cap is exec's only; bytecode at most 64 KB decoded", () => {
		expect(EXEC_ARGS_MAX).toBe(128 * 1024);
		expect(refused(execArgs({ bytecode: b64(EXEC_BYTECODE_MAX) }))).toBeUndefined();
		expect(refused(execArgs({ bytecode: b64(EXEC_BYTECODE_MAX + 1) }))).toContain("over 64 KB");
		expect(refused(execArgs({ bytecode: b64(100 * 1024) }))).toContain(`args over ${EXEC_ARGS_MAX} bytes`);
		expect(() => checkCommand("logs", { since: 1, pad: "x".repeat(ARGS_MAX) })).toThrow(`args over ${ARGS_MAX} bytes`);
	});
});

describe("op exec: the hub", () => {
	test("only POST .../exec queues an exec (an audited id); expiry queued + 30 s + timeout + 15 s", async () => {
		let now = T0;
		let n = 0;
		const hub = new RemoteDebugHub({ clock: () => now, newId: () => `c${++n}` });
		hub.watch(JOB, { kind: "token" });
		expect(() => hub.enqueue(JOB, "exec", execArgs(), { kind: "token" })).toThrow("POST /v1/fleet/servers/<job>/exec only");
		expect(() => hub.enqueue(JOB, "status", {}, { kind: "token" }, "", { exec: { id: "x" } })).toThrow();
		const q = hub.enqueue(JOB, "exec", execArgs({ timeout: 20 }), { kind: "token" }, "", { exec: { id: "audited-1" } });
		if (typeof q === "string") throw new Error(q);
		expect(q.id).toBe("audited-1");
		expect(q.expiresAt).toBe(T0 + QUEUED_TTL_MS);
		now = T0 + 25_000;
		const { commands } = await hub.poll(JOB, 0);
		expect(commands[0]?.exp).toBe(T0 + 30_000 + 20_000 + 15_000);
		expect(execExpiry(T0, { timeout: 1 })).toBe(T0 + 46_000);
		now = T0 + 65_000;
		hub.sweep();
		expect(hub.get("audited-1", { kind: "token" })?.state).toBe("expired");
		expect(hub.auditLog(5)[0]).toMatchObject({ op: "exec", outcome: "expired", id: "audited-1" });
	});

	test("an API key's commands: the game sees the token, other callers can't read them", async () => {
		const hub = new RemoteDebugHub({ clock: () => T0 });
		const key = { kind: "token" as const, key: "abcdefghij" };
		hub.watch(JOB, key);
		hub.enqueue(JOB, "exec", execArgs(), key, "", { exec: { id: "k1" } });
		const { commands } = await hub.poll(JOB, 0);
		expect(commands[0]?.by).toEqual({ kind: "token" });
		expect(hub.get("k1", key)).toBeDefined();
		expect(hub.get("k1", { kind: "token" })).toBeUndefined();
		expect(hub.get("k1", { kind: "token", key: "otherkeyid" })).toBeUndefined();
	});

	test("outcomes (v2 refusals too) and the signer reach the audit hook once; never the result", async () => {
		const finished: Record<string, unknown>[] = [];
		const hub = new RemoteDebugHub({ clock: () => T0, execFinished: (e) => finished.push(e) });
		const t = { kind: "token" as const };
		hub.watch(JOB, t);
		for (let i = 1; i <= 8; i++) hub.enqueue(JOB, "exec", execArgs(), t, "", { exec: { id: `o${i}` } });
		await hub.poll(JOB, 0);
		hub.complete(JOB, [
			{ id: "o1", ok: true, json: JSON.stringify({ ok: true, returns: [RESULT_MARKER], output: [], ms: 12, signer: "a1b2c3d4" }), ms: 14 },
			{ id: "o2", ok: true, json: JSON.stringify({ ok: false, error: `boom ${RESULT_MARKER}`, ms: 2, signer: "a1b2c3d4" }) },
			{ id: "o3", ok: false, error: "signature" },
			{ id: "o4", ok: false, error: "rules_mismatch", signer: "0badc0de" },
			{ id: "o5", ok: false, error: "keys_pending" },
			{ id: "o6", ok: false, error: `weird ${RESULT_MARKER}`, signer: "NOT-HEX!" },
			{ id: "o7", ok: true, json: JSON.stringify({ ok: true, signer: "toolongsigner" }) },
			// A snippet ending error("signature", 0) answers a result that reads like a refusal: it ran, so it's "error".
			{ id: "o8", ok: true, json: JSON.stringify({ ok: false, error: "signature", ms: 3 }) },
		]);
		const byId = Object.fromEntries(finished.map((e) => [e.id, [e.outcome, e.ms, e.signer]]));
		expect(byId).toEqual({
			o1: ["ok", 14, "a1b2c3d4"],
			o2: ["error", 2, "a1b2c3d4"],
			o3: ["signature", null, null],
			o4: ["rules_mismatch", null, "0badc0de"],
			o5: ["keys_pending", null, null],
			o6: ["failed", null, null],
			o7: ["ok", null, null],
			o8: ["error", 3, null],
		});
		expect(JSON.stringify(finished)).not.toContain(RESULT_MARKER);
		expect(JSON.stringify(hub.auditLog(50))).not.toContain(RESULT_MARKER);
		expect(hub.execStats).toMatchObject({ queued: 8, ok: 2, error: 2, refused: 3, failed: 1 });
	});
});

describe("exec audit store: append-only", () => {
	test("rows can't be changed or removed; one outcome per exec; list and fetch", async () => {
		const raw = new Database(":memory:");
		const store = await ExecAuditStore.open(wrapSync(raw));
		const base = { execId: "e".repeat(32), who: "token", ip: "1.2.3.4", job: JOB, branch: "main", rules: "prod" as const, serverRules: null, label: "x.luau", h: "ab".repeat(32), bytes: 20, timeout: 10, bytecode: BYTECODE };
		await store.queued({ ...base, id: "a1", at: T0 });
		await store.queued({ ...base, id: "a2", at: T0 + 1 });
		await expect(store.queued({ ...base, id: "a1", at: T0 + 2 })).rejects.toThrow();
		await store.outcome({ id: "a1", job: JOB, at: T0 + 5, outcome: "ok", ms: 7, signer: "a1b2c3d4" });
		await store.outcome({ id: "a1", job: JOB, at: T0 + 6, outcome: "error", ms: 1, signer: null });
		expect(() => raw.exec("UPDATE exec_audit SET outcome = 'ok'")).toThrow("append-only");
		expect(() => raw.exec("DELETE FROM exec_audit")).toThrow("append-only");
		expect(() => raw.exec("DELETE FROM exec_audit WHERE id = 'a2'")).toThrow("append-only");
		const list = await store.list({ limit: 1 });
		expect(list.entries).toHaveLength(1);
		expect(list.entries[0]).toMatchObject({ id: "a2", outcome: null });
		expect(list.entries[0]).not.toHaveProperty("bytecode");
		const next = await store.list({ before: list.next as number });
		expect(next.entries[0]).toMatchObject({ id: "a1", outcome: "ok", ms: 7, signer: "a1b2c3d4", rules: "prod", who: "token", label: "x.luau" });
		expect((await store.get("a1"))?.bytecode).toBe(BYTECODE);
		expect(await store.get("nope")).toBeUndefined();
		raw.close();
	});

	test("the notifier sends every exec alert (no dedup, no throttle); others keep both", async () => {
		const posts: unknown[] = [];
		const notifier = createNotifier({ url: "https://hooks.example.com/x", format: "json", levels: new Set(["critical", "info"]), perMinute: 2, fetch: (async (_u: string, init?: RequestInit) => (posts.push(JSON.parse(String(init?.body))), new Response("ok"))) as unknown as typeof fetch, resolve: async () => ["93.184.216.34"] });
		const alert = (id: number, code: string): Alert => ({ id, level: "critical", code, message: "m", job: JOB, branch: "main", artifact: null, seq: null, generation: null, kernel: null, source: "server", details: null, createdAt: new Date(T0).toISOString(), at: T0, acked: false, ackedAt: null, ackedBy: null });
		for (let i = 1; i <= 4; i++) notifier.notify(alert(i, "exec"));
		notifier.notify(alert(10, "server_lost"));
		notifier.notify(alert(11, "server_lost"));
		// Only the backend's own exec alert skips the dedup (a game alert can't be code exec anyway: parseAlert refuses it).
		notifier.notify({ ...alert(12, "exec"), source: "game" });
		notifier.notify({ ...alert(13, "exec"), source: "game" });
		await notifier.flush();
		expect(notifier.stats).toMatchObject({ sent: 6, deduped: 2 });
		expect(() => parseAlert({ level: "critical", code: "exec", message: "fake", j: JOB })).toThrow("reserved");
	});
});

describe("fleet:exec: the permission", () => {
	test("in no built-in role but exec; admin is everything else and still reads as admin", () => {
		expect(PERMISSIONS).toContain("fleet:exec");
		for (const role of BUILTIN_ROLES) expect([role.name, role.permissions.includes("fleet:exec")]).toEqual([role.name, role.name === "exec"]);
		expect(BUILTIN_ROLES.find((r) => r.name === "exec")).toMatchObject({ permissions: ["fleet:exec"], builtIn: true, editable: false });
		expect(ADMIN_PERMISSIONS).toEqual(PERMISSIONS.filter((p) => p !== "fleet:exec"));
		expect(legacyRole(new Set(ADMIN_PERMISSIONS))).toBe("admin");
		expect(legacyRoleFor(new Set(ADMIN_PERMISSIONS))).toEqual({ role: "admin", faithful: true });
		expect(legacyRoleFor(new Set(["fleet:exec"]))).toEqual({ role: "lookup", faithful: false });
	});

	test("route table: POST .../exec needs fleet:exec; the row and a command's answer take it as an alternative", () => {
		expect(ruleFor("POST", `/v1/fleet/servers/${JOB}/exec`)).toMatchObject({ permission: "fleet:exec" });
		expect(ruleFor("GET", `/v1/fleet/servers/${JOB}`)).toMatchObject({ permission: "explorer:read", alt: ["fleet:exec"] });
		expect(ruleFor("GET", `/v1/fleet/servers/${JOB}/commands/abc`)).toMatchObject({ permission: "fleet:debug", alt: ["fleet:exec"] });
		expect(ruleFor("POST", `/v1/fleet/servers/${JOB}/commands`)).toEqual({ method: "POST", path: "/v1/fleet/servers/{jobId}/commands", permission: "fleet:debug" });
		expect(ruleFor("GET", "/v1/fleet/exec/audit")).toMatchObject({ permission: "fleet:debug" });
		expect(ruleFor("GET", "/v1/fleet/exec/audit/abc")).toMatchObject({ permission: "fleet:debug" });
		const spec = openApiSpec() as { paths: Record<string, Record<string, Record<string, unknown>>> };
		expect(spec.paths["/v1/fleet/servers/{jobId}/exec"]?.post?.["x-permission"]).toBe("fleet:exec");
		expect(spec.paths["/v1/fleet/servers/{jobId}"]?.get?.["x-permission-alt"]).toEqual(["fleet:exec"]);
		expect(spec.paths["/v1/fleet/exec/audit"]?.get).toBeDefined();
		expect(spec.paths["/v1/fleet/exec/audit/{id}"]?.get).toBeDefined();
	});
});

describe("heartbeat rules and xr", () => {
	test("parsed strictly: rules dev / prod, xr a whole number; anything else is null", () => {
		expect(parseHeartbeat({ j: JOB, rules: "dev", xr: 3 })).toMatchObject({ rules: "dev", execRuns: 3, experiment: 0 });
		expect(parseHeartbeat({ j: JOB, rules: "prod", x: 1 })).toMatchObject({ rules: "prod", execRuns: null, experiment: 1 });
		for (const bad of [{ rules: "PROD", xr: -1 }, { rules: 1, xr: 1.5 }, { rules: "staging", xr: "2" }]) expect(parseHeartbeat({ j: JOB, ...bad })).toMatchObject({ rules: null, execRuns: null });
	});
});

describe("POST /v1/fleet/servers/<job>/exec", () => {
	let h: Harness;
	const keys: Record<string, string> = {};
	const webhook: Record<string, any>[] = [];
	const pushes: Record<string, any>[] = [];
	const OWNER = 5151;
	const VIEWER = 4242;
	const XT = { "x-typetorch": "1" };
	const hb = (j: string, over: Record<string, unknown> = {}) => ({ j, t: "public", b: "gnome-dev", c: "dev", a: "art-1", n: 3, m: 20, s: Math.floor((h.now() - 3_600_000) / 1000), u: Math.floor(h.now() / 1000), p: 1001, v: "0.6.0", q: 7, g: 2, h: "ok", sv: 2, ...over });
	const exec = (token: string, body: unknown, job = JOB, extra: Record<string, string> = {}) =>
		h.call(`/v1/fleet/servers/${job}/exec`, { method: "POST", headers: { "content-type": "application/json", ...(token ? bearer(token) : {}), ...extra }, body: JSON.stringify(body) });
	const poll = (job = JOB) => h.call("/v1/fleet/commands?wait=0", { headers: { ...bearer(API), "x-tt-job": job } });
	const results = (list: unknown[], job = JOB) => h.call("/v1/fleet/results", post(API, { j: job, results: list }));
	const read = (token: string, id: string, job = JOB) => h.call(`/v1/fleet/servers/${job}/commands/${id}`, { headers: bearer(token) });
	const drain = async (job = JOB, json = "{}") => {
		const { commands } = await asJson(await poll(job));
		if (commands.length) await results(commands.map((c: { id: string }) => ({ id: c.id, ok: true, json })), job);
		return commands as { id: string; op: string; args: Record<string, unknown> }[];
	};
	const session = (userId: number, role: "admin" | "web" = "admin") => ({ cookie: `tt_session=${h.app.sessions.create({ kind: "roblox", userId, name: `User${userId}` }, role)}`, ...XT });
	const auditRows = (): Record<string, any>[] => {
		const db = new Database(join(h.dir, "fleet.sqlite"), { readonly: true });
		try {
			return db.query("SELECT * FROM exec_audit ORDER BY seq").all() as Record<string, any>[];
		} finally {
			db.close();
		}
	};
	const until = async (done: () => boolean) => {
		const deadline = Date.now() + 10_000;
		while (!done()) {
			if (Date.now() > deadline) throw new Error("timed out");
			await Bun.sleep(10);
		}
	};

	beforeAll(async () => {
		const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
			const url = String(input instanceof Request ? input.url : input);
			if (url === "https://hooks.example.com/tt") {
				webhook.push(JSON.parse(String(init?.body)));
				return new Response("ok");
			}
			if (url === EXPO_PUSH_URL) {
				const messages = JSON.parse(String(init?.body)) as Record<string, any>[];
				pushes.push(...messages);
				return Response.json({ data: messages.map(() => ({ status: "ok", id: "t" })) });
			}
			return new Response("not found", { status: 404 });
		}) as typeof fetch;
		h = await harness({ TYPETORCH_PARTS: "fleet", TYPETORCH_ALERT_WEBHOOK_URL: "https://hooks.example.com/tt", TYPETORCH_ALERT_WEBHOOK_FORMAT: "json" }, { fetch: fakeFetch });
		expect(await setOwners(h, [OWNER])).toBe(200);
		expect((await h.call("/v1/admin/users", post(ADMIN, { userId: VIEWER, roles: ["viewer"] }))).status).toBe(201);
		for (const [name, roles] of [["exec", ["exec"]], ["admin", ["admin"]], ["analyst", ["analyst"]], ["fleet", ["fleet"]]] as const) {
			const r = await h.call("/v1/admin/keys", post(ADMIN, { name: `${name}-key`, roles }));
			expect(r.status).toBe(201);
			keys[name] = (await asJson(r)).key;
		}
		// The server's row says prod rules (no `rules` field: an older kernel counts as prod too).
		expect((await h.call("/v1/fleet/heartbeat", post(API, hb(JOB, { rules: "prod" })))).status).toBe(202);
		expect((await h.call("/v1/fleet/heartbeat", post(API, hb(DEV_JOB, { rules: "dev", b: "feature-x" })))).status).toBe(202);
		// A phone with alert pushes on.
		const minted = await asJson(await h.call("/v1/auth/mobile/token", { method: "POST", body: JSON.stringify({ device: "Pixel" }), headers: { "content-type": "application/json", ...bearer(ADMIN) } }));
		const reg = await h.call("/v1/mobile/push", { method: "POST", body: JSON.stringify({ token: "ExponentPushToken[aaaaaaaaaaaaaaaaaaaaaa]", milestones: false, alerts: true }), headers: { "content-type": "application/json", ...bearer(minted.token) } });
		expect(reg.status).toBe(200);
	});
	afterAll(() => h.close());

	test("who holds fleet:exec: the admin token and an owner's session yes; an admin API key, a viewer, the fleet key no", async () => {
		expect((await asJson(await h.call("/v1/auth/me", { headers: bearer(ADMIN) }))).permissions).toContain("fleet:exec");
		expect((await asJson(await h.call("/v1/auth/me", { headers: bearer(keys.admin) }))).permissions).not.toContain("fleet:exec");
		expect(await asJson(await h.call("/v1/auth/me", { headers: bearer(keys.admin) }))).toMatchObject({ role: "admin" });
		expect((await asJson(await h.call("/v1/auth/me", { headers: bearer(keys.exec) }))).permissions).toEqual(["fleet:exec"]);
		expect((await asJson(await h.call("/v1/auth/me", { headers: session(OWNER) }))).permissions).toContain("fleet:exec");

		expect((await exec(ADMIN, { args: execArgs() })).status).toBe(200);
		expect((await exec("", { args: execArgs() }, JOB, session(OWNER))).status).toBe(200);
		expect((await exec(keys.exec, { args: execArgs() })).status).toBe(200);
		expect(await asJson(await exec(keys.admin, { args: execArgs() }))).toEqual({ error: "forbidden", need: "fleet:exec" });
		expect(await asJson(await exec(keys.analyst, { args: execArgs() }))).toEqual({ error: "forbidden", need: "fleet:exec" });
		expect((await exec("", { args: execArgs() }, JOB, session(VIEWER))).status).toBe(403);
		expect((await exec(keys.fleet, { args: execArgs() })).status).toBe(403);
		expect((await exec(API, { args: execArgs() })).status).toBe(401);
		expect((await exec("", { args: execArgs() })).status).toBe(401);
		const queued = await drain();
		expect(queued.map((c) => c.op)).toEqual(["exec", "exec", "exec"]);
	});

	test("escalation: an admin API key (no fleet:exec) can't make an exec key, an exec role or an owner; the admin token can", async () => {
		const as = (token: string, path: string, body: unknown, method = "POST") => h.call(path, { method, headers: { "content-type": "application/json", ...bearer(token) }, body: JSON.stringify(body) });
		const key = await as(keys.admin, "/v1/admin/keys", { name: "sneaky-exec", roles: ["exec"] });
		expect([key.status, (await asJson(key)).error]).toEqual([403, "you can't give or take away fleet:exec: you don't hold it"]);
		expect((await as(keys.admin, "/v1/admin/roles", { name: "ops", permissions: ["explorer:read", "fleet:exec"] })).status).toBe(403);
		const owner = await as(keys.admin, "/v1/admin/users", { userId: 6161, roles: ["admin"] });
		expect(owner.status).toBe(403);
		expect((await asJson(owner)).error).toMatch(/^only the admin token \(TYPETORCH_ADMIN_TOKEN from env\) or an owner can give or take away the admin role/);
		expect((await as(keys.admin, `/v1/admin/users/${OWNER}`, { roles: ["viewer"] }, "PATCH")).status).toBe(403);
		expect((await as(keys.admin, `/v1/admin/users/${VIEWER}`, { roles: ["admin"] }, "PATCH")).status).toBe(403);
		// Non-admin users stay the admin key's to manage.
		expect((await as(keys.admin, "/v1/admin/users", { userId: 6262, roles: ["viewer"] })).status).toBe(201);
		// The admin token holds fleet:exec: it may give it, as `roles: ["exec"]` or the older `role: "exec"` (the CLI's).
		expect((await as(ADMIN, "/v1/admin/keys", { name: "made-exec", roles: ["exec"] })).status).toBe(201);
		const legacy = await as(ADMIN, "/v1/admin/keys", { name: "legacy-exec", role: "exec" });
		expect(legacy.status).toBe(201);
		expect(await asJson(legacy)).toMatchObject({ roles: ["exec"], permissions: ["fleet:exec"] });
	});

	test("an exec key reads the targeted server's row (no addresses, no history) and nothing else", async () => {
		const row = await asJson(await h.call(`/v1/fleet/servers/${JOB}`, { headers: bearer(keys.exec) }));
		expect(Object.keys(row).sort()).toEqual(["server", "state"]);
		expect(row.server).toMatchObject({ job: JOB, rules: "prod", execRuns: 0 });
		expect(row.server).not.toHaveProperty("ip");
		expect((await h.call(`/v1/fleet/servers/${JOB}/metrics`, { headers: bearer(keys.exec) })).status).toBe(403);
		expect((await h.call("/v1/fleet/servers", { headers: bearer(keys.exec) })).status).toBe(403);
		expect((await h.call(`/v1/fleet/servers/${JOB}/watch`, { method: "POST", headers: bearer(keys.exec) })).status).toBe(403);
		expect((await h.call(`/v1/fleet/servers/${JOB}/commands`, post(keys.exec, { op: "status" }))).status).toBe(403);
		expect((await h.call("/v1/fleet/debug/audit", { headers: bearer(keys.exec) })).status).toBe(403);
		expect((await h.call("/v1/fleet/exec/audit", { headers: bearer(keys.exec) })).status).toBe(403);
		// The admin token still gets the full view.
		expect(await asJson(await h.call(`/v1/fleet/servers/${JOB}`, { headers: bearer(ADMIN) }))).toHaveProperty("debug");
	});

	test("the generic .../commands refuses op exec (400) before any limit; v1 args are refused (400); nothing queued", async () => {
		await h.call(`/v1/fleet/servers/${JOB}/watch`, { method: "POST", headers: bearer(ADMIN) });
		const generic = await h.call(`/v1/fleet/servers/${JOB}/commands`, post(ADMIN, { op: "exec", args: execArgs() }));
		expect(generic.status).toBe(400);
		expect((await asJson(generic)).error).toContain("POST /v1/fleet/servers/<job>/exec only");
		expect((await exec(ADMIN, { args: execArgs({ v: 1 }) })).status).toBe(400);
		expect((await exec(ADMIN, { args: execArgs({ sigF: SIG }) })).status).toBe(400);
		expect((await exec(ADMIN, { args: execArgs(), wait: 46 })).status).toBe(400);
		expect((await exec(ADMIN, { args: execArgs(), extra: 1 })).status).toBe(400);
		expect((await exec(ADMIN, { args: execArgs() }, "never-seen-job")).status).toBe(409);
		// Other commands keep their 32 KB body cap.
		expect((await h.call(`/v1/fleet/servers/${JOB}/commands`, post(ADMIN, { op: "logs", args: { since: 1 }, pad: "x".repeat(40 * 1024) }))).status).toBe(413);
		expect(await drain()).toEqual([]);
	});

	test("the audit row (with the full bytecode) exists before the server can pick the command up; the outcome row follows", async () => {
		const before = auditRows().length;
		const pending = exec(ADMIN, { args: execArgs({ label: "state.luau" }), wait: 5 });
		let picked: { id: string; op: string; args: Record<string, unknown> } | undefined;
		for (let i = 0; i < 200 && !picked; i++) {
			await Bun.sleep(10);
			picked = (await asJson(await poll())).commands[0];
			if (picked) {
				// Already on disk when the kernel gets it.
				const row = auditRows().find((r) => r.id === picked?.id && r.kind === "queued");
				expect(row).toMatchObject({ who: "token", ip: "127.0.0.1", job: JOB, branch: "gnome-dev", rules: "prod", server_rules: "prod", label: "state.luau", h: "ab".repeat(32), timeout: 10, bytecode: BYTECODE });
			}
		}
		expect(picked?.op).toBe("exec");
		const answer = { ok: true, returns: [RESULT_MARKER], output: [{ t: 0, kind: "output", text: "hi" }], ms: 3, interrupts: 10, engine: "vm", signer: "a1b2c3d4" };
		await results([{ id: picked?.id, ok: true, json: JSON.stringify(answer), ms: 4, signer: "a1b2c3d4" }]);
		expect(await asJson(await pending)).toEqual({ id: picked?.id, state: "done", result: answer });
		await until(() => auditRows().some((r) => r.id === picked?.id && r.kind === "outcome"));
		expect(auditRows().find((r) => r.id === picked?.id && r.kind === "outcome")).toMatchObject({ outcome: "ok", ms: 4, signer: "a1b2c3d4" });
		expect(auditRows().length).toBe(before + 2);
		// The routes: the list without the bytecode, one entry with it; never the result.
		const list = await asJson(await h.call(`/v1/fleet/exec/audit?job=${JOB}&limit=200`, { headers: bearer(ADMIN) }));
		const entry = list.entries.find((e: { id: string }) => e.id === picked?.id);
		expect(entry).toMatchObject({ who: "token", rules: "prod", serverRules: "prod", label: "state.luau", outcome: "ok", ms: 4, signer: "a1b2c3d4", branch: "gnome-dev" });
		expect(entry).not.toHaveProperty("bytecode");
		const one = await asJson(await h.call(`/v1/fleet/exec/audit/${picked?.id}`, { headers: bearer(ADMIN) }));
		expect(one.bytecode).toBe(BYTECODE);
		expect((await h.call("/v1/fleet/exec/audit/nope", { headers: bearer(ADMIN) })).status).toBe(404);
		expect(JSON.stringify(list) + JSON.stringify(auditRows()) + h.logs.join("\n")).not.toContain(RESULT_MARKER);
		// A viewer (no fleet:debug / sensitive:read) can't read the exec audit.
		expect((await h.call("/v1/fleet/exec/audit", { headers: session(VIEWER, "admin") })).status).toBe(403);
	});

	test("refusals are audited with their code (and the signer when the kernel names it)", async () => {
		const r = await asJson(await exec(keys.exec, { args: execArgs() }));
		const [c] = await asJson(await poll()).then((b) => b.commands);
		expect(c.id).toBe(r.id);
		// busy comes after the signature check: the kernel names the signer.
		await results([{ id: c.id, ok: false, error: "busy", signer: "0badc0de" }]);
		await until(() => auditRows().some((row) => row.id === r.id && row.kind === "outcome"));
		expect(auditRows().find((row) => row.id === r.id && row.kind === "queued")).toMatchObject({ who: expect.stringMatching(/^key:/) });
		expect(auditRows().find((row) => row.id === r.id && row.kind === "outcome")).toMatchObject({ outcome: "busy", signer: "0badc0de" });
		expect(await asJson(await read(keys.exec, r.id))).toMatchObject({ state: "failed", error: "busy" });
		expect((await read(ADMIN, r.id)).status).toBe(404);
	});

	test("fail closed: when the audit can't be written, the exec is refused (503) and never queued", async () => {
		const db = new Database(join(h.dir, "fleet.sqlite"));
		db.exec("ALTER TABLE exec_audit RENAME TO exec_audit_moved");
		try {
			const res = await exec(ADMIN, { args: execArgs() });
			expect(res.status).toBe(503);
			expect((await asJson(res)).error).toContain("exec_audit_unavailable");
			expect(await drain()).toEqual([]);
		} finally {
			db.exec("ALTER TABLE exec_audit_moved RENAME TO exec_audit");
			db.close();
		}
		// The quota read works but the row can't be written: the same.
		const db2 = new Database(join(h.dir, "fleet.sqlite"));
		db2.exec("CREATE TRIGGER exec_audit_test_block BEFORE INSERT ON exec_audit WHEN NEW.kind = 'queued' BEGIN SELECT RAISE(ABORT, 'disk full (test)'); END");
		try {
			const res = await exec(ADMIN, { args: execArgs() });
			expect(res.status).toBe(503);
			expect((await asJson(res)).error).toBe("exec_audit_unavailable: disk full (test)");
			expect(await drain()).toEqual([]);
		} finally {
			db2.exec("DROP TRIGGER exec_audit_test_block");
			db2.close();
		}
		expect((await exec(ADMIN, { args: execArgs() })).status).toBe(200);
		await drain();
	});

	test("the daily quota: 200 execs or 20 MB of bytecode per caller per UTC day, checked before the audit row", async () => {
		const mint = async (name: string) => (await asJson(await h.call("/v1/admin/keys", post(ADMIN, { name, roles: ["exec"] })))).key as string;
		const whoOf = async (token: string) => {
			const r = await asJson(await exec(token, { args: execArgs() }));
			await drain();
			return auditRows().find((row) => row.id === r.id && row.kind === "queued")?.who as string;
		};
		// The quota sums the audit's decoded `bytes` column (not the stored base64 text).
		const fill = (who: string, rows: number, bytes = 1) => {
			const db = new Database(join(h.dir, "fleet.sqlite"));
			try {
				const insert = db.prepare("INSERT INTO exec_audit (kind, id, at, who, job, bytes, bytecode) VALUES ('queued', ?, ?, ?, ?, ?, 'QQ==')");
				for (let i = 0; i < rows; i++) insert.run(`fill-${who}-${i}-${bytes}`, h.now(), who, JOB, bytes);
			} finally {
				db.close();
			}
		};
		const quotaRows = () => auditRows().filter((row) => row.kind === "queued").length;
		// Count: this caller has 1 (the probe) + 198 = 199 today; the 200th goes, the 201st is refused.
		const counted = await mint("quota-count");
		const who = await whoOf(counted);
		fill(who, 198);
		expect((await exec(counted, { args: execArgs() })).status).toBe(200);
		await drain();
		const before = quotaRows();
		const refused = await exec(counted, { args: execArgs() });
		expect(refused.status).toBe(429);
		expect((await asJson(refused)).error).toStartWith("exec_quota: at most 200 execs or 20 MB of bytecode per caller per UTC day (you have 200,");
		// T0 is 12:00 UTC: it resets in 12 hours.
		expect(refused.headers.get("retry-after")).toBe(String(12 * 3600));
		expect(quotaRows()).toBe(before);
		expect(await drain()).toEqual([]);
		// Another caller isn't affected.
		expect((await exec(ADMIN, { args: execArgs() })).status).toBe(200);
		await drain();
		// Bytes: 20 MB of (decoded) bytecode already today refuses the next, whatever the count.
		const heavy = await mint("quota-bytes");
		const heavyWho = await whoOf(heavy);
		fill(heavyWho, 1, 20 * 1024 * 1024 - 2);
		const big = await exec(heavy, { args: execArgs() });
		expect(big.status).toBe(429);
		expect((await asJson(big)).error).toContain("(you have 2,");
	});

	test("an alert on every exec: prod critical, dev info; two in a minute on one branch = two webhook posts and two pushes", async () => {
		const alertsBefore = (await asJson(await h.call("/v1/fleet/alerts?limit=500", { headers: bearer(ADMIN) }))).alerts.filter((a: Alert) => a.code === "exec").length;
		webhook.length = 0;
		pushes.length = 0;
		expect((await exec(ADMIN, { args: execArgs({ label: "one.luau" }) })).status).toBe(200);
		expect((await exec(ADMIN, { args: execArgs({ label: "two.luau" }) })).status).toBe(200);
		await drain();
		// Dev rules on both sides: info (the webhook sends critical only by default; the push still goes).
		expect((await exec(ADMIN, { args: execArgs({ rules: "dev" }) }, DEV_JOB)).status).toBe(200);
		// Signed dev but the row says prod: prod.
		expect((await exec(ADMIN, { args: execArgs({ rules: "dev" }) })).status).toBe(200);
		await drain();
		await drain(DEV_JOB);
		const alerts = (await asJson(await h.call("/v1/fleet/alerts?limit=500", { headers: bearer(ADMIN) }))).alerts.filter((a: Alert) => a.code === "exec");
		expect(alerts.length - alertsBefore).toBe(4);
		const newest = alerts.slice(0, 4).reverse();
		expect(newest.map((a: Alert) => [a.level, a.job])).toEqual([
			["critical", JOB],
			["critical", JOB],
			["info", DEV_JOB],
			["critical", JOB],
		]);
		expect(newest[0].message).toContain('"one.luau"');
		await until(() => webhook.length >= 3 && pushes.length >= 4);
		expect(webhook).toHaveLength(3);
		expect(pushes).toHaveLength(4);
		expect(pushes[0]).toMatchObject({ channelId: "alerts", data: { kind: "exec", job: JOB, rules: "prod" } });
		// It fires at queue time: the text says queued, never ran.
		expect(pushes[0].title).toContain("remote exec queued on a PROD server");
		expect(pushes[0].body).toMatch(/ queued /);
		expect(JSON.stringify(pushes)).not.toMatch(/\bran\b/);
		expect(pushes.find((p) => p.data.job === DEV_JOB)?.data.rules).toBe("dev");
	});

	test("heartbeat rules / xr: stored on the row, xr never goes down, a heartbeat without them keeps them", async () => {
		const J = "hb-exec-job";
		const row = async () => (await asJson(await h.call(`/v1/fleet/servers/${J}`, { headers: bearer(ADMIN) }))).server;
		await h.call("/v1/fleet/heartbeat", post(API, hb(J)));
		expect(await row()).toMatchObject({ rules: null, execRuns: 0 });
		await h.call("/v1/fleet/heartbeat", post(API, hb(J, { rules: "dev", xr: 2 })));
		expect(await row()).toMatchObject({ rules: "dev", execRuns: 2 });
		await h.call("/v1/fleet/heartbeat", post(API, hb(J, { xr: 1 })));
		expect(await row()).toMatchObject({ rules: "dev", execRuns: 2 });
		await h.call("/v1/fleet/heartbeat", post(API, hb(J, { rules: "prod", xr: 5, x: 1 })));
		expect(await row()).toMatchObject({ rules: "prod", execRuns: 5, experiment: true });
		const list = await asJson(await h.call("/v1/fleet/servers", { headers: bearer(ADMIN) }));
		expect(list.servers.find((s: { job: string }) => s.job === J)).toMatchObject({ rules: "prod", execRuns: 5 });
	});

	test("answers live 3 minutes; /healthz counts execs", async () => {
		const res = await asJson(await exec(keys.exec, { args: execArgs() }));
		await drain(JOB, JSON.stringify({ ok: false, error: "disabled" }));
		expect(await asJson(await read(keys.exec, res.id))).toMatchObject({ state: "done", result: { ok: false, error: "disabled" } });
		h.setNow(T0 + RESULT_TTL_MS + 1);
		expect((await read(keys.exec, res.id)).status).toBe(404);
		h.setNow(T0);
		const health = await asJson(await h.call("/healthz", { headers: bearer(ADMIN) }));
		expect(health.remoteDebug.exec).toMatchObject({ queued: expect.any(Number), ok: expect.any(Number) });
	});
	test("20 execs a minute per caller (429), others unaffected", async () => {
		h.setNow(T0 + 10 * 60_000);
		await h.call("/v1/fleet/heartbeat", post(API, hb("limit-job")));
		let last = 0;
		let okCount = 0;
		for (let i = 0; i < 21; i++) {
			const r = await exec(keys.exec, { args: execArgs() }, "limit-job");
			last = r.status;
			if (r.status === 200) okCount++;
			await drain("limit-job");
		}
		expect(okCount).toBe(20);
		expect(last).toBe(429);
		expect((await exec(ADMIN, { args: execArgs() }, "limit-job")).status).toBe(200);
		await drain("limit-job");
		h.setNow(T0);
	});
});

describe("the env admin key (TYPETORCH_ADMIN_TOKEN) and fleet:exec", () => {
	let h: Harness;
	const OWNER = 5151;
	let adminKey = "";
	let envId = "";
	const XT = { "x-typetorch": "1" };
	const owner = () => ({ cookie: `tt_session=${h.app.sessions.create({ kind: "roblox", userId: OWNER, name: `User${OWNER}` }, "admin")}`, ...XT });
	const send = (headers: Record<string, string>, path: string, method: string, body?: unknown) =>
		h.call(path, { method, headers: { "content-type": "application/json", ...headers }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
	const perms = async (token: string): Promise<string[]> => (await asJson(await h.call("/v1/auth/me", { headers: bearer(token) }))).permissions;

	beforeAll(async () => {
		h = await harness({ TYPETORCH_PARTS: "fleet" });
		expect(await setOwners(h, [OWNER])).toBe(200);
		const made = await h.call("/v1/admin/keys", post(ADMIN, { name: "admin-key", roles: ["admin"] }));
		adminKey = (await asJson(made)).key;
		const list = (await asJson(await h.call("/v1/admin/keys", { headers: bearer(ADMIN) }))).keys as { id: string; origin?: string }[];
		envId = list.find((k) => k.origin === "env:admin")?.id ?? "";
		expect(envId).toMatch(/^[0-9a-z]{10}$/);
	});
	afterAll(() => h.close());

	test("an admin API key can't change, revoke or regenerate it (it holds fleet:exec)", async () => {
		const message = /^only the admin token \(TYPETORCH_ADMIN_TOKEN from env\) or an owner can change, revoke or regenerate the env admin key/;
		for (const [method, path, body] of [
			["PATCH", `/v1/admin/keys/${envId}`, { roles: ["viewer"] }],
			["DELETE", `/v1/admin/keys/${envId}`, undefined],
			["POST", `/v1/admin/keys/${envId}/regenerate`, { keepOldHours: 1 }],
		] as const) {
			const r = await send(bearer(adminKey), path, method, body);
			expect(r.status).toBe(403);
			expect((await asJson(r)).error).toMatch(message);
		}
		expect(await perms(ADMIN)).toContain("fleet:exec");
	});

	test("it holds fleet:exec only while it has the admin role", async () => {
		expect((await send(owner(), `/v1/admin/keys/${envId}`, "PATCH", { roles: ["viewer"] })).status).toBe(200);
		expect(await perms(ADMIN)).not.toContain("fleet:exec");
		// Demoted, it no longer holds fleet:exec, but giving it the admin role back would: an admin API key can't.
		const regrant = await send(bearer(adminKey), `/v1/admin/keys/${envId}`, "PATCH", { roles: ["admin"] });
		expect(regrant.status).toBe(403);
		expect(await perms(ADMIN)).not.toContain("fleet:exec");
		expect((await send(owner(), `/v1/admin/keys/${envId}`, "PATCH", { roles: ["admin"] })).status).toBe(200);
		expect(await perms(ADMIN)).toContain("fleet:exec");
	});

	test("regenerated by a fleet:exec holder, the new key keeps exec as the exec role", async () => {
		const r = await send(owner(), `/v1/admin/keys/${envId}/regenerate`, "POST", { keepOldHours: 1 });
		expect(r.status).toBe(201);
		const done = await asJson(r);
		expect(done.roles).toEqual(["admin", "exec"]);
		expect(done.permissions).toContain("fleet:exec");
		expect(await perms(done.key)).toContain("fleet:exec");
	});
});

describe("a custom role named exec from before", () => {
	test("is renamed exec-custom-<date> with its users and keys at start, logged; nobody gains fleet:exec", async () => {
		const db = wrapSync(new Database(":memory:"));
		const roles = await RoleStore.open(db, () => T0);
		await UserStore.open(db, roles, () => T0);
		const keys = await KeyStore.open(db, roles, () => T0);
		const made = await keys.create({ name: "old-exec-key", roles: ["viewer"] }, "test", () => {});
		// What a build before plans/37 v2 could hold: a custom role "exec", a user and a key in it.
		await db.run(`INSERT INTO roles VALUES ('exec', 'my exec role', '["explorer:read"]', 1, 'x', 1)`);
		await db.run(`INSERT INTO users VALUES (9191, '["exec"]', 'explorer', '', 1, 'x')`);
		await db.run(`UPDATE api_keys SET roles = '["viewer","exec"]' WHERE id = ?`, [made.info.id]);

		const lines: string[] = [];
		const again = await RoleStore.open(db, () => T0, (line) => lines.push(line));
		const users = await UserStore.open(db, again, () => T0);
		const keys2 = await KeyStore.open(db, again, () => T0);
		expect(lines).toHaveLength(1);
		expect(lines[0]).toStartWith('WARNING: a custom role named "exec" existed');
		expect(lines[0]).toContain('renamed "exec-custom-20261009"');
		expect(lines[0]).toContain("1 user(s) and 1 key(s)");
		expect(again.get("exec-custom-20261009")).toMatchObject({ description: "my exec role", permissions: ["explorer:read"], builtIn: false });
		expect(again.get("exec")).toMatchObject({ builtIn: true, permissions: ["fleet:exec"] });
		expect(users.get(9191)?.roles).toEqual(["exec-custom-20261009"]);
		expect(keys2.get(made.info.id)).toMatchObject({ roles: ["viewer", "exec-custom-20261009"] });
		expect(keys2.get(made.info.id)?.permissions).not.toContain("fleet:exec");
		// Once: the next start finds nothing to rename.
		await RoleStore.open(db, () => T0, (line) => lines.push(line));
		expect(lines).toHaveLength(1);
	});
});
