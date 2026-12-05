import { describe, expect, it } from "vitest";
import { allows, can, isReadOnly } from "./permissions";

describe("permissions in the explorer", () => {
	it("reads the backend's permissions when it sends them", () => {
		const analyst = { role: "web" as const, permissions: ["explorer:read" as const, "analytics:sql" as const, "identity:resolve" as const] };
		expect(can(analyst, "explorer:read")).toBe(true);
		expect(can(analyst, "settings:write")).toBe(false);
		expect(isReadOnly(analyst)).toBe(true);
		const deployer = { role: "web" as const, permissions: ["explorer:read" as const, "settings:write" as const] };
		expect(isReadOnly(deployer)).toBe(false);
		expect(can({ role: "admin", permissions: [] }, "settings:write")).toBe(false);
	});

	it("falls back to the role on an older backend (no permissions in /v1/auth/check)", () => {
		expect(can({ role: "admin" }, "access:manage")).toBe(true);
		expect(can({ role: "web" }, "explorer:read")).toBe(true);
		expect(can({ role: "web" }, "analytics:sql")).toBe(true);
		expect(can({ role: "web" }, "sensitive:read")).toBe(false);
		expect(can({ role: "game" }, "explorer:read")).toBe(false);
		expect(isReadOnly({ role: "web" })).toBe(true);
		expect(isReadOnly({ role: "admin" })).toBe(false);
	});

	it("allows: no session in context shows everything (the backend checks); a session decides otherwise", () => {
		expect(allows(null, "access:manage")).toBe(true);
		expect(allows({ role: "web" }, "access:manage")).toBe(false);
		expect(can(null, "explorer:read")).toBe(false);
	});
});

describe("the Settings nav item", () => {
	it("shows for sensitive:read or access:manage", async () => {
		const { NAV, canSee } = await import("./nav");
		const settings = NAV.find((i) => i.path === "/settings");
		if (!settings) throw new Error("no Settings item");
		expect(canSee(settings, { role: "web", permissions: ["explorer:read", "access:manage"] })).toBe(true);
		expect(canSee(settings, { role: "web", permissions: ["explorer:read", "sensitive:read"] })).toBe(true);
		expect(canSee(settings, { role: "web", permissions: ["explorer:read"] })).toBe(false);
		expect(canSee(settings, { role: "admin" })).toBe(true);
		expect(canSee(settings, { role: "web" })).toBe(false);
	});
});
