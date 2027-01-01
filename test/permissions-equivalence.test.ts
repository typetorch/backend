/**
 * Equivalence (plans/38 test 2): every route in the OpenAPI spec × every legacy principal gives the same allow / deny as
 * the code before the permissions refactor, recorded in test/fixtures/permissions-matrix.json by the same driver
 * (test/permissions-matrix.ts). Intentional differences are the rules in `changed` below, each with its reason; since
 * 2026-12-06 (keys only) the env tokens are API key records, so "env-*" and "session-token" are those keys.
 *
 * Record again (only when a route is added, with its new cells checked by hand): TT_RECORD_MATRIX=1 bun test permissions-equivalence
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { openApiSpec } from "../src/server/openapi.ts";
import { classOf, PRINCIPALS, runMatrix, specRoutes, type Cell, type Matrix, type MatrixRun, type PrincipalName } from "./permissions-matrix.ts";

const FIXTURE = new URL("./fixtures/permissions-matrix.json", import.meta.url);
const RECORD = process.env.TT_RECORD_MATRIX === "1";

type Klass = "allow" | "deny";
const spec = openApiSpec() as { paths: Record<string, Record<string, { "x-roles": string[] }>> };
const rolesOf = (key: string): string[] => {
	const [method, path] = key.split(" ") as [string, string];
	return spec.paths[path]?.[method.toLowerCase()]?.["x-roles"] ?? [];
};
const NAMED_KEYS: PrincipalName[] = ["key-game", "key-lookup", "key-support", "key-analyst", "key-admin"];

/**
 * The intentional differences (plans/38), each a rule with its reason. Returns the new class for a cell, or undefined
 * when the cell must stay as it was.
 */
function changed(key: string, p: PrincipalName, row: Matrix[string]): Klass | undefined {
	const roles = rolesOf(key);
	const was = (q: PrincipalName) => (row[q] ? classOf(row[q] as Cell) : undefined);
	// 0. (Keys only, 2026-12-06; before rule 1, which would copy key-admin's old refusal.) The mobile mint takes any
	//    active API key whose roles read the explorer.
	if (key === "POST /v1/auth/mobile/token" && (p === "key-admin" || p === "key-analyst")) return "allow";
	// 1. Open routes (docs, sign-in pages) no longer refuse a named key before the handler: every named key gets what an
	//    admin named key got (it passed that check), e.g. the docs, and the mint's own "a named key can't sign in".
	if (roles.includes("open") && NAMED_KEYS.includes(p) && was(p) === "deny") return was("key-admin");
	// 2. The analyst role holds explorer:read: an analyst key reads what a viewer reads (the plan's one widening).
	if (p === "key-analyst" && !roles.includes("open") && was("session-viewer") === "allow" && !roles.includes("mobile")) return "allow";
	// 3. POST /v1/fleet/streams (a game route) now takes a fleet named key, as it takes the env fleet key (plans/31's scope
	//    list missed it).
	if (key === "POST /v1/fleet/streams" && p === "key-game") return "allow";
	// 4. Keys only (2026-12-06): browser blessing is gone; its routes answer 410 blessing_removed to everyone (checked
	//    on its own below, a 410 counts as "allow" here: the gate let it through).
	if (REMOVED.has(key)) return "allow";
	// 5. The admin-token-only routes are plain permissions now: the export API and the migration take data:manage from
	//    a Bearer API key (an admin named key passes); the owner sync (ignored now) takes access:manage.
	if ((key.startsWith("GET /v1/admin/export/") || key === "POST /v1/admin/export/hash" || key === "POST /v1/admin/migrate") && p === "key-admin") return "allow";
	if (key === "PUT /v1/access" && ["key-admin", "session-owner", "session-token", "mobile-owner", "mobile-token"].includes(p)) return "allow";
	return undefined;
}

/** The blessing routes removed on 2026-12-06: 410 for every caller. */
const REMOVED = new Set(["POST /auth/device", "GET /auth/bless/challenge", "GET /auth/bless", "GET /v1/access/keys", "PUT /v1/access/keys", "GET /v1/admin/devices", "DELETE /v1/admin/devices/{id}"]);

/**
 * Routes added with roles (plans/38), not in the recording: each must answer every legacy principal like an old route
 * with the same permission does.
 */
const NEW_ROUTES: Record<string, string> = {
	"GET /v1/auth/me": "GET /v1/auth/check",
	"GET /v1/admin/roles": "GET /v1/admin/keys",
	"POST /v1/admin/roles": "POST /v1/admin/keys",
	"PATCH /v1/admin/roles/{name}": "DELETE /v1/admin/keys/{id}",
	"DELETE /v1/admin/roles/{name}": "DELETE /v1/admin/keys/{id}",
	"GET /v1/admin/users": "GET /v1/admin/keys",
	"POST /v1/admin/users": "POST /v1/admin/keys",
	"PATCH /v1/admin/users/{userId}": "DELETE /v1/admin/keys/{id}",
	"DELETE /v1/admin/users/{userId}": "DELETE /v1/admin/keys/{id}",
	"PATCH /v1/admin/keys/{id}": "DELETE /v1/admin/keys/{id}",
	"POST /v1/admin/keys/{id}/regenerate": "DELETE /v1/admin/keys/{id}",
	"GET /v1/admin/permissions": "GET /v1/admin/keys",
	"POST /v1/players/{pid}/ban": "POST /v1/identity/backfill",
	"POST /v1/players/{pid}/unban": "POST /v1/identity/backfill",
	"POST /v1/fleet/audit": "POST /v1/fleet/mark",
	"POST /v1/notify/user/reset-rev": "POST /v1/notify/send",
	"GET /v1/notify/scheduled": "GET /v1/notify/user",
	"GET /v1/roblox/observability": "GET /v1/roblox/servers/{jobId}/logs",
	"GET /v1/roblox/servers/status": "GET /v1/roblox/servers/{jobId}/logs",
	"GET /v1/roblox/servers/{jobId}/sessions": "GET /v1/roblox/servers/{jobId}/logs",
	"GET /v1/roblox/sessions": "GET /v1/roblox/servers/{jobId}/logs",
	"GET /v1/roblox/sessions/{sessionId}/logs": "GET /v1/admin/audit",
	"POST /v1/roblox/observability/sync": "POST /v1/admin/settings/test-alert",
	"GET /v1/roblox/crash-dumps": "GET /v1/roblox/servers/{jobId}/logs",
	"GET /v1/roblox/crash-dumps/builds": "GET /v1/roblox/servers/{jobId}/logs",
	"GET /v1/roblox/crash-dumps/{dumpId}": "GET /v1/admin/audit",
	"POST /v1/roblox/crash-dumps/sync": "POST /v1/admin/settings/test-alert",
	"GET /v1/hotfix/drafts": "GET /v1/roblox/servers/{jobId}/logs",
	"GET /v1/hotfix/drafts/{id}": "GET /v1/admin/audit",
	"POST /v1/hotfix/drafts": "POST /v1/admin/settings/test-alert",
	"POST /v1/hotfix/drafts/{id}": "POST /v1/admin/settings/test-alert",
	// Plans/37 v2: the exec audit (fleet:debug, and sensitive:read in the handler: both in the admin role, like the debug audit).
	"GET /v1/fleet/exec/audit": "GET /v1/fleet/debug/audit",
	"GET /v1/fleet/exec/audit/{id}": "GET /v1/fleet/debug/audit",
};

/**
 * Plans/37 v2: POST .../exec needs `fleet:exec`, which no legacy role held and no role holds by default: only the admin
 * token and an owner's (uncapped) browser session have it. Every other legacy principal is refused, the admin named key
 * and the owner's mobile app token included.
 */
const EXEC_ROUTES: Record<string, readonly PrincipalName[]> = { "POST /v1/fleet/servers/{jobId}/exec": ["env-admin", "session-owner"] };

/**
 * Refusals whose status changes on purpose: a named key on a mobile-app route hears "a mobile app token is required"
 * (401); an env key that doesn't read (fleet, lookup) is now a known API key on the mobile mint, refused with 403 and
 * the permission it lacks (the app shows that message).
 */
function statusChangeOk(key: string, p: PrincipalName, before: Cell, after: Cell): boolean {
	if (key === "POST /v1/auth/mobile/token" && ["env-api", "env-api-previous", "env-lookup"].includes(p)) return before.status === 401 && after.status === 403;
	return NAMED_KEYS.includes(p) && rolesOf(key).includes("mobile") && before.status === 403 && after.status === 401;
}

describe("permissions equivalence", () => {
	let run: MatrixRun;
	beforeAll(async () => {
		run = await runMatrix();
		if (RECORD) writeFileSync(FIXTURE, `${JSON.stringify(run.matrix, null, "\t")}\n`);
	}, 600_000);
	afterAll(() => run?.close());

	test("the fixture is meaningful: many allows and many denies, no rate limits, every route", () => {
		const recorded = JSON.parse(readFileSync(FIXTURE, "utf8")) as Matrix;
		const cells = Object.values(recorded).flatMap((row) => Object.values(row));
		const allows = cells.filter((c) => c && classOf(c) === "allow").length;
		const denies = cells.length - allows;
		expect(allows).toBeGreaterThan(cells.length / 4);
		expect(denies).toBeGreaterThan(cells.length / 4);
		// No per-key rate limit and no lockout (each call has its own address); a route's own limit after the gate is fine.
		expect(cells.some((c) => c?.error === "rate_limited" || /too many|blocked/i.test(c?.error ?? ""))).toBe(false);
		for (const route of specRoutes()) if (!(route.key in recorded) && !(route.key in NEW_ROUTES) && !(route.key in EXEC_ROUTES)) throw new Error(`${route.key} is not in the fixture: record it (see the header)`);
	});

	test("every route × every legacy principal: the same allow / deny as before (the listed changes aside)", () => {
		expect(existsSync(FIXTURE)).toBe(true);
		const recorded = JSON.parse(readFileSync(FIXTURE, "utf8")) as Matrix;
		const diffs: string[] = [];
		let changes = 0;
		for (const [key, row] of Object.entries(recorded)) {
			const now = run.matrix[key];
			if (!now) continue;
			for (const p of PRINCIPALS) {
				const before = row[p];
				const after = now[p];
				if (!before || !after) continue;
				const change = changed(key, p, row);
				const expected = change ?? classOf(before);
				if (change !== undefined && change !== classOf(before)) changes++;
				if (classOf(after) !== expected) diffs.push(`${key} as ${p}: was ${before.status} ${before.error ?? ""}, now ${after.status} ${after.error ?? ""}`);
				// A refusal keeps its kind: 401 (who are you) stays 401, 403 (not allowed) stays 403.
				else if (expected === "deny" && change === undefined && before.status !== after.status && !statusChangeOk(key, p, before, after)) diffs.push(`${key} as ${p}: refused with ${before.status}, now ${after.status} ${after.error ?? ""}`);
			}
		}
		// The new routes answer like the old route with the same permission.
		for (const [key, like] of Object.entries(NEW_ROUTES)) {
			const now = run.matrix[key];
			const old = recorded[like];
			if (!now || !old) {
				diffs.push(`${key}: not called, or ${like} not recorded`);
				continue;
			}
			for (const p of PRINCIPALS) {
				const want = changed(like, p, old) ?? classOf(old[p] as Cell);
				if (classOf(now[p] as Cell) !== want) diffs.push(`${key} as ${p}: ${now[p]?.status} ${now[p]?.error ?? ""}, but ${like} ${want}s`);
			}
		}
		// Plans/37 v2: the exec route, exactly the listed principals.
		for (const [key, allowed] of Object.entries(EXEC_ROUTES)) {
			const now = run.matrix[key];
			if (!now) {
				diffs.push(`${key}: not called`);
				continue;
			}
			for (const p of PRINCIPALS) {
				const want = allowed.includes(p) ? "allow" : "deny";
				if (now[p] && classOf(now[p] as Cell) !== want) diffs.push(`${key} as ${p}: ${now[p]?.status} ${now[p]?.error ?? ""}, want ${want}`);
			}
		}
		// The removed blessing routes: 410 blessing_removed to every principal.
		for (const key of REMOVED) {
			const now = run.matrix[key];
			if (!now) {
				diffs.push(`${key}: not called`);
				continue;
			}
			for (const p of PRINCIPALS) if (now[p] && (now[p]?.status !== 410 || now[p]?.error !== "blessing_removed")) diffs.push(`${key} as ${p}: ${now[p]?.status} ${now[p]?.error ?? ""}, want 410 blessing_removed`);
		}
		expect(diffs).toEqual([]);
		// The listed differences stay few (a rule that suddenly matches much more is a mistake).
		expect(changes).toBeLessThan(200);
	});
});
