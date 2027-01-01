/**
 * Permissions, built-in roles and the route table (plans/38).
 *
 * There are users, roles, permissions and API keys. A permission is `area:action`, from the fixed list below (each with
 * the line the explorer shows). A role is a set of permissions: the built-in ones always exist (admin and fleet never
 * change; the others may be edited), custom roles live in the fleet SQLite file (server/roles.ts). API keys (`ttk_` keys
 * and the env tokens saved as keys) and users (Roblox UserIds) have roles; a caller holds the union of its roles' permissions, resolved
 * on every request.
 *
 * ROUTES maps every route of the spec (openapi.ts) to the one permission it needs; `authorize` in app.ts reads it before
 * any handler runs. test/permissions.test.ts checks that every spec route has exactly one entry.
 */

export const PERMISSIONS = [
	"ingest:write",
	"identity:resolve",
	"players:read",
	"players:ban",
	"explorer:read",
	"analytics:sql",
	"sensitive:read",
	"settings:write",
	"experiments:write",
	"notify:manage",
	"maps:manage",
	"queries:write",
	"fleet:debug",
	"fleet:exec",
	"data:manage",
	"access:manage",
] as const;
export type Permission = (typeof PERMISSIONS)[number];

/** What each permission allows, in plain words (the explorer's Roles tab shows these). */
export const PERMISSION_INFO: Record<Permission, string> = {
	"ingest:write": "Send game data: events, server heartbeats, deploy reports, error logs, notification intents. What game servers do.",
	"identity:resolve": "Look up which Roblox UserId a player id belongs to, and back (GET /v1/identity/resolve).",
	"players:read": "Read one player's support rows by Roblox UserId (anticheat flags, joins), for support bots.",
	"players:ban": "Ban and unban players on Roblox.",
	"explorer:read": "See the explorer: analytics, recordings, error logs, servers, maps, experiments, live events, the MCP tools.",
	"analytics:sql": "Run read-only SQL on the analytics tables (the Query page, saved-query runs).",
	"sensitive:read": "See sensitive details: server IP addresses, private ban reasons and moderators, per-player notification views, the server's settings, storage and the audit log.",
	"settings:write": "Change the runtime settings (those not covered by notify:manage, data:manage or access:manage), alert rules, error drop rules; send a test alert; acknowledge alerts.",
	"experiments:write": "Change experiments and schedule or cancel live events.",
	"notify:manage": "Run push notifications: their config, kinds, keys, test sends and sends, and their runtime settings.",
	"maps:manage": "Export maps and animations, override map geometry.",
	"queries:write": "Create, edit and delete saved queries.",
	"fleet:debug": "Debug game servers: watch one, send it commands, open its streams and the live map, read the debug audit.",
	"fleet:exec": "Remote exec (plans/37): queue a signed Luau snippet on one live server (POST .../exec), read that server's row and its own execs' answers. In no role by default, not even admin: the admin token and owners' browser sessions hold it; an API key only through a role that lists it (the built-in exec role). The kernel still checks the prod key's signature.",
	"data:manage": "Manage the data: erasure, identity backfill, exports, backups, the migration, the backend's own stats, how long data is kept.",
	"access:manage": "Manage who gets in: API keys, roles, users, mobile app tokens of others; the sign-in settings (API key login, admin IP allow-list).",
};

/**
 * Plans/37 v2: `fleet:exec` is in no role by default, so the admin role is every permission BUT it (an admin API key
 * doesn't gain remote exec). The admin token (the key saved from TYPETORCH_ADMIN_TOKEN) and the browser sessions of users
 * holding the admin role get it on top (auth.ts `withExec`); any other caller only through a role that lists it.
 */
export const EXEC_PERMISSION = "fleet:exec" as const satisfies Permission;
/** What "admin" means: every permission but `fleet:exec` (the admin role; the deprecated `role: "admin"`). */
export const ADMIN_PERMISSIONS: readonly Permission[] = PERMISSIONS.filter((p) => p !== EXEC_PERMISSION);
/** Whether a set holds everything the admin role holds (`fleet:exec` is not needed for that). */
export function holdsAdmin(permissions: ReadonlySet<Permission>): boolean {
	return ADMIN_PERMISSIONS.every((p) => permissions.has(p));
}

export function isPermission(value: unknown): value is Permission {
	return typeof value === "string" && (PERMISSIONS as readonly string[]).includes(value);
}

export interface RoleDef {
	name: string;
	description: string;
	permissions: readonly Permission[];
	builtIn: boolean;
	/** Whether its permissions (and description) may be changed. admin and fleet never; the other built-ins and custom roles yes. */
	editable: boolean;
}

/**
 * The built-in roles: always there, never deleted or renamed. `admin` (every permission) and `fleet` (game servers) are
 * fixed, so they mean the same thing on every backend; the others start with these permissions and may be edited
 * (roles.ts keeps the edited set).
 */
export const BUILTIN_ROLES: readonly RoleDef[] = [
	{ name: "admin", description: "Everything but remote exec: reads, changes, and who gets in. The key saved from TYPETORCH_ADMIN_TOKEN has it (and fleet:exec on top, like owners' browser sessions).", permissions: ADMIN_PERMISSIONS, builtIn: true, editable: false },
	{ name: "fleet", description: "Game servers: they send data and read nothing. The fleet key (TYPETORCH_API_KEY, the settings record's backend.key) has it.", permissions: ["ingest:write"], builtIn: true, editable: false },
	{ name: "viewer", description: "Read-only: sees the explorer and runs read-only SQL, changes nothing.", permissions: ["explorer:read", "analytics:sql"], builtIn: true, editable: true },
	{ name: "analyst", description: "A viewer that may also map player ids to Roblox UserIds (scripts, LLM agents).", permissions: ["explorer:read", "analytics:sql", "identity:resolve"], builtIn: true, editable: true },
	{ name: "support", description: "Support bots: one player's rows by UserId, and the id lookup.", permissions: ["identity:resolve", "players:read"], builtIn: true, editable: true },
	{ name: "lookup", description: "The id lookup only (GET /v1/identity/resolve). The key saved from TYPETORCH_LOOKUP_TOKEN has it.", permissions: ["identity:resolve"], builtIn: true, editable: true },
	// Plans/37 v2: `typetorch keys create --role exec`. Fixed like admin and fleet, so "exec" means the same everywhere.
	{ name: "exec", description: "Remote exec only (plans/37): queue signed Luau snippets on live servers, read the targeted server's row and its own execs' answers. Give it to a key only on purpose: the kernel still checks the prod key's signature, but every exec is audited and alerted.", permissions: ["fleet:exec"], builtIn: true, editable: false },
];
export const BUILTIN_NAMES: readonly string[] = BUILTIN_ROLES.map((g) => g.name);
export const ALL_PERMISSIONS: ReadonlySet<Permission> = new Set(PERMISSIONS);
/**
 * The read-only set: what changes nothing. A session or app token capped to read-only (the mobile app through Expo Go)
 * holds at most this, and a caller holding nothing beyond it is refused every change. Fixed in code, not
 * tied to the viewer role (which may be edited).
 */
export const READ_ONLY_PERMISSIONS: ReadonlySet<Permission> = new Set<Permission>(["explorer:read", "analytics:sql"]);

/** The key roles of plans/31 (the `role` column and field before roles) and the role each became. */
export const LEGACY_ROLE = { game: "fleet", lookup: "lookup", support: "support", analyst: "analyst", admin: "admin" } as const;
export type KeyRole = keyof typeof LEGACY_ROLE;
/**
 * What each plans/31 role reached in the backend before roles (4a41086 keys.ts ROLE_SCOPES + scopeOf): analyst's
 * `analytics:query` covered POST /v1/query and GET /v1/queries, which are explorer:read here. Writing a legacy role for a
 * rollback never grants more than the key holds now.
 */
const ROLE_REACH: Record<KeyRole, readonly Permission[]> = {
	game: ["ingest:write"],
	lookup: ["identity:resolve"],
	support: ["identity:resolve", "players:read"],
	analyst: ["explorer:read", "analytics:sql", "identity:resolve"],
	admin: ADMIN_PERMISSIONS,
};

/**
 * The plans/31 role to keep in `api_keys.role` for a set of permissions, so a backend from before roles still reads the
 * row after a rollback: the widest old role whose whole reach the key holds now (never more than it holds). `faithful`
 * is false when no old role fits; the row then gets `lookup` (a valid value: older builds answer 500 on anything else)
 * and is made unusable there (keys.ts writes a past `expires_at`), so it fails closed with a 401.
 */
export function legacyRoleFor(permissions: ReadonlySet<Permission>): { role: KeyRole; faithful: boolean } {
	for (const role of ["admin", "support", "analyst", "game", "lookup"] as const) if (ROLE_REACH[role].every((p) => permissions.has(p))) return { role, faithful: true };
	return { role: "lookup", faithful: false };
}

/** The legacy role a caller shows (`/v1/auth/check`, old clients): admin with every permission, else web / game / lookup. */
export function legacyRole(permissions: ReadonlySet<Permission>): "admin" | "web" | "game" | "lookup" {
	if (holdsAdmin(permissions)) return "admin";
	if (permissions.has("explorer:read")) return "web";
	if (permissions.has("ingest:write")) return "game";
	return "lookup";
}

/** Whether a caller holds a permission. */
export function can(caller: { permissions: ReadonlySet<Permission> } | undefined, permission: Permission): boolean {
	return caller !== undefined && caller.permissions.has(permission);
}

// The route table ----------------------------------------------------------------------------------------------------

/**
 * Who may call a route, beyond the permission:
 *   key      - a Bearer API key only (never the key saved from TYPETORCH_ADMIN_TOKEN, which must not live in game
 *              servers): the game routes; sessions and app tokens don't send data.
 *   mobile   - a mobile app token (`ttm_`): the app's own routes.
 */
export type Only = "key" | "mobile";

export interface RouteRule {
	method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
	/** The spec's path, `{name}` for a parameter (one path segment). */
	path: string;
	/** The permission it needs; null = open (the handler checks what it needs: a sign-in, a webhook secret, a code). */
	permission: Permission | null;
	only?: Only;
	/**
	 * Plans/37 v2: other permissions that also let a caller through (the handler narrows what it sees): `fleet:exec` on
	 * a server's row and on a command's answer (the CLI reads the row's rules before signing, then polls its exec).
	 */
	alt?: readonly Permission[];
}

const r = (method: RouteRule["method"], path: string, permission: Permission | null, only?: Only, alt?: readonly Permission[]): RouteRule => ({ method, path, permission, ...(only ? { only } : {}), ...(alt ? { alt } : {}) });
const open = (method: RouteRule["method"], path: string) => r(method, path, null);
const read = (path: string) => r("GET", path, "explorer:read");
const game = (method: RouteRule["method"], path: string) => r(method, path, "ingest:write", "key");

export const ROUTES: readonly RouteRule[] = [
	// Open: health, docs, sign-in (each handler checks what it takes).
	open("GET", "/healthz"),
	open("GET", "/openapi.json"),
	open("GET", "/docs"),
	open("GET", "/docs/swagger-init.js"),
	open("GET", "/llms.txt"),
	open("GET", "/v1/auth/check"),
	open("GET", "/v1/auth/me"),
	open("POST", "/v1/auth/login"),
	open("POST", "/v1/auth/logout"),
	open("GET", "/v1/auth/roblox/start"),
	open("GET", "/v1/auth/roblox/callback"),
	open("GET", "/auth/typetorch/start"),
	open("GET", "/auth/typetorch/callback"),
	open("GET", "/typetorch/challenge/{token}"),
	open("GET", "/auth/mobile/start"),
	open("GET", "/auth/mobile/consent"),
	open("POST", "/auth/mobile/consent"),
	open("POST", "/v1/auth/mobile/token"),
	open("POST", "/v1/auth/mobile/refresh"),
	open("POST", "/v1/auth/mobile/logout"),
	// Browser blessing was removed: these answer 410 blessing_removed to anyone (released clients).
	open("POST", "/auth/device"),
	open("GET", "/auth/bless/challenge"),
	open("GET", "/auth/bless"),
	open("GET", "/v1/access/keys"),
	open("PUT", "/v1/access/keys"),
	open("GET", "/v1/admin/devices"),
	open("DELETE", "/v1/admin/devices/{id}"),
	// The erasure webhook brings its own secret; an admin calls it with data:manage (the handler checks both).
	open("POST", "/v1/erasure"),

	// The mobile app's own routes.
	r("GET", "/v1/mobile/live", "explorer:read", "mobile"),
	r("POST", "/v1/mobile/push", "explorer:read", "mobile"),
	r("DELETE", "/v1/mobile/push", "explorer:read", "mobile"),
	r("POST", "/v1/mobile/push/test", "explorer:read", "mobile"),
	// Mobile app tokens: everyone sees and revokes their own; access:manage sees and revokes all.
	read("/v1/auth/mobile/tokens"),
	r("DELETE", "/v1/auth/mobile/tokens/{id}", "explorer:read"),
	r("POST", "/v1/auth/mobile/tokens/revoke-all", "access:manage"),

	// Game servers.
	game("POST", "/v1/ingest"),
	game("POST", "/v1/errors"),
	game("POST", "/v1/identity"),
	game("POST", "/v1/notify/intents"),
	game("POST", "/v1/notify/opened"),
	game("POST", "/v1/notify/played"),
	game("POST", "/v1/fleet/heartbeat"),
	game("POST", "/v1/fleet/report"),
	game("POST", "/v1/fleet/alert"),
	game("POST", "/v1/fleet/closing"),
	game("POST", "/v1/fleet/deploy"),
	game("POST", "/v1/fleet/mark"),
	game("POST", "/v1/fleet/audit"),
	game("POST", "/v1/fleet/bundle"),
	game("GET", "/v1/fleet/commands"),
	game("POST", "/v1/fleet/results"),
	game("POST", "/v1/fleet/streams"),

	// Support and lookups.
	r("GET", "/v1/identity/resolve", "identity:resolve"),
	r("GET", "/v1/players/by-uid/{uid}/events", "players:read"),
	r("GET", "/v1/players/by-uid/{uid}/summary", "players:read"),

	// The explorer's reads.
	read("/v1/errors"),
	read("/v1/identity"),
	read("/v1/identity/{pid}/profile"),
	read("/v1/queries"),
	r("POST", "/v1/query/{name}", "explorer:read"),
	r("POST", "/v1/sql", "analytics:sql"),
	read("/v1/rollups/{kind}"),
	read("/v1/recordings/{sid}/frame.png"),
	read("/v1/recordings/{sid}/sheet.png"),
	read("/v1/recordings/{sid}/ui"),
	read("/v1/recordings/{sid}/ui-lint"),
	read("/v1/recordings/{sid}/summary"),
	read("/v1/recordings/ui-lint"),
	read("/v1/recordings/ui-lint/diff"),
	read("/v1/recordings/build-report"),
	read("/v1/recordings/last-screens"),
	read("/v1/recordings/last-screens.png"),
	r("POST", "/v1/mcp", "explorer:read"),
	read("/v1/saved-queries"),
	read("/v1/saved-queries/{id}"),
	read("/v1/live-events"),
	read("/v1/live-events/{id}/lift"),
	read("/v1/experiments"),
	read("/v1/experiments/{key}/players"),
	read("/v1/errors/drop-rules"),
	read("/v1/errors/{fp}"),
	read("/v1/errors/{fp}/players"),
	read("/v1/players/{pid}/errors"),
	read("/v1/players/{pid}/bans"),
	r("POST", "/v1/players/{pid}/ban", "players:ban"),
	r("POST", "/v1/players/{pid}/unban", "players:ban"),
	read("/v1/servers/{jobId}/errors"),
	read("/v1/fleet/servers"),
	r("GET", "/v1/fleet/servers/{jobId}", "explorer:read", undefined, ["fleet:exec"]),
	read("/v1/fleet/servers/{jobId}/metrics"),
	read("/v1/fleet/servers/{jobId}/bundles"),
	read("/v1/fleet/bundles/{id}"),
	read("/v1/fleet/deploys"),
	read("/v1/fleet/deploys/{seq}"),
	read("/v1/fleet/reports"),
	read("/v1/fleet/alerts"),
	read("/v1/fleet/marks"),
	read("/v1/fleet/stream"),
	read("/v1/fleet/columns"),
	read("/v1/maps"),
	read("/v1/maps/{name}/geometry"),
	read("/v1/images"),
	read("/v1/images/{assetId}"),
	read("/v1/anims"),
	read("/v1/anims/{animationId}"),
	read("/v1/place"),
	read("/v1/roblox/products"),
	read("/v1/roblox/servers/{jobId}/logs"),
	read("/v1/roblox/observability"),
	r("POST", "/v1/roblox/observability/sync", "settings:write"),
	read("/v1/roblox/servers/status"),
	read("/v1/roblox/servers/{jobId}/sessions"),
	read("/v1/roblox/sessions"),
	r("GET", "/v1/roblox/sessions/{sessionId}/logs", "sensitive:read"),
	read("/v1/roblox/crash-dumps"),
	read("/v1/roblox/crash-dumps/builds"),
	r("GET", "/v1/roblox/crash-dumps/{dumpId}", "sensitive:read"),
	r("POST", "/v1/roblox/crash-dumps/sync", "settings:write"),
	read("/v1/hotfix/drafts"),
	r("GET", "/v1/hotfix/drafts/{id}", "sensitive:read"),
	r("POST", "/v1/hotfix/drafts", "settings:write"),
	r("POST", "/v1/hotfix/drafts/{id}", "settings:write"),
	read("/v1/roblox/analytics/acquisition"),
	read("/v1/roblox/demographics"),
	read("/v1/live"),

	// Sensitive reads.
	r("GET", "/v1/settings", "sensitive:read"),
	r("GET", "/v1/storage", "sensitive:read"),
	r("GET", "/v1/admin/settings", "sensitive:read"),
	r("GET", "/v1/admin/alert-rules", "sensitive:read"),
	r("GET", "/v1/admin/audit", "sensitive:read"),
	r("GET", "/v1/notify/user", "sensitive:read"),
	r("GET", "/v1/notify/users", "sensitive:read"),
	r("GET", "/v1/notify/scheduled", "sensitive:read"),

	// Changes.
	r("PATCH", "/v1/admin/settings", "settings:write"),
	r("POST", "/v1/admin/settings/test-alert", "settings:write"),
	r("POST", "/v1/errors/drop-rules/preview", "settings:write"),
	r("POST", "/v1/fleet/alerts/{id}/ack", "settings:write"),
	r("POST", "/v1/experiments/{key}/change", "experiments:write"),
	r("POST", "/v1/live-events", "experiments:write"),
	r("POST", "/v1/live-events/{id}/cancel", "experiments:write"),
	r("GET", "/v1/notify/config", "notify:manage"),
	r("PUT", "/v1/notify/config", "notify:manage"),
	r("GET", "/v1/notify/status", "notify:manage"),
	r("GET", "/v1/notify/recent", "notify:manage"),
	r("PUT", "/v1/notify/keys", "notify:manage"),
	r("POST", "/v1/notify/test", "notify:manage"),
	r("POST", "/v1/notify/send", "notify:manage"),
	r("POST", "/v1/notify/user/reset-rev", "notify:manage"),
	r("POST", "/v1/maps/export", "maps:manage"),
	r("PUT", "/v1/maps/{name}/override", "maps:manage"),
	r("DELETE", "/v1/maps/{name}/override", "maps:manage"),
	r("POST", "/v1/anims/export", "maps:manage"),
	r("POST", "/v1/saved-queries", "queries:write"),
	r("PATCH", "/v1/saved-queries/{id}", "queries:write"),
	r("DELETE", "/v1/saved-queries/{id}", "queries:write"),
	r("POST", "/v1/fleet/servers/{jobId}/watch", "fleet:debug"),
	r("POST", "/v1/fleet/servers/{jobId}/commands", "fleet:debug"),
	r("GET", "/v1/fleet/servers/{jobId}/commands/{id}", "fleet:debug", undefined, ["fleet:exec"]),
	// Plans/37 v2: remote exec (the generic .../commands refuses op "exec"), and its append-only audit.
	r("POST", "/v1/fleet/servers/{jobId}/exec", "fleet:exec"),
	r("GET", "/v1/fleet/exec/audit", "fleet:debug"),
	r("GET", "/v1/fleet/exec/audit/{id}", "fleet:debug"),
	r("GET", "/v1/fleet/debug/audit", "fleet:debug"),
	r("GET", "/v1/fleet/servers/{jobId}/streams", "fleet:debug"),
	r("POST", "/v1/fleet/live-map/watch", "fleet:debug"),
	r("GET", "/v1/fleet/live-map", "fleet:debug"),

	// The data.
	r("POST", "/v1/identity/backfill", "data:manage"),
	r("GET", "/v1/admin/stats", "data:manage"),
	r("GET", "/v1/admin/backups", "data:manage"),
	r("POST", "/v1/admin/backups", "data:manage"),
	r("POST", "/v1/admin/backups/download", "data:manage"),
	r("GET", "/v1/admin/migrate", "data:manage"),
	r("POST", "/v1/admin/migrate", "data:manage"),
	// The export API: a Bearer API key with data:manage (the handler refuses a browser session or an app token).
	r("GET", "/v1/admin/export/manifest", "data:manage"),
	r("GET", "/v1/admin/export/rows", "data:manage"),
	r("GET", "/v1/admin/export/hash", "data:manage"),
	r("POST", "/v1/admin/export/hash", "data:manage"),
	r("GET", "/v1/admin/export/fleet", "data:manage"),
	r("GET", "/v1/admin/export/erased", "data:manage"),

	// Who gets in.
	r("GET", "/v1/admin/keys", "access:manage"),
	r("POST", "/v1/admin/keys", "access:manage"),
	r("PATCH", "/v1/admin/keys/{id}", "access:manage"),
	r("DELETE", "/v1/admin/keys/{id}", "access:manage"),
	r("POST", "/v1/admin/keys/{id}/regenerate", "access:manage"),
	r("GET", "/v1/admin/roles", "access:manage"),
	r("POST", "/v1/admin/roles", "access:manage"),
	r("PATCH", "/v1/admin/roles/{name}", "access:manage"),
	r("DELETE", "/v1/admin/roles/{name}", "access:manage"),
	r("GET", "/v1/admin/users", "access:manage"),
	r("POST", "/v1/admin/users", "access:manage"),
	r("PATCH", "/v1/admin/users/{userId}", "access:manage"),
	r("DELETE", "/v1/admin/users/{userId}", "access:manage"),
	r("GET", "/v1/admin/permissions", "access:manage"),
	// The CLI's owner sync, deprecated: GET returns the last list it sent, PUT answers { ok, ignored } and changes nothing.
	r("GET", "/v1/access", "access:manage"),
	r("PUT", "/v1/access", "access:manage"),
	r("POST", "/v1/central/report", "access:manage"),
];

interface Compiled {
	rule: RouteRule;
	re: RegExp;
	params: number;
}
const COMPILED: Compiled[] = ROUTES.map((rule) => ({
	rule,
	re: new RegExp(`^${rule.path.replace(/[.*+?^$()|[\]\\]/g, "\\$&").replace(/\{[^}]+\}/g, "[^/]+")}$`),
	params: (rule.path.match(/\{/g) ?? []).length,
}));

/**
 * The rule for a request (`path` without the explorer's /api prefix; HEAD reads like GET): a literal path wins over one
 * with parameters (GET /v1/errors/drop-rules is not GET /v1/errors/{fp}). Undefined when no rule names it.
 */
export function ruleFor(method: string, path: string): RouteRule | undefined {
	const m = method === "HEAD" ? "GET" : method;
	let best: Compiled | undefined;
	for (const c of COMPILED) if (c.rule.method === m && c.re.test(path) && (!best || c.params < best.params)) best = c;
	return best?.rule;
}

/** Whether some rule names this path with another method (the router answers 405 after the gate). */
export function pathRules(path: string): RouteRule[] {
	return COMPILED.filter((c) => c.re.test(path)).map((c) => c.rule);
}
