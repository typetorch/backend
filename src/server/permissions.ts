/**
 * Permissions, built-in groups and the route table (plans/38).
 *
 * A permission is `area:action`, from the fixed list below (each with the line the explorer shows). A group is a set of
 * permissions: the built-in ones always exist and never change (so "admin" and "fleet" mean the same thing on every
 * backend); custom groups live in the fleet SQLite file (server/groups.ts). Keys (`ttk_` and the env tokens) and Roblox
 * members are in groups; a caller holds the union of its groups' permissions, resolved on every request.
 *
 * ROUTES maps every route of the spec (openapi.ts) to the one permission it needs; `authorize` in app.ts reads it before
 * any handler runs. test/permissions.test.ts checks that every spec route has exactly one entry.
 */

export const PERMISSIONS = [
	"ingest:write",
	"identity:resolve",
	"players:read",
	"explorer:read",
	"analytics:sql",
	"sensitive:read",
	"settings:write",
	"experiments:write",
	"notify:manage",
	"maps:manage",
	"queries:write",
	"fleet:debug",
	"data:manage",
	"access:manage",
] as const;
export type Permission = (typeof PERMISSIONS)[number];

/** What each permission allows, in plain words (the explorer's Groups tab shows these). */
export const PERMISSION_INFO: Record<Permission, string> = {
	"ingest:write": "Send game data: events, server heartbeats, deploy reports, error logs, notification intents. What game servers do.",
	"identity:resolve": "Look up which Roblox UserId a player id belongs to, and back (GET /v1/identity/resolve).",
	"players:read": "Read one player's support rows by Roblox UserId (anticheat flags, joins), for support bots.",
	"explorer:read": "See the explorer: analytics, recordings, error logs, servers, maps, experiments, live events, the MCP tools.",
	"analytics:sql": "Run read-only SQL on the analytics tables (the Query page, saved-query runs).",
	"sensitive:read": "See owner-only details: server IP addresses, private ban reasons and moderators, per-player notification views, the server's settings, storage and the audit log.",
	"settings:write": "Change the runtime settings, alert rules, error drop rules; send a test alert; acknowledge alerts.",
	"experiments:write": "Change experiments and schedule or cancel live events.",
	"notify:manage": "Run push notifications: their config, kinds, keys, test sends and sends.",
	"maps:manage": "Export maps and animations, override map geometry.",
	"queries:write": "Create, edit and delete saved queries.",
	"fleet:debug": "Debug game servers: watch one, send it commands, open its streams and the live map, read the debug audit.",
	"data:manage": "Manage the data: erasure, identity backfill, exports, backups, the migration, the backend's own stats.",
	"access:manage": "Manage who gets in: keys, groups, members, trusted devices, the owner list, mobile app tokens of others.",
};

export function isPermission(value: unknown): value is Permission {
	return typeof value === "string" && (PERMISSIONS as readonly string[]).includes(value);
}

export interface GroupDef {
	name: string;
	description: string;
	permissions: readonly Permission[];
	builtIn: boolean;
}

/** The built-in groups: fixed in code, never edited or deleted. */
export const BUILTIN_GROUPS: readonly GroupDef[] = [
	{ name: "admin", description: "Everything: reads, changes, and who gets in. The env admin token (TYPETORCH_ADMIN_TOKEN) and the owners are here.", permissions: PERMISSIONS, builtIn: true },
	{ name: "fleet", description: "Game servers: they send data and read nothing. The env API key (TYPETORCH_API_KEY, the settings record's backend.key) is here.", permissions: ["ingest:write"], builtIn: true },
	{ name: "viewer", description: "Read-only: sees the explorer and runs read-only SQL, changes nothing.", permissions: ["explorer:read", "analytics:sql"], builtIn: true },
	{ name: "analyst", description: "A viewer that may also map player ids to Roblox UserIds (scripts, LLM agents).", permissions: ["explorer:read", "analytics:sql", "identity:resolve"], builtIn: true },
	{ name: "support", description: "Support bots: one player's rows by UserId, and the id lookup.", permissions: ["identity:resolve", "players:read"], builtIn: true },
	{ name: "lookup", description: "The id lookup only (GET /v1/identity/resolve). The env lookup token (TYPETORCH_LOOKUP_TOKEN) is here.", permissions: ["identity:resolve"], builtIn: true },
];
export const BUILTIN_NAMES: readonly string[] = BUILTIN_GROUPS.map((g) => g.name);
export const ALL_PERMISSIONS: ReadonlySet<Permission> = new Set(PERMISSIONS);
/** What a read-only ("web") session can hold at most: the viewer group. */
export const VIEWER_PERMISSIONS: ReadonlySet<Permission> = new Set((BUILTIN_GROUPS.find((g) => g.name === "viewer") as GroupDef).permissions);

/** The key roles of plans/31 and their groups (`role` is still accepted as an alias of one group). */
export const ROLE_GROUP = { game: "fleet", lookup: "lookup", support: "support", analyst: "analyst", admin: "admin" } as const;
export type KeyRole = keyof typeof ROLE_GROUP;
/** What each old role reached (the backend before groups): writing `role` for a rollback never grants more than this. */
const ROLE_REACH: Record<KeyRole, readonly Permission[]> = {
	game: ["ingest:write"],
	lookup: ["identity:resolve"],
	support: ["identity:resolve", "players:read"],
	analyst: ["analytics:sql", "identity:resolve"],
	admin: PERMISSIONS,
};

/**
 * The old `role` to keep in `api_keys.role` for a set of permissions (so an older build after a rollback still reads the
 * row): the widest old role whose reach the key holds entirely, or `none` (an older build refuses such a key).
 */
export function roleFor(permissions: ReadonlySet<Permission>): KeyRole | "none" {
	for (const role of ["admin", "support", "analyst", "game", "lookup"] as const) if (ROLE_REACH[role].every((p) => permissions.has(p))) return role;
	return "none";
}

/** The legacy role a caller shows (`/v1/auth/check`, old clients): admin with every permission, else web / game / lookup. */
export function legacyRole(permissions: ReadonlySet<Permission>): "admin" | "web" | "game" | "lookup" {
	if (PERMISSIONS.every((p) => permissions.has(p))) return "admin";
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
 *   key      - a Bearer key only (the env fleet key or a `ttk_` key, never the env admin token, which must not live in
 *              game servers): the game routes; sessions and app tokens don't send data.
 *   envAdmin - the env admin token itself as a Bearer (the CLI): the owner list, the signing keys, the export API.
 *   noNamedKey - not a `ttk_` key: starting a migration (the CLI with the env admin token, or an owner).
 *   mobile   - a mobile app token (`ttm_`): the app's own routes.
 */
export type Only = "key" | "envAdmin" | "noNamedKey" | "mobile";

export interface RouteRule {
	method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
	/** The spec's path, `{name}` for a parameter (one path segment). */
	path: string;
	/** The permission it needs; null = open (the handler checks what it needs: a sign-in, a webhook secret, a code). */
	permission: Permission | null;
	only?: Only;
}

const r = (method: RouteRule["method"], path: string, permission: Permission | null, only?: Only): RouteRule => ({ method, path, permission, ...(only ? { only } : {}) });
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
	open("POST", "/auth/device"),
	open("GET", "/auth/bless/challenge"),
	open("GET", "/auth/bless"),
	open("GET", "/typetorch/challenge/{token}"),
	open("GET", "/auth/mobile/start"),
	open("GET", "/auth/mobile/consent"),
	open("POST", "/auth/mobile/consent"),
	open("POST", "/v1/auth/mobile/token"),
	open("POST", "/v1/auth/mobile/refresh"),
	open("POST", "/v1/auth/mobile/logout"),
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
	read("/v1/servers/{jobId}/errors"),
	read("/v1/fleet/servers"),
	read("/v1/fleet/servers/{jobId}"),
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
	read("/v1/roblox/analytics/acquisition"),
	read("/v1/roblox/demographics"),
	read("/v1/live"),

	// Owner-only reads.
	r("GET", "/v1/settings", "sensitive:read"),
	r("GET", "/v1/storage", "sensitive:read"),
	r("GET", "/v1/admin/settings", "sensitive:read"),
	r("GET", "/v1/admin/alert-rules", "sensitive:read"),
	r("GET", "/v1/admin/audit", "sensitive:read"),
	r("GET", "/v1/notify/user", "sensitive:read"),
	r("GET", "/v1/notify/users", "sensitive:read"),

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
	r("POST", "/v1/maps/export", "maps:manage"),
	r("PUT", "/v1/maps/{name}/override", "maps:manage"),
	r("DELETE", "/v1/maps/{name}/override", "maps:manage"),
	r("POST", "/v1/anims/export", "maps:manage"),
	r("POST", "/v1/saved-queries", "queries:write"),
	r("PATCH", "/v1/saved-queries/{id}", "queries:write"),
	r("DELETE", "/v1/saved-queries/{id}", "queries:write"),
	r("POST", "/v1/fleet/servers/{jobId}/watch", "fleet:debug"),
	r("POST", "/v1/fleet/servers/{jobId}/commands", "fleet:debug"),
	r("GET", "/v1/fleet/servers/{jobId}/commands/{id}", "fleet:debug"),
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
	r("POST", "/v1/admin/migrate", "data:manage", "noNamedKey"),
	r("GET", "/v1/admin/export/manifest", "data:manage", "envAdmin"),
	r("GET", "/v1/admin/export/rows", "data:manage", "envAdmin"),
	r("GET", "/v1/admin/export/hash", "data:manage", "envAdmin"),
	r("POST", "/v1/admin/export/hash", "data:manage", "envAdmin"),
	r("GET", "/v1/admin/export/fleet", "data:manage", "envAdmin"),
	r("GET", "/v1/admin/export/erased", "data:manage", "envAdmin"),

	// Who gets in.
	r("GET", "/v1/admin/keys", "access:manage"),
	r("POST", "/v1/admin/keys", "access:manage"),
	r("PATCH", "/v1/admin/keys/{id}", "access:manage"),
	r("DELETE", "/v1/admin/keys/{id}", "access:manage"),
	r("GET", "/v1/admin/groups", "access:manage"),
	r("POST", "/v1/admin/groups", "access:manage"),
	r("PATCH", "/v1/admin/groups/{name}", "access:manage"),
	r("DELETE", "/v1/admin/groups/{name}", "access:manage"),
	r("GET", "/v1/admin/members", "access:manage"),
	r("POST", "/v1/admin/members", "access:manage"),
	r("PATCH", "/v1/admin/members/{userId}", "access:manage"),
	r("DELETE", "/v1/admin/members/{userId}", "access:manage"),
	r("GET", "/v1/admin/permissions", "access:manage"),
	r("GET", "/v1/admin/devices", "access:manage"),
	r("DELETE", "/v1/admin/devices/{id}", "access:manage"),
	r("GET", "/v1/access", "access:manage"),
	r("PUT", "/v1/access", "access:manage", "envAdmin"),
	r("GET", "/v1/access/keys", "access:manage"),
	r("PUT", "/v1/access/keys", "access:manage", "envAdmin"),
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
