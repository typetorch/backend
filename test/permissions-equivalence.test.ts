/**
 * Equivalence (plans/38 test 2): every route in the OpenAPI spec × every legacy principal gives the same allow / deny as
 * the code before the permissions refactor, recorded in test/fixtures/permissions-matrix.json by the same driver
 * (test/permissions-matrix.ts). Intentional differences are the rules in `changed` below, each with its reason.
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
	// 1. Open routes (docs, sign-in pages) no longer refuse a named key before the handler: every named key gets what an
	//    admin named key got (it passed that check), e.g. the docs, and the mint's own "a named key can't sign in".
	if (roles.includes("open") && NAMED_KEYS.includes(p) && was(p) === "deny") return was("key-admin");
	// 2. The analyst group holds explorer:read: an analyst key reads what a viewer reads (the plan's one widening).
	if (p === "key-analyst" && !roles.includes("open") && was("session-viewer") === "allow" && !roles.includes("mobile")) return "allow";
	// 3. POST /v1/fleet/streams (a game route) now takes a fleet named key, as it takes the env fleet key (plans/31's scope
	//    list missed it).
	if (key === "POST /v1/fleet/streams" && p === "key-game") return "allow";
	// 4. PUT /v1/access/keys takes the env admin token only: the gate says so before the handler's "Sign in with
	//    typetorch.dev is off" 404 (the recording ran with it off, so the old code never reached its own check).
	if (key === "PUT /v1/access/keys" && p !== "env-admin") return "deny";
	return undefined;
}

/**
 * Routes added with groups (plans/38), not in the recording: each must answer every legacy principal like an old route
 * with the same permission does.
 */
const NEW_ROUTES: Record<string, string> = {
	"GET /v1/auth/me": "GET /v1/auth/check",
	"GET /v1/admin/groups": "GET /v1/admin/keys",
	"POST /v1/admin/groups": "POST /v1/admin/keys",
	"PATCH /v1/admin/groups/{name}": "DELETE /v1/admin/keys/{id}",
	"DELETE /v1/admin/groups/{name}": "DELETE /v1/admin/keys/{id}",
	"GET /v1/admin/members": "GET /v1/admin/keys",
	"POST /v1/admin/members": "POST /v1/admin/keys",
	"PATCH /v1/admin/members/{userId}": "DELETE /v1/admin/keys/{id}",
	"DELETE /v1/admin/members/{userId}": "DELETE /v1/admin/keys/{id}",
	"PATCH /v1/admin/keys/{id}": "DELETE /v1/admin/keys/{id}",
	"GET /v1/admin/permissions": "GET /v1/admin/keys",
};

/** Refusals whose status changes on purpose: a named key on a mobile-app route hears "a mobile app token is required" (401). */
function statusChangeOk(key: string, p: PrincipalName, before: Cell, after: Cell): boolean {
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
		for (const route of specRoutes()) if (!(route.key in recorded) && !(route.key in NEW_ROUTES)) throw new Error(`${route.key} is not in the fixture: record it (see the header)`);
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
		expect(diffs).toEqual([]);
		// The listed differences stay few (a rule that suddenly matches much more is a mistake).
		expect(changes).toBeLessThan(200);
	});
});
