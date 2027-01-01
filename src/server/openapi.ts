/**
 * The machine-readable docs: an OpenAPI 3.1 spec of every route (GET /openapi.json), a Swagger UI page over it (GET /docs,
 * its script GET /docs/swagger-init.js) and an llms.txt for LLM agents (GET /llms.txt). Nothing here reads data or
 * settings: the spec is built from the route table below, the query names and the fleet post kinds.
 *
 * A new route goes into ROUTES (test/openapi.test.ts fails when app.ts has a path literal the spec doesn't cover).
 */
import { FLEET_LIMITS } from "../fleet/http.ts";
import { QUERIES, QUERY_NAMES } from "../queries/index.ts";
import { PACKAGE } from "../version.ts";
import { ruleFor } from "./permissions.ts";
import { NAME_MAX as SAVED_QUERY_NAME_MAX, PINNED_MAX, SAVED_QUERIES_MAX, SAVED_QUERY_CHARTS, WRITES_PER_MINUTE as SAVED_QUERY_WRITES } from "./saved-queries.ts";

/** Who may call a route: the roles of README "Routes and roles". */
type Role = "game" | "admin" | "web" | "lookup" | "open" | "support" | "mobile" | "exec";

type Schema = Record<string, unknown>;

/** The routes browser blessing had: they answer 410 to anyone. */
const REMOVED_TEXT = 'Browser blessing was removed: answers `410 { error: "blessing_removed", message }` to anyone. A user\'s roles decide access.';
const GONE = { status: 410, description: "blessing_removed" };

interface Param {
	name: string;
	in?: "query" | "path";
	description: string;
	schema?: Schema;
	required?: boolean;
}

interface Route {
	method: "get" | "post" | "put" | "patch" | "delete";
	path: string;
	tag: string;
	roles: Role[];
	summary: string;
	description?: string;
	params?: Param[];
	/** A JSON body: its schema (a description in `description` is enough for the loose ones). */
	body?: Schema;
	/** The success answer, when it isn't a plain 200 JSON object. */
	ok?: { status: number; description: string; contentType?: string };
	/** The success answer's JSON schema, when it is documented (default: any object). */
	response?: Schema;
}

const str = (description?: string): Schema => ({ type: "string", ...(description ? { description } : {}) });
const int = (description?: string): Schema => ({ type: "integer", ...(description ? { description } : {}) });
const obj = (properties: Record<string, Schema> = {}, required: string[] = []): Schema => ({ type: "object", properties, ...(required.length ? { required } : {}), additionalProperties: true });
const arr = (items: Schema, description?: string): Schema => ({ type: "array", items, ...(description ? { description } : {}) });

const q = (name: string, description: string, schema: Schema = str()): Param => ({ name, in: "query", description, schema });
const p = (name: string, description: string, schema: Schema = str()): Param => ({ name, in: "path", description, schema, required: true });

const TIME = "unix ms (or seconds) or an ISO time";
const WINDOW: Param[] = [
	q("window", "a number and m, h or d (30m, 24h, 7d); the default 24h; ignored when `from` is set"),
	q("from", `the window's start: ${TIME}`),
	q("to", `the window's end (default now): ${TIME}`),
	q("branch", 'one branch ("(unknown)" for rows without one)'),
	q("build", 'one build (artifact id; "(unknown)" for rows without one)'),
	q("realm", "server or client", { type: "string", enum: ["server", "client"] }),
];
const JOB = p("jobId", "a game server's JobId");
const ref = (name: string): Schema => ({ $ref: `#/components/schemas/${name}` });
const nullable = (type: string, description?: string): Schema => ({ type: [type, "null"], ...(description ? { description } : {}) });

/** The fleet's server shapes (fleet/service.ts serverInfo): the fields documented here, the rest stay open. */
const SCHEMAS: Record<string, Schema> = {
	MobileToken: {
		type: "object",
		description: "A new mobile app token: keep `token` in the phone's secure store; refresh it when fewer than 15 days remain.",
		required: ["token", "id", "expiresAt", "role", "user"],
		properties: {
			token: str("ttm_<id>_<secret>: the Bearer for every /v1 read and manage route of its role"),
			id: str("10 characters [0-9a-z]"),
			expiresAt: str("ISO time"),
			role: { type: "string", enum: ["admin", "web"] },
			user: obj({ kind: { type: "string", enum: ["token", "roblox"] }, userId: int(), name: str(), login: str("typetorch.dev when that login made it") }, ["kind"]),
		},
	},
	ServerLocation: {
		type: "object",
		description: "Where a server is (city level at best): its Roblox region's airport when the kernel sent one (FleetServer.geoSource roblox), else its latest address in the backend's offline IP database (geoSource ip; credit the source GeoStatus names, DB-IP Lite: CC BY 4.0).",
		properties: {
			country: nullable("string", "ISO 3166-1 alpha-2"),
			countryName: nullable("string"),
			region: nullable("string", "the first subdivision (state, province)"),
			city: nullable("string"),
			lat: nullable("number"),
			lon: nullable("number"),
			asn: nullable("integer", "the autonomous system (with an ASN database)"),
			org: nullable("string", "the autonomous system's organization"),
		},
	},
	GeoStatus: {
		type: "object",
		description: "Whether locations can be shown: ready (a database is loaded), missing (on, no database yet), off (TYPETORCH_GEOIP=off); the source and the attribution its licence asks for.",
		properties: {
			state: { type: "string", enum: ["ready", "missing", "off"] },
			source: nullable("string"),
			attribution: nullable("string"),
			attributionUrl: nullable("string"),
			built: nullable("string", "ISO time the database was built"),
		},
		required: ["state"],
	},
	FleetServer: {
		type: "object",
		additionalProperties: true,
		description: "One game server (more fields than listed: branch, artifact, players, health, TPS, memory, budget, reasons...).",
		properties: {
			job: str("the JobId"),
			ip: nullable("string", "admin role only: the public address its heartbeats come from (latest; resolved through the trusted proxies / Cloudflare)"),
			firstIp: nullable("string", "admin role only: the first address it was seen from"),
			ipChangedAt: nullable("string", "ISO time the address last changed (null: never)"),
			location: { oneOf: [ref("ServerLocation"), { type: "null" }], description: "every signed-in role; from the Roblox region when known, else the IP database; null while unknown" },
			region: nullable("string", "game.ServerRegion: the hosting data center's IATA airport code (IAD, LHR...); null from older kernels and Studio"),
			geoSource: { type: ["string", "null"], enum: ["roblox", "ip", null], description: "where location came from: roblox (the region), ip (the IP database estimate), null (unknown)" },
			cv: { type: ["object", "null"], description: "plans/34: the game's custom column values (name -> string, number, bool or null); null when it declares none" },
			rules: { type: ["string", "null"], enum: ["dev", "prod", null], description: "plans/37 v2: the rules the kernel enforces on this server (heartbeat `rules`; a dev branch running a prod artifact is prod); null from older kernels (treat as prod). The CLI signs exec for this tier" },
			execRuns: { type: "integer", description: "plans/37 v2: remote exec runs on this server (heartbeat `xr`; never goes down while the server lives). Over 0: the server is \"exec'd\" (treat as untrusted until it closes)" },
		},
	},
};
const SAVED_ID = p("id", "the saved query's id", int());
const SAVED_QUERY_BODY = (required: string[]): Schema =>
	obj({ name: str(`1 to ${SAVED_QUERY_NAME_MAX} characters`), sql: str("one SELECT or WITH"), chart: { type: ["string", "null"], enum: [...SAVED_QUERY_CHARTS, null] }, pinned: { type: "boolean" } }, required);

const QUERY_TABLE = QUERY_NAMES.map((name) => `- \`${name}\`: ${QUERIES[name].summary} (default ${QUERIES[name].defaultDays} days)`).join("\n");

const ROUTES: Route[] = [
	// Open ------------------------------------------------------------------------------------------------------------
	{
		method: "get",
		path: "/healthz",
		tag: "meta",
		roles: ["open"],
		summary: "Health",
		description: "`{ ok }`; with the admin role also `state` (`ready`, `handover`, `failed`, `stopping`), memory, loader lag, row counts and the bus.",
	},
	{ method: "get", path: "/openapi.json", tag: "meta", roles: ["open"], summary: "This OpenAPI spec", description: "Served to the admin allow list's addresses (TYPETORCH_ADMIN_ALLOW_IPS), like the explorer." },
	{ method: "get", path: "/docs", tag: "meta", roles: ["open"], summary: "Swagger UI over this spec", ok: { status: 200, description: "an HTML page", contentType: "text/html" } },
	{ method: "get", path: "/docs/swagger-init.js", tag: "meta", roles: ["open"], summary: "The docs page's script", ok: { status: 200, description: "JavaScript", contentType: "text/javascript" } },
	{ method: "get", path: "/llms.txt", tag: "meta", roles: ["open"], summary: "What this server is, for LLM agents (llmstxt.org)", ok: { status: 200, description: "Markdown", contentType: "text/markdown" } },
	{
		method: "get",
		path: "/v1/auth/check",
		tag: "auth",
		roles: ["open"],
		summary: "Who am I",
		description:
			'`{ ok, role: "game" | "admin" | "web" | "lookup", via, permissions: string[], roles: string[], user?, key?: { id, name, role, roles, builtIn }, mobile?: { id, expiresAt }, service, version, parts: { analytics, fleet }, game: { universeId, label }, dashboard? }`; the lookup token also gets `routes`; `401 { login: { token, roblox, typetorch?, dashboard? }, game: { universeId, label }, mobileLogin }` without valid credentials (`game.universeId`: TYPETORCH_UNIVERSE_ID or null; `mobileLogin`: the app\'s browser sign-in is on). Rate limited.',
	},
	{
		method: "get",
		path: "/v1/auth/me",
		tag: "auth",
		roles: ["open"],
		summary: "Who am I (the same answer as GET /v1/auth/check)",
		description: "`{ ok, role, via, permissions: string[], roles: string[], user?, key?: { id, name, role, roles, builtIn }, mobile?, ... }`. Check `permissions`; `role` stays for older clients.",
	},
	{
		method: "post",
		path: "/v1/auth/login",
		tag: "auth",
		roles: ["open"],
		summary: "Explorer session from an API key (the API key login)",
		description: "Any active API key whose roles give explorer:read (else 403 `{ error, need }`); the session has the key's roles and ends with it. Sets the `tt_session` cookie. 404 while the API key login is off (runtime setting `tokenLogin`).",
		body: obj({ token: str("an API key: ttk_..., or an env token saved as a key") }, ["token"]),
	},
	{ method: "post", path: "/v1/auth/logout", tag: "auth", roles: ["open"], summary: "End the explorer session" },
	{ method: "get", path: "/v1/auth/roblox/start", tag: "auth", roles: ["open"], summary: "Sign in with Roblox: start (redirect)", ok: { status: 302, description: "redirect to Roblox" } },
	{ method: "get", path: "/v1/auth/roblox/callback", tag: "auth", roles: ["open"], summary: "Sign in with Roblox: callback", ok: { status: 302, description: "redirect to the explorer" } },
	{
		method: "get",
		path: "/auth/typetorch/start",
		tag: "auth",
		roles: ["open"],
		summary: "Sign in with typetorch.dev: start",
		description: "404 while TYPETORCH_CENTRAL_LOGIN is off (so are the other /auth routes).",
		ok: { status: 302, description: "redirect to the dashboard" },
	},
	{ method: "get", path: "/auth/typetorch/callback", tag: "auth", roles: ["open"], summary: "Sign in with typetorch.dev: callback", ok: { status: 302, description: "redirect to the explorer" } },
	{ method: "post", path: "/auth/device", tag: "auth", roles: ["open"], summary: "Removed (browser blessing): 410", description: REMOVED_TEXT, ok: GONE },
	{
		method: "get",
		path: "/auth/mobile/start",
		tag: "auth",
		roles: ["open"],
		summary: "Mobile app sign-in: start (in the phone's browser)",
		description:
			"Keeps the app's request under a 10-minute HttpOnly cookie and redirects to this backend's browser login (typetorch.dev when on, else Sign in with Roblox). `redirect_uri` must be `typetorch://...` (Expo Go's `exp://` / `exps://` only on a host TYPETORCH_MOBILE_DEV_REDIRECTS allows: `on` = loopback and private-network addresses, else the listed host[:port]; such a sign-in gets the web role at most; no fragment); a bad request gets an HTML page, never a redirect. Rate limited per address, with the login lockout. After the login: the consent page.",
		params: [
			q("redirect_uri", "typetorch://... (where the code goes)"),
			q("state", "the app's state, 1 to 512 printable characters; sent back as is"),
			q("code_challenge", "PKCE: base64url SHA-256 of the verifier (43 characters)"),
			q("code_challenge_method", "S256", { type: "string", enum: ["S256"] }),
			q("device", "the device's name for the list (64 characters at most)"),
		],
		ok: { status: 302, description: "redirect to the browser login" },
	},
	{
		method: "get",
		path: "/auth/mobile/consent",
		tag: "auth",
		roles: ["open"],
		summary: "Mobile app sign-in: the consent page",
		description: "Who, which role, where the code goes (the redirect's host); the device name only as the app's own claim. `Referrer-Policy: same-origin`. Rate limited per address, with the login lockout.",
		ok: { status: 200, description: "an HTML page", contentType: "text/html" },
	},
	{
		method: "post",
		path: "/auth/mobile/consent",
		tag: "auth",
		roles: ["open"],
		summary: "Mobile app sign-in: Continue or Cancel (the page's form)",
		description: "Form fields `form` (the page's token; a wrong one counts toward the lockout) and `decision` (`allow` / `deny`), same origin (`Origin: null` is accepted: the form token and the SameSite=Lax cookie stop cross-site posts). Continue: `303` to `redirect_uri?code=<one-time, 60 s>&state=`; Cancel: `redirect_uri?error=access_denied&state=`. A failed or refused login sends `?error=<code>&state=` too.",
		ok: { status: 303, description: "redirect to the app" },
	},
	{
		method: "post",
		path: "/v1/auth/mobile/token",
		tag: "auth",
		roles: ["open"],
		summary: "Mobile app token from a sign-in code, or from an API key",
		description:
			"`{ code, code_verifier }` (single-use code, PKCE S256) or an API key as Bearer with `{ device }` (any active key whose roles give explorer:read; the token gets the key's roles and dies with it; `user` is `{ kind: \"key\", id, name }`). Answers `{ token, id, expiresAt, role, user }`; the token is shown only here. API key path: 401 unknown or revoked key, 403 `{ error, need: \"explorer:read\" }` for a key that can't read, 403 while the API key login is off, 404 off the admin allow list, 429 rate limited. `400 { error: \"invalid_grant\" }` for a spent, expired or unknown code or a wrong verifier (counted toward the lockout).",
		body: obj({ code: str("the code from the redirect"), code_verifier: str("the PKCE verifier (43 to 128 characters)"), device: str("the device's name (API key path)") }),
		response: ref("MobileToken"),
	},
	{
		method: "post",
		path: "/v1/auth/mobile/refresh",
		tag: "auth",
		roles: ["mobile"],
		summary: "A new mobile app token with a fresh expiry (the old one is revoked)",
		description:
			"`409 { code: \"mobile_refresh_in_progress\" }` while another refresh of the same token runs (only one new token is made); `403 { code: \"mobile_signin_too_old\" }` once the sign-in is TYPETORCH_MOBILE_TOKEN_MAX_DAYS old (no token outlives it: sign in again). A refreshed token presented again more than 10 s after its refresh revokes every token of its sign-in.",
		response: ref("MobileToken"),
	},
	{ method: "post", path: "/v1/auth/mobile/logout", tag: "auth", roles: ["mobile"], summary: "Revoke the calling mobile app token" },
	{
		method: "get",
		path: "/v1/auth/mobile/tokens",
		tag: "auth",
		roles: ["admin", "web"],
		summary: "Mobile app tokens (admins: all; the web role: its own)",
		description: "`{ tokens: [{ id, device, user, role, createdAt, expiresAt, lastUsedAt, revokedAt?, revokeReason?, current? }], lifetimeDays }`; no hash, no secret.",
		params: [q("all", "1: also revoked and expired tokens (kept 30 days)")],
	},
	{
		method: "post",
		path: "/v1/auth/mobile/tokens/revoke-all",
		tag: "auth",
		roles: ["admin"],
		summary: "Revoke every mobile app token (every phone signs out)",
		description: "`{ ok, revoked, tokens, lifetimeDays }`. Audited (`mobile.token.revoke-all`). Revoking an API key ends only the tokens made with it; this ends everyone's.",
	},
	{
		method: "get",
		path: "/v1/mobile/live",
		tag: "auth",
		roles: ["mobile"],
		summary: "The game's live numbers for the mobile app's live watch and widgets",
		description:
			"`{ at, game: { name, universeId, iconUrl }, ccu, servers, delta, peakToday, series: [{ t, ccu }], lastHour: { at, avgSessionSeconds, medianSessionSeconds, sessionsEnded, playtimeHours } | null, releases, health, metrics? }`. `health` (every answer, cached 60 s, null without the fleet part): `{ errors1h, errorsPrev1h, servers, serversOk, alertsOpen, alerts: [{ level, title, at }] }`: error events (the Errors page's count) in the last 60 whole minutes (the current one included) and the 60 before; the live servers and those with no Health reasons (kernel health ok, heartbeat on time, TPS and memory within the lines); fleet alerts of the last 24 h not acknowledged; the newest 3 alerts of the last 24 h (acknowledged too), `title` the alert's message cut to 80 characters. `ccu` and `servers`: the live fleet (GET /v1/fleet/servers' count); `delta`: vs about 5 minutes ago (null when unknown); `series`: one point a minute (5-minute rollup points before this server's start); `lastHour`: cached up to 5 minutes, null without analytics; `game.iconUrl`: the game's 256x256 icon on *.rbxcdn.com (kept 6 hours), null when unknown. " +
			"`metrics` only when `metrics=` is sent: `{ <id>: { value, prev, unit, label } | null }` in the order asked, `prev` the window right before (null when unknown), `unit` one of count, ratio (0..1), robux, seconds, hours. Ids: `ccu`, `servers`, `peakToday` (the fields above; `ccu`'s prev 5 minutes ago), `dau` / `wau` / `mau` (unique players, last 24 h / 7 d / 30 d), `new:<w>` (new players), `d1` / `d7` (retention of the latest complete join-day cohort; prev: the cohort the day before), `session:<w>` (mean length of the sessions that ended, seconds), `playtime:<w>` (time played, running sessions included, hours), `sessions:<w>` (sessions that ended), `revenue:<w>` (Robux players paid), `payers:<w>` (unique payers), `releases` (the deploy history the Deploys page lists, every branch, per UTC day for the last 182 days (26 weeks): `value` = prod-channel releases, `prev` null, plus `prod`, `dev`, `prod30`, `dev30` (the last 30 days), `lastProd` (\"today\", \"1 d ago\", \"<n> d ago\", null without a prod release in the 182 days), `lastProdLabel` (\"#<seq> · <artifact>\", \"#<seq>\" without an artifact, null likewise) and `days`: exactly 182 `{ date, p, d, bg, tri }`, oldest first, the last today; the channel is prod when the release's channel is `prod`, anything else (none too) counts as dev; `bg` / `tri` are the widget's cell tokens: level 0 / 1 / 2 for 2-3 / 3 for 4+, p > 0: bg `rg<level p>`, tri `rb<level d>` when d > 0 else `rnone`; only d: bg `rb<level d>`, tri `rnone`; neither: `r0`, `rnone`; days before the history's first kept release, and every day when there is no history: `rnone`, `rnone` = no data, drawn as nothing; the same object rides on every answer as the top-level `releases`, null without the fleet part); windows `<n>h` (1..72) or `<n>d` (1..90). Unknown or invalid ids, and ids past the 12th, answer null (never a 400). Each number is cached 5 minutes (`mau`, `d7` 15). Aggregates only. 20 a minute per token.",
		params: [
			q("minutes", "the series' length, 1 to 360 (default 30)", { type: "integer", minimum: 1, maximum: 360 }),
			q("metrics", "widget stats, comma-separated ids (at most 12 answered, 1,000 characters at most): ccu, servers, peakToday, dau, wau, mau, d1, d7, new:<w>, session:<w>, playtime:<w>, sessions:<w>, revenue:<w>, payers:<w>, releases; <w> is <n>h (1..72) or <n>d (1..90)"),
		],
	},
	{
		method: "post",
		path: "/v1/mobile/push",
		tag: "auth",
		roles: ["mobile"],
		summary: "Register this phone for push (one registration per mobile app token; a second call replaces it)",
		description: "`{ ok, milestones, alerts }`. Logout, revoke, revoke all and expiry remove it; a refresh moves it to the new token. The push token is never returned.",
		body: obj({ token: str("ExponentPushToken[...]"), milestones: { type: "boolean", description: "CCU milestone pushes on or off" }, alerts: { type: "boolean", description: "alert pushes (UI regressions after a deploy) on or off; default off" } }, ["token", "milestones"]),
	},
	{ method: "delete", path: "/v1/mobile/push", tag: "auth", roles: ["mobile"], summary: "Remove this mobile app token's push registration" },
	{
		method: "post",
		path: "/v1/mobile/push/test",
		tag: "auth",
		roles: ["mobile"],
		summary: "Send one test push to this mobile app token's registration",
		description: '`{ ok, ticket: { status, error? } }` (Expo\'s ticket); `409 { error: "not_registered" }` without a registration; `502` when the push service can\'t be reached. 1 per 10 s per token.',
	},
	{ method: "delete", path: "/v1/auth/mobile/tokens/{id}", tag: "auth", roles: ["admin", "web"], summary: "Revoke a mobile app token (admins: any; the web role: its own)", params: [p("id", "10 characters [0-9a-z]")] },
	{ method: "get", path: "/auth/bless/challenge", tag: "auth", roles: ["open"], summary: "Removed (browser blessing): 410", description: REMOVED_TEXT, ok: GONE },
	{ method: "get", path: "/auth/bless", tag: "auth", roles: ["open"], summary: "Removed (browser blessing): 410", description: REMOVED_TEXT, ok: GONE },
	{
		method: "get",
		path: "/typetorch/challenge/{token}",
		tag: "auth",
		roles: ["open"],
		summary: "Origin challenge",
		description: "Only while an origin report is pending. Also reachable as /api/typetorch/challenge/<token>.",
		params: [p("token", "the challenge token")],
	},

	// Game (API key) ----------------------------------------------------------------------------------------------------
	{
		method: "post",
		path: "/v1/ingest",
		tag: "game",
		roles: ["game"],
		summary: "Analytics rows",
		description: "gzip JSON `{ events, recordings, identities? }` (README \"Row format\"). Appended to a raw file, then `202 { accepted, rejected }`. While the backend is behind (raw backlog over `busyBytes`, more than `busyRequests` in flight): `503 { error: \"busy: ...\", busy: true }` with `Retry-After` 10-30 s, before the body is read.",
		body: obj({ events: arr(obj()), recordings: arr(obj()), identities: arr(obj()) }),
		ok: { status: 202, description: "`{ accepted, rejected }`" },
	},
	{
		method: "post",
		path: "/v1/errors",
		tag: "game",
		roles: ["game"],
		summary: "Error logs",
		body: obj({ j: str("JobId"), errors: arr(obj({ fp: str(), template: str(), stack: str(), count: int(), firstAt: int(), lastAt: int(), branch: str(), build: str(), realm: str(), pids: arr(str()) })) }),
	},
	{ method: "post", path: "/v1/identity", tag: "game", roles: ["game"], summary: "pid <-> UserId rows (Basin games)", body: obj({ identities: arr(obj({ pid: str(), uid: int(), t: int() })) }) },
	{
		method: "post",
		path: "/v1/notify/intents",
		tag: "notify",
		roles: ["game"],
		summary: "Notification intents (want / drop / presence)",
		description: "`{ v: 1, items }`, at most 200 items and 256 KB. Answers `{ ok, accepted, rejected: [{ i, why }], stale }`; an item with an older `rev` is accepted and counted as stale.",
		body: obj({ v: int("1"), items: arr(obj({ op: str("want | drop | presence"), u: int("UserId"), k: str("kind"), key: str(), at: int("unix seconds"), until: int("unix seconds"), params: obj(), data: str(), template: str(), rev: int(), online: { type: "boolean" } })) }, ["v", "items"]),
	},
	{ method: "post", path: "/v1/notify/opened", tag: "notify", roles: ["game"], summary: "A verified notification open: first | repeat | unknown", body: obj({ nid: str(), u: int("UserId") }, ["nid", "u"]) },
	{ method: "post", path: "/v1/notify/played", tag: "notify", roles: ["game"], summary: "The session length after a notification open", body: obj({ nid: str(), u: int("UserId"), secs: int() }, ["nid", "u", "secs"]) },
	{ method: "get", path: "/v1/notify/config", tag: "notify", roles: ["admin"], summary: "The pushed notifications config: `{ config, updatedAt, by }`" },
	{ method: "put", path: "/v1/notify/config", tag: "notify", roles: ["admin"], summary: "Push the notifications config (typetorch.json `notifications`; validated, audited)", body: obj() },
	{ method: "get", path: "/v1/notify/status", tag: "notify", roles: ["admin"], summary: "Switches, kinds (with `halted`), the queue, the send rate, the last day's sends; never a key" },
	{
		method: "get",
		path: "/v1/notify/user",
		tag: "notify",
		roles: ["admin"],
		summary: "One player's notifications: consent (prompt rows, inferred state and when, mute), sends with opens and plays, intents",
		params: [q("uid", "a Roblox UserId"), q("pid", "a pid"), q("name", "a username or display name already in the name cache")],
	},
	{ method: "post", path: "/v1/notify/user/reset-rev", tag: "notify", roles: ["admin"], summary: "Clear one player's intent and prefs revs (back to 0) so the game servers' next items win again; audited (counts only)", body: obj({ uid: int("UserId") }, ["uid"]) },
	{
		method: "get",
		path: "/v1/notify/recent",
		tag: "notify",
		roles: ["admin"],
		summary: "The newest sends of everyone, newest first (default 100, at most 500), with the cached username / display name",
		params: [q("limit", "1..500, default 100"), q("kind", "only this kind")],
	},
	{ method: "get", path: "/v1/admin/keys", tag: "admin", roles: ["admin"], summary: "API keys (plans/31, plans/38): id, name, roles, permissions, dates; the built-in env keys too (`builtIn`, `about`); never a secret or hash", description: "`role` and `scopes` are deprecated (the plans/31 role, `none` when no old role fits; `scopes` = `permissions`).", params: [q("all", "1 = include revoked keys")] },
	{
		method: "post",
		path: "/v1/admin/keys",
		tag: "admin",
		roles: ["admin"],
		summary: "Create an API key with roles: `201 { id, key, name, roles, permissions, role, scopes, createdAt, expiresAt }` (the key only here, once)",
		description: "`role` (one name: a role, or a plans/31 name: game = fleet, lookup, support, analyst, admin) is still accepted instead of `roles`. A caller gives only permissions it holds itself (403 otherwise).",
		body: obj({ name: str(), roles: arr(str(), "role names (GET /v1/admin/roles)"), role: str("one role name (deprecated alias)"), expiresDays: int("1..3650") }, ["name"]),
	},
	{ method: "patch", path: "/v1/admin/keys/{id}", tag: "admin", roles: ["admin"], summary: "Change a key's roles: `{ ok, key }`. The key you call with answers 403", params: [p("id", "the key id")], body: obj({ roles: arr(str()), role: str("one role name (deprecated alias)") }) },
	{ method: "delete", path: "/v1/admin/keys/{id}", tag: "admin", roles: ["admin"], summary: "Revoke a key (built-in ids answer 400; the key you call with, 403)", params: [p("id", "the key id")] },
	{
		method: "post",
		path: "/v1/admin/keys/{id}/regenerate",
		tag: "admin",
		roles: ["admin"],
		summary: "A new secret for a key, with its name, roles and expiry: `201 { id, key, name, roles, permissions, role, scopes, createdAt, expiresAt, replaced: { id, name, stopsAt, origin?, env? }, note? }` (the key only here, once)",
		description: "The new key has its own id. The old one stops at once, or after `keepOldHours` (never later than its own expiry); the list shows it with `replacedBy`. The caller must hold every permission of the key (403); the key you call with needs `keepOldHours` of at least 1 (403). Revoked, expired or already regenerated: 409. `origin`, `env` and `note` are for a key saved from the environment: that variable still holds the old value.",
		params: [p("id", "the key id")],
		body: obj({ keepOldHours: int("0..168, default 0: how long the old key keeps working") }),
	},
	{
		method: "get",
		path: "/v1/admin/roles",
		tag: "admin",
		roles: ["admin"],
		summary: "Roles: `{ roles: [{ name, description, permissions, builtIn, editable, keys, users, createdAt, createdBy, updatedAt }], permissions: [{ name, description }] }`",
		description: "Built-in roles always exist: admin (every permission) and fleet (ingest:write) are fixed; viewer, analyst, support and lookup start with defaults and may be edited. Custom roles are editable and deletable.",
	},
	{ method: "post", path: "/v1/admin/roles", tag: "admin", roles: ["admin"], summary: "Create a custom role: `201 { role }` (a built-in name answers 409)", body: obj({ name: str("1-32 of a-z 0-9 . _ -"), description: str(), permissions: arr(str()) }, ["name", "permissions"]) },
	{ method: "patch", path: "/v1/admin/roles/{name}", tag: "admin", roles: ["admin"], summary: "Change a role's permissions (and a custom role's description): `{ ok, role, sessionsEnded }` (admin and fleet answer 400)", description: "Keys and users with the role follow at once; whoever is left with nothing loses their sessions, app tokens and pushes.", params: [p("name", "the role")], body: obj({ description: str(), permissions: arr(str()) }) },
	{ method: "delete", path: "/v1/admin/roles/{name}", tag: "admin", roles: ["admin"], summary: "Delete a custom role (409 while a key or a user has it; built-ins answer 400)", params: [p("name", "the role")] },
	{
		method: "get",
		path: "/v1/admin/users",
		tag: "admin",
		roles: ["admin"],
		summary: "Users: Roblox users with roles, `{ users: [{ userId, roles, permissions, source, note, addedAt, addedBy }] }`",
		description: "`source`: explorer (added here or with `typetorch users`), cli (the CLI's owner sync gave them the admin role), migrated (moved once from the old Viewers setting or owner list). All are ordinary, editable users. With `names=1`, each also has `name`, `displayName` and `avatar` from Roblox (null when unknown).",
		params: [q("names", "1 = usernames and avatars too")],
	},
	{ method: "post", path: "/v1/admin/users", tag: "admin", roles: ["admin"], summary: "Add a user: `201 { user }`", body: obj({ userId: int("a Roblox UserId"), username: str("instead of userId: a Roblox username (404 when there is none)"), roles: arr(str()), note: str() }, ["roles"]) },
	{ method: "patch", path: "/v1/admin/users/{userId}", tag: "admin", roles: ["admin"], summary: "Change a user's roles (at least one) or note: `{ ok, user, sessionsEnded }`", params: [p("userId", "a Roblox UserId")], body: obj({ roles: arr(str()), note: str() }) },
	{ method: "delete", path: "/v1/admin/users/{userId}", tag: "admin", roles: ["admin"], summary: "Remove a user: their explorer sessions, mobile app tokens and push registrations end at once: `{ ok, userId, sessionsEnded }`", params: [p("userId", "a Roblox UserId")] },
	{ method: "get", path: "/v1/admin/permissions", tag: "admin", roles: ["admin"], summary: "The permission list with descriptions, the roles, and the route table (method, path, permission, only)" },
	{
		method: "get",
		path: "/v1/notify/users",
		tag: "notify",
		roles: ["admin"],
		summary:
			"The opt-in list (Roblox's opt-in endpoint; without its scope, learned from a send's answer): `{ counts: { subscribed, notSubscribed, unknown, muted, newThisWeek }, users: [{ userId, name, displayName, optin, optinAt, optinVia, lastSeen, online, muteUntil, sends, opened }], next }`, or text/csv with format=csv (at most 10 000 rows)",
		params: [q("state", "subscribed (default) | not_subscribed | unknown | muted"), q("q", "a UserId or a cached username / display name"), q("limit", "1..200, default 50"), q("cursor", "the last page's next"), q("format", "csv")],
	},
	{
		method: "get",
		path: "/v1/notify/scheduled",
		tag: "notify",
		roles: ["admin"],
		summary: "One player's sends Roblox holds for later (scheduleTime): `{ userId, ours: [send], roblox: { items: [{ id, scheduleTime, state, messageId }] } | { error, http } }`",
		params: [q("uid", "a Roblox UserId")],
	},
	{ method: "put", path: "/v1/notify/keys", tag: "notify", roles: ["admin"], summary: "The launch-data signing keys `{ current, previous?, since }` (never returned or logged)", body: obj({ current: str(), previous: str(), since: int("unix seconds") }, ["current", "since"]) },
	{ method: "post", path: "/v1/notify/test", tag: "notify", roles: ["admin"], summary: "One send of a kind now, bypassing the caps (marked test): `{ nid, status }`", body: obj({ userId: int(), kind: str(), params: obj(), data: str() }, ["userId", "kind"]) },
	{ method: "post", path: "/v1/notify/send", tag: "notify", roles: ["admin"], summary: "A one-off send (kind custom; respects the mute and the day cap): `{ nid, status }` or `{ skipped }`", body: obj({ userId: int(), template: str(), params: obj(), data: str() }, ["userId", "template"]) },
	...Object.keys(FLEET_LIMITS).map(
		(kind): Route => ({
			method: "post",
			path: `/v1/fleet/${kind}`,
			tag: "game",
			roles: ["game"],
			summary: `Fleet ${kind}`,
			description:
				kind === "mark"
					? 'A chart mark from the CLI (`j` must be `"cli"`).'
					: kind === "bundle"
						? "A kernel debug bundle (512 KB at most, gzip allowed)."
						: `The kernel's ${kind} post (16 KB at most, gzip allowed). \`j\` is the JobId (or the \`x-tt-job\` header).`,
			body: obj({ j: str("the sender's JobId") }),
		}),
	),
	{
		method: "post",
		path: "/v1/fleet/audit",
		tag: "game",
		roles: ["game"],
		summary: "A run_luau decision from a game server, into the audit log as fleet.run_luau",
		description:
			"8 KB at most (gzip allowed, 8 KB inflated). Every field is checked (unknown fields, wrong types, non-finite numbers and overlong strings: 400); never the code, only its SHA-256. Limits: 120 a minute per key, 60 per JobId (429). The audit entry's actor is the key; the fields go in its details (GET /v1/admin/audit?action=fleet.run_luau). -> `{ ok: true }`",
		body: {
			...obj(
				{
					v: { type: "integer", enum: [1] },
					kind: { type: "string", enum: ["run_luau"] },
					at: { type: "number", description: "unix seconds" },
					user: int("the Roblox UserId that asked"),
					name: str("its name (64)"),
					place: int("the PlaceId"),
					job: str("the JobId (64; empty in Studio)"),
					branch: str("64"),
					artifact: str("128"),
					session: str("128"),
					request: str("the request id (128)"),
					conversation: str("128"),
					description: str("what the code does (500)"),
					sha256: { type: "string", pattern: "^[0-9a-fA-F]{64}$", description: "the SHA-256 of the code" },
					outcome: { type: "string", enum: ["ok", "error", "denied", "timeout"] },
					error: str("500"),
					ms: { type: "number", description: "how long it ran" },
				},
				["v", "kind", "at", "user", "name", "place", "job", "branch", "artifact", "request", "description", "sha256", "outcome"],
			),
			additionalProperties: false,
		},
		response: obj({ ok: { type: "boolean" } }),
	},
	{ method: "get", path: "/v1/fleet/commands", tag: "game", roles: ["game"], summary: "Remote debug: a watched server's long-poll for commands" },
	{ method: "post", path: "/v1/fleet/results", tag: "game", roles: ["game"], summary: "Remote debug: command answers", body: obj({ j: str(), results: arr(obj()) }) },
	{
		method: "post",
		path: "/v1/fleet/streams",
		tag: "game",
		roles: ["game"],
		summary: "Plans/34: a watched server's stream samples (positions, game streams), memory only",
		description: "`{ j, frames: [{ t, s }] }`, at most 64 KB and 32 frames, each value at most 16 KB -> `{ ok, watch, lm, dropped? }`.",
		body: obj({ j: str(), frames: arr(obj({ t: int("unix ms"), s: obj() })) }, ["frames"]),
		response: obj({ ok: { type: "boolean" }, watch: { type: "boolean" }, lm: { type: "boolean" } }),
	},

	// Analytics -----------------------------------------------------------------------------------------------------------
	{ method: "get", path: "/v1/queries", tag: "analytics", roles: ["admin", "web"], summary: "The logical queries: name, summary, default range" },
	{
		method: "post",
		path: "/v1/query/{name}",
		tag: "analytics",
		roles: ["admin", "web"],
		summary: "Run a logical query",
		description: `\`{ result, ms }\`. \`filters\` and \`options\` per README "Queries"; \`options.uid\` stands in for \`pid\` on the per-player queries.\n\n${QUERY_TABLE}`,
		params: [p("name", "the query", { type: "string", enum: QUERY_NAMES })],
		body: obj({ filters: obj(), options: obj() }),
	},
	// Replays for agents (src/server/agent-replays.ts) -------------------------------------------------------------------
	...(() => {
		const sid = p("sid", "the session id (recording-sessions lists them; `extended: true` ones have the UI)");
		const range = [q("days", "how far back to look for the session (default 30)", int()), q("from", `instead of days: ${TIME}`), q("to", TIME)];
		const t = q("t", 'the moment: ms after the recording\'s start, "12.5s" or "m:ss"');
		const routes: Route[] = [
			{
				method: "get",
				path: "/v1/recordings/{sid}/frame.png",
				tag: "analytics",
				roles: ["admin", "web"],
				summary: "The recorded screen of an extended session at a moment, drawn on the server: the UI (stand-in font, images from the image store), the screen centre, taps. No 3D world. 409 without an extended recording",
				params: [sid, t, q("labels", "1: number each node", str()), q("highlight", "node i's to outline, comma-separated"), q("w", "width cap 160-1920 (960)", int()), ...range],
				ok: { status: 200, description: "the frame", contentType: "image/png" },
			},
			{
				method: "get",
				path: "/v1/recordings/{sid}/sheet.png",
				tag: "analytics",
				roles: ["admin", "web"],
				summary: "A contact sheet of an extended session: up to `frames` (24, max 48) small frames, every `every` ms between `from_t` and `to_t`",
				params: [sid, q("every", "ms between frames"), q("from_t", "start moment"), q("to_t", "end moment"), q("frames", "at most (24)", int()), q("cols", "across (4)", int()), q("w", "each frame's width (320)", int()), ...range],
				ok: { status: 200, description: "the sheet", contentType: "image/png" },
			},
			{ method: "get", path: "/v1/recordings/{sid}/ui", tag: "analytics", roles: ["admin", "web"], summary: "The visible UI nodes at a moment: i, class path, box (full-screen px), text, text px, image, background", params: [sid, t, ...range] },
			{
				method: "get",
				path: "/v1/recordings/{sid}/ui-lint",
				tag: "analytics",
				roles: ["admin", "web"],
				summary: "The UI lint of one extended session: center-occluded, offscreen, small-text, small-touch-target, text-overlap, text-overflow; each issue with its node, screen time and a moment to render",
				params: [sid, ...range],
			},
			{ method: "get", path: "/v1/recordings/{sid}/summary", tag: "analytics", roles: ["admin", "web"], summary: "One recorded session in a page: device, viewports, maps, a timeline of inputs and events, fps, AFK, the lint's counts", params: [sid, ...range] },
			{
				method: "get",
				path: "/v1/recordings/ui-lint",
				tag: "analytics",
				roles: ["admin", "web"],
				summary: "The UI lint over the latest extended sessions, grouped by rule, node path and text (sessions, devices, an example)",
				params: [q("dev", "one device", { type: "string", enum: ["desktop", "phone", "tablet", "console", "vr", "unknown"] }), q("art", "one build"), q("limit", "sessions to lint (10, max 25)", int()), ...range],
			},
			{
				method: "get",
				path: "/v1/recordings/ui-lint/diff",
				tag: "analytics",
				roles: ["admin", "web"],
				summary: "UI problems one build has and another doesn't (and the ones it fixed): { newIssues, fixed, persisting }",
				params: [q("art", "the new build (artifact id)"), q("base", "the build to compare with (default: the deploy before art on its branch)"), q("baseDays", "days back for the base build's sessions (14)", int()), q("dev", "one device"), q("limit", "sessions per build (10, max 25)", int()), ...range],
			},
			{
				method: "get",
				path: "/v1/recordings/build-report",
				tag: "analytics",
				roles: ["admin", "web"],
				summary: "After a deploy: the build's recorded sessions, its UI lint against the previous build and a verdict (the MCP tool also adds the errors and alerts, read as the caller)",
				params: [q("seq", "a deploy #seq", int()), q("art", "a build"), q("branch", "the latest deploy on this branch"), q("base", "compare with this build"), q("dev", "one device")],
			},
			{
				method: "get",
				path: "/v1/recordings/last-screens",
				tag: "analytics",
				roles: ["admin", "web"],
				summary: "The newest extended sessions whose player left: each one's end moment and last inputs (last-screens.png draws them)",
				params: [q("dev", "one device"), q("art", "one build"), q("limit", "sessions (12, max 24)", int()), q("days", "default 7", int())],
			},
			{
				method: "get",
				path: "/v1/recordings/last-screens.png",
				tag: "analytics",
				roles: ["admin", "web"],
				summary: "What players saw 1 s before they quit, one frame per session, as a contact sheet",
				params: [q("dev", "one device"), q("art", "one build"), q("limit", "sessions (12, max 24)", int()), q("cols", "across (3)", int()), q("w", "each frame's width (320)", int()), q("days", "default 7", int())],
				ok: { status: 200, description: "the sheet", contentType: "image/png" },
			},
			{
				method: "post",
				path: "/v1/mcp",
				tag: "analytics",
				roles: ["admin", "web"],
				summary: "MCP server (Streamable HTTP, JSON answers, no SSE): recordings (list_recordings, replay_summary, render_frame, contact_sheet, ui_tree, ui_lint, ui_lint_recent, ui_lint_diff, last_screens), deploys (build_report, deploys, deploy), the game (error_logs, error_detail, live_servers, alerts, experiments), analytics (list_queries, run_query). Read-only",
				description: "JSON-RPC 2.0 (`initialize`, `tools/list`, `tools/call`, `ping`); a notification answers 202; batches of at most 20. Point an MCP client at `<backend>/v1/mcp` with `Authorization: Bearer <token>`. The tools that read other routes (errors, servers, deploys, alerts, experiments) run them as the caller: the same role rules apply (the web role gets no server addresses).",
				body: obj({ jsonrpc: str(), id: { type: ["string", "integer"] }, method: str(), params: obj() }, ["jsonrpc", "method"]),
			},
		];
		return routes;
	})(),
	{
		method: "get",
		path: "/v1/rollups/{kind}",
		tag: "analytics",
		roles: ["admin", "web"],
		summary: "Nightly rollup tables",
		params: [
			p("kind", "the table", { type: "string", enum: ["daily", "players", "player_days", "edges"] }),
			q("from", `a date, or ${TIME} (widened to the days it touches)`),
			q("to", `a date, or ${TIME}`),
			q("pid", "one player (not for daily)"),
			q("limit", "rows, 1 to 10,000 (1,000)", int()),
		],
	},
	{
		method: "post",
		path: "/v1/sql",
		tag: "analytics",
		roles: ["admin", "web"],
		summary: "One read-only SELECT",
		description: "Runs in a sandbox over the warehouse's tables. 404 when TYPETORCH_SQL=0.",
		body: obj({ sql: str(), limit: int("rows at most") }, ["sql"]),
	},
	{
		method: "get",
		path: "/v1/saved-queries",
		tag: "analytics",
		roles: ["admin", "web"],
		summary: "Saved queries",
		description: "`{ queries: [{ id, name, sql, chart, pinned, createdBy, createdAt, updatedBy, updatedAt }] }` by name. Run one with `POST /v1/sql` (its SQL); `pinned` ones are the Overview's tiles.",
	},
	{
		method: "post",
		path: "/v1/saved-queries",
		tag: "analytics",
		roles: ["admin"],
		summary: "Save a query",
		description: `Checked like \`POST /v1/sql\`'s text (one SELECT / WITH), never run. At most ${SAVED_QUERIES_MAX} queries and ${PINNED_MAX} pinned; names unique ignoring case (409); ${SAVED_QUERY_WRITES} changes a minute per address.`,
		body: SAVED_QUERY_BODY(["name", "sql"]),
		ok: { status: 201, description: "`{ query }`" },
	},
	{ method: "get", path: "/v1/live-events", tag: "analytics", roles: ["admin", "web"], summary: "Scheduled live events with their status and sync state against the signed settings record, the schedule servers should hold (`game[\"tt.events\"]`) and the CLI commands that sign it", params: [q("refresh", "1 = read the signed record again (at most every 10 s)")] },
	{ method: "post", path: "/v1/live-events", tag: "analytics", roles: ["admin"], summary: "Schedule a live event: `201 { event, commands }`; the owner signs the new schedule with the CLI (the backend can't sign)", body: obj({ name: str("1-80 characters"), values: { type: "object", description: 'game keys -> JSON values, 1-8 keys: { "cash.multiplier": 2 }' }, start: str("unix ms or ISO time with a zone"), end: str("unix ms or ISO time with a zone"), note: str() }, ["name", "values", "start", "end"]) },
	{ method: "post", path: "/v1/live-events/{id}/cancel", tag: "analytics", roles: ["admin"], summary: "Cancel a scheduled or live event (servers drop it once the owner signs the new schedule)", params: [p("id", "ev_ + 10 characters")] },
	{ method: "get", path: "/v1/live-events/{id}/lift", tag: "analytics", roles: ["admin", "web"], summary: "An event's lift report: the event window against the same weekdays and hours of earlier weeks, the days after it (pull-forward), and a plain verdict", params: [p("id", "ev_ + 10 characters"), q("weeks", "baseline weeks, 1-8 (default 3)"), q("afterDays", "days after the event, 0-7 (default 3)")] },
	{ method: "get", path: "/v1/saved-queries/{id}", tag: "analytics", roles: ["admin", "web"], summary: "One saved query", params: [SAVED_ID] },
	{ method: "patch", path: "/v1/saved-queries/{id}", tag: "analytics", roles: ["admin"], summary: "Change a saved query (the fields given)", params: [SAVED_ID], body: SAVED_QUERY_BODY([]) },
	{ method: "delete", path: "/v1/saved-queries/{id}", tag: "analytics", roles: ["admin"], summary: "Delete a saved query", params: [SAVED_ID] },
	{
		method: "get",
		path: "/v1/experiments",
		tag: "analytics",
		roles: ["admin", "web"],
		summary: "Experiment overrides from data/settings.json",
		description: '`{ source: "settings-file" | "none" | "unreadable", experiments }`.',
	},
	{
		method: "get",
		path: "/v1/experiments/{key}/players",
		tag: "analytics",
		roles: ["admin", "web"],
		summary: "The players in one experiment",
		params: [p("key", "the experiment"), q("variant", "one variant"), q("limit", "at most 200", int()), q("from", TIME), q("to", TIME), q("window", "e.g. 7d")],
	},
	{
		method: "post",
		path: "/v1/experiments/{key}/change",
		tag: "analytics",
		roles: ["admin"],
		summary: "Prepare an experiment change: the signed CLI command that applies it",
		description:
			"`{ action: start | stop | split | settle | clear, weights?, variant?, variants? }` -> `{ command, dryRun, effect, notes }`. Audited. Applies nothing: the split lives in the game's signed settings, which only the owners' keys sign (`typetorch experiment ...`).",
		params: [p("key", "the experiment")],
		body: obj(),
	},
	{ method: "get", path: "/v1/storage", tag: "analytics", roles: ["admin"], summary: "What the data folder holds" },
	{ method: "get", path: "/v1/settings", tag: "analytics", roles: ["admin"], summary: "Live dials from data/settings.json" },

	// Players and identities ----------------------------------------------------------------------------------------------
	{
		method: "get",
		path: "/v1/identity",
		tag: "players",
		roles: ["admin", "web"],
		summary: "pid <-> UserId",
		description: "`{ identities }` for `pid` or `uid`; without either `{ count, backfill }`.",
		params: [q("pid", "a pid"), q("uid", "a Roblox UserId")],
	},
	{ method: "post", path: "/v1/identity/backfill", tag: "players", roles: ["admin"], summary: "Identity backfill from the DataStore" },
	{
		method: "get",
		path: "/v1/identity/resolve",
		tag: "players",
		roles: ["admin", "lookup"],
		summary: "pid <-> UserId in bulk (the lookup token's only route)",
		description: "At most 100 ids. `{ byPid: [{ pid, uid | null }], byUid: [{ uid, pids }] }`. Ids only. 60 a minute per address.",
		params: [q("pid", "comma-separated pids (or repeat)"), q("uid", "comma-separated UserIds (or repeat)")],
	},
	{
		method: "get",
		path: "/v1/players/by-uid/{uid}/events",
		tag: "players",
		roles: ["admin", "support"],
		summary: "One player's support rows (players:read): the allow-listed event names, newest first",
		description: "`{ uid, known, pids, rows: [{ t, name, kind, pid, job, props }], more }`; pids from identities; names outside `players.supportEvents` answer 403 `{ error: event_not_allowed, name }` unless admin. Audited (never the UserId).",
		params: [p("uid", "a Roblox UserId"), q("names", "comma list of event names (default: the allow-list)"), q("since", "unix ms (default: 30 days ago)", int()), q("before", "unix ms (default: now)", int()), q("limit", "1 to 100 (50)", int())],
	},
	{
		method: "get",
		path: "/v1/players/by-uid/{uid}/summary",
		tag: "players",
		roles: ["admin", "support"],
		summary: "One player's support summary (players:read): counts per allow-listed name, ac_flag by category, sessions, last seen",
		params: [p("uid", "a Roblox UserId"), q("since", "unix ms (default: 30 days ago)", int())],
	},
	{ method: "get", path: "/v1/identity/{pid}/profile", tag: "players", roles: ["admin", "web"], summary: "A pid's UserId, Roblox names and headshot", params: [p("pid", "a pid")] },
	{
		method: "post",
		path: "/v1/erasure",
		tag: "players",
		roles: ["admin"],
		summary: "Right to Erasure",
		description: "The Roblox webhook (signed by Roblox, no token), or the admin role erasing by pid.",
		body: obj(),
	},

	// Errors ----------------------------------------------------------------------------------------------------------------
	{
		method: "get",
		path: "/v1/errors",
		tag: "errors",
		roles: ["admin", "web"],
		summary: "Error kinds with counts",
		params: [...WINDOW, q("q", "search, at most 100 characters"), q("limit", "1 to 500 (100)", int()), q("sort", "count, lastAt, firstAt, total or realm; - in front for largest first (default -count)"), q("bucket", "seconds, 60 to 86400", int())],
	},
	{ method: "get", path: "/v1/errors/drop-rules", tag: "errors", roles: ["admin", "web"], summary: "Error drop rules: the saved expressions, drops per rule since the server started, parse errors" },
	{
		method: "post",
		path: "/v1/errors/drop-rules/preview",
		tag: "errors",
		roles: ["admin"],
		summary: "Whether a drop expression parses, and which stored error kinds it would have dropped",
		description: "`{ expr, days? }` (days 1-90, default 7). Rules are saved through PATCH /v1/admin/settings `errorDropRules`.",
		body: obj(),
	},
	{ method: "get", path: "/v1/errors/{fp}", tag: "errors", roles: ["admin", "web"], summary: "One error kind", params: [p("fp", "the fingerprint"), ...WINDOW, q("bucket", "seconds, 60 to 86400", int())] },
	{ method: "get", path: "/v1/errors/{fp}/players", tag: "errors", roles: ["admin", "web"], summary: "The players who hit an error kind", params: [p("fp", "the fingerprint"), ...WINDOW, q("limit", "at most 200", int())] },
	{ method: "get", path: "/v1/players/{pid}/errors", tag: "errors", roles: ["admin", "web"], summary: "The error kinds one player hit", params: [p("pid", "a pid"), ...WINDOW, q("limit", "at most 200", int())] },
	{
		method: "get",
		path: "/v1/players/{pid}/bans",
		tag: "players",
		roles: ["admin", "web"],
		summary: "The player's Roblox bans: the current experience-wide one and the history (bans and unbans, per place too)",
		description: "Open Cloud user restrictions, read with OPENCLOUD_API_KEY (scope universe.user-restriction:read), cached a minute. Callers with sensitive:read get `privateReason` and `by` (a moderator's UserId, or a game server script); others get `by: { kind: \"hidden\" }` and no private reasons. `linked: false` without a UserId; `configured: false` without the key.",
		params: [p("pid", "a pid"), q("fresh", "1 skips the minute cache")],
	},
	{
		method: "post",
		path: "/v1/players/{pid}/ban",
		tag: "players",
		roles: ["admin"],
		summary: "Ban the player from the whole experience (a Roblox ban; replaces one they have)",
		description:
			"Open Cloud user restrictions, with OPENCLOUD_API_KEY (scope universe.user-restriction:write). `{ ok, pid, uid, current }`. Audited, without the reasons. Sent to Roblox once: `502 { error, unknown: true }` means Roblox didn't confirm it, so read the bans before trying again. Two changes a minute per player, 10 per address.",
		params: [p("pid", "a pid")],
		body: obj(
			{
				durationSeconds: { type: ["integer", "null"], description: "1 to 315576000000, or null for a permanent ban" },
				displayReason: str("shown to the player, 1 to 400 characters"),
				privateReason: str("never shown to the player, at most 1000 characters"),
				excludeAltAccounts: { type: "boolean", description: "true leaves the player's alt accounts alone (default false)" },
				uid: int("the UserId you mean: 409 when the pid belongs to another"),
			},
			["durationSeconds", "displayReason"],
		),
	},
	{
		method: "post",
		path: "/v1/players/{pid}/unban",
		tag: "players",
		roles: ["admin"],
		summary: "End the player's experience-wide Roblox ban",
		description: "Like the ban route (same scope, limits, answers and audit). Bans on a single place stay.",
		params: [p("pid", "a pid")],
		body: obj({ uid: int("the UserId you mean: 409 when the pid belongs to another") }),
	},
	{ method: "get", path: "/v1/servers/{jobId}/errors", tag: "errors", roles: ["admin", "web"], summary: "The error kinds one game server reported", params: [JOB, ...WINDOW, q("limit", "at most 200", int())] },

	// Fleet -----------------------------------------------------------------------------------------------------------------
	{
		method: "get",
		path: "/v1/fleet/servers",
		tag: "fleet",
		roles: ["admin", "web"],
		summary: "Live game servers (or gone ones)",
		description: "`{ servers, players, byArtifact, byHealth, geo }` (gone=1: `{ servers }`). Each server's `location` goes to every signed-in role; its addresses (`ip`, `firstIp`) to the admin role only.",
		params: [q("branch", "one branch"), q("maxAge", "seconds since the last heartbeat", int()), q("gone", "1: closed and lost servers instead"), q("limit", "with gone", int())],
		response: obj({ servers: arr(ref("FleetServer")), players: int(), geo: ref("GeoStatus") }),
	},
	{
		method: "get",
		path: "/v1/fleet/servers/{jobId}",
		tag: "fleet",
		roles: ["admin", "web", "exec"],
		summary: "One server: heartbeats, debug state, offline history",
		description: "`{ server, state, history, debug, geo }`; the web role gets the server without `ip` / `firstIp`. Plans/37 v2: a caller with only `fleet:exec` reads it too (the CLI reads `rules` before it signs an exec): `{ server, state }`, no addresses.",
		params: [JOB],
		response: obj({ server: { oneOf: [ref("FleetServer"), { type: "null" }] }, state: str("live, closed, lost, gone or unknown"), history: obj(), debug: obj(), geo: ref("GeoStatus") }),
	},
	{ method: "get", path: "/v1/fleet/servers/{jobId}/metrics", tag: "fleet", roles: ["admin", "web"], summary: "One server's TPS / memory / players history", params: [JOB, q("since", TIME)] },
	{ method: "get", path: "/v1/fleet/servers/{jobId}/bundles", tag: "fleet", roles: ["admin", "web"], summary: "One server's debug bundles", params: [JOB] },
	{ method: "get", path: "/v1/fleet/bundles/{id}", tag: "fleet", roles: ["admin", "web"], summary: "One debug bundle (the web role gets no playerLogs)", params: [p("id", "the bundle id")] },
	{
		method: "get",
		path: "/v1/fleet/deploys",
		tag: "fleet",
		roles: ["admin", "web"],
		summary: "Deploy history, newest first: { deploys, next }",
		params: [q("branch", "one branch"), q("before", "the page before this seq (the last page's next)", int()), q("limit", "rows (50, at most 100)", int())],
	},
	{ method: "get", path: "/v1/fleet/deploys/{seq}", tag: "fleet", roles: ["admin", "web"], summary: "One deploy: outcome, report, alerts, previous / next", params: [p("seq", "the deploy #seq", int())] },
	{ method: "get", path: "/v1/fleet/reports", tag: "fleet", roles: ["admin", "web"], summary: "Deploy reports", description: "`behind` lists live servers (FleetServer); the web role gets them without `ip` / `firstIp`.", params: [q("seq", "a deploy #seq", int()), q("artifact", "an artifact id"), q("branch", "one branch")] },
	{
		method: "get",
		path: "/v1/fleet/alerts",
		tag: "fleet",
		roles: ["admin", "web"],
		summary: "Alerts",
		params: [q("since", TIME), q("level", "critical, warning or info", { type: "string", enum: ["critical", "warning", "info"] }), q("unacked", "1: unacknowledged only"), q("limit", "rows", int())],
	},
	{ method: "post", path: "/v1/fleet/alerts/{id}/ack", tag: "fleet", roles: ["admin"], summary: "Acknowledge an alert", params: [p("id", "the alert id", int())], body: obj({ by: str("who") }) },
	{
		method: "get",
		path: "/v1/fleet/marks",
		tag: "fleet",
		roles: ["admin", "web"],
		summary: "Chart marks: releases, kernel publishes, backup refreshes",
		params: [q("since", TIME), q("until", TIME), q("branch", "one branch"), q("kinds", "comma-separated kinds"), q("limit", "rows", int())],
	},
	{ method: "get", path: "/v1/fleet/stream", tag: "fleet", roles: ["admin", "web"], summary: "Server-Sent Events of fleet changes", description: "A `server` event carries a FleetServer; the web role gets it without `ip` / `firstIp`.", ok: { status: 200, description: "an event stream", contentType: "text/event-stream" } },
	{ method: "post", path: "/v1/fleet/servers/{jobId}/watch", tag: "fleet", roles: ["admin"], summary: "Remote debug: watch a server", params: [JOB] },
	{ method: "post", path: "/v1/fleet/servers/{jobId}/commands", tag: "fleet", roles: ["admin"], summary: "Remote debug: queue a read-only command", params: [JOB], body: obj({ op: str(), args: obj() }, ["op"]) },
	{ method: "get", path: "/v1/fleet/servers/{jobId}/commands/{id}", tag: "fleet", roles: ["admin", "exec"], summary: "Remote debug: one command's answer (with fleet:exec: its own execs' answers only)", params: [JOB, p("id", "the command id")] },
	{ method: "get", path: "/v1/fleet/debug/audit", tag: "fleet", roles: ["admin"], summary: "Remote debug audit list" },
	{
		method: "post",
		path: "/v1/fleet/servers/{jobId}/exec",
		tag: "fleet",
		roles: ["admin", "exec"],
		summary: "Remote exec (plans/37 v2): queue a signed, compiled Luau snippet on one server and hold up to `wait` s for the answer",
		description:
			"`200 { id, state, result?, error? }`; while still queued / sent, poll GET .../commands/{id}. The backend checks the shape only; the kernel checks the Ed25519 signature (the prod MAIN key only) over the signed text `tt1exec2`. Needs `fleet:exec` (the admin token and owners' browser sessions hold it; an API key through the built-in `exec` role or a role listing it). The only way to queue an exec: `POST .../commands` refuses op `exec` (400). 20 a minute per caller, and a daily quota of 200 execs or 20 MB of bytecode (base64 as stored) per caller per UTC day, checked before the audit row (429 `exec_quota: ...`, Retry-After until 00:00 UTC). Every exec is written to the append-only exec audit (with its full bytecode) before the server can pick it up, and raises an `exec` alert (prod rules: critical, dev: info) to the webhook and the phones.",
		params: [JOB],
		body: obj(
			{
				args: obj(
					{ v: int("2"), id: str("32 lowercase hex"), h: str("SHA-256 of the bytecode, 64 lowercase hex"), exp: int("unix seconds"), engine: str('"vm"'), timeout: int("1..30"), rules: { type: "string", enum: ["dev", "prod"], description: "the rules the request was signed for (the kernel refuses rules_mismatch)" }, bytecode: str("base64, at most 64 KB decoded"), sig: str("Ed25519 (main key), base64"), label: str("at most 80 characters, no control characters") },
					["v", "id", "h", "exp", "engine", "timeout", "rules", "bytecode", "sig"],
				),
				wait: int("0..45 seconds"),
			},
			["args"],
		),
	},
	{
		method: "get",
		path: "/v1/fleet/exec/audit",
		tag: "fleet",
		roles: ["admin"],
		summary: "Remote exec audit (plans/37 v2): every exec, newest first, without the bytecode",
		description:
			"`{ entries: [{ id, execId, at, who, ip, job, branch, rules, label, h, bytes, timeout, signer, outcome, outcomeAt, ms }], next }`. Append-only (SQLite triggers refuse UPDATE and DELETE), never rotated or pruned. Needs `fleet:debug` and `sensitive:read` (addresses and code).",
		params: [q("job", "one JobId"), q("before", "the last page's next (an entry's seq)", int()), q("limit", "1..200, default 50", int())],
	},
	{
		method: "get",
		path: "/v1/fleet/exec/audit/{id}",
		tag: "fleet",
		roles: ["admin"],
		summary: "One remote exec from the audit, with its full bytecode (base64)",
		description: "The list's entry plus `bytecode` (base64). Needs `fleet:debug` and `sensitive:read`.",
		params: [p("id", "the command id (the audit entry's id)")],
	},
	{
		method: "get",
		path: "/v1/fleet/servers/{jobId}/streams",
		tag: "fleet",
		roles: ["admin"],
		summary: "Plans/34: one server's declared streams and commands, and its stream frames (the last 120 s, memory only)",
		params: [JOB, q("since", "frames after this sample time, unix ms", int())],
		response: obj({ declared: obj({ streams: arr(obj()), commands: arr(obj()) }), frames: arr(obj({ t: int(), s: obj() })) }),
	},
	{ method: "post", path: "/v1/fleet/live-map/watch", tag: "fleet", roles: ["admin"], summary: "Plans/34: the live map is open (repeat every 20 s; lapses after 60 s)", response: obj({ ok: { type: "boolean" }, until: int(), wake: { type: "boolean" } }) },
	{ method: "get", path: "/v1/fleet/live-map", tag: "fleet", roles: ["admin"], summary: "Plans/34: every live server's latest player positions", response: obj({ servers: arr(obj({ job: str(), branch: str(), artifact: str(), at: int(), players: arr(obj()) })) }) },
	{ method: "get", path: "/v1/fleet/columns", tag: "fleet", roles: ["admin", "web"], summary: "Plans/34: the game's custom fleet columns (the live servers' declarations)", response: obj({ columns: arr(obj({ n: str(), l: str(), t: str("string, number or bool") })) }) },

	// Roblox ------------------------------------------------------------------------------------------------------------------
	// Maps (plans/33) ------------------------------------------------------------------------------------------------------
	{
		method: "get",
		path: "/v1/maps",
		tag: "maps",
		roles: ["admin", "web"],
		summary: "Exported maps: bounds, part counts, place version, alignment, the export's state, out of date",
	},
	{
		method: "post",
		path: "/v1/maps/export",
		tag: "maps",
		roles: ["admin"],
		summary: "Export the maps' geometry (a read-only Luau Execution task; one at a time)",
		description: "Map names come from the events' `map` prop; `names` adds more. Needs OPENCLOUD_API_KEY (universe.place.luau-execution-session:read and :write) and TYPETORCH_UNIVERSE_ID.",
		body: obj({ names: arr(str(), "extra map names (at most 50)") }),
		ok: { status: 202, description: "the export started" },
	},
	{
		method: "get",
		path: "/v1/maps/{name}/geometry",
		tag: "maps",
		roles: ["admin", "web"],
		summary: "One map's geometry (binary TTMP, README \"Maps\"), with an ETag",
		params: [p("name", "the map name as the events spell it (case and punctuation ignored), or (lobby)"), q("v", "2: TTMP version 2 with the texture section (Decals, Textures, MaterialVariants) when the map has one; absent: version 1")],
		ok: { status: 200, description: "the map's parts", contentType: "application/octet-stream" },
	},
	{
		method: "put",
		path: "/v1/maps/{name}/override",
		tag: "maps",
		roles: ["admin"],
		summary: "A map's manual override: the model path and/or an offset",
		params: [p("name", "the map name")],
		body: obj({ path: str("an instance path, e.g. ReplicatedStorage.assets.maps.Mall"), offset: arr({ type: "number" }, "[x, y, z] studs") }),
	},
	{ method: "delete", path: "/v1/maps/{name}/override", tag: "maps", roles: ["admin"], summary: "Remove a map's override", params: [p("name", "the map name")] },
	// Images and animation clips (plans/36) -------------------------------------------------------------------------------
	{ method: "get", path: "/v1/images", tag: "maps", roles: ["admin", "web"], summary: "The image store's numbers: stored, blocked, failed, queued, downloading, backoff" },
	{
		method: "get",
		path: "/v1/images/{assetId}",
		tag: "maps",
		roles: ["admin", "web"],
		summary: "A Roblox image (from the public thumbnails API, stored once): 200 the PNG / WebP, 202 { state: pending } while it resolves, 404 { state: blocked | error | unknown }",
		params: [p("assetId", "the image's asset id (digits)")],
		ok: { status: 200, description: "the image, cached a year (immutable)", contentType: "image/png" },
	},
	{ method: "get", path: "/v1/anims", tag: "maps", roles: ["admin", "web"], summary: "The animation clip store: seen, exported, failed, waiting, the last pass, the default R6 ids" },
	{
		method: "get",
		path: "/v1/anims/{animationId}",
		tag: "maps",
		roles: ["admin", "web"],
		summary: "An animation clip: { id, length, looped, priority, rig, keyframes: [{ t, poses: { name: [qx, qy, qz, qw] } }], joints }; 404 { state: pending | failed } until exported",
		params: [p("animationId", "the animation's asset id, or a url-encoded rbxassetid://<id>")],
	},
	{
		method: "post",
		path: "/v1/anims/export",
		tag: "maps",
		roles: ["admin"],
		summary: "Run the animation pass (a read-only Luau Execution task loading the noted animation ids with KeyframeSequenceProvider)",
		description: "Also runs after every successful map export. Needs OPENCLOUD_API_KEY (universe.place.luau-execution-session:read and :write) and TYPETORCH_UNIVERSE_ID.",
		ok: { status: 202, description: "the pass started (200 { pass: null } when nothing waits)" },
	},

	{ method: "get", path: "/v1/place", tag: "roblox", roles: ["admin", "web"], summary: "The game's name, live players and icon" },
	{
		method: "get",
		path: "/v1/roblox/products",
		tag: "roblox",
		roles: ["admin", "web"],
		summary: "Game pass and developer product names, prices and icons",
		params: [q("gamepass", "comma-separated ids"), q("product", "comma-separated ids")],
	},
	{
		method: "get",
		path: "/v1/roblox/servers/{jobId}/logs",
		tag: "roblox",
		roles: ["admin", "web"],
		summary: "Roblox's server logs for one JobId (Open Cloud)",
		params: [JOB, q("severity", "up to 8 comma-separated words"), q("search", "text"), q("order", "asc or desc", { type: "string", enum: ["asc", "desc"] }), q("pageToken", "the next page"), q("placeId", "when the fleet doesn't know it", int()), q("placeVersion", "when the fleet doesn't know it", int())],
	},
	{
		method: "get",
		path: "/v1/roblox/observability",
		tag: "roblox",
		roles: ["admin", "web"],
		summary: "Roblox Observability: whether the Roblox server and session sync runs (Open Cloud key with universe:read), its last problem and what it stored",
	},
	{
		method: "post",
		path: "/v1/roblox/observability/sync",
		tag: "roblox",
		roles: ["admin"],
		summary: "Run one Roblox server and session sync now (it also runs every 5 minutes)",
	},
	{
		method: "get",
		path: "/v1/roblox/servers/status",
		tag: "roblox",
		roles: ["admin", "web"],
		summary: "Roblox's own status of gone servers (crashed, out_of_memory, developer_restarted...), with their session and crash counts",
		params: [q("jobs", "up to 200 comma-separated JobIds")],
	},
	{
		method: "get",
		path: "/v1/roblox/servers/{jobId}/sessions",
		tag: "roblox",
		roles: ["admin", "web"],
		summary: "Roblox's play sessions on one server: client FPS, memory, device RAM, platform and exit reason",
		params: [JOB],
	},
	{
		method: "get",
		path: "/v1/roblox/sessions",
		tag: "roblox",
		roles: ["admin", "web"],
		summary: "The Roblox play sessions matched to our sessions (by session id), with how sure each match is",
		params: [q("sids", "up to 200 comma-separated session ids")],
	},
	{
		method: "get",
		path: "/v1/roblox/sessions/{sessionId}/logs",
		tag: "roblox",
		roles: ["admin"],
		summary: "One Roblox play session's client logs (Open Cloud, read when asked)",
		params: [p("sessionId", "Roblox's play session id"), q("severity", "up to 8 comma-separated words"), q("search", "text"), q("order", "asc or desc", { type: "string", enum: ["asc", "desc"] }), q("pageToken", "the next page")],
	},
	{
		method: "get",
		path: "/v1/roblox/crash-dumps",
		tag: "roblox",
		roles: ["admin", "web"],
		summary: "Roblox's game server crash dumps (Open Cloud, Experimental), each tied to the fleet's server and the build that ran at the crash; with the sync's state",
		params: [q("artifact", "one build: all its dumps"), q("branch", "one branch"), q("job", "one server's JobId: all its dumps"), q("hours", "the last hours (1-2160, default 24) when no artifact or job", int()), q("limit", "1-500, default 100", int())],
	},
	{
		method: "get",
		path: "/v1/roblox/crash-dumps/builds",
		tag: "roblox",
		roles: ["admin", "web"],
		summary: "Crashes per build: how many game servers each build crashed in the last hours, with kernels and generations",
		params: [q("hours", "1-2160, default 24", int())],
	},
	{
		method: "get",
		path: "/v1/roblox/crash-dumps/{dumpId}",
		tag: "roblox",
		roles: ["admin"],
		summary: "One crash dump with the full JSON Roblox gave (a DataModel dump may name players: sensitive)",
		params: [p("dumpId", "Roblox's crash dump id")],
	},
	{
		method: "post",
		path: "/v1/roblox/crash-dumps/sync",
		tag: "roblox",
		roles: ["admin"],
		summary: "Run one crash dump sync now (it also runs every 5 minutes)",
	},
	{
		method: "get",
		path: "/v1/hotfix/drafts",
		tag: "fleet",
		roles: ["admin", "web"],
		summary: "Hotfix drafts (plans/42): prod alerts recorded for a developer's `typetorch hotfix draft`, newest first, with their git branch and deploy proposal",
		description: "`{ enabled, drafts }`. Drafts are made only while the runtime setting `hotfixDrafts` is on (off by default). The backend never acts on them.",
		params: [q("status", "open, drafting, proposed, dismissed or failed"), q("limit", "1-200, default 50", int())],
	},
	{ method: "get", path: "/v1/hotfix/drafts/{id}", tag: "fleet", roles: ["admin"], summary: "One hotfix draft with its evidence: the alert, top errors with sample stacks (cleaned, capped), crash dumps, recent deploys", params: [p("id", "the draft id", int())] },
	{ method: "post", path: "/v1/hotfix/drafts", tag: "fleet", roles: ["admin"], summary: "A hotfix draft for an alert a developer picked (any code; the existing one if there is one)", body: obj({ alertId: int() }) },
	{
		method: "post",
		path: "/v1/hotfix/drafts/{id}",
		tag: "fleet",
		roles: ["admin"],
		summary: "The CLI's report on a draft: drafting, proposed (with proposalId and branch), dismissed or failed",
		params: [p("id", "the draft id", int())],
		body: obj({ status: str("open, drafting, proposed, dismissed, failed"), gitBranch: str("hotfix/<name>"), branch: str("the TypeTorch branch proposed to"), proposalId: str("8 hex characters"), note: str("at most 500 characters"), by: str("who") }),
	},

	{
		method: "get",
		path: "/v1/roblox/analytics/acquisition",
		tag: "roblox",
		roles: ["admin", "web"],
		summary: "Roblox's play-through rate, impressions and qualified plays (Open Cloud Analytics Query API)",
		params: [q("days", "7, 14 or 28 (default 7)", int())],
	},
	{
		method: "get",
		path: "/v1/roblox/demographics",
		tag: "roblox",
		roles: ["admin", "web"],
		summary: "Creator Hub's Demographics: daily active users per age group, gender, locale, country, platform and OS (Open Cloud Analytics Query API)",
		params: [q("from", "unix ms or ISO (default 28 days before to)"), q("to", "unix ms or ISO (default now)"), q("dev", "devices, comma-separated: Roblox's Platform"), q("players", "new or returning: Roblox's IsNewUser"), q("country", "ISO country codes, comma-separated: Roblox's Country (matched on the code or the English name)")],
	},

	// Live ----------------------------------------------------------------------------------------------------------------------
	{ method: "get", path: "/v1/live", tag: "live", roles: ["admin", "web"], summary: "Server-Sent Events of the event bus", ok: { status: 200, description: "an event stream", contentType: "text/event-stream" } },

	// Admin ---------------------------------------------------------------------------------------------------------------------
	{ method: "get", path: "/v1/admin/settings", tag: "admin", roles: ["admin"], summary: "Runtime settings: values, sources, bounds, audit list" },
	{ method: "patch", path: "/v1/admin/settings", tag: "admin", roles: ["admin"], summary: "Change runtime settings", description: "`{ key: value | null }` (null = back to the environment), applied at once, with lockout guards. Each setting also needs its own permission: tokenLogin, adminAllowIps, keys.* and players.supportEvents need access:manage; notify.* notify:manage; the retention settings (except errorDropRules) data:manage; the rest settings:write (403 `{ error, key, permission }`, nothing applied). The full settings come back only with sensitive:read.", body: obj() },
	{ method: "post", path: "/v1/admin/settings/test-alert", tag: "admin", roles: ["admin"], summary: "Send one test alert through the saved webhook (3 a minute)" },
	{ method: "get", path: "/v1/admin/alert-rules", tag: "admin", roles: ["admin"], summary: "Backend alert rules: the state of each (ok, waiting, firing, off, unavailable), the last run, raised / deduped / throttled", description: "The rules themselves (on/off, level, thresholds) are the `backendAlerts` runtime setting. 404 without the fleet part." },
	{
		method: "get",
		path: "/v1/admin/audit",
		tag: "admin",
		roles: ["admin"],
		summary: "The audit log: who did what on the admin side, newest first",
		description: "Sign-ins (success and failure), sign-outs, lockouts, settings changes (old and new values; secrets as set / not set), users, roles and API key changes, trusted browsers, alert acks, erasure, the identity backfill, backups, remote debug, release starts. `next` is the `before` of the next page.",
		params: [
			q("actor", "exactly as listed (`key <name> (<id>)`, `roblox user <id> (<name>)`, ...)"),
			q("action", "an action, or a prefix ending in `*` (`settings.*`)"),
			q("outcome", "ok, failed or refused", { type: "string", enum: ["ok", "failed", "refused"] }),
			q("since", TIME),
			q("until", TIME),
			q("before", "an entry id: the page before it", int()),
			q("limit", "1 to 500 (default 100)", int()),
			q("facets", "1 adds the actors and actions there are entries for"),
		],
	},
	{ method: "get", path: "/v1/admin/backups", tag: "admin", roles: ["admin"], summary: "Backups: the schedule, the last outcome and the local backups" },
	{ method: "post", path: "/v1/admin/backups", tag: "admin", roles: ["admin"], summary: "Make a local backup now (2 a minute)" },
	{
		method: "post",
		path: "/v1/admin/backups/download",
		tag: "admin",
		roles: ["admin"],
		summary: "Download a fresh backup as a tar (without the webhook URL and instance.key)",
		ok: { status: 200, description: "a tar stream", contentType: "application/x-tar" },
	},
	{ method: "get", path: "/v1/admin/stats", tag: "admin", roles: ["admin"], summary: "The server's own metrics (the explorer's Backend stats page)", description: "Requests, DuckDB statements, rows in / loaded and SQLite reads / writes per second (the last 10 s), request latency p50 / p90 / p99, memory, CPU and event loop lag; per second for 2 min and per minute for 1 h; per route group over `window`; totals since start; `ingest` { busy, inflight, lastBusyAt } (the busy 503s since start, ingest requests in flight).", params: [q("window", "the route group table's window (default 5m)", { type: "string", enum: ["1m", "5m", "15m", "1h"] })] },
	// Plans/35 A: the export API (an API key with data:manage as a Bearer, not a session or an app token) and the migration job.
	{ method: "get", path: "/v1/admin/export/manifest", tag: "admin", roles: ["admin"], summary: "Export: every day with its rows and hash, the live rows, the SQLite tables' sizes, the erased count", description: "`{ version: 1, server: { instance, now }, tables: { events: [{ day, rows, hash }], recordings: [...] }, live: { day, rows, lastRt }, fleet: { <table>: { rows, maxId } }, erased }`; `hash` = the decimal string of `bit_xor(hash(<every stored column>))`. One export request at a time (429), 120 a minute." },
	{
		method: "get",
		path: "/v1/admin/export/rows",
		tag: "admin",
		roles: ["admin"],
		summary: "Export: one page of a day's rows (gzip NDJSON, the stored row format with rt)",
		description: "Headers `x-typetorch-rows`, `x-typetorch-pages`, and `x-typetorch-last-page: 1` on the last page. The day file first in its order, then the day's live rows ordered by every column.",
		params: [q("table", "events or recordings", { type: "string", enum: ["events", "recordings"] }), q("day", "YYYY-MM-DD (UTC)"), q("page", "from 0", int()), q("size", "rows a page, 1 to 50000", int())],
		ok: { status: 200, description: "gzip NDJSON", contentType: "application/x-ndjson" },
	},
	{ method: "get", path: "/v1/admin/export/hash", tag: "admin", roles: ["admin"], summary: "Export: rows and hash of one day without some pids", params: [q("table", "events or recordings", { type: "string", enum: ["events", "recordings"] }), q("day", "YYYY-MM-DD (UTC)"), q("exclude", "pids, comma separated")], response: obj({ rows: int(), hash: str() }) },
	{ method: "post", path: "/v1/admin/export/hash", tag: "admin", roles: ["admin"], summary: "Export: rows and hash of one day without some pids (a long list)", params: [q("table", "events or recordings", { type: "string", enum: ["events", "recordings"] }), q("day", "YYYY-MM-DD (UTC)")], body: obj({ exclude: arr(str(), "pids (at most 100,000)") }), response: obj({ rows: int(), hash: str() }) },
	{ method: "get", path: "/v1/admin/export/fleet", tag: "admin", roles: ["admin"], summary: "Export: a page of one SQLite table", params: [q("table", "deploys, marks, reports, alerts, server_metrics, error_kinds, error_counts, error_jobs, error_pids, identities, saved_queries, audit_log"), q("after", "the cursor (0 first)", int()), q("size", "1 to 5000", int())], response: obj({ rows: arr(obj()), next: nullable("integer") }) },
	{ method: "get", path: "/v1/admin/export/erased", tag: "admin", roles: ["admin"], summary: "Export: the erased pids", response: obj({ pids: arr(str()) }) },
	{ method: "get", path: "/v1/admin/migrate", tag: "admin", roles: ["admin"], summary: "The migration job's status: state, steps, the per-day report" },
	{
		method: "post",
		path: "/v1/admin/migrate",
		tag: "admin",
		roles: ["admin"],
		summary: "Start, pause, resume, cancel or resolve a move of analytics history (another server or Basin to here, here to Basin)",
		description:
			'`{ action: "start", from: { kind: "backend", url, token }, rowsPerSecond? }` (an old server and an API key of it with data:manage, e.g. its admin token), `{ action: "start", from: { kind: "basin", accountId, bucket, token, namespace? } }` (Basin\'s tables through the Basin SQL API, the SQL token), `{ action: "start", to: { kind: "basin", events, recordings, token } }` (this server\'s history into Basin\'s streams, the send token). Tokens are sealed with instance.key, never echoed, logged or audited. `{ action: "pause" | "resume" | "cancel" }`; `{ action: "resolve", page, choice: "resend" | "skip" }` answers a page cut off mid-send to Basin (`needs_decision`; 409 otherwise). Answers the status.',
		body: obj({ action: { type: "string", enum: ["start", "pause", "resume", "cancel", "resolve", "status"] }, from: obj(), to: obj(), rowsPerSecond: int(), page: str("resolve: the page id the status names"), choice: { type: "string", enum: ["resend", "skip"] } }, ["action"]),
	},
	{ method: "get", path: "/v1/access", tag: "admin", roles: ["admin"], summary: "The CLI's last owner sync: `{ seq, owners, updatedAt }` (deprecated)" },
	{ method: "put", path: "/v1/access", tag: "admin", roles: ["admin"], summary: "The CLI's owner sync (deprecated): does nothing", description: "Answers `{ ok: true, ignored: true }` and changes nothing; the body is not read. Owners are users with the admin role: POST /v1/admin/users once." },
	{ method: "get", path: "/v1/access/keys", tag: "admin", roles: ["open"], summary: "Removed (browser blessing): 410", description: REMOVED_TEXT, ok: GONE },
	{ method: "put", path: "/v1/access/keys", tag: "admin", roles: ["open"], summary: "Removed (browser blessing): 410", description: REMOVED_TEXT, ok: GONE },
	{ method: "get", path: "/v1/admin/devices", tag: "admin", roles: ["open"], summary: "Removed (browser blessing): 410", description: REMOVED_TEXT, ok: GONE },
	{ method: "delete", path: "/v1/admin/devices/{id}", tag: "admin", roles: ["open"], summary: "Removed (browser blessing): 410", description: REMOVED_TEXT, params: [p("id", "anything")], ok: GONE },
	{ method: "post", path: "/v1/central/report", tag: "admin", roles: ["admin"], summary: "Send the origin report now" },
];

const TAGS = [
	["meta", "This server and its docs"],
	["auth", "Sessions and sign-in"],
	["game", "Writes from game servers and the CLI (the API key)"],
	["analytics", "Queries over the warehouse (DuckDB or Basin)"],
	["players", "Identities and erasure"],
	["errors", "Error logs"],
	["fleet", "Live game servers, deploy reports, alerts, remote debug"],
	["roblox", "Lookups at Roblox, done by the server"],
	["maps", "Exported map geometry for the 2D and 3D maps (plans/33)"],
	["notify", "Experience notifications (plans/29): intents from game servers, the queue and sends (notify:manage)"],
	["live", "The event bus"],
	["admin", "Managing this server (the admin role, or the permission each route names)"],
] as const;

const ROLE_TEXT: Record<Role, string> = {
	open: "open",
	game: "game (API key)",
	admin: "admin (the admin role: an API key or a user with it)",
	web: "web (read-only: a user or key with the viewer role)",
	lookup: "a key with the lookup role",
	support: "a named key with players:read (support or admin role)",
	mobile: "a mobile app token only (ttm_...)",
	exec: "a caller with fleet:exec (the admin token, an owner's browser session, a key with the exec role)",
};

function security(roles: Role[]): Record<string, string[]>[] {
	if (roles.includes("open")) return [];
	const out: Record<string, string[]>[] = [];
	if (roles.includes("game")) out.push({ apiKey: [] });
	if (roles.includes("admin")) out.push({ adminToken: [] });
	if (roles.includes("admin") || roles.includes("web")) out.push({ session: [] });
	if (roles.includes("admin") || roles.includes("web") || roles.includes("mobile")) out.push({ mobileToken: [] });
	if (roles.includes("lookup")) out.push({ lookupToken: [] });
	if (roles.includes("support") || roles.includes("exec")) out.push({ namedKey: [] });
	return out;
}

const ONLY_TEXT = { key: "a Bearer API key with a role that holds it, never the key saved from TYPETORCH_ADMIN_TOKEN", mobile: "a mobile app token only" } as const;

function operation(r: Route): Schema {
	const ok = r.ok ?? { status: 200, description: "OK" };
	const responses: Record<string, Schema> = {
		[String(ok.status)]: { description: ok.description, ...(ok.status >= 300 && ok.status < 400 ? {} : { content: { [ok.contentType ?? "application/json"]: { schema: ok.contentType ? str() : (r.response ?? obj()) } } }) },
		"400": { $ref: "#/components/responses/Error" },
	};
	if (!r.roles.includes("open")) {
		responses["401"] = { $ref: "#/components/responses/Error" };
		responses["403"] = { $ref: "#/components/responses/Error" };
	}
	responses["404"] = { $ref: "#/components/responses/Error" };
	responses["429"] = { $ref: "#/components/responses/Error" };
	// Plans/38: the permission the gate checks (permissions.ts ROUTES); test/permissions-routes.test.ts keeps both in step.
	const rule = ruleFor(r.method.toUpperCase(), r.path.replace(/\{[^}]+\}/g, "x1"));
	const permission = rule && rule.path === r.path ? rule.permission : undefined;
	const only = rule?.only ? ` (${ONLY_TEXT[rule.only]})` : "";
	const roles = `${permission ? `Permission: \`${permission}\`${only}. ` : permission === null ? "Open (no permission). " : ""}Roles: ${r.roles.map((role) => ROLE_TEXT[role]).join(", ")}.`;
	return {
		tags: [r.tag],
		summary: r.summary,
		operationId: `${r.method}${r.path.replace(/\{([^}]+)\}/g, "By_$1").replace(/[^A-Za-z0-9]+(.)?/g, (_, c: string | undefined) => (c ? c.toUpperCase() : ""))}`,
		description: r.description ? `${roles}\n\n${r.description}` : roles,
		"x-roles": r.roles,
		...(permission !== undefined ? { "x-permission": permission } : {}),
		...(rule?.alt && rule.path === r.path ? { "x-permission-alt": rule.alt } : {}),
		...(r.params ? { parameters: r.params.map((x) => ({ name: x.name, in: x.in ?? "query", description: x.description, required: x.required ?? false, schema: x.schema ?? str() })) } : {}),
		...(r.body ? { requestBody: { required: true, content: { "application/json": { schema: r.body } } } } : {}),
		security: security(r.roles),
		responses,
	};
}

export interface DocsOptions {
	/** The server's public origin (TYPETORCH_PUBLIC_URL); without it the spec's server is relative. */
	publicUrl?: string;
	/** "/api" when the request came through the explorer's prefix. */
	prefix?: string;
}

export function openApiSpec(o: DocsOptions = {}): Schema {
	const paths: Record<string, Record<string, Schema>> = {};
	for (const r of ROUTES) (paths[r.path] ??= {})[r.method] = operation(r);
	return {
		openapi: "3.1.0",
		info: {
			title: "TypeTorch backend",
			version: PACKAGE.version,
			summary: "Fleet status, analytics, error logs, an event bus and the web explorer for a TypeTorch game.",
			description:
				"One server for everything a TypeTorch game needs from the outside. Every caller holds permissions from its roles (`x-permission` on each route): game servers write with a fleet API key (role fleet, e.g. the one saved from `TYPETORCH_API_KEY`); the CLI reads and manages with an admin key (e.g. the one saved from `TYPETORCH_ADMIN_TOKEN`); users (Roblox accounts) sign in to the explorer and the app with their roles' permissions; a key with only the lookup role reaches `GET /v1/identity/resolve` only. " +
				"Every route under /v1 is also reachable as /api/v1/... (the explorer's prefix). The full reference is the README: https://github.com/typetorch/backend#readme",
			license: { name: "MIT", identifier: "MIT" },
		},
		externalDocs: { description: "TypeTorch docs", url: "https://github.com/typetorch/docs" },
		servers: [{ url: `${o.publicUrl ?? ""}${o.prefix ?? ""}` || "/" }],
		tags: TAGS.map(([name, description]) => ({ name, description })),
		paths,
		components: {
			securitySchemes: {
				apiKey: { type: "http", scheme: "bearer", description: "An API key with the fleet role (TYPETORCH_API_KEY saved as a key, or a ttk_ key): game data writes only." },
				adminToken: { type: "http", scheme: "bearer", description: "An API key with the admin role (TYPETORCH_ADMIN_TOKEN saved as a key, or a ttk_ key): reads and manages everything." },
				lookupToken: { type: "http", scheme: "bearer", description: "An API key with the lookup role (TYPETORCH_LOOKUP_TOKEN saved as a key, or a ttk_ key): GET /v1/identity/resolve only." },
				namedKey: { type: "http", scheme: "bearer", description: "A key `ttk_<id>_<secret>` (POST /v1/admin/keys) with one or more roles: it holds their permissions; a route outside them answers 403 { error: forbidden, need }." },
				mobileToken: {
					type: "http",
					scheme: "bearer",
					description: "A mobile app token (`ttm_<id>_<secret>`, 30 to 90 days): its user's or pasted key's permissions (capped to read-only for an Expo Go sign-in), re-checked on every request.",
				},
				session: { type: "apiKey", in: "cookie", name: "tt_session", description: "An explorer session: its user's permissions (a user's roles, or the pasted key's roles), re-checked on every request. A mutation from a cookie needs a same-origin request." },
			},
			schemas: SCHEMAS,
			responses: {
				Error: { description: "An error", content: { "application/json": { schema: obj({ error: str() }, ["error"]) } } },
			},
		},
	};
}

/** The Swagger UI page: the bundle and its CSS from jsDelivr, pinned with SRI; the init script from this origin. */
const SWAGGER_VERSION = "5.32.15";
const SWAGGER_BASE = `https://cdn.jsdelivr.net/npm/swagger-ui-dist@${SWAGGER_VERSION}`;
const SWAGGER_JS_SRI = "sha384-m7zaGj7MPzU+G4lz2eyy73GxK9bbRDr9bB2CSdj8wodg2wu/Wnt6wsoLP3JD+RS9";
const SWAGGER_CSS_SRI = "sha384-fgyWYkUAamzuI8mJFu/xpRP0JWCJRwkwUwsYDoOYVHUJ8NQE5cENn8ib3ppwFFSX";

/** The docs page's CSP: the explorer's, plus jsDelivr for the pinned Swagger UI files. */
export const DOCS_CSP =
	"default-src 'none'; script-src 'self' https://cdn.jsdelivr.net; style-src https://cdn.jsdelivr.net 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; " +
	"base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

export function swaggerPage(): string {
	return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>TypeTorch backend API</title>
<link rel="stylesheet" href="${SWAGGER_BASE}/swagger-ui.css" integrity="${SWAGGER_CSS_SRI}" crossorigin="anonymous">
</head>
<body>
<div id="swagger-ui"></div>
<script src="${SWAGGER_BASE}/swagger-ui-bundle.js" integrity="${SWAGGER_JS_SRI}" crossorigin="anonymous"></script>
<script src="docs/swagger-init.js"></script>
</body>
</html>
`;
}

/** Relative to the page, so /docs and /api/docs both load their own spec. Same-origin requests carry the session cookie. */
export const SWAGGER_INIT = `window.ui = SwaggerUIBundle({ url: "openapi.json", dom_id: "#swagger-ui", deepLinking: true, persistAuthorization: false, withCredentials: true });\n`;

export function llmsTxt(o: DocsOptions = {}): string {
	const base = `${o.publicUrl ?? ""}${o.prefix ?? ""}`;
	return `# TypeTorch backend

> The self-hosted server behind a TypeTorch game (roblox-ts live updates for Roblox): live game-server status (the fleet API on SQLite), analytics (DuckDB on this server, or Cloudflare Basin), error logs, an in-process event bus with a live stream, remote debug of live servers, and the web explorer at /. This is version ${PACKAGE.version}.

Key facts for agents:
- The API is described by the OpenAPI spec below; read it instead of crawling the docs. Every /v1 route is also served as /api/v1/....
- Credentials are API keys with roles, and each route needs one permission (\`x-permission\` in the spec; \`GET /v1/auth/me\` lists what a key holds). Built-in roles: admin (everything but fleet:exec), fleet (game servers write), exec (remote exec only: fleet:exec, which the admin token and owners' browser sessions also hold), viewer (reads the explorer, read-only SQL), analyst (viewer + pid <-> UserId), support (one player's rows by UserId + the lookup), lookup (\`GET /v1/identity/resolve\` only). An agent should get a key with the smallest role that does the job (viewer or analyst for MCP, lookup for pid <-> UserId), never an admin key.
- Never handle or ask for these secrets in chat; the operator sets them. Ask the operator to run any request that changes the server (settings, access, erasure, remote debug commands).
- For analytics, \`GET /v1/queries\` lists the logical queries and \`POST /v1/query/<name>\` runs one (\`{ filters, options }\`); \`POST /v1/sql\` runs one read-only SELECT.
- MCP: \`POST ${base}/v1/mcp\` is an MCP server (Streamable HTTP, Bearer auth, read-only) with the recorded sessions as tools: \`render_frame\` and \`contact_sheet\` return images of what the player's screen showed (the recorded UI, no 3D world), \`ui_lint\` / \`ui_lint_recent\` / \`ui_lint_diff\` find layout problems (UI over the crosshair, off-screen text, small tap targets on phones), \`last_screens\` shows what quitters last saw, \`build_report\` is the post-deploy check (new UI problems against the previous build, new errors, alerts), plus \`error_logs\`, \`live_servers\`, \`deploys\`, \`alerts\`, \`experiments\`, \`replay_summary\` and \`run_query\`; tools act with the caller's own role. The same as plain routes: \`GET /v1/recordings/<sid>/frame.png?t=12.5s\`, \`sheet.png\`, \`ui\`, \`ui-lint\`, \`summary\`, and \`GET /v1/recordings/ui-lint\`.
- Privacy: the pid <-> UserId link joins a player's play history to their Roblox account. Don't paste resolved UserIds next to play history into chats, tickets or third-party tools.

## This server

- [OpenAPI spec](${base}/openapi.json): every route, its role and parameters (OpenAPI 3.1, JSON)
- [API docs](${base}/docs): Swagger UI over the spec
- [Health](${base}/healthz): \`{ ok }\`

## Docs

- [Backend README](https://github.com/typetorch/backend#readme): settings, security, routes and roles, the queries, the row format, deploying on Coolify or a VPS
- [Live servers and alerts guide](https://github.com/typetorch/docs/blob/main/guides/fleet-and-alerts.md): the fleet API from the game's side
- [Analytics guide](https://github.com/typetorch/docs/blob/main/guides/analytics.md): AnalyticsEngine, the event format, experiments, queries
- [TypeTorch docs](https://github.com/typetorch/docs): the framework, CLI, kernel and Studio workflow; its own [llms.txt](https://raw.githubusercontent.com/typetorch/docs/main/llms.txt)

## Optional

- [Source code](https://github.com/typetorch/backend): this server (MIT)
- [CLI](https://github.com/typetorch/cli): \`typetorch backend setup | run\`, \`typetorch servers | report | alerts\`
`;
}
