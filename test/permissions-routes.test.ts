/** Every route has a permission (plans/38 test 1): each route of the OpenAPI spec maps to exactly one ROUTES entry. */
import { describe, expect, test } from "bun:test";
import { BUILTIN_GROUPS, PERMISSIONS, PERMISSION_INFO, ROUTES, legacyRole, roleFor, ruleFor } from "../src/server/permissions.ts";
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

	test("permissions have descriptions; built-in groups name real permissions; admin holds them all", () => {
		for (const p of PERMISSIONS) expect(PERMISSION_INFO[p].length).toBeGreaterThan(10);
		for (const g of BUILTIN_GROUPS) for (const p of g.permissions) expect(PERMISSIONS).toContain(p);
		expect(BUILTIN_GROUPS.find((g) => g.name === "admin")?.permissions).toEqual(PERMISSIONS);
		expect(BUILTIN_GROUPS.find((g) => g.name === "fleet")?.permissions).toEqual(["ingest:write"]);
	});

	test("the old role kept for a rollback never reaches more than the key holds", () => {
		expect(roleFor(new Set(PERMISSIONS))).toBe("admin");
		expect(roleFor(new Set(["ingest:write"]))).toBe("game");
		expect(roleFor(new Set(["identity:resolve", "players:read"]))).toBe("support");
		expect(roleFor(new Set(["explorer:read", "analytics:sql", "identity:resolve"]))).toBe("analyst");
		expect(roleFor(new Set(["explorer:read", "analytics:sql"]))).toBe("none");
		expect(legacyRole(new Set(PERMISSIONS))).toBe("admin");
		expect(legacyRole(new Set(["explorer:read"]))).toBe("web");
		expect(legacyRole(new Set(["ingest:write"]))).toBe("game");
		expect(legacyRole(new Set(["identity:resolve"]))).toBe("lookup");
	});
});
