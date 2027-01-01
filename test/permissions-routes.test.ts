/** Every route has a permission (plans/38 test 1): each route of the OpenAPI spec maps to exactly one ROUTES entry. */
import { describe, expect, test } from "bun:test";
import { BUILTIN_ROLES, PERMISSIONS, PERMISSION_INFO, READ_ONLY_PERMISSIONS, ROUTES, legacyRole, legacyRoleFor, ruleFor } from "../src/server/permissions.ts";
import { specRoutes } from "./permissions-matrix.ts";

describe("the route table", () => {
	test("every spec route has exactly one entry, and the matcher finds it for a concrete path", () => {
		const problems: string[] = [];
		for (const route of specRoutes()) {
			const same = ROUTES.filter((r) => r.method === route.method && r.path === route.path);
			if (same.length !== 1) problems.push(`${route.key}: ${same.length} entries`);
			const concrete = route.path.replace(/\{[^}]+\}/g, "x1");
			const found = ruleFor(route.method, concrete);
			if (found?.path !== route.path) problems.push(`${route.key}: ${concrete} matches ${found ? `${found.method} ${found.path}` : "nothing"}`);
		}
		expect(problems).toEqual([]);
	});

	test("every entry is a spec route (no rule for a route the docs don't list)", () => {
		const spec = new Set(specRoutes().map((r) => r.key));
		expect(ROUTES.map((r) => `${r.method} ${r.path}`).filter((k) => !spec.has(k))).toEqual([]);
		const keys = ROUTES.map((r) => `${r.method} ${r.path}`);
		expect(new Set(keys).size).toBe(keys.length);
	});

	test("literal paths beat parameters; HEAD reads like GET", () => {
		expect(ruleFor("GET", "/v1/errors/drop-rules")?.path).toBe("/v1/errors/drop-rules");
		expect(ruleFor("GET", "/v1/errors/abc")?.path).toBe("/v1/errors/{fp}");
		expect(ruleFor("HEAD", "/v1/fleet/servers")?.permission).toBe("explorer:read");
		expect(ruleFor("GET", "/v1/nothing-here")).toBeUndefined();
	});

	test("permissions have descriptions; built-in roles name real permissions; admin holds them all; admin and fleet are fixed", () => {
		for (const p of PERMISSIONS) expect(PERMISSION_INFO[p].length).toBeGreaterThan(10);
		for (const g of BUILTIN_ROLES) for (const p of g.permissions) expect(PERMISSIONS).toContain(p);
		// Plans/37 v2: admin holds every permission but fleet:exec (in no role by default; the exec role is only it).
		expect(BUILTIN_ROLES.find((g) => g.name === "admin")?.permissions).toEqual(PERMISSIONS.filter((p) => p !== "fleet:exec"));
		expect(BUILTIN_ROLES.find((g) => g.name === "fleet")?.permissions).toEqual(["ingest:write"]);
		expect(BUILTIN_ROLES.find((g) => g.name === "exec")?.permissions).toEqual(["fleet:exec"]);
		expect(BUILTIN_ROLES.filter((g) => !g.editable).map((g) => g.name)).toEqual(["admin", "fleet", "exec"]);
		// The read-only cap is fixed in code, not the (editable) viewer role.
		expect([...READ_ONLY_PERMISSIONS].sort()).toEqual(["analytics:sql", "explorer:read"]);
	});

	test("the old role kept for a rollback never reaches more than the key holds", () => {
		expect(legacyRoleFor(new Set(PERMISSIONS))).toEqual({ role: "admin", faithful: true });
		expect(legacyRoleFor(new Set(["ingest:write"]))).toEqual({ role: "game", faithful: true });
		expect(legacyRoleFor(new Set(["identity:resolve", "players:read"]))).toEqual({ role: "support", faithful: true });
		expect(legacyRoleFor(new Set(["explorer:read", "analytics:sql", "identity:resolve"]))).toEqual({ role: "analyst", faithful: true });
		// SC10c: the old analyst also read /v1/query and /v1/queries (explorer:read here): without it, not analyst.
		expect(legacyRoleFor(new Set(["analytics:sql", "identity:resolve"]))).toEqual({ role: "lookup", faithful: true });
		// No old role fits: a valid value an older build knows, marked unfaithful (keys.ts makes it expired there).
		expect(legacyRoleFor(new Set(["explorer:read", "analytics:sql"]))).toEqual({ role: "lookup", faithful: false });
		expect(legacyRoleFor(new Set(["settings:write"]))).toEqual({ role: "lookup", faithful: false });
		expect(legacyRole(new Set(PERMISSIONS))).toBe("admin");
		expect(legacyRole(new Set(["explorer:read"]))).toBe("web");
		expect(legacyRole(new Set(["ingest:write"]))).toBe("game");
		expect(legacyRole(new Set(["identity:resolve"]))).toBe("lookup");
	});
});
