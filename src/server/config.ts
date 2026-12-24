/**
 * Backend settings from the environment and an optional env file (`--env-file <path>` or TYPETORCH_ENV_FILE; real
 * environment variables win). Values stay in this object and are never printed; only names are.
 *
 * Nothing is required. Who may sign in is not set here: users, roles and API keys live in the fleet SQLite file
 * (plans/38). The env tokens TYPETORCH_ADMIN_TOKEN, TYPETORCH_API_KEY (+ _PREVIOUS) and TYPETORCH_LOOKUP_TOKEN (32+
 * characters each, all different) are saved as API keys at start (keys.ts importEnv); with none of them and no admin user
 * the server starts and says how to get in (set TYPETORCH_ADMIN_TOKEN and restart). Ingest nodes (TYPETORCH_ROLE=ingest)
 * still need TYPETORCH_API_KEY and TYPETORCH_ADMIN_TOKEN: they check the game key and pull the erased list with them. The
 * old TYPETORCH_WEB_VIEWERS is read only for its one-time move into users with the viewer role (`legacyWebViewers`).
 * The names from before the 2026-10-09 rename (TT_ANALYTICS_*, TT_FLEET_*, TT_SERVER_PARTS, TYPETORCH_FLEET_*) are no
 * longer read: one set without its new name stops the start with a message naming the new one (legacy-env.ts).
 */
import { checkDropRules, type ErrorDropRule } from "../errors/drop-rules.ts";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { alertEnvNames, alertSettingsFromEnv, BACKEND_ALERTS_ENV, type BackendAlertSettings } from "../alerts/rules.ts";
import { FLEET_NEW_JOBS_PER_MINUTE } from "../fleet/http.ts";
import { applyLegacyEnv } from "../legacy-env.ts";
import { parseIpRules, type IpRule } from "./ipfilter.ts";
import { staticUrlProblem } from "./safe-fetch.ts";

export type ServerPart = "analytics" | "fleet";

/**
 * Plans/35 C: what this process is. `all` (the default) is the one server most games run: ingest, DuckDB, the fleet and
 * the explorer together, no bucket. `main` is `all` plus loading the files ingest nodes put in the queue bucket; `ingest`
 * only takes game batches and writes them to the bucket.
 */
export type ServerRole = "all" | "main" | "ingest";

/** The queue bucket (S3 API, e.g. R2) between ingest nodes and the main server. The secret is never printed. */
export interface QueueConfig {
	bucket: string;
	endpoint: string;
	accessKeyId: string;
	secretAccessKey: string;
	/** Key prefix, "" or ending in "/" (default "incoming/"). */
	prefix: string;
	/** TYPETORCH_QUEUE_REGION (optional; S3 needs the bucket's region, R2 takes "auto"). */
	region?: string;
}

/** The queue settings (names only), for the role checks and the "ignored" warning. */
export const QUEUE_ENV = ["TYPETORCH_QUEUE_BUCKET", "TYPETORCH_QUEUE_ENDPOINT", "TYPETORCH_QUEUE_ACCESS_KEY_ID", "TYPETORCH_QUEUE_SECRET_ACCESS_KEY", "TYPETORCH_QUEUE_PREFIX", "TYPETORCH_QUEUE_REGION"] as const;

/**
 * Cloudflare's published edge ranges (https://www.cloudflare.com/ips/), for TYPETORCH_CLOUDFLARE=on;
 * TYPETORCH_CLOUDFLARE_IPS replaces the list. A range missing here only means that edge's address is taken as the client.
 */
export const CLOUDFLARE_IPS = [
	"173.245.48.0/20",
	"103.21.244.0/22",
	"103.22.200.0/22",
	"103.31.4.0/22",
	"141.101.64.0/18",
	"108.162.192.0/18",
	"190.93.240.0/20",
	"188.114.96.0/20",
	"197.234.240.0/22",
	"198.41.128.0/17",
	"162.158.0.0/15",
	"104.16.0.0/13",
	"104.24.0.0/14",
	"172.64.0.0/13",
	"131.0.72.0/22",
	"2400:cb00::/32",
	"2606:4700::/32",
	"2803:f800::/32",
	"2405:b500::/32",
	"2405:8100::/32",
	"2a06:98c0::/29",
	"2c0f:f248::/32",
] as const;

/**
 * TYPETORCH_GEOIP: `dbip` (DB-IP's free City Lite and ASN Lite databases, downloaded into `dir` and refreshed monthly;
 * the default in production), `off` (the default elsewhere), or the path of a City .mmdb file used as it is (never
 * downloaded; TYPETORCH_GEOIP_ASN may name an ASN one).
 */
export type GeoIpConfig = { mode: "off" } | { mode: "dbip"; dir: string } | { mode: "file"; city: string; asn?: string };

/** Shortest accepted API key and admin token. */
export const MIN_SECRET_LENGTH = 32;

export interface ServerConfig {
	/** Plans/35 C: TYPETORCH_ROLE, `all` unless set (one server, no bucket). */
	role: ServerRole;
	/** The queue bucket: set for `main` and `ingest`, never for `all`. */
	queue?: QueueConfig;
	/** Ingest nodes: seconds between Parquet files (TYPETORCH_INGEST_ROTATE_SECONDS, default 5; also at 64 MB). */
	ingestRotateSeconds: number;
	/** Ingest nodes: the main server's origin (TYPETORCH_MAIN_URL), where the erased pids are pulled from. */
	mainUrl?: string;
	dataDir: string;
	host: string;
	port: number;
	/** Which parts run: the DuckDB analytics API, the SQLite fleet API, or both (default). Error logs are always on. */
	parts: Set<ServerPart>;
	/**
	 * TYPETORCH_API_KEY, then TYPETORCH_API_KEY_PREVIOUS (each when set): saved as fleet keys at start; an ingest node
	 * checks game servers against them directly.
	 */
	apiKeys: string[];
	/** TYPETORCH_ADMIN_TOKEN, when set: saved as an admin key at start (the first or a recovery admin key). */
	adminToken?: string;
	/** TYPETORCH_LOOKUP_TOKEN, when set: saved as a key with the lookup role at start. */
	lookupToken?: string;
	/** The removed TYPETORCH_WEB_VIEWERS, read only for its one-time move into users with the viewer role (plans/38). */
	legacyWebViewers: number[];
	/** Only these addresses may reach admin routes and the login (everything else gets 404). Undefined = any. */
	adminAllowIps?: IpRule[];
	/** The explorer's and the app's API key login (TYPETORCH_TOKEN_LOGIN=off hides and refuses it; the name is kept). */
	tokenLogin: boolean;
	/** Sign in with Roblox: the OAuth app's client id and secret. Both set = on. */
	robloxOAuth?: { clientId: string; clientSecret: string };
	/**
	 * Sign in with typetorch.dev (on by default; TYPETORCH_CENTRAL_LOGIN=off turns it off): the broker's origin,
	 * optional pinned key ids, optional pins of TypeTorch's Roblox
	 * client id and Roblox's discovery document (else read from <issuer>/.well-known/typetorch-login), and the label the
	 * origin report sends. Needs TYPETORCH_PUBLIC_URL over https (or http on loopback); without it the login stays off.
	 */
	centralLogin?: CentralLoginConfig;
	/** The public https URL of this backend (no trailing slash): OAuth redirect, Secure cookies, origin checks. */
	publicUrl?: string;
	/** Proxies in front whose X-Forwarded-For hops are trusted (0 = none: the TCP peer is the client). */
	trustProxy: number;
	/** TYPETORCH_TRUSTED_PROXIES: X-Forwarded-For is only read from these peers (undefined = from any peer). */
	trustedProxies?: IpRule[];
	/** TYPETORCH_CLOUDFLARE=on: Cloudflare's edge ranges, whose CF-Connecting-IP header names the client. */
	cloudflareIps?: IpRule[];
	/** The built explorer (web/dist) served at /; undefined = not served. */
	webDir?: string;
	/** Explorer sessions (signed JWTs): lifetime from sign-in, ms. */
	sessionMaxMs: number;
	/** Mobile app tokens (server/mobile-tokens.ts): lifetime in days, 30 to 90 (TYPETORCH_MOBILE_TOKEN_DAYS, default 60). */
	mobileTokenDays: number;
	/**
	 * How long after its sign-in a mobile app token may still be refreshed, days (TYPETORCH_MOBILE_TOKEN_MAX_DAYS, default
	 * 180, at least mobileTokenDays, at most 730): past it the phone signs in again.
	 */
	mobileTokenMaxDays: number;
	/**
	 * TYPETORCH_MOBILE_DEV_REDIRECTS: which Expo Go (exp:// and exps://) addresses the app's sign-in may send its code to,
	 * for development; false = none (the default). An Expo Go address can name anyone's development server, so `on` only
	 * allows loopback and private-network IP addresses, and anything else must be listed (host[:port]). A sign-in that
	 * goes to Expo Go never gets the admin role.
	 */
	mobileDevRedirects: false | MobileDevRedirects;
	/**
	 * TYPETORCH_MIGRATE_ALLOW_PRIVATE: a migration may read from (or send to) a loopback or private address. Off in
	 * production (NODE_ENV=production) unless set to 1; on elsewhere (tests and local runs migrate between local servers).
	 */
	migrateAllowPrivate: boolean;
	/** Failed logins per IP before a 429 and the window they count in, ms. */
	loginMaxFailures: number;
	loginWindowMs: number;
	/** Concurrent GET /v1/live streams. */
	liveMaxClients: number;
	/** Bus: messages (and bytes) a queued subscriber may hold before it drops. */
	busMaxQueue: number;
	busMaxBytes: number;
	/** Error logs: days of per-minute counts kept, and the most error kinds stored. */
	errorKeepDays: number;
	errorMaxKinds: number;
	/** Days of releases kept in the fleet's deploy history. */
	deployKeepDays: number;
	/** POST /v1/errors per address per minute (game servers share egress addresses, so it is generous). */
	errorsIpPerMinute: number;
	/** New error count and player rows per UTC day; past it new rows are dropped and counted (/healthz). */
	errorRowsPerDay: number;
	/** TYPETORCH_ERROR_DROP_RULES: error drop rules (a JSON list of expressions, or of { id, expr, note?, on }); the Settings / Errors page overrides it. */
	errorDropRules: ErrorDropRule[];
	/** Days of audit log entries kept (server/audit.ts). */
	auditKeepDays: number;
	/** Local backups (server/backup.ts): where they go, how many are kept, hours between them (0 = no schedule). */
	backupDir: string;
	backupKeep: number;
	backupHours: number;
	/** Disk space (server/disk.ts): free percent under which the explorer warns and a `disk_low` alert is raised (0 = never). */
	diskWarnFreePercent: number;
	diskCriticalFreePercent: number;
	/** Game server locations (server/geoip.ts): the offline IP database. */
	geoip: GeoIpConfig;
	/** Gzip body cap and inflated cap, bytes. */
	maxBodyBytes: number;
	maxInflateBytes: number;
	ipPerMinute: number;
	jobPerMinute: number;
	/**
	 * Plans/35 D, the busy 503: POST /v1/ingest answers 503 + Retry-After before reading the body while raw/incoming holds
	 * more than this many bytes (TYPETORCH_BUSY_BYTES, default 512 MB, 0 = off)...
	 */
	busyBytes: number;
	/** ...or more than this many ingest requests are in flight (TYPETORCH_BUSY_REQUESTS, default 256, 0 = off). */
	busyRequests: number;
	/** Plans/35 A: the migration job's default rows per second (TYPETORCH_MIGRATE_ROWS_PER_SECOND, default 20000). */
	migrateRowsPerSecond: number;
	/**
	 * Plans/35 B: Basin SQL read settings, so a move to Basin can check its per-day counts there: CLOUDFLARE_ACCOUNT_ID,
	 * BASIN_BUCKET, BASIN_SQL_TOKEN, BASIN_NAMESPACE (default typetorch); the TT_BASIN_* names of the local store work too.
	 * Set = all three of the first; never logged or returned.
	 */
	basinRead?: { accountId: string; bucket: string; token: string; namespace: string };
	// DuckDB
	memoryLimit: string;
	threads: number;
	loadSeconds: number;
	/** Days of day files to keep (0 = forever). */
	keepDays: number;
	rawKeepDays: number;
	/** Days extended replays (codec tt-ext-1) stay in the recordings day files (0 = as long as the day file). */
	extKeepDays: number;
	/** Compact live.duckdb after the nightly export when it is bigger than this. */
	compactMb: number;
	queryTimeoutSeconds: number;
	queryConcurrency: number;
	fsyncMs: number;
	/** POST /v1/sql: read-only ad-hoc SQL for the admin token (on by default). */
	sql: boolean;
	/** memory_limit of the separate DuckDB instance that runs ad-hoc SQL. */
	sqlMemoryLimit: string;
	/**
	 * Rolling deploys: seconds to wait for the previous server to let go of the data folder's DuckDB files (meanwhile the
	 * fleet and error logs work and analytics answers 503) before giving up with an error.
	 */
	handoverSeconds: number;
	// Right to Erasure
	webhookSecret?: string;
	openCloudKey?: string;
	universeId?: number;
	erasureDeleteLink: boolean;
	/**
	 * Plans/25 "Instant wake": OPENCLOUD_API_KEY (needs universe-messaging-service:publish on the universe).
	 * With TYPETORCH_UNIVERSE_ID, a watch that starts on a server that isn't polling publishes a wake message. Env-only,
	 * never logged or returned.
	 */
	messagingKey?: string;
	// SQLite (fleet, identities, error logs, owners)
	fleetDb: string;
	// Experience notifications (plans/29): the runtime settings' defaults, and the env-only secrets.
	notifyEnabled: boolean;
	notifyDryRun: boolean;
	notifyRate: number;
	notifyClock: "rolling24" | "utc_day";
	/** TYPETORCH_NOTIFY_KINDS_OFF: kinds switched off by default (comma separated). */
	notifyKindsOff: string[];
	/** TYPETORCH_KEYS_RATE_PER_MINUTE (default 120): requests a minute per named API key (plans/31). */
	keysRatePerMinute: number;
	/** TYPETORCH_PLAYERS_SUPPORT_EVENTS: the event names support keys read per player (comma separated). */
	supportEvents: string[];
	/** TYPETORCH_NOTIFY_PRESENCE_STALE_HOURS (default 6): an online presence older than this no longer counts. */
	notifyPresenceStaleHours: number;
	/** TYPETORCH_NOTIFY_KEY: the launch-data signing key (current only), over <data>/notify-keys.json. Never logged. */
	notifyKey?: string;
	/** OPENCLOUD_NOTIFY_KEY ?? OPENCLOUD_API_KEY: the Open Cloud key the sends use (user-notifications scope). Never logged. */
	notifyApiKey?: string;
	/**
	 * OPENCLOUD_OBSERVABILITY_KEY ?? OPENCLOUD_API_KEY: the key for Roblox's server logs, servers, play sessions and client
	 * logs. Roblox serves those to user-owned keys only (a group key gets 403), so a game whose main key is a group key
	 * sets a personal key here. Never logged.
	 */
	observabilityKey?: string;
	alertWebhookUrl?: string;
	alertWebhookFormat?: "discord" | "slack" | "json";
	alertWebhookLevels: Set<"critical" | "warning" | "info">;
	/** Never-seen JobIds the fleet API accepts per minute (429 and one fleet_flood alert past it). */
	fleetNewJobsPerMinute: number;
	/** TYPETORCH_RUNTIME_SETTINGS (default on): values saved from the explorer's Settings page override the env; off = ignored. */
	runtimeSettings: boolean;
	/** Names (never values) of the variables that were set, so the Settings page can say "env" vs "default". */
	envSet: ReadonlySet<string>;
	/** The backend alert rules' defaults (TYPETORCH_BACKEND_ALERTS, TYPETORCH_ALERT_<RULE>_*; src/alerts/rules.ts). */
	backendAlerts?: BackendAlertSettings;
	/** TYPETORCH_HOTFIX_DRAFTS (off by default): the `hotfixDrafts` runtime setting's default. */
	hotfixDrafts?: boolean;
	/** One line per old variable name that was read: "OLD is deprecated: use NEW". Never holds a value. */
	warnings: string[];
}

export interface CentralLoginConfig {
	issuer: string;
	kids?: string[];
	/** TYPETORCH_ROBLOX_BROKER_CLIENT_ID: a pin; the broker's published value must equal it. */
	robloxClientId?: string;
	/** TYPETORCH_ROBLOX_BROKER_DISCOVERY: a pin; the broker's published value must equal it. */
	robloxDiscoveryUrl?: string;
	label: string;
}

/** The broker's default origin. */
export const CENTRAL_LOGIN_ISSUER = "https://dash.typetorch.dev";
/** A Roblox OAuth client id (public): the broker's, the `aud` of the Roblox ID tokens it passes on. */
export const ROBLOX_CLIENT_ID_PATTERN = /^[\w.-]{1,128}$/;

/** A discovery document URL: https, plain http only on loopback, no userinfo. Returns the normalized URL or undefined. */
export function discoveryUrlOf(value: string): string | undefined {
	if (value.length > 2048 || /[\s\x00-\x1f\x7f]/.test(value)) return undefined;
	let u: URL;
	try {
		u = new URL(value);
	} catch {
		return undefined;
	}
	const loopback = u.hostname === "localhost" || u.hostname === "127.0.0.1" || u.hostname === "[::1]";
	if (u.username || u.password || !(u.protocol === "https:" || (loopback && u.protocol === "http:"))) return undefined;
	return u.toString();
}

/** An http(s) origin: https anywhere, plain http only on loopback. Returns `scheme://host[:port]` or undefined. */
export function originOf(value: string, allowLoopbackHttp = true): string | undefined {
	if (value.length > 2048 || /[\s\x00-\x1f\x7f]/.test(value)) return undefined;
	let u: URL;
	try {
		u = new URL(value);
	} catch {
		return undefined;
	}
	if (u.username || u.password || u.search || u.hash || (u.pathname !== "/" && u.pathname !== "")) return undefined;
	const loopback = u.hostname === "localhost" || u.hostname === "127.0.0.1" || u.hostname === "[::1]";
	if (u.protocol !== "https:" && !(allowLoopbackHttp && loopback && u.protocol === "http:")) return undefined;
	return `${u.protocol}//${u.host}`;
}

export function parseDotEnv(text: string): Record<string, string> {
	const values: Record<string, string> = {};
	for (const rawLine of text.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (line === "" || line.startsWith("#")) continue;
		const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_.-]*)\s*=\s*(.*)$/.exec(line);
		if (!match) continue;
		let value = match[2];
		const quote = value[0];
		if ((quote === '"' || quote === "'") && value.lastIndexOf(quote) > 0) value = value.slice(1, value.lastIndexOf(quote));
		else value = value.replace(/\s+#.*$/, "").trim();
		values[match[1]] = value;
	}
	return values;
}

function num(env: Record<string, string | undefined>, name: string, fallback: number, min: number, max: number): number {
	const raw = env[name];
	if (raw === undefined || raw === "") return fallback;
	const n = Number(raw);
	if (!Number.isFinite(n) || n < min || n > max) throw new Error(`${name} must be a number from ${min} to ${max}`);
	return n;
}

/** TYPETORCH_MOBILE_DEV_REDIRECTS when it is not off. */
export interface MobileDevRedirects {
	/** `on`: loopback and private-network IP addresses (127/8, 10/8, 172.16/12, 192.168/16, ::1, fc00::/7), any port. */
	privateNetwork: boolean;
	/** Listed host[:port] entries, lower case; one without a port allows any port. */
	hosts: string[];
}

const HOST_ENTRY = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*|\[[0-9a-f:.]{2,45}\])(?::(\d{1,5}))?$/;
const MOBILE_DEV_HOSTS_MAX = 20;

/** TYPETORCH_MOBILE_DEV_REDIRECTS: off (default), on (private network only), or a comma list of host[:port] (may include `on`). */
export function parseMobileDevRedirects(raw: string | undefined): false | MobileDevRedirects {
	const value = (raw ?? "").trim().toLowerCase();
	if (!value || FALSE.includes(value)) return false;
	if (TRUE.includes(value)) return { privateNetwork: true, hosts: [] };
	const problem = "TYPETORCH_MOBILE_DEV_REDIRECTS must be off, on (loopback and private-network addresses only) or a comma list of host[:port], e.g. 192.168.1.5:8081,abc-anonymous-8081.exp.direct";
	const entries = value.split(",").map((e) => e.trim()).filter(Boolean);
	if (entries.length > MOBILE_DEV_HOSTS_MAX) throw new Error(`${problem} (at most ${MOBILE_DEV_HOSTS_MAX})`);
	const rules: MobileDevRedirects = { privateNetwork: false, hosts: [] };
	for (const entry of entries) {
		if (TRUE.includes(entry)) {
			rules.privateNetwork = true;
			continue;
		}
		const m = HOST_ENTRY.exec(entry);
		if (!m || entry.length > 260 || (m[1] !== undefined && Number(m[1]) > 65535)) throw new Error(problem);
		rules.hosts.push(entry);
	}
	return rules;
}

/** A loopback or private-network IP address (or localhost): IP literals only, never a name that could resolve anywhere. */
export function isPrivateNetworkHost(hostname: string): boolean {
	const h = hostname.toLowerCase();
	if (h === "localhost" || h === "[::1]") return true;
	const octet = "(25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)";
	const v4 = new RegExp(`^${octet}\\.${octet}\\.${octet}\\.${octet}$`).exec(h);
	if (v4) {
		const [a, b] = [Number(v4[1]), Number(v4[2])];
		return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
	}
	// IPv6 unique local addresses (fc00::/7).
	return /^\[f[cd][0-9a-f]{2}:[0-9a-f:.]*\]$/.test(h);
}

/** Whether an Expo Go redirect's host (`host[:port]` as URL.host gives it) is allowed by TYPETORCH_MOBILE_DEV_REDIRECTS. */
export function mobileDevRedirectAllowed(rules: false | MobileDevRedirects, host: string, hostname: string): boolean {
	if (!rules || !hostname) return false;
	const h = host.toLowerCase();
	const name = hostname.toLowerCase();
	if (rules.privateNetwork && isPrivateNetworkHost(name)) return true;
	return rules.hosts.some((entry) => entry === h || entry === name);
}

const TRUE = ["1", "true", "yes", "on"];
const FALSE = ["0", "false", "no", "off"];

function flag(env: Record<string, string | undefined>, name: string, fallback = false): boolean {
	const raw = env[name];
	if (raw === undefined || raw === "") return fallback;
	const v = raw.toLowerCase();
	if (TRUE.includes(v)) return true;
	if (FALSE.includes(v)) return false;
	throw new Error(`${name} is on or off (1/0, true/false, yes/no, on/off)`);
}

/** Plans/35 B: the Basin SQL read settings (ServerConfig.basinRead); a value that doesn't fit is a warning, never echoed. */
function basinReadOf(env: Record<string, string | undefined>, warnings: string[]): ServerConfig["basinRead"] {
	const accountId = env.CLOUDFLARE_ACCOUNT_ID;
	const bucket = env.BASIN_BUCKET ?? env.TT_BASIN_BUCKET;
	const token = env.BASIN_SQL_TOKEN ?? env.TT_BASIN_SQL_TOKEN ?? env.WRANGLER_BASIN_SQL_AUTH_TOKEN;
	const namespace = env.BASIN_NAMESPACE ?? env.TT_BASIN_NAMESPACE ?? "typetorch";
	if (!accountId && !bucket && !token) return undefined;
	const problems: string[] = [];
	if (!accountId || !/^[a-f0-9]{32}$/i.test(accountId)) problems.push("CLOUDFLARE_ACCOUNT_ID (32 hex characters)");
	if (!bucket || !/^[a-z0-9][a-z0-9-]{1,62}$/.test(bucket)) problems.push("BASIN_BUCKET (an R2 bucket name)");
	if (!token || !/^[\x21-\x7e]{20,4096}$/.test(token)) problems.push("BASIN_SQL_TOKEN (an API token)");
	if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(namespace)) problems.push("BASIN_NAMESPACE (letters, digits, _)");
	if (problems.length) {
		warnings.push(`Basin read settings are incomplete or malformed (${problems.join(", ")}): a move to Basin won't compare counts there`);
		return undefined;
	}
	return { accountId: accountId as string, bucket: bucket as string, token: token as string, namespace };
}

function secret(env: Record<string, string | undefined>, name: string, required: boolean): string | undefined {
	const raw = env[name];
	if (!raw) {
		if (required) throw new Error(`${name} is required: a random value of ${MIN_SECRET_LENGTH}+ characters (e.g. openssl rand -hex 32)`);
		return undefined;
	}
	if (raw.length < MIN_SECRET_LENGTH) throw new Error(`${name} must be at least ${MIN_SECRET_LENGTH} characters (use a random value, e.g. openssl rand -hex 32)`);
	return raw;
}

/** Roblox UserIds the way lists of them arrive: a comma / whitespace separated string, or an array of numbers or digit strings. Sorted, no duplicates. */
export function parseUserIds(raw: string | readonly unknown[], max = 200): number[] {
	const parts = typeof raw === "string" ? raw.split(/[\s,]+/) : raw;
	const out: number[] = [];
	for (const part of parts) {
		if (typeof part === "string" && part.trim() === "") continue;
		const n = typeof part === "string" && /^\d{1,16}$/.test(part.trim()) ? Number(part.trim()) : part;
		if (typeof n !== "number" || !Number.isSafeInteger(n) || n <= 0) throw new Error("entries are Roblox UserIds (positive whole numbers)");
		if (!out.includes(n)) out.push(n);
	}
	if (out.length > max) throw new Error(`at most ${max} UserIds`);
	return out.sort((a, b) => a - b);
}

/** An https URL that parses (the alert webhook; the value is never put in an error). */
export function isHttpsUrl(value: string): boolean {
	if (value.length > 2048 || /[\s\x00-\x1f\x7f]/.test(value)) return false;
	try {
		const u = new URL(value);
		return u.protocol === "https:" && u.hostname !== "";
	} catch {
		return false;
	}
}

/** Reads the config. `realEnv` defaults to process.env; an env file (if any) sits under it. */
export function loadConfig(argv: string[] = process.argv.slice(2), realEnv: Record<string, string | undefined> = process.env): ServerConfig {
	const at = argv.indexOf("--env-file");
	const nonEmpty = Object.fromEntries(Object.entries(realEnv).filter(([, v]) => v !== undefined && v !== ""));
	const first = applyLegacyEnv(nonEmpty);
	const envFile = at >= 0 ? argv[at + 1] : first.env.TYPETORCH_ENV_FILE;
	const fileEnv = envFile ? parseDotEnv(readFileSync(resolve(envFile), "utf8")) : {};
	// An old name in the file is fine when its new name is set in the file or the real environment (then only a warning).
	const fromFile = applyLegacyEnv({ ...fileEnv, ...first.env });
	// The real environment wins over the file; legacy names in the file lose to new names anywhere.
	const merged = { ...fromFile.env, ...first.env };
	const warnings = [...first.warnings, ...fromFile.warnings.map((w) => `${w} (in the env file)`)];
	const env = merged;
	if (env.TYPETORCH_CENTRAL_LOGIN_UNBLESSED) warnings.push("TYPETORCH_CENTRAL_LOGIN_UNBLESSED is ignored: browser blessing was removed, a user's roles decide access; remove it");

	// Ingest nodes check game servers and pull the erased list with the env values themselves (ingest-node.ts).
	const ingest = env.TYPETORCH_ROLE?.trim().toLowerCase() === "ingest";
	const apiKey = secret(env, "TYPETORCH_API_KEY", ingest);
	const previous = secret(env, "TYPETORCH_API_KEY_PREVIOUS", false);
	const adminToken = secret(env, "TYPETORCH_ADMIN_TOKEN", ingest);
	const lookupToken = secret(env, "TYPETORCH_LOOKUP_TOKEN", false);
	// All different: each is saved as its own key with its own role (one value can't be two keys).
	const named = [
		["TYPETORCH_ADMIN_TOKEN", adminToken],
		["TYPETORCH_API_KEY", apiKey],
		["TYPETORCH_API_KEY_PREVIOUS", previous],
		["TYPETORCH_LOOKUP_TOKEN", lookupToken],
	] as const;
	for (let i = 0; i < named.length; i++) for (let j = i + 1; j < named.length; j++) {
		const [an, av] = named[i] as readonly [string, string | undefined];
		const [bn, bv] = named[j] as readonly [string, string | undefined];
		if (av && bv && av === bv) throw new Error(`${an} and ${bn} must be different values (each is its own API key with its own role)`);
	}
	if (previous && !apiKey) throw new Error("TYPETORCH_API_KEY_PREVIOUS is set without TYPETORCH_API_KEY");
	const apiKeys = [apiKey, previous].filter((k): k is string => Boolean(k));
	let legacyWebViewers: number[] = [];
	try {
		legacyWebViewers = parseUserIds(env.TYPETORCH_WEB_VIEWERS ?? "", 1000);
	} catch (error) {
		warnings.push(`TYPETORCH_WEB_VIEWERS is ignored (${(error as Error).message}); it is no longer a setting: users and roles are managed in the explorer`);
	}

	const dataDir = resolve(env.TYPETORCH_DATA_DIR ?? "data");
	const parts = new Set<ServerPart>(
		(env.TYPETORCH_PARTS ?? "analytics,fleet")
			.split(",")
			.map((p) => p.trim())
			.filter(Boolean) as ServerPart[],
	);
	for (const p of parts) if (p !== "analytics" && p !== "fleet") throw new Error('TYPETORCH_PARTS lists "analytics" and/or "fleet"');
	if (parts.size === 0) throw new Error("TYPETORCH_PARTS is empty");
	const { role, queue, mainUrl } = roleFromEnv(env, warnings);
	if (role === "main" && !parts.has("analytics")) throw new Error("TYPETORCH_ROLE=main loads the ingest nodes' files into DuckDB: it needs the analytics part (TYPETORCH_PARTS unset, or analytics,fleet)");
	const universe = env.TYPETORCH_UNIVERSE_ID;
	if (env.TYPETORCH_ALERT_WEBHOOK_URL && !isHttpsUrl(env.TYPETORCH_ALERT_WEBHOOK_URL)) throw new Error("TYPETORCH_ALERT_WEBHOOK_URL must be an https:// URL");
	if (env.TYPETORCH_ALERT_WEBHOOK_URL && staticUrlProblem(env.TYPETORCH_ALERT_WEBHOOK_URL)) throw new Error("TYPETORCH_ALERT_WEBHOOK_URL must be a public https:// address (not a private, loopback or link-local one)");
	const format = env.TYPETORCH_ALERT_WEBHOOK_FORMAT;
	if (format && !["discord", "slack", "json"].includes(format)) throw new Error("TYPETORCH_ALERT_WEBHOOK_FORMAT is discord, slack or json");
	const levels = new Set(
		(env.TYPETORCH_ALERT_WEBHOOK_LEVELS ?? "critical")
			.split(",")
			.map((l) => l.trim())
			.filter(Boolean),
	) as Set<"critical" | "warning" | "info">;

	// TYPETORCH_TRUST_PROXY: on/off, or the number of proxy hops in front (Coolify's Traefik = 1).
	const trustRaw = env.TYPETORCH_TRUST_PROXY;
	let trustProxy = 0;
	if (trustRaw !== undefined && trustRaw !== "") {
		if (/^\d{1,2}$/.test(trustRaw)) trustProxy = Number(trustRaw);
		else trustProxy = flag(env, "TYPETORCH_TRUST_PROXY") ? 1 : 0;
	}

	let publicUrl: string | undefined;
	if (env.TYPETORCH_PUBLIC_URL) {
		let u: URL;
		try {
			u = new URL(env.TYPETORCH_PUBLIC_URL);
		} catch {
			throw new Error("TYPETORCH_PUBLIC_URL must be a URL, e.g. https://backend.example.com");
		}
		if (u.protocol !== "https:" && u.protocol !== "http:") throw new Error("TYPETORCH_PUBLIC_URL must start with https:// (http:// is for local runs)");
		if (u.username || u.password) throw new Error("TYPETORCH_PUBLIC_URL must not hold credentials");
		publicUrl = `${u.protocol}//${u.host}`;
	}

	let trustedProxies: IpRule[] | undefined;
	if (env.TYPETORCH_TRUSTED_PROXIES) {
		try {
			trustedProxies = parseIpRules(env.TYPETORCH_TRUSTED_PROXIES);
		} catch (error) {
			throw new Error(`TYPETORCH_TRUSTED_PROXIES: ${(error as Error).message}`);
		}
		if (!trustedProxies.length) trustedProxies = undefined;
	}
	let cloudflareIps: IpRule[] | undefined;
	if (flag(env, "TYPETORCH_CLOUDFLARE")) {
		try {
			cloudflareIps = parseIpRules(env.TYPETORCH_CLOUDFLARE_IPS ?? CLOUDFLARE_IPS.join(","));
		} catch (error) {
			throw new Error(`TYPETORCH_CLOUDFLARE_IPS: ${(error as Error).message}`);
		}
	}
	const host = env.HOST ?? "127.0.0.1";
	if (trustProxy > 0 && !trustedProxies && !["127.0.0.1", "::1", "localhost"].includes(host)) {
		warnings.push(
			`TYPETORCH_TRUST_PROXY is on and HOST=${host}: only the proxy may reach port ${env.PORT ?? 8787} (no published port, no Coolify "Ports Mappings"), or any client can choose its address; TYPETORCH_TRUSTED_PROXIES=<the proxy's addresses> enforces it`,
		);
	}
	if (env.TYPETORCH_API_KEY_PREVIOUS) warnings.push("TYPETORCH_API_KEY_PREVIOUS is set: the old API key still works; remove it once every game server uses TYPETORCH_API_KEY");

	let adminAllowIps: IpRule[] | undefined;
	if (env.TYPETORCH_ADMIN_ALLOW_IPS) {
		try {
			adminAllowIps = parseIpRules(env.TYPETORCH_ADMIN_ALLOW_IPS);
		} catch (error) {
			throw new Error(`TYPETORCH_ADMIN_ALLOW_IPS: ${(error as Error).message}`);
		}
		if (!adminAllowIps.length) adminAllowIps = undefined;
	}

	const oauthId = env.ROBLOX_OAUTH_CLIENT_ID;
	const oauthSecret = env.ROBLOX_OAUTH_CLIENT_SECRET;
	if (Boolean(oauthId) !== Boolean(oauthSecret)) warnings.push("Sign in with Roblox is off: ROBLOX_OAUTH_CLIENT_ID and ROBLOX_OAUTH_CLIENT_SECRET must both be set");
	if (oauthId && oauthSecret && !publicUrl) warnings.push("Sign in with Roblox is off: set TYPETORCH_PUBLIC_URL (the redirect is <public url>/v1/auth/roblox/callback)");
	const robloxOAuth = oauthId && oauthSecret && publicUrl ? { clientId: oauthId, clientSecret: oauthSecret } : undefined;

	// Sign in with typetorch.dev: on by default (TYPETORCH_CENTRAL_LOGIN=off turns it off). It only actually turns on with
	// an https public URL (http on loopback); otherwise it stays off with a warning and the backend starts as usual.
	let centralLogin: CentralLoginConfig | undefined;
	if (flag(env, "TYPETORCH_CENTRAL_LOGIN", true)) {
		const issuer = originOf(env.TYPETORCH_CENTRAL_LOGIN_ISSUER ?? CENTRAL_LOGIN_ISSUER);
		if (!issuer) throw new Error("TYPETORCH_CENTRAL_LOGIN_ISSUER must be an origin: https://host[:port] (plain http only for localhost / 127.0.0.1), no path");
		const kids = (env.TYPETORCH_CENTRAL_LOGIN_KIDS ?? "")
			.split(",")
			.map((k) => k.trim())
			.filter(Boolean);
		if (kids.some((k) => !/^[\w.-]{1,128}$/.test(k))) throw new Error("TYPETORCH_CENTRAL_LOGIN_KIDS lists key ids (letters, digits, . _ -), comma separated");
		// Optional pins: by default both come from <issuer>/.well-known/typetorch-login.
		const clientId = env.TYPETORCH_ROBLOX_BROKER_CLIENT_ID || undefined;
		if (clientId && !ROBLOX_CLIENT_ID_PATTERN.test(clientId)) throw new Error("TYPETORCH_ROBLOX_BROKER_CLIENT_ID must be a Roblox OAuth client id");
		let discovery: string | undefined;
		if (env.TYPETORCH_ROBLOX_BROKER_DISCOVERY) {
			discovery = discoveryUrlOf(env.TYPETORCH_ROBLOX_BROKER_DISCOVERY);
			const loopbackIssuer = ["localhost", "127.0.0.1", "[::1]"].includes(new URL(issuer).hostname);
			if (!discovery || (!loopbackIssuer && !discovery.startsWith("https:"))) throw new Error("TYPETORCH_ROBLOX_BROKER_DISCOVERY must be an https URL (plain http only for localhost / 127.0.0.1, with a local issuer)");
		}
		const label = (env.TYPETORCH_CENTRAL_LOGIN_LABEL ?? (publicUrl ? new URL(publicUrl).host : "")).replace(/[\x00-\x1f\x7f]/g, "").trim().slice(0, 64);
		if (!publicUrl) warnings.push("Sign in with typetorch.dev is off: set TYPETORCH_PUBLIC_URL (the callback is <public url>/auth/typetorch/callback)");
		else if (!originOf(publicUrl)) warnings.push("Sign in with typetorch.dev is off: TYPETORCH_PUBLIC_URL must be https (plain http only for localhost / 127.0.0.1)");
		else centralLogin = { issuer, label: label || "TypeTorch backend", ...(kids.length ? { kids } : {}), ...(clientId ? { robloxClientId: clientId } : {}), ...(discovery ? { robloxDiscoveryUrl: discovery } : {}) };
	}

	// The explorer: TYPETORCH_WEB_DIR, else web/dist next to src/ (or dist/) when it has been built.
	let webDir: string | undefined;
	if (flag(env, "TYPETORCH_EXPLORER", true)) {
		const dir = resolve(env.TYPETORCH_WEB_DIR ?? fileURLToPath(new URL("../../web/dist", import.meta.url)));
		if (existsSync(resolve(dir, "index.html"))) webDir = dir;
	}

	const geoRaw = (env.TYPETORCH_GEOIP ?? "").trim();
	let geoip: GeoIpConfig;
	if (geoRaw === "") geoip = env.NODE_ENV === "production" ? { mode: "dbip", dir: resolve(dataDir, "geoip") } : { mode: "off" };
	else if (FALSE.includes(geoRaw.toLowerCase())) geoip = { mode: "off" };
	else if (geoRaw.toLowerCase() === "dbip" || TRUE.includes(geoRaw.toLowerCase())) geoip = { mode: "dbip", dir: resolve(dataDir, "geoip") };
	else geoip = { mode: "file", city: resolve(geoRaw), ...(env.TYPETORCH_GEOIP_ASN ? { asn: resolve(env.TYPETORCH_GEOIP_ASN) } : {}) };

	const config: ServerConfig = {
		role,
		ingestRotateSeconds: num(env, "TYPETORCH_INGEST_ROTATE_SECONDS", 5, 1, 300),
		dataDir,
		host,
		port: num(env, "PORT", 8787, 0, 65535),
		parts,
		apiKeys,
		...(adminToken ? { adminToken } : {}),
		...(lookupToken ? { lookupToken } : {}),
		legacyWebViewers,
		tokenLogin: flag(env, "TYPETORCH_TOKEN_LOGIN", true),
		trustProxy,
		sessionMaxMs: num(env, "TYPETORCH_SESSION_MAX_DAYS", 3, 0.01, 90) * 86_400_000,
		mobileTokenDays: Math.min(90, Math.max(30, Math.round(num(env, "TYPETORCH_MOBILE_TOKEN_DAYS", 60, 1, 3650)))),
		mobileTokenMaxDays: 180,
		mobileDevRedirects: parseMobileDevRedirects(env.TYPETORCH_MOBILE_DEV_REDIRECTS),
		migrateAllowPrivate: env.TYPETORCH_MIGRATE_ALLOW_PRIVATE !== undefined && env.TYPETORCH_MIGRATE_ALLOW_PRIVATE !== "" ? /^(1|on|true|yes)$/i.test(env.TYPETORCH_MIGRATE_ALLOW_PRIVATE) : env.NODE_ENV !== "production",
		loginMaxFailures: num(env, "TYPETORCH_LOGIN_MAX_FAILURES", 5, 1, 1000),
		loginWindowMs: num(env, "TYPETORCH_LOGIN_WINDOW_MINUTES", 15, 0.01, 24 * 60) * 60_000,
		liveMaxClients: num(env, "TYPETORCH_LIVE_MAX_CLIENTS", 20, 1, 1000),
		busMaxQueue: num(env, "TYPETORCH_BUS_MAX_QUEUE", 1000, 1, 1_000_000),
		busMaxBytes: num(env, "TYPETORCH_BUS_MAX_BYTES", 8 * 1024 * 1024, 1024, 1024 * 1024 * 1024),
		errorKeepDays: num(env, "TYPETORCH_ERROR_KEEP_DAYS", 30, 1, 3650),
		errorMaxKinds: num(env, "TYPETORCH_ERROR_MAX_KINDS", 5000, 10, 1_000_000),
		deployKeepDays: num(env, "TYPETORCH_DEPLOY_KEEP_DAYS", 365, 1, 3650),
		errorsIpPerMinute: num(env, "TYPETORCH_ERRORS_IP_PER_MINUTE", 1200, 1, 1_000_000),
		errorRowsPerDay: num(env, "TYPETORCH_ERROR_ROWS_PER_DAY", 2_000_000, 1000, 1_000_000_000),
		auditKeepDays: num(env, "TYPETORCH_AUDIT_KEEP_DAYS", 365, 1, 36_500),
		backupDir: resolve(env.TYPETORCH_BACKUP_DIR ?? resolve(dataDir, "backups")),
		backupKeep: num(env, "TYPETORCH_BACKUP_KEEP", 3, 1, 100),
		backupHours: num(env, "TYPETORCH_BACKUP_HOURS", 24, 0, 24 * 365),
		diskWarnFreePercent: num(env, "TYPETORCH_DISK_WARN_PERCENT", 15, 0, 99),
		diskCriticalFreePercent: num(env, "TYPETORCH_DISK_CRITICAL_PERCENT", 5, 0, 99),
		geoip,
		maxBodyBytes: num(env, "TYPETORCH_MAX_BODY", 2 * 1024 * 1024, 1024, 64 * 1024 * 1024),
		maxInflateBytes: num(env, "TYPETORCH_MAX_INFLATE", 16 * 1024 * 1024, 1024, 256 * 1024 * 1024),
		ipPerMinute: num(env, "TYPETORCH_IP_PER_MINUTE", 6000, 1, 1_000_000),
		jobPerMinute: num(env, "TYPETORCH_JOB_PER_MINUTE", 60, 1, 100_000),
		busyBytes: Math.floor(num(env, "TYPETORCH_BUSY_BYTES", 512 * 1024 * 1024, 0, 1024 ** 4)),
		busyRequests: Math.floor(num(env, "TYPETORCH_BUSY_REQUESTS", 256, 0, 100_000)),
		migrateRowsPerSecond: Math.floor(num(env, "TYPETORCH_MIGRATE_ROWS_PER_SECOND", 20_000, 1, 10_000_000)),
		memoryLimit: env.TYPETORCH_MEMORY_LIMIT ?? "400MB",
		threads: num(env, "TYPETORCH_THREADS", 2, 1, 64),
		loadSeconds: num(env, "TYPETORCH_LOAD_SECONDS", 5, 0.2, 3600),
		keepDays: num(env, "TYPETORCH_KEEP_DAYS", 400, 0, 100_000),
		rawKeepDays: num(env, "TYPETORCH_RAW_KEEP_DAYS", 14, 0, 100_000),
		extKeepDays: num(env, "TYPETORCH_EXT_KEEP_DAYS", 0, 0, 100_000),
		compactMb: num(env, "TYPETORCH_COMPACT_MB", 256, 1, 1_000_000),
		queryTimeoutSeconds: num(env, "TYPETORCH_QUERY_TIMEOUT", 60, 1, 3600),
		queryConcurrency: num(env, "TYPETORCH_QUERY_CONCURRENCY", 2, 1, 16),
		fsyncMs: num(env, "TYPETORCH_FSYNC_MS", 1000, 0, 60_000),
		sql: flag(env, "TYPETORCH_SQL", true),
		sqlMemoryLimit: env.TYPETORCH_SQL_MEMORY ?? "256MB",
		handoverSeconds: num(env, "TYPETORCH_HANDOVER_SECONDS", 600, 1, 86_400),
		erasureDeleteLink: flag(env, "TYPETORCH_ERASURE_DELETE_LINK"),
		fleetDb: resolve(env.TYPETORCH_SQLITE ?? resolve(dataDir, "fleet.sqlite")),
		notifyEnabled: flag(env, "TYPETORCH_NOTIFY_ENABLED", true),
		notifyDryRun: flag(env, "TYPETORCH_NOTIFY_DRY_RUN", true),
		notifyRate: num(env, "TYPETORCH_NOTIFY_RATE", 50, 1, 4000),
		notifyClock: env.TYPETORCH_NOTIFY_CLOCK === "utc_day" ? "utc_day" : "rolling24",
		notifyPresenceStaleHours: num(env, "TYPETORCH_NOTIFY_PRESENCE_STALE_HOURS", 6, 1, 168),
		keysRatePerMinute: num(env, "TYPETORCH_KEYS_RATE_PER_MINUTE", 120, 1, 100_000),
		errorDropRules: dropRulesFromEnv(env.TYPETORCH_ERROR_DROP_RULES, warnings),
		supportEvents: env.TYPETORCH_PLAYERS_SUPPORT_EVENTS
			? [...new Set(env.TYPETORCH_PLAYERS_SUPPORT_EVENTS.split(",").map((n) => n.trim()).filter((n) => /^[A-Za-z0-9_.:-]{1,128}$/.test(n)))].slice(0, 64)
			: ["ac_flag", "ac_action", "ac_honeypot", "join", "leave"],
		notifyKindsOff: (env.TYPETORCH_NOTIFY_KINDS_OFF ?? "").split(",").map((k) => k.trim()).filter((k) => /^[a-z0-9_]{1,24}$/.test(k)).slice(0, 64),
		alertWebhookLevels: levels,
		fleetNewJobsPerMinute: num(env, "TYPETORCH_NEW_JOBS_PER_MINUTE", FLEET_NEW_JOBS_PER_MINUTE, 1, 1_000_000),
		runtimeSettings: flag(env, "TYPETORCH_RUNTIME_SETTINGS", true),
		envSet: new Set(Object.keys(env).filter((name) => env[name] !== undefined && env[name] !== "")),
		backendAlerts: alertSettingsFromEnv(env),
		hotfixDrafts: flag(env, "TYPETORCH_HOTFIX_DRAFTS", false),
		warnings,
	};
	// Any rule variable set: the Settings page says the rules come from the environment.
	if (alertEnvNames().some((name) => config.envSet.has(name))) (config.envSet as Set<string>).add(BACKEND_ALERTS_ENV);
	if (adminAllowIps) config.adminAllowIps = adminAllowIps;
	if (trustedProxies) config.trustedProxies = trustedProxies;
	if (cloudflareIps) config.cloudflareIps = cloudflareIps;
	if (robloxOAuth) config.robloxOAuth = robloxOAuth;
	if (publicUrl) config.publicUrl = publicUrl;
	if (centralLogin) config.centralLogin = centralLogin;
	if (webDir) config.webDir = webDir;
	if (queue) {
		if (apiKeys.includes(queue.secretAccessKey) || queue.secretAccessKey === adminToken) throw new Error("TYPETORCH_QUEUE_SECRET_ACCESS_KEY must be the bucket's own secret, not TYPETORCH_API_KEY or TYPETORCH_ADMIN_TOKEN");
		config.queue = queue;
	}
	if (mainUrl) config.mainUrl = mainUrl;
	if (env.ROBLOX_WEBHOOK_SECRET) config.webhookSecret = env.ROBLOX_WEBHOOK_SECRET;
	if (env.OPENCLOUD_API_KEY) config.openCloudKey = env.OPENCLOUD_API_KEY;
	const notifyApiKey = env.OPENCLOUD_NOTIFY_KEY || env.OPENCLOUD_API_KEY;
	if (notifyApiKey) {
		if (apiKeys.includes(notifyApiKey) || notifyApiKey === adminToken) throw new Error("OPENCLOUD_NOTIFY_KEY must be an Open Cloud API key, not TYPETORCH_API_KEY or TYPETORCH_ADMIN_TOKEN");
		if (/^[\x21-\x7e]{16,4096}$/.test(notifyApiKey)) config.notifyApiKey = notifyApiKey;
		else warnings.push("OPENCLOUD_NOTIFY_KEY / OPENCLOUD_API_KEY doesn't look like an Open Cloud API key: notifications only dry-run");
	}
	const observabilityKey = env.OPENCLOUD_OBSERVABILITY_KEY || env.OPENCLOUD_API_KEY;
	if (observabilityKey) {
		if (apiKeys.includes(observabilityKey) || observabilityKey === adminToken) throw new Error("OPENCLOUD_OBSERVABILITY_KEY must be an Open Cloud API key, not TYPETORCH_API_KEY or TYPETORCH_ADMIN_TOKEN");
		if (/^[\x21-\x7e]{16,4096}$/.test(observabilityKey)) config.observabilityKey = observabilityKey;
		else warnings.push("OPENCLOUD_OBSERVABILITY_KEY / OPENCLOUD_API_KEY doesn't look like an Open Cloud API key: Roblox's server logs and sessions are off");
	}
	if (env.TYPETORCH_NOTIFY_KEY) {
		if (!/^[A-Za-z0-9_-]{43}$/.test(env.TYPETORCH_NOTIFY_KEY)) throw new Error("TYPETORCH_NOTIFY_KEY must be 43 characters of base64url (typetorch notify key rotate makes one)");
		config.notifyKey = env.TYPETORCH_NOTIFY_KEY;
	}
	// The instant wake (plans/25) publishes with OPENCLOUD_API_KEY (it needs universe-messaging-service:publish).
	const messagingKey = env.OPENCLOUD_API_KEY;
	if (messagingKey) {
		// Never put the value in an error or a warning.
		if (apiKeys.includes(messagingKey) || messagingKey === adminToken) throw new Error("OPENCLOUD_API_KEY must be an Open Cloud API key, not TYPETORCH_API_KEY or TYPETORCH_ADMIN_TOKEN");
		// It also serves the erasure path, so a value that doesn't look like a key only turns the wake off.
		if (/^[\x21-\x7e]{16,4096}$/.test(messagingKey)) config.messagingKey = messagingKey;
		else warnings.push("OPENCLOUD_API_KEY doesn't look like an Open Cloud API key (16-4096 printable characters, no spaces): remote debug wake is off");
	}
	const mobileDays = env.TYPETORCH_MOBILE_TOKEN_DAYS;
	if (mobileDays && Number(mobileDays) !== config.mobileTokenDays) warnings.push(`TYPETORCH_MOBILE_TOKEN_DAYS is kept between 30 and 90: using ${config.mobileTokenDays}`);
	const maxRaw = env.TYPETORCH_MOBILE_TOKEN_MAX_DAYS;
	config.mobileTokenMaxDays = Math.min(730, Math.max(config.mobileTokenDays, Math.round(num(env, "TYPETORCH_MOBILE_TOKEN_MAX_DAYS", 180, 1, 36500))));
	if (maxRaw && Number(maxRaw) !== config.mobileTokenMaxDays) warnings.push(`TYPETORCH_MOBILE_TOKEN_MAX_DAYS is kept between TYPETORCH_MOBILE_TOKEN_DAYS (${config.mobileTokenDays}) and 730: using ${config.mobileTokenMaxDays}`);
	// Expo Go redirects on a server the internet reaches: allowed, but said at every start.
	if (config.mobileDevRedirects && config.publicUrl && !isPrivateNetworkHost(new URL(config.publicUrl).hostname)) {
		warnings.push(`TYPETORCH_MOBILE_DEV_REDIRECTS is on while TYPETORCH_PUBLIC_URL is public (${new URL(config.publicUrl).host}): the app's sign-in may send its code to Expo Go development servers (read-only role only). Turn it off in production.`);
	}
	if (universe) {
		const u = Number(universe);
		if (!Number.isSafeInteger(u) || u <= 0) throw new Error("TYPETORCH_UNIVERSE_ID must be a positive integer");
		config.universeId = u;
	}
	if (env.TYPETORCH_ALERT_WEBHOOK_URL) config.alertWebhookUrl = env.TYPETORCH_ALERT_WEBHOOK_URL;
	const basinRead = basinReadOf(env, warnings);
	if (basinRead) config.basinRead = basinRead;
	if (format) config.alertWebhookFormat = format as "discord" | "slack" | "json";
	return config;
}

/** What's configured, by name only (for the startup line). */
export function describeConfig(config: ServerConfig): string {
	const yes = (v: unknown) => (v ? "set" : "not set");
	return [
		// Plans/35 C: only named when it isn't the default (one server), so a plain server's startup line is unchanged.
		...(config.role !== "all" ? [`role=${config.role}`, `queue=${config.queue ? `bucket set, prefix ${JSON.stringify(config.queue.prefix)}` : "not set"}`, ...(config.role === "ingest" ? [`main url=${config.mainUrl ?? "not set"}`, `rotate=${config.ingestRotateSeconds} s`] : [])] : []),
		`parts=${[...config.parts].join("+")}`,
		`data=${config.dataDir}`,
		`env tokens=${[config.adminToken ? "admin" : "", config.apiKeys.length ? `fleet${config.apiKeys.length > 1 ? "+previous" : ""}` : "", config.lookupToken ? "lookup" : ""].filter(Boolean).join(",") || "none"}`,
		`explorer=${config.webDir ? "served at /" : "not served"}`,
		`api key login=${config.tokenLogin ? "on" : "off"}`,
		`roblox sign-in=${config.robloxOAuth ? "on" : "off"}`,
		`typetorch.dev login=${config.centralLogin ? `on (issuer ${config.centralLogin.issuer}${config.centralLogin.kids ? `, ${config.centralLogin.kids.length} pinned kid(s)` : ""}${config.centralLogin.robloxClientId || config.centralLogin.robloxDiscoveryUrl ? ", Roblox settings pinned" : `, Roblox client id from the broker, discovery ${["localhost", "127.0.0.1", "[::1]"].includes(new URL(config.centralLogin.issuer).hostname) ? "from the local broker" : "Roblox's own"}`})` : "off"}`,
		`admin allow list=${config.adminAllowIps ? `${config.adminAllowIps.length} rule(s)` : "off"}`,
		`trust proxy=${config.trustProxy || "off"}${config.trustedProxies ? ` (from ${config.trustedProxies.length} proxy rule(s))` : ""}`,
		`cloudflare=${config.cloudflareIps ? "on" : "off"}`,
		`geoip=${config.geoip.mode === "file" ? `file${config.geoip.asn ? " + asn" : ""}` : config.geoip.mode}`,
		`public url=${config.publicUrl ?? "not set"}`,
		`erasure webhook secret=${yes(config.webhookSecret)}`,
		`open cloud key=${yes(config.openCloudKey)}`,
		`messaging key=${yes(config.messagingKey)}`,
		`alert webhook=${yes(config.alertWebhookUrl)}`,
		`duckdb memory_limit=${config.memoryLimit} threads=${config.threads}`,
		`ad-hoc sql=${config.sql ? `on (memory_limit=${config.sqlMemoryLimit})` : "off"}`,
		`backups=${config.backupHours ? `every ${config.backupHours} h, keep ${config.backupKeep}` : "manual only"}`,
		`disk warning=${config.diskWarnFreePercent ? `under ${config.diskWarnFreePercent}% free (critical under ${config.diskCriticalFreePercent}%)` : "off"}`,
	].join(", ");
}

/**
 * TYPETORCH_ROLE and what it needs (plans/35 C). `all` (unset) reads no queue setting: any that is set only gets a
 * warning that it is ignored. `main` and `ingest` need the four bucket settings; `ingest` also TYPETORCH_MAIN_URL.
 * Errors and warnings name variables, never values.
 */
function roleFromEnv(env: Record<string, string | undefined>, warnings: string[]): { role: ServerRole; queue?: QueueConfig; mainUrl?: string } {
	const raw = (env.TYPETORCH_ROLE ?? "all").trim().toLowerCase();
	if (raw !== "all" && raw !== "main" && raw !== "ingest") throw new Error("TYPETORCH_ROLE is all (the default: one server), main or ingest");
	const role = raw as ServerRole;
	const set = QUEUE_ENV.filter((name) => env[name] !== undefined && env[name] !== "");
	if (role === "all") {
		const ignored = [...set, ...(env.TYPETORCH_MAIN_URL ? ["TYPETORCH_MAIN_URL"] : []), ...(env.TYPETORCH_INGEST_ROTATE_SECONDS ? ["TYPETORCH_INGEST_ROTATE_SECONDS"] : [])];
		if (ignored.length) warnings.push(`${ignored.join(", ")} ${ignored.length === 1 ? "is" : "are"} ignored: TYPETORCH_ROLE is all (one server, no queue bucket); set TYPETORCH_ROLE=main or ingest to use several ingest servers`);
		return { role };
	}
	const missing = (["TYPETORCH_QUEUE_BUCKET", "TYPETORCH_QUEUE_ENDPOINT", "TYPETORCH_QUEUE_ACCESS_KEY_ID", "TYPETORCH_QUEUE_SECRET_ACCESS_KEY"] as const).filter((name) => !env[name]);
	if (missing.length) throw new Error(`TYPETORCH_ROLE=${role} needs the queue bucket: set ${missing.join(", ")} (README "Several ingest servers")`);
	const bucket = env.TYPETORCH_QUEUE_BUCKET as string;
	if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket)) throw new Error("TYPETORCH_QUEUE_BUCKET must be a bucket name (3-63 lowercase letters, digits, dots and dashes)");
	const endpoint = originOf(env.TYPETORCH_QUEUE_ENDPOINT as string);
	if (!endpoint) throw new Error("TYPETORCH_QUEUE_ENDPOINT must be an origin: https://host[:port] (plain http only for localhost / 127.0.0.1), no path, e.g. https://<account id>.r2.cloudflarestorage.com");
	const accessKeyId = env.TYPETORCH_QUEUE_ACCESS_KEY_ID as string;
	const secretAccessKey = env.TYPETORCH_QUEUE_SECRET_ACCESS_KEY as string;
	if (!/^[\x21-\x7e]{4,256}$/.test(accessKeyId)) throw new Error("TYPETORCH_QUEUE_ACCESS_KEY_ID must be 4-256 printable characters, no spaces");
	if (!/^[\x21-\x7e]{8,512}$/.test(secretAccessKey)) throw new Error("TYPETORCH_QUEUE_SECRET_ACCESS_KEY must be 8-512 printable characters, no spaces");
	const prefix = env.TYPETORCH_QUEUE_PREFIX ?? "incoming/";
	if (prefix !== "" && (prefix.length > 200 || !/^([A-Za-z0-9_.-]+\/)+$/.test(prefix) || prefix.split("/").some((part) => part === "." || part === ".."))) {
		throw new Error('TYPETORCH_QUEUE_PREFIX must be empty or folder names ending in "/" (letters, digits, _ . -), e.g. incoming/');
	}
	const region = env.TYPETORCH_QUEUE_REGION;
	if (region !== undefined && region !== "" && !/^[a-z0-9-]{1,32}$/.test(region)) throw new Error("TYPETORCH_QUEUE_REGION must be a region name, e.g. auto or us-east-1");
	const queue: QueueConfig = { bucket, endpoint, accessKeyId, secretAccessKey, prefix, ...(region ? { region } : {}) };
	let mainUrl: string | undefined;
	if (role === "ingest") {
		if (!env.TYPETORCH_MAIN_URL) throw new Error("TYPETORCH_ROLE=ingest needs TYPETORCH_MAIN_URL: the main server's address (the erased pids are pulled from it)");
		mainUrl = originOf(env.TYPETORCH_MAIN_URL.replace(/\/+$/, ""));
		if (!mainUrl) throw new Error("TYPETORCH_MAIN_URL must be an origin: https://host[:port] (plain http only for localhost / 127.0.0.1), no path");
	} else if (env.TYPETORCH_MAIN_URL) warnings.push("TYPETORCH_MAIN_URL is ignored: only ingest nodes use it");
	return { role, queue, ...(mainUrl ? { mainUrl } : {}) };
}

/** TYPETORCH_ERROR_DROP_RULES: `["message contains \"mesh\"", ...]` or `[{ "id": "mesh", "expr": "...", "on": true }]`. Bad -> none, and a warning. */
function dropRulesFromEnv(raw: string | undefined, warnings: string[]): ErrorDropRule[] {
	if (!raw || !raw.trim()) return [];
	try {
		const parsed = JSON.parse(raw) as unknown;
		const list = Array.isArray(parsed) ? parsed.map((r, i) => (typeof r === "string" ? { id: `env${i + 1}`, expr: r, on: true } : r)) : parsed;
		const disabled: { id: string; why: string }[] = [];
		const rules = checkDropRules(list, { disabled });
		for (const d of disabled) warnings.push(`TYPETORCH_ERROR_DROP_RULES: rule ${d.id} is switched off: ${d.why}`);
		return rules;
	} catch (error) {
		warnings.push(`TYPETORCH_ERROR_DROP_RULES is ignored: ${(error as Error).message.slice(0, 200)}`);
		return [];
	}
}
