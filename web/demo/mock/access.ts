/**
 * Settings, the access tabs: the users, roles, API keys and signed-in phones (made up, read only here).
 *
 *   GET /v1/admin/users, /v1/admin/roles, /v1/admin/keys, /v1/auth/mobile/tokens
 */
import type { AccessKey, AccessUser, MobileTokenList, Permission, RoleList } from "@/lib/types";
import { BUILTIN_ROLES, PERMISSION_INFO, PERMISSIONS } from "../../../src/server/permissions.ts";
import { DAY_MS, now } from "./data";
import { DEMO_OWNER } from "./rng";
import { route } from "./router";

const ago = (days: number) => new Date(now() - days * DAY_MS).toISOString();
const permissionsOf = (name: string): Permission[] => [...(BUILTIN_ROLES.find((r) => r.name === name)?.permissions ?? [])] as Permission[];

function users(): AccessUser[] {
	return [
		{ userId: DEMO_OWNER.userId, name: DEMO_OWNER.name, displayName: DEMO_OWNER.displayName, avatar: null, roles: ["admin"], permissions: permissionsOf("admin"), source: "cli", note: "", addedAt: ago(90), addedBy: "key admin (from env)" },
		{ userId: 2002, name: "Demo_Builder", displayName: "Builder", avatar: null, roles: ["viewer"], permissions: permissionsOf("viewer"), source: "explorer", note: "Map team", addedAt: ago(30), addedBy: DEMO_OWNER.name },
	];
}

function keys(): AccessKey[] {
	const key = (id: string, name: string, role: string, usedDaysAgo: number, expiresAt: string | null = null): AccessKey => ({ id, name, roles: [role], permissions: permissionsOf(role), role: "none", createdAt: ago(60), createdBy: DEMO_OWNER.name, expiresAt, lastUsedAt: ago(usedDaysAgo), revokedAt: null, builtIn: false });
	return [key("demokey001", "game-servers", "fleet", 0), key("demokey002", "cli", "admin", 1), key("demokey003", "discord-bot", "support", 2, ago(-80))];
}

route<{ users: AccessUser[] }>("GET", "/v1/admin/users", () => ({ users: users() }));
route<{ keys: AccessKey[] }>("GET", "/v1/admin/keys", () => ({ keys: keys() }));
route<RoleList>("GET", "/v1/admin/roles", () => ({
	permissions: PERMISSIONS.map((name) => ({ name, description: PERMISSION_INFO[name] })) as RoleList["permissions"],
	roles: BUILTIN_ROLES.map((r) => ({
		...r,
		permissions: permissionsOf(r.name),
		keys: keys().filter((k) => k.roles?.includes(r.name)).length,
		users: users().filter((u) => u.roles.includes(r.name)).length,
		createdAt: null,
		createdBy: null,
		updatedAt: null,
	})),
}));
route<MobileTokenList>("GET", "/v1/auth/mobile/tokens", () => ({ lifetimeDays: 60, tokens: [] }));
