/**
 * The TypeTorch backend: analytics (DuckDB), the fleet API (SQLite), error logs, the event bus, the explorer, in one
 * process. Callers are users and API keys with roles; each route needs one permission (server/permissions.ts, auth.ts).
 *
 *   game routes (API key)
 *   POST /v1/ingest                 gzip JSON { events, recordings, identities? } -> 202 after the raw write
 *   POST /v1/errors                 { j, errors: [{ fp, template, stack?, count, firstAt, lastAt, branch, build, realm, pids }] }
 *   POST /v1/identity               { identities: [{ pid, uid, t }] } (Basin games, via the fleet API's url)
 *   POST /v1/fleet/heartbeat | report | alert | closing | deploy | bundle   (fleet/http.ts; bundle: kernel 0.5.3 debug bundles)
 *   POST /v1/fleet/audit            a run_luau decision (fleet/audit.ts) -> the audit log as `fleet.run_luau`; 8 KB, 60/min per JobId
 *   POST /v1/notify/intents | opened | played   experience notifications (plans/29, src/notify/routes.ts)
 *
 *   admin routes (admin token as Bearer, or the explorer's session cookie); the `web` role gets the game-data reads (GET,
 *   plus the query and SQL POSTs), never a change (every other POST / PUT / PATCH is refused by method) and never the
 *   server's own configuration: the settings file, storage, the runtime settings, the access list, the debug audit
 *   POST /v1/query/<name>           { filters, options } -> { result }        GET /v1/queries
 *        (experiment-players, funnel-players, monetization-players, monetization-purchases and churn get UserIds and cached Roblox names joined in, erased players left out;
 *        churn also each player's notification opt-in for owners)
 *   GET  /v1/rollups/<daily|players|player_days|edges>?from=&to=&pid=&limit=   (from / to: dates, or unix ms / ISO instants)
 *   POST /v1/sql                    { sql, limit? }: one read-only SELECT
 *   GET  /v1/recordings/<sid>/frame.png | sheet.png | ui | ui-lint | summary, GET /v1/recordings/ui-lint, POST /v1/mcp
 *        replays for agents: frames of the recorded UI, the UI lint, an MCP server (agent-replays.ts; read-only, web too)
 *   GET  /v1/storage                bytes and files per part of the data folder
 *   GET  /v1/settings               live dials from data/settings.json
 *   GET  /v1/identity?pid=|uid=|name=  pid <-> UserId (name: a Roblox username); POST /v1/identity/backfill
 *   GET  /v1/identity/resolve?pid=a,b|uid=1,2  pid <-> UserId in bulk (<= 100); admin, or the lookup token (its only route)
 *   GET  /v1/identity/<pid>/profile  the pid's UserId and its Roblox name, display name and avatar (server-side, cached)
 *   GET  /v1/place                  the game's name, live players and icon (TYPETORCH_UNIVERSE_ID, else the fleet's PlaceId; cached 60 s)
 *   GET  /v1/roblox/products        game pass / developer product names, prices and icons (?gamepass=1,2&product=3; <= 50 ids; cached 1 h)
 *   GET  /v1/roblox/servers/<job>/logs?severity=a,b&search=&order=asc&pageToken=&placeId=&placeVersion=
 *   GET  /v1/roblox/observability                     Roblox Observability: whether the sync runs, its last problem, counts
 *   POST /v1/roblox/observability/sync                one sync now (settings:write)
 *   GET  /v1/roblox/servers/status?jobs=a,b           Roblox's stored status of gone servers (crashed, out_of_memory, ...)
 *   GET  /v1/roblox/servers/<job>/sessions            Roblox's play sessions on one server (FPS, memory, exit reason)
 *   GET  /v1/roblox/sessions?sids=a,b                 the Roblox sessions matched to our sessions
 *   GET  /v1/roblox/sessions/<id>/logs?severity=&search=&order=&pageToken=   one session's client logs (sensitive:read)
 *   GET  /v1/roblox/crash-dumps?artifact=&branch=&job=&hours=&limit=   Roblox's crash dumps tied to our builds and servers
 *   GET  /v1/roblox/crash-dumps/builds?hours=        crashes per build ("build X crashed N servers")
 *   GET  /v1/roblox/crash-dumps/<dumpId>             one dump with its full JSON (sensitive:read)
 *   POST /v1/roblox/crash-dumps/sync                 one crash dump sync now (settings:write)
 *                                   the errors and warnings Roblox kept for one game server (Open Cloud server management;
 *                                   OPENCLOUD_API_KEY with universe:read and TYPETORCH_UNIVERSE_ID; the place and version
 *                                   come from the server's heartbeats, the query can name them; cached 20 s)
 *   GET  /v1/roblox/analytics/acquisition?days=7|14|28  Creator Hub's play-through rate, impressions and qualified plays
 *                                   from Roblox's Analytics Query API (OPENCLOUD_API_KEY with universe.analytics:read
 *                                   and TYPETORCH_UNIVERSE_ID; cached 1 h)
 *   GET  /v1/errors?window=..       error kinds with counts, players, sparkline;  GET /v1/errors/<fp>: one kind;
 *        GET /v1/errors/<fp>/players: the players who hit it (at most 200)
 *   GET  /v1/players/<pid>/errors?window=..  the error kinds one player hit (at most 200), most occurrences first
 *   GET  /v1/players/<pid>/bans[?fresh=1]   the player's Roblox bans (Open Cloud user restrictions): current + history
 *   POST /v1/players/<pid>/ban | /unban     admins: ban or unban them in the whole experience (audited; player-bans.ts)
 *   GET  /v1/servers/<job>/errors?window=..  the error kinds one game server reported (at most 200)
 *   GET  /v1/saved-queries[/<id>]   the Query page's saved queries; POST, PATCH /<id>, DELETE /<id> for admins (saved-queries.ts)
 *   GET  /v1/experiments/<key>/players?variant=&from=&to=|window=&limit=..  the players in one experiment (at most 200):
 *        variant, random or forced, assigned / first / last seen, UserId and Roblox name (experiment-players.ts)
 *   POST /v1/experiments/<key>/change  owners: start / stop / split / settle / clear checked, audited, and answered with
 *        the signed `typetorch experiment ...` command that applies it (experiment-change.ts; never applied here)
 *   GET  /v1/experiments            the experiment overrides this server knows (data/settings.json: active, weights,
 *        variant per experiment; nothing else from the file), or none
 *   GET  /v1/live?topics=..         Server-Sent Events of the event bus (server/live.ts)
 *   GET  /v1/fleet/servers | servers/<job>/metrics | reports | alerts | stream;  POST /v1/fleet/alerts/<id>/ack
 *   GET  /v1/fleet/servers/<job>/bundles | bundles/<id>   debug bundles (the web role reads them without playerLogs)
 *   GET  /v1/fleet/servers/<job>;  POST .../watch | .../commands;  GET .../commands/<id>;  GET /v1/fleet/debug/audit
 *        remote debug (plans/25, fleet/remote-debug-http.ts; the game side: GET /v1/fleet/commands, POST /v1/fleet/results
 *        with the API key)
 *   GET  /v1/access (the CLI's last owner list), PUT /v1/access (deprecated: answers { ok, ignored } and changes nothing)
 *   POST /v1/erasure                Roblox Right to Erasure webhook (signed), or { pid | pids } with the admin token
 *   POST /v1/notify/user/reset-rev { uid }   (owners) clear one player's intent / prefs revs (security audit 2026-12-06)
 *   GET|PUT /v1/notify/config, GET /v1/notify/status | user | recent | users, PUT /v1/notify/keys, POST /v1/notify/test | send   (owners;
 *                                   experience notifications, plans/29: the pushed config, the queue, the signing keys, sends)
 *   GET|POST /v1/admin/keys, PATCH|DELETE /v1/admin/keys/<id>, POST /v1/admin/keys/<id>/regenerate   keys in groups (plans/31, plans/38, server/keys.ts; the secret only in the POST answers)
 *   GET  /v1/players/by-uid/<uid>/events | summary   one player's support rows (plans/31; a `players:read` key or an admin;
 *                                   pids from identities, the event names in `players.supportEvents` unless admin; audited)
 *
 *   GET|POST /v1/admin/roles, PATCH|DELETE /v1/admin/roles/<name>, GET|POST /v1/admin/users,
 *   PATCH|DELETE /v1/admin/users/<userId>, GET /v1/admin/permissions   roles and users (plans/38, server/roles.ts)
 *
 *   permissions (plans/38, server/permissions.ts): every caller (API keys, sessions, mobile app tokens)
 *   holds its groups' permissions; each route needs one (ROUTES), checked by `authorize` before any handler; outside it
 *   403 { error, need }; `keys.ratePerMinute` per named key.
 *   GET  /v1/admin/settings         runtime settings (server/runtime-settings.ts): values, sources, bounds, audit; secrets as set/not set
 *   PATCH /v1/admin/settings        { key: value | null } (null = back to the environment), applied at once; lockout guards
 *   POST /v1/admin/settings/test-alert   one test alert through the current webhook (3 a minute)
 *   GET  /v1/admin/alert-rules       the backend alert rules' state (src/alerts): ok, waiting, firing, off (admin)
 *   GET  /v1/admin/stats?window=1m|5m|15m|1h   server metrics (server/metrics.ts): requests, queries, inserts per second,
 *                                   latency percentiles, memory, CPU, per route group (the explorer's Backend stats page),
 *                                   `ingest` { busy, inflight, lastBusyAt } (plans/35 D, server/busy.ts)
 *   GET  /v1/admin/export/manifest | rows | hash | fleet | erased   the export API (plans/35 A, server/export.ts):
 *                                   data:manage; one at a time
 *   GET|POST /v1/admin/migrate      the migration job (plans/35 A, server/migrate.ts): status; start / pause / resume / cancel
 *
 *   open
 *   GET  /healthz                   { ok }; with the admin token: loader lag, memory, counts, bus
 *   GET  /openapi.json | /docs | /llms.txt   the OpenAPI spec, Swagger UI over it, llms.txt (openapi.ts; the allow list's addresses)
 *   GET  /v1/auth/check             which role the credentials have and which parts run (no side effects); 401 says which logins are on;
 *                                   both carry `dashboard` (the typetorch.dev broker's origin) while that login is on
 *   POST /v1/auth/login | logout    explorer session by pasting an API key that reads (the API key login)
 *   GET  /v1/auth/roblox/start | callback   Sign in with Roblox (users only)
 *   Sign in with typetorch.dev (TYPETORCH_CENTRAL_LOGIN=on, else 404; plans typetorch-dev-login):
 *   GET  /auth/typetorch/start | callback   the broker login (users: their roles)
 *   POST /auth/device, GET /auth/bless/challenge, GET /auth/bless, GET|PUT /v1/access/keys, GET /v1/admin/devices,
 *   DELETE /v1/admin/devices/<id>   410 blessing_removed (browser blessing was removed)
 *   Mobile app (README "Mobile app"; mobile-tokens.ts): `ttm_` Bearer tokens with the roles of their sign-in
 *   GET  /auth/mobile/start?redirect_uri=typetorch://..&state=&code_challenge=&code_challenge_method=S256&device=
 *                                   the app's sign-in in the phone's browser (through the login above), then
 *   GET | POST /auth/mobile/consent the consent page; Continue -> redirect_uri?code=&state= (one-time, 60 s)
 *   POST /v1/auth/mobile/token      { code, code_verifier } or an API key that reads as Bearer + { device } -> { token, id, expiresAt, role, user }
 *   POST /v1/auth/mobile/refresh | logout   (a mobile token) a new token, the old one revoked | revoke this one
 *   GET  /v1/auth/mobile/tokens, DELETE /v1/auth/mobile/tokens/<id>   admin: all; web: its own
 *   GET  /api/typetorch/challenge/<token>   the origin challenge, only while a report is pending
 *   POST /v1/central/report         access:manage
 *   GET  /                          the built explorer (web/dist) and its files
 *
 * The explorer calls /api/<route> (its dev proxy's prefix); the backend takes that prefix off, so one build works both ways.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { EventBus } from "../bus.ts";
import { ErrorInputError, parseErrorBatch } from "../errors/parse.ts";
import { compileDropExpr, DropRuleError, ErrorDropper, type ErrorDropRule } from "../errors/drop-rules.ts";
import { handleErrorReads, handlePlayerErrors, handleServerErrors, type PlayerIdentity } from "../errors/http.ts";
import { ExperimentPlayersInput, parseExperimentPlayers } from "./experiment-players.ts";
import { CHANGE_BODY_MAX, EXPERIMENT_NAME, ExperimentChangeInput, parseChange, prepareChange, type ChangeRequest, type PreparedChange } from "./experiment-change.ts";
import type { ExperimentPlayersResult } from "../queries/experiment.ts";
import type { FunnelPlayersResult } from "../queries/funnel.ts";
import type { MonetizationPlayersResult, MonetizationPurchasesResult } from "../queries/monetization.ts";
import type { ChurnResult } from "../queries/churn.ts";
import type { FeedbackListResult } from "../queries/feedback.ts";
import { ErrorQueueFull, ErrorStore } from "../errors/store.ts";
import { DAY_MS } from "../sql/dialect.ts";
import { normalizeFilters, rollupDays } from "../sql/filters.ts";
import { dataLayout, dayFiles, pathLit } from "../duckdb/layout.ts";
import { DataFolderLocked } from "../duckdb/lock.ts";
import { openSqlite } from "../fleet/db.ts";
import { IdentityStore, parseIdentities, parseUid, PID_PATTERN } from "../fleet/identity.ts";
import { GeoLocator } from "../fleet/geo.ts";
import { FLEET_AUDIT_ACTION, FLEET_AUDIT_BODY_MAX, FLEET_AUDIT_PER_JOB_MINUTE, FLEET_AUDIT_PER_KEY_MINUTE, FleetAuditInputError, auditOutcomeOf, fleetAuditDetails, parseFleetAudit } from "../fleet/audit.ts";
import { FLEET_LIMITS, handleFleet, NewJobLimiter } from "../fleet/http.ts";
import { createNotifier, type Notifier } from "../fleet/notify.ts";
import { FleetService, type Alert } from "../fleet/service.ts";
import { EXEC_PER_MINUTE, RemoteDebugHub, type Caller } from "../fleet/remote-debug.ts";
import { handleRemoteDebug, isRemoteDebugPath } from "../fleet/remote-debug-http.ts";
import { ExecAuditStore, type ExecQueued } from "../fleet/exec-audit.ts";
import { RemoteDebugWaker } from "../fleet/remote-debug-wake.ts";
import { LiveDebugHub } from "../fleet/live-debug.ts";
import { handleLiveDebug, isLiveDebugPath, STREAM_POSTS_PER_MINUTE } from "../fleet/live-debug-http.ts";
import { describeQueries, isQueryName, renderQuery } from "../queries/index.ts";
import { createAgentReplays, isAgentReplayPath } from "./agent-replays.ts";
import { ALERT_TICK_MS, BackendAlerts, diskOf } from "../alerts/evaluator.ts";
import { runtimeName, serve, type Served } from "../runtime.ts";
import { validateSettings } from "../settings.ts";
import { BatchShapeError, validateBatch } from "../validate.ts";
import { PACKAGE } from "../version.ts";
import { AccessStore } from "./access.ts";
import { ENV_KEYS, KEEP_OLD_MAX_HOURS, KeyError, KeyStore, type CallerKey, type EnvOrigin } from "./keys.ts";
import { metaGet, metaSet, parseUserId, RoleError, RoleStore, UserStore, type UserInfo } from "./roles.ts";
import { can, holdsAdmin, isPermission, legacyRole, PERMISSION_INFO, PERMISSIONS, pathRules, ROUTES, ruleFor, READ_ONLY_PERMISSIONS, type Permission, type RouteRule } from "./permissions.ts";
import { NAMES_MAX } from "../queries/player-support.ts";
import { ANONYMOUS, AUDIT_PAGE_MAX, AuditLog, actorOfUser, routeAction, settingChanges, type AuditActor, type AuditOutcome, type AuditRole, type AuditVia } from "./audit.ts";
import { BackupError, Backups } from "./backup.ts";
import { Auth, CSRF_HEADER, SESSION_COOKIE, Sessions, cookieMutationProblem, isHttps, originProblem, type AccessRole, type Principal, type SessionUser, type SignedIn } from "./auth.ts";
import { MOBILE_ID_PATTERN, MOBILE_REFRESHED, MobileTokenError, MobileTokens, deviceName, sameUser, viewOf, type MobileTokenRecord, type MobileUser } from "./mobile-tokens.ts";
import { MobilePush, MobilePushError, type ExpoMessage } from "./mobile-push.ts";
import { CcuHistory, IconCache, LastHourCache, lastHourOf, milestoneBody, seriesMinutes, utcMidnight } from "./mobile-live.ts";
import { MobileHealth } from "./mobile-health.ts";
import { MobileMetrics, parseMetricsParam } from "./mobile-metrics.ts";
import type { SessionTimeResult } from "../queries/session-time.ts";
import { mobileDevRedirectAllowed, type ServerConfig } from "./config.ts";
import { DiskWatch, type DiskUsage } from "./disk.ts";
import { logErasure, lookupPid, parseErasureBody, verifyRobloxSignature } from "./erasure.ts";
import { API_CSP, EXPLORER_CSP, FailureLimiter, RateLimiter, bearer, clearCookie, clientIp, json, readCapped, readCookie, setCookie, tokenIn, tooMany, withSecurityHeaders } from "./http.ts";
import { ipAllowed } from "./ipfilter.ts";
import { backfillIdentities } from "./identities.ts";
import { LiveHub } from "./live.ts";
import { meterSqlite, parseStatsWindow, ServerMetrics, STATS_WINDOWS } from "./metrics.ts";
import { INTENTS_BODY_MAX, NotifyService, SMALL_BODY_MAX, parseOptinCursor, type OptinUser, type Reply } from "../notify/routes.ts";
import { NOTIFY_HOURS_PIDS_MAX, type NotifyHoursResult } from "../queries/notify-hours.ts";
import { OPTIN_STATES, type OptinCursor, type OptinState } from "../notify/store.ts";
import { CONFIG_BODY_MAX } from "../notify/config.ts";
import type { Device, EventRow } from "../schema.ts";
import { DOCS_CSP, SWAGGER_INIT, llmsTxt, openApiSpec, swaggerPage } from "./openapi.ts";
import { OAuthError, RobloxOAuth } from "./roblox-oauth.ts";
import { CentralLogin } from "./central-login.ts";
import { CentralReporter, type ReportResult } from "./central-report.ts";
import { InstanceKey } from "./instance-key.ts";
import { RobloxPlace } from "./roblox-place.ts";
import { MAX_PRODUCT_IDS, parseIdList, RobloxProducts } from "./roblox-products.ts";
import { BAN_BODY_MAX, BanInputError, forViewer, parseBan, parseUnban, PlayerBansError, PlayerBansReader } from "./player-bans.ts";
import { RobloxServers, RobloxServersError, SEARCH_MAX, SEVERITY_PATTERN } from "./roblox-servers.ts";
import { RobloxObservability } from "./roblox-observability.ts";
import { CrashDumps } from "./crash-dumps.ts";
import { DRAFT_STATUSES, HotfixDraftError, HotfixDrafts, type DraftStatus } from "./hotfix-drafts.ts";
import type { JobSessionsResult } from "../queries/job-sessions.ts";
import { ACQUISITION_DAYS, OFF_MESSAGE as ANALYTICS_OFF, RobloxAnalytics, RobloxAnalyticsError } from "./roblox-analytics.ts";
import { RobloxProfiles, USERNAME_SEARCH } from "./roblox-profiles.ts";
import { ENV_ONLY, RuntimeSettings, SETTINGS, SETTINGS_BODY_MAX, SettingsError, settingPermission, touchedSettings, type SettingsActor } from "./runtime-settings.ts";
import { SqlInputError, SqlSandbox } from "./sql.ts";
import { handleSavedQueries, SavedQueryStore, WRITES_PER_MINUTE as SAVED_QUERY_WRITES_PER_MINUTE } from "./saved-queries.ts";
import { StaticSite } from "./static.ts";
import { measureStorage, type StorageReport } from "./storage.ts";
import type { BackendBus, BackendTopics } from "./topics.ts";
import { RawLogClosed } from "./raw.ts";
import { Warehouse } from "./warehouse.ts";
import { LiveEventError, LiveEventStore, signCommands, signedViewOf, syncOf, type SignedView } from "./live-events.ts";
import { AFTER_DAYS_MAX, WEEKS_MAX, buildLiftReport, planLiftWindows, type LiftReport } from "./live-event-lift.ts";
import { getDataStoreEntry } from "../opencloud.ts";
import { MapStore } from "../maps/store.ts";
import { MapsRoutes } from "./maps.ts";
import { AnimStore, animStore, installAnimStore } from "../anims/store.ts";
import { ImageStore, imageStore, installImageStore } from "../images/store.ts";
import { handleAssets, isAssetsPath, startAnimPass } from "./assets.ts";
import type { MapPositionsResult } from "../queries/maps.ts";
import type { LiveEventLiftResult } from "../queries/live-event-lift.ts";
import { GeoIpUpdater } from "./geoip.ts";
import { IngestBusy } from "./busy.ts";
import { MainQueue, s3Bucket, type QueueBucket, type QueueStats } from "./queue.ts";
import { ExportApi } from "./export.ts";
import { MigrateError, Migration, type StartBody } from "./migrate.ts";
import { checkPublicUrl } from "./safe-fetch.ts";

export interface AppOptions {
	clock?: () => number;
	log?: (line: string) => void;
	/** Don't start the loader / nightly / sweep timers, nor the image resolver's (tests drive them). */
	manualJobs?: boolean;
	/** The fetch for outgoing calls: Open Cloud, the alert webhook, Roblox sign-in, Roblox profiles. */
	fetch?: typeof fetch;
	/** Host name -> addresses for the public-address checks of operator URLs (alert webhook, migrate); default: system DNS. */
	resolve?: (host: string) => Promise<string[]>;
	backend?: "bun" | "node";
	/** The server can't go on (it gave up waiting for the data folder): main.ts shuts down and exits 1. */
	onFatal?: (error: Error) => void;
	/** How often a server in handover tries to open DuckDB again, ms (default 1000). */
	handoverRetryMs?: number;
	/** The wait between origin report polls while the typetorch.dev challenge runs (tests pass a fast one). */
	reportSleep?: (ms: number) => Promise<void>;
	/** Reads the data disk's free and total bytes (server/disk.ts; tests pass a fake). */
	diskUsage?: (path: string) => DiskUsage | null;
	/** The map export's waits (tests pass fast ones; maps/store.ts); the animation pass uses the same. */
	mapExport?: { sleep?: (ms: number) => Promise<void>; pollMs?: number; retryDelayMs?: number };
	/** The migration job's knobs (tests: small pages, no waits; server/migrate.ts). */
	migrate?: Partial<Pick<import("./migrate.ts").MigrationOptions, "pageSize" | "mergeRows" | "quietMs" | "pollMs" | "queryWaitMs" | "sleep" | "onPage" | "tries" | "basin" | "checkUrl">>;
	/** Seconds between the event streams' keep-alive pings, which also re-check the caller (default 15; tests pass a short one). */
	ssePingSeconds?: number;
	/** Plans/35 C (TYPETORCH_ROLE=main): the queue bucket (default: Bun's S3Client on TYPETORCH_QUEUE_*), and how long it must fail before the alert. */
	queue?: { bucket?: QueueBucket; downAfterMs?: number };
}

/**
 * `ready`: everything runs. `handover`: another process (the previous container of a rolling deploy) still holds the data
 * folder's DuckDB files: the fleet, error logs, auth and the explorer work, analytics routes answer 503 + Retry-After, and
 * DuckDB is tried again every second. `failed`: gave up waiting (analytics stays 503; main.ts exits). `stopping`: stop()
 * ran (every request answers 503 + Retry-After while the running ones finish).
 */
export type ServerState = "ready" | "handover" | "failed" | "stopping";

export interface App {
	readonly port: number;
	readonly state: ServerState;
	/** The analytics warehouse; undefined when the part is off, or in handover until DuckDB is open. */
	readonly warehouse?: Warehouse;
	readonly fleet?: FleetService;
	/** Game server locations: the address lookups (fleet/geo.ts) and the database's loader / downloader (server/geoip.ts). */
	readonly geo: GeoLocator;
	readonly geoip: GeoIpUpdater;
	/** The alert webhook sender (always there; it skips alerts while no webhook URL is set). */
	readonly notifier: Notifier;
	/** The runtime settings (the explorer's Settings page): current values over the environment's. */
	readonly settings: RuntimeSettings;
	readonly bus: BackendBus;
	readonly errors: ErrorStore;
	readonly access: AccessStore;
	readonly live: LiveHub;
	/** Server metrics (GET /v1/admin/stats): requests, queries, inserts, latency, memory. */
	readonly metrics: ServerMetrics;
	/** Backend alerts (src/alerts): rules over the backend's own data. Undefined without the fleet part (its alert store). */
	readonly backendAlerts?: BackendAlerts;
	/** The mobile app's push registrations and the Expo sender (server/mobile-push.ts). */
	readonly mobilePush: MobilePush;
	/** Who did what on the admin side (server/audit.ts; GET /v1/admin/audit). */
	readonly audit: AuditLog;
	/** Local backups and the download (server/backup.ts). */
	readonly backups: Backups;
	/** Exported map geometry and the export (plans/33; maps/store.ts). */
	readonly maps: MapStore;
	/** Roblox images for the textured maps and replays (plans/36 phase 5; images/store.ts). */
	readonly images: ImageStore;
	/** Animation clips for the replays (plans/36 "The clips"; anims/store.ts). */
	readonly anims: AnimStore;
	/** The data disk's free space and its warning level (server/disk.ts). */
	readonly disk: DiskWatch;
	/** Plans/25: remote debug (watches, commands, answers in memory). Undefined without the fleet part. */
	readonly remoteDebug?: RemoteDebugHub;
	/** Plans/25 "Instant wake": the wake publisher (off without OPENCLOUD_API_KEY and TYPETORCH_UNIVERSE_ID). */
	readonly waker?: RemoteDebugWaker;
	/** Plans/34: game declarations, streams and the live map watch (memory only). Undefined without the fleet part. */
	readonly liveDebug?: LiveDebugHub;
	/** Plans/29: experience notifications (notify.db, the planner, the sender, the signing keys). */
	readonly notify: NotifyService;
	/**
	 * Roblox's game server crash dumps tied to our builds (server/crash-dumps.ts). `latestForArtifact` is what a hotfix
	 * draft reads: one build's latest crashes with their full dumps.
	 */
	readonly crashDumps: CrashDumps;
	/** Plans/35 A: the migration job (pulls an old server's history through its export API). */
	readonly migration: Migration;
	/** Plans/35 D: the busy 503's counters. */
	readonly busy: IngestBusy;
	/** Plans/35 C: the queue bucket's consumer (TYPETORCH_ROLE=main only). */
	readonly queue?: MainQueue;
	/** Explorer sessions open right now. */
	sessionCount(): number;
	/** The explorer's session store (tests make sessions directly, e.g. a viewer's without Roblox in the loop). */
	readonly sessions: Sessions;
	/** Sign in with typetorch.dev (TYPETORCH_CENTRAL_LOGIN=on): this backend's fingerprint and the origin report. */
	readonly central?: { readonly fingerprint: string; report(): Promise<ReportResult> };
	handle(req: Request, ip?: string): Promise<Response>;
	/** One loader tick. */
	load(): Promise<{ files: number; rows: number }>;
	nightly(): Promise<{ days: string[]; pruned: number; compacted: boolean }>;
	/** One scheduled-backup check (tests drive it): a local backup when one is due. */
	backupTick(): Promise<void>;
	/** One disk check (tests drive it): the level, and the `disk_low` alert when it got worse. */
	diskTick(): Promise<void>;
	stop(): Promise<void>;
}

const LIVE_DIALS = ["flushSeconds", "recordShare", "techEvery", "experiments"] as const;
/** POST /v1/errors: smaller than ingest (a batch is a few hundred items at most). */
const ERRORS_MAX_BODY = 512 * 1024;
const ERRORS_MAX_INFLATE = 2 * 1024 * 1024;
/** The OAuth state cookie. */
/** The answer to the web role on a route that changes something or is for owners. */
const READ_ONLY = "read-only access: your roles don't allow this";
/** The answer to the lookup token anywhere but GET /v1/identity/resolve. */
const LOOKUP_ONLY = "a lookup key only reaches GET /v1/identity/resolve";
/** GET /v1/identity/resolve: pids and UserIds per request, and requests per address per minute. */
const RESOLVE_MAX = 100;
const RESOLVE_PER_MINUTE = 60;
/**
 * The only non-GET routes the web role may call: the two read-only query routes (a POST body carries the filters / the
 * SELECT; nothing changes). Every other POST / PUT / PATCH / DELETE is refused to that role before any handler runs.
 */
const WEB_POST_ALLOWED = /^\/v1\/(query\/[A-Za-z-]+|sql|mcp)$/;
const READ_METHODS = new Set(["GET", "HEAD"]);
/** POST /v1/players/<pid>/ban and /unban a minute: per address, and for the whole server. */
const BAN_WRITES_PER_MINUTE = 10;
const BAN_WRITES_ALL_PER_MINUTE = 30;
const BAN_ROUTE = /^\/v1\/players\/([^/]+)\/(ban|unban)$/;
const OAUTH_COOKIE = "tt_oauth";
const OAUTH_PATH = "/v1/auth/roblox";
/** Sign in with typetorch.dev: its routes and its short-lived state cookie (path-scoped like the Roblox one). */
const CENTRAL_PATH = "/auth/typetorch";
const CENTRAL_COOKIE = "tt_central";
/** The mobile app's sign-in in the phone's browser: its routes, its pending-login cookie and its limits. */
const MOBILE_PATH = "/auth/mobile";
const MOBILE_COOKIE = "tt_mobile";
const MOBILE_PENDING_MS = 10 * 60_000;
const MOBILE_CODE_MS = 60_000;
const MOBILE_PENDING_MAX = 500;
const MOBILE_PENDING_PER_IP = 5;
const MOBILE_CODES_MAX = 500;
/** The consent page loads nothing; its form posts here and its answer redirects to the app's scheme. */
const MOBILE_CONSENT_CSP = "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' typetorch: exp: exps:; frame-ancestors 'none'; base-uri 'none'";
const FLEET_GAME_ROUTES = new Set(Object.keys(FLEET_LIMITS));
/** POST /v1/errors per JobId per minute (the kernel sends at most 6). */
const ERROR_JOB_PER_MINUTE = 30;
/** How long an error sender (JobId) stays known after its last accepted batch. */
const ERROR_SENDER_TTL_MS = 3_600_000;
const ERROR_SENDERS_MAX = 50_000;
/** Wrong API keys per address inside the login window before wrong keys get 429. */
const GAME_KEY_MAX_FAILURES = 30;
/** Test alerts from the Settings page per minute (they reach a third-party webhook). */
const TEST_ALERTS_PER_MINUTE = 3;
/** GET /v1/identity/<pid>/profile per address per minute (the Roblox lookups behind it have their own global cap). */
const PROFILE_PER_MINUTE = 120;
/** Uncached Roblox names one error/experiment/funnel -> players read looks up in the background (the profile cache's caps still apply). */
const PLAYER_NAME_WARM = 8;
/** POST /v1/notify/intents | opened | played per address per minute (on top of the ingest limit per address). */
const NOTIFY_IP_PER_MINUTE = 6000;
/** POST /v1/notify/test | send, PUT config / keys per minute (owners). */
const NOTIFY_ADMIN_PER_MINUTE = 30;
/** GET /v1/notify/users?format=csv per owner per minute, and the rows one export holds at most. */
const NOTIFY_EXPORT_PER_MINUTE = 6;
const NOTIFY_CSV_MAX = 10_000;
/** A CSV cell: quoted when it needs it; a leading = + - @ is defused (a spreadsheet would run it as a formula). */
function csvCell(text: string): string {
	const safe = /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
	return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}
/** Backups: downloads and "back up now" per minute (each one copies the data folder). */
const BACKUPS_PER_MINUTE = 2;
/** How often the backup schedule is checked. */
const BACKUP_CHECK_MS = 10 * 60_000;
/** Handover: DuckDB is tried again this often, a warning is logged this often while waiting. */
const HANDOVER_RETRY_MS = 1000;
const HANDOVER_WARN_MS = 60_000;
/** Retry-After (s) on the 503s of a handover or a stop: the next server is up within seconds. */
const RETRY_AFTER_SECONDS = 5;
/** stop(): how long requests already running may take to finish, and a DuckDB job before it is interrupted. */
const STOP_DRAIN_MS = 5000;
const STOP_JOB_GRACE_MS = 3000;

export async function startApp(config: ServerConfig, options: AppOptions = {}): Promise<App> {
	const clock = options.clock ?? Date.now;
	const log = options.log ?? ((line: string) => console.log(`[backend] ${line}`));

	// Runtime settings: the environment's values unless the Settings page saved others. Read live everywhere below.
	const runtime = RuntimeSettings.fromConfig(config, { clock, log });

	// One bus for the whole process. Stores that answer for their data are awaited subscribers; the rest are queued.
	const bus: BackendBus = new EventBus<BackendTopics>({ maxQueue: config.busMaxQueue, maxBytes: config.busMaxBytes, log });
	// Server metrics: every request, DuckDB statement, SQLite statement and accepted row is counted (the Backend stats page).
	const metrics = new ServerMetrics({ clock });

	const openWarehouse = () =>
		Warehouse.open({
			dataDir: config.dataDir,
			memoryLimit: config.memoryLimit,
			threads: config.threads,
			keepDays: () => runtime.get("keepDays"),
			rawKeepDays: () => runtime.get("rawKeepDays"),
			extKeepDays: () => runtime.get("extKeepDays"),
			compactMb: config.compactMb,
			queryTimeoutSeconds: config.queryTimeoutSeconds,
			queryConcurrency: config.queryConcurrency,
			fsyncMs: config.fsyncMs,
			clock,
			log,
			hooks: { statement: (ms) => metrics.duckQuery(ms), loaded: (rows) => metrics.rowsLoaded(rows) },
			...(config.role === "main" ? { remote: true } : {}),
		});
	// DuckDB first. Held by another process (a rolling deploy's previous container): start in handover instead of failing,
	// and take it over once it lets go (see "Rolling deploys" below). Any other error stops the start as before.
	let warehouse: Warehouse | undefined;
	let analytics: "off" | "ready" | "handover" | "failed" = config.parts.has("analytics") ? "ready" : "off";
	let lockedAtStart: DataFolderLocked | undefined;
	if (config.parts.has("analytics")) {
		try {
			warehouse = await openWarehouse();
		} catch (error) {
			if (!(error instanceof DataFolderLocked)) throw error;
			analytics = "handover";
			lockedAtStart = error;
		}
	}
	/** The handover's clock (real time, not `clock`: it paces real retries), its retry timer and the attempt running. */
	const handover: { since: number; lastWarn: number; timer?: ReturnType<typeof setTimeout>; attempt?: Promise<void> } = { since: Date.now(), lastWarn: Date.now() };
	let stopping = false;
	const serverState = (): ServerState => (stopping ? "stopping" : analytics === "handover" || analytics === "failed" ? analytics : "ready");
	// The alert webhook: URL, format and levels are read for every alert, so a saved change applies to the next one.
	const notifier = createNotifier({
		url: () => runtime.get("alertWebhookUrl") || undefined,
		format: () => {
			const format = runtime.get("alertWebhookFormat");
			return format === "auto" ? undefined : format;
		},
		levels: () => new Set(runtime.get("alertWebhookLevels")),
		clock,
		log,
		...(options.fetch ? { fetch: options.fetch } : {}),
		...(options.resolve ? { resolve: options.resolve } : {}),
	});
	// One SQLite file for the fleet tables, pid <-> UserId and the error logs.
	const sqlite = meterSqlite(await openSqlite(config.fleetDb), metrics);
	const identities = await IdentityStore.open(sqlite, { log });
	const errors = await ErrorStore.open(sqlite, {
		clock,
		keepDays: () => runtime.get("errorKeepDays"),
		maxKinds: () => runtime.get("errorMaxKinds"),
		rowsPerDay: () => runtime.get("errorRowsPerDay"),
	});
	// Error drop rules (errors/drop-rules.ts): applied at POST /v1/errors, before anything is queued or stored.
	const errorDropper = new ErrorDropper(runtime.get("errorDropRules"), clock);
	let errorDropRulesSeen: ErrorDropRule[] = runtime.get("errorDropRules");
	const currentDropper = (): ErrorDropper => {
		const rules = runtime.get("errorDropRules");
		if (rules !== errorDropRulesSeen) {
			errorDropRulesSeen = rules;
			errorDropper.set(rules);
		}
		return errorDropper;
	};
	/** Named API keys made by this process (plans/31): redacted from the audit whatever a handler puts there (bounded). */
	const madeKeys: string[] = [];
	/** Plans/35 A: the migration job, made below (its old-server token goes on the audit's redaction list). */
	let migration: Migration | undefined;
	// The audit log (server/audit.ts): every secret in play is redacted from it, whatever a handler puts in the details.
	const audit = await AuditLog.open(sqlite, {
		clock,
		log,
		keepDays: () => runtime.get("auditKeepDays"),
		secrets: () => [config.adminToken, ...config.apiKeys, config.queue?.secretAccessKey, config.lookupToken, config.robloxOAuth?.clientSecret, config.webhookSecret, config.openCloudKey, config.notifyApiKey, config.observabilityKey, config.notifyKey, config.alertWebhookUrl, runtime.get("alertWebhookUrl"), ...madeKeys, config.basinRead?.token, ...(migration?.secrets() ?? [])],
	});
	// The mobile app's push registrations (server/mobile-push.ts): one per mobile app token, gone with it.
	const mobilePush = await MobilePush.open(sqlite, {
		// Live = the token exists and its user still reads the explorer (a removed user, or one whose roles were cut down,
		// gets no more pushes even before the sweep below revokes the token).
		isLive: (id) => {
			const t = mobileTokens.get(id);
			return t !== undefined && auth.userGrants(t.user, t.role)?.permissions.has("explorer:read") === true;
		},
		...(options.fetch ? { fetch: options.fetch } : {}),
		clock,
		log,
	});
	// Mobile app tokens (server/mobile-tokens.ts): the TypeTorch app's long-lived Bearers.
	const mobileTokens = await MobileTokens.open(sqlite, {
		days: config.mobileTokenDays,
		maxDays: config.mobileTokenMaxDays,
		clock,
		log,
		// Logout, revoke, revoke all, expiry: the token's push registration goes too (a refresh moves it: mintAnswer).
		onGone: (id, reason) => {
			if (reason !== MOBILE_REFRESHED) mobilePush.forget(id);
		},
		// Reuse detection: a refreshed token presented again ended its whole sign-in (mobile-tokens.ts deadReason).
		onReuse: ({ id, family, revoked, user }) =>
			void audit.record({ actor: actorOfUser(user), role: "none", via: "bearer", ip: "", action: "mobile.token.revoke", outcome: "refused", details: { mobile: id, family, revoked, reason: "a refreshed token was used again" } }),
	});
	const savedQueries = await SavedQueryStore.open(sqlite, clock);
	// Scheduled live events (live-events.ts): the schedule the owner signs with the CLI, and each event's lift report.
	const liveEvents = await LiveEventStore.open(sqlite, clock);
	// Plans/29: experience notifications, in notify.db next to the fleet file. Backend rows go to the events like a game's.
	const notify = await NotifyService.open({
		fleetDb: config.fleetDb,
		dataDir: config.dataDir,
		...(config.notifyKey ? { envKey: config.notifyKey } : {}),
		...(config.notifyApiKey ? { apiKey: config.notifyApiKey } : {}),
		...(config.universeId ? { universeId: config.universeId } : {}),
		// Roblox's opt-in endpoint before sends and for the opt-in list (TYPETORCH_NOTIFY_OPTIN_CHECK=0 turns it off).
		optinCheck: process.env.TYPETORCH_NOTIFY_OPTIN_CHECK !== "0",
		// A release's players without presence hours: their usual session-start hours from the analytics.
		hoursOf: async (uids) => {
			const out = new Map<number, number[]>();
			if (!warehouse || analytics !== "ready") return out;
			const byPid = new Map<string, number>();
			for (const uid of uids) for (const i of await identities.byUid(uid)) if (!warehouse.isErased(i.pid)) byPid.set(i.pid, uid);
			const pids = [...byPid.keys()];
			for (let i = 0; i < pids.length; i += NOTIFY_HOURS_PIDS_MAX) {
				const r = (await warehouse.query("notify-hours", { from: new Date(clock() - 30 * DAY_MS).toISOString() }, { pids: pids.slice(i, i + NOTIFY_HOURS_PIDS_MAX) })) as NotifyHoursResult;
				for (const [pid, list] of Object.entries(r.hours)) {
					const uid = byPid.get(pid);
					if (uid === undefined) continue;
					// The most common hours first, repeated by count (the planner takes the mode), at most 20.
					const hours = out.get(uid) ?? [];
					for (const h of list) for (let k = 0; k < Math.min(h.n, 20); k++) hours.push(h.hour);
					out.set(uid, hours.slice(0, 20));
				}
			}
			return out;
		},
		switches: {
			enabled: () => runtime.get("notify.enabled"),
			dryRun: () => runtime.get("notify.dryRun"),
			rate: () => runtime.get("notify.rate"),
			clock: () => runtime.get("notify.clock"),
			kindEnabled: (kind) => runtime.get("notify.kinds")[kind] !== false,
			presenceStaleHours: () => runtime.get("notify.presenceStaleHours"),
		},
		stopAll: (why) => {
			// 401, or 3 403s in a row: every send stops; an owner turning notify.enabled back on (or a config push) resumes them.
			try {
				runtime.patchBySystem({ "notify.enabled": false }, "system (notify: Open Cloud key refused)");
			} catch (error) {
				if (!(error instanceof SettingsError)) throw error;
			}
			void audit.record({ actor: { kind: "system", label: "notify sender" }, role: "none", via: "none", ip: "", action: "notify.stop", outcome: "ok", details: { why } });
		},
		stopKind: (kind, why) => {
			// S1b: the switch goes off as the system (audited); with runtime settings off, the halt flag alone holds it.
			const who = "system (notify: template not found)";
			try {
				runtime.patchBySystem({ [`notify.kinds.${kind}.enabled`]: false }, who);
			} catch (error) {
				if (!(error instanceof SettingsError)) throw error;
			}
			void audit.record({ actor: { kind: "system", label: "notify sender" }, role: "none", via: "none", ip: "", action: "notify.kind.stop", outcome: "ok", details: { kind, why } });
		},
		pidOf: async (userId) => (await identities.byUid(userId)).map((i) => i.pid).find((pid) => !warehouse?.isErased(pid)) ?? "",
		// The outbox (notify.db) holds rows until the events pipeline takes them: in a handover they wait.
		publish: async (rows) => {
			if (!config.parts.has("analytics")) return "off";
			if (!warehouse || analytics !== "ready" || stopping) return "unavailable";
			try {
				await bus.publish("events", { events: rows as unknown as EventRow[], recordings: [], rejected: 0, rt: clock() });
				return "published";
			} catch (error) {
				if (error instanceof RawLogClosed) return "unavailable";
				throw error;
			}
		},
		clock,
		...(options.fetch ? { fetch: options.fetch } : {}),
		log,
	});
	const savedQueryLimiter = new RateLimiter(SAVED_QUERY_WRITES_PER_MINUTE, clock);
	// Game server locations (fleet/geo.ts, server/geoip.ts): an offline IP database, looked up after each new address.
	const geo = new GeoLocator({ db: sqlite, enabled: config.geoip.mode !== "off", clock, log });
	const fleet = config.parts.has("fleet")
		? await FleetService.open({ db: sqlite, clock, log, publishAlert: (alert) => bus.publish("alert", alert), deployKeepDays: () => runtime.get("deployKeepDays"), geo })
		: undefined;
	const geoip = new GeoIpUpdater({ config: config.geoip, locator: geo, ...(options.fetch ? { fetch: options.fetch } : {}), clock, log });
	if (fleet) {
		await geoip.load();
		const g = geo.status();
		if (config.geoip.mode !== "off") log(g.state === "ready" ? `geoip: ${g.source} (built ${g.built ?? "?"})` : `geoip: no database yet${config.geoip.mode === "dbip" ? " (downloading DB-IP Lite into the data folder a minute after start)" : ` (${config.geoip.city} is missing)`}: locations unknown until then`);
	}
	const access = AccessStore.at(config.dataDir, clock);
	// Backend alerts: once a minute, rules over the error tables, the fleet, ingest, these metrics and the disk, raised
	// through the fleet's alert store (the Fleet page, the stream, the bus and the webhook, like the kernel's).
	// Its fleet sample each minute is the mobile app's CCU history (mobile-live.ts); a CCU milestone also goes out as a
	// push to the phones that asked for milestones (never awaited: a push failure never holds up or breaks the rules).
	const ccuHistory = new CcuHistory();
	const backendAlerts = fleet
		? new BackendAlerts({
				db: sqlite,
				fleet: true,
				analytics: () => warehouse !== undefined && analytics === "ready",
				metrics: () => metrics.view("1h"),
				disk: () => diskOf(config.dataDir),
				settings: () => runtime.get("backendAlerts"),
				raise: async (alert) => {
					const stored = await fleet.serverAlert(alert);
					if (alert.details.rule === "ccuMilestone") void milestonePush(alert.details).catch((e) => log(`mobile push: milestone failed (${(e as Error).message.slice(0, 160)})`));
					if (alert.details.rule === "uiRegression") void alertPush(alert.message, alert.details).catch((e) => log(`mobile push: alert failed (${(e as Error).message.slice(0, 160)})`));
					return stored;
				},
				onSample: (sample) => ccuHistory.record(sample.t, sample.players),
				// The latest deploy's UI lint against the build before it (agent-replays.ts), for the uiRegression rule.
				uiRegression: async () => {
					const r = await agentReplays.uiRegression();
					// no sessions of the base build: every issue would look new
					if (!r || (r.base && !r.diff.baseSessions)) return null;
					return {
						deploy: { seq: r.deploy.seq, branch: r.deploy.branch, artifact: r.deploy.artifact, at: r.deploy.at },
						base: r.base,
						sessions: r.diff.sessions,
						issues: r.diff.newIssues.map((g) => ({ key: g.key, rule: g.rule, severity: g.severity, path: g.path, ...(g.text ? { text: g.text } : {}), sessions: g.sessions, devices: g.devices, example: { sid: g.example.sid, at: g.example.at } })),
						at: clock(),
					};
				},
				clock,
				log,
			})
		: undefined;
	// Plans/35 C (TYPETORCH_ROLE=main only): the queue bucket ingest nodes write to. `all` never makes one.
	const mainQueue =
		config.role === "main" && config.queue
			? new MainQueue({
					bucket: options.queue?.bucket ?? s3Bucket(config.queue),
					prefix: config.queue.prefix,
					dir: join(config.dataDir, "raw", "remote"),
					isErased: (pid) => warehouse?.isErased(pid) === true,
					upsertIdentities: async (rows) => void (await identities.upsert(rows)),
					onBucketDown: async ({ error, since }) => {
						const message = `the queue bucket can't be reached (${error}): ingest nodes' files wait in it; this server goes on with its own ingest`;
						if (fleet) await fleet.serverAlert({ level: "critical", code: "queue_bucket_down", message, branch: null, artifact: null, seq: null, details: { since } });
						else log(`alert: ${message}`);
					},
					onBadFile: async ({ key, error }) => {
						const message = `a queue file can't be loaded (${key}: ${error}); it is skipped for 10 minutes, then tried again`;
						if (fleet) await fleet.serverAlert({ level: "warning", code: "queue_file_bad", message, branch: null, artifact: null, seq: null, details: { key } });
					},
					...(options.queue?.downAfterMs !== undefined ? { downAfterMs: options.queue.downAfterMs } : {}),
					clock,
					log,
				})
			: undefined;
	/**
	 * One loader tick. `all`: the raw files, as always. `main`: the bucket is listed and its files downloaded first (no
	 * DuckDB lock held meanwhile), loaded with the raw files in one transaction, then deleted from the bucket. A bucket that
	 * fails never stops the server's own rows.
	 */
	async function loadTick(w: Warehouse): Promise<{ files: number; rows: number }> {
		if (!mainQueue) return w.load();
		const { files: remote, done } = await mainQueue.fetch((keys) => w.remoteCommitted(keys));
		let result: { files: number; rows: number; remoteKeys: string[] };
		try {
			result = await w.loadWithRemote(remote);
		} catch (error) {
			if (!remote.length) throw error;
			// The server's own raw files first: if they fail too, the fault is local (the queue files come again next tick).
			let own: { files: number; rows: number };
			try {
				own = await w.load();
			} catch (local) {
				mainQueue.discard(remote);
				throw local;
			}
			// Then each queue file on its own: one the warehouse can't take waits (quarantined, an alert); the rest go in.
			result = { ...own, remoteKeys: [] };
			for (const file of remote) {
				try {
					const one = await w.loadWithRemote([file]);
					result = { files: result.files + one.files, rows: result.rows + one.rows, remoteKeys: [...result.remoteKeys, ...one.remoteKeys] };
				} catch (bad) {
					mainQueue.failedLoad([file], bad);
				}
			}
		}
		const loaded = remote.filter((f) => result.remoteKeys.includes(f.key));
		await mainQueue.finish(loaded, done);
		await w.forgetRemote();
		return { files: result.files + loaded.length, rows: result.rows };
	}
	// Plans/25: remote debug. Answers stay in this process's memory; only the audit (no answers) goes to disk.
	// Plans/34: what each game server declared (commands, streams, columns), its stream frames, the live map watch.
	// Memory only; the remote-debug hub asks it whether a game.<name> command was declared.
	let liveDebug: LiveDebugHub | undefined;
	// Plans/37 v2: the append-only remote exec audit (fleet SQLite; triggers refuse UPDATE / DELETE; never pruned).
	const execAudits = fleet ? await ExecAuditStore.open(sqlite) : undefined;
	const remoteDebug = fleet
		? new RemoteDebugHub({
				clock,
				log,
				auditDir: join(config.dataDir, "audit"),
				gameCommand: (job, name) => liveDebug?.hasCommand(job, name) ?? false,
				// Plans/37 v2: an exec's outcome row in the append-only exec audit.
				execFinished: (e) => void execAudits?.outcome(e).catch((error) => log(`remote exec: the audit outcome of ${e.id} could not be written: ${(error as Error).message.slice(0, 160)}`)),
			})
		: undefined;
	// Plans/25 "Instant wake": with OPENCLOUD_API_KEY and TYPETORCH_UNIVERSE_ID, a watch that starts on a server
	// that isn't polling publishes a wake (Open Cloud Messaging); without them, the heartbeat reply alone wakes it.
	const waker = remoteDebug
		? new RemoteDebugWaker({
				...(config.messagingKey ? { apiKey: config.messagingKey } : {}),
				...(config.universeId ? { universeId: config.universeId } : {}),
				...(options.fetch ? { fetch: options.fetch } : {}),
				clock,
				log,
			})
		: undefined;
	liveDebug = remoteDebug
		? new LiveDebugHub({ clock, isWatched: (job) => remoteDebug.isWatched(job), ...(waker?.enabled ? { wakeLiveMap: () => waker.wakeLiveMap() } : {}) })
		: undefined;
	// A lost or closed server's declarations and frames go at once (player names and positions are not kept past it).
	if (fleet && liveDebug) {
		const hub = liveDebug;
		fleet.onGone((job) => hub.forget(job));
	}

	// Subscribers ------------------------------------------------------------------------------------------------------
	// The DuckDB writer: appends the batch to the raw file before the 202 (a 202 means "on disk"). Subscribed once the
	// warehouse is open: at start, or when a handover ends.
	function attachWarehouse(w: Warehouse): void {
		warehouse = w;
		analytics = "ready";
		// Notification rows waiting in the outbox (written while analytics wasn't open) go out once the writer is subscribed.
		queueMicrotask(() => void notify.flushRows().catch((e) => log(`notify rows failed: ${(e as Error).message}`)));
		bus.subscribe(
			"duckdb-writer",
			["events"],
			async (_topic, m) => {
				if (m.events.length) await w.raw.append("events", m.events.map((r) => `${JSON.stringify({ ...r, rt: m.rt })}\n`).join(""));
				if (m.recordings.length) await w.raw.append("recordings", m.recordings.map((r) => `${JSON.stringify({ ...r, rt: m.rt })}\n`).join(""));
			},
			{ mode: "await" },
		);
	}
	if (warehouse) attachWarehouse(warehouse);
	if (fleet) bus.subscribe("fleet-store", ["heartbeat", "deploy"], (_topic, m) => fleet.apply(m), { mode: "await" });
	// Plans/29 releases: a deploy / promote queues `release` kinds; a rollback (auto-rollback too) cancels what they scheduled.
	bus.subscribe(
		"notify-release",
		["deploy"],
		async (_topic, m) => {
			if (m.kind !== "start") return;
			const d = m.deploy;
			await notify.onDeploy({ seq: d.seq, branch: d.branch, artifact: d.artifact, kind: d.kind, from: d.from }).catch((e) => log(`notify release failed: ${((e as Error).message ?? String(e)).slice(0, 200)}`));
		},
		{ mode: "queue", maxQueue: 100 },
	);
	bus.subscribe("error-store", ["error"], async (_topic, m) => void (await errors.record(m, { ip: m.ip ?? "" })), { mode: "await" });
	// The webhook is slow and remote: queued, so a stuck Discord never holds a heartbeat up. Always subscribed: the
	// notifier skips alerts while no webhook is set, and one saved on the Settings page applies at once.
	bus.subscribe("alert-notifier", ["alert"], (_topic, alert) => notifier.notify(alert), { mode: "queue", maxQueue: 200 });
	const live = new LiveHub(bus, { maxClients: config.liveMaxClients, clock, ...(options.ssePingSeconds ? { pingSeconds: options.ssePingSeconds } : {}) });
	live.start();

	// Auth -------------------------------------------------------------------------------------------------------------
	/** Who an explorer session or app token made with the admin token before API keys is now (set below, from the keys). */
	let legacyAdminUser: SessionUser | undefined;
	const sessions = new Sessions({ ...(config.adminToken ? { legacyAdminToken: config.adminToken } : {}), legacyTokenUser: () => legacyAdminUser, maxMs: config.sessionMaxMs, file: join(config.dataDir, "sessions.json"), clock });
	// Plans/38: users, roles, permissions and API keys, all in the fleet SQLite file (roles.ts, keys.ts).
	const roles = await RoleStore.open(sqlite, clock, log);
	const users = await UserStore.open(sqlite, roles, clock);
	const keys = await KeyStore.open(sqlite, roles, clock);
	await migrateLegacyAccess();
	mirrorLegacyOwners();
	await importEnvKeys();
	const auth = new Auth({
		keys,
		sessions,
		permissionsOf: (names) => roles.permissionsOf(names),
		userRoles: (id) => users.rolesOf(id),
		tokenLogin: () => runtime.get("tokenLogin"),
		mobileTokens,
	});
	/** The API key login turned off: the app tokens made by pasting a key end like its explorer sessions. */
	const endTokenMobileTokens = () => mobileTokens.revokeWhere((t) => t.user.kind === "key", "API key login turned off").catch(() => 0);
	/**
	 * The env tokens become API keys (keys.ts importEnv): each value that is set and not yet in the table is saved; a
	 * revoked one stays revoked. Logs key ids only. Then the sessions and app tokens made with the admin token before API
	 * keys follow the key saved from it, and with no way in at all, one line says how to make one.
	 */
	async function importEnvKeys(): Promise<void> {
		const values: { origin: EnvOrigin; value: string }[] = [];
		if (config.adminToken) values.push({ origin: "env:admin", value: config.adminToken });
		if (config.apiKeys[0]) values.push({ origin: "env:fleet", value: config.apiKeys[0] });
		if (config.apiKeys[1]) values.push({ origin: "env:fleet-previous", value: config.apiKeys[1] });
		if (config.lookupToken) values.push({ origin: "env:lookup", value: config.lookupToken });
		for (const r of await keys.importEnv(values)) {
			const env = ENV_KEYS[r.origin].env;
			if (r.state === "saved") log(`access: ${env} saved as API key ${r.id} (${ENV_KEYS[r.origin].name})`);
			else if (r.state === "revoked") log(`warning: ${env} is API key ${r.id}, which was revoked: that value no longer works. Set a new random value and restart to make a new key (or remove it)`);
			else if (r.state === "replaced") {
				const old = keys.get(r.id);
				const working = old && keys.byId(r.id) !== undefined;
				log(`warning: ${env} holds the old value of API key ${r.id}, which was regenerated as ${old?.replacedBy}: that value ${working ? `stops working at ${old.expiresAt}` : "no longer works"}. Set the new key there, or remove the variable`);
			} else if (r.state === "rotated") log(`access: API key ${r.id} (${ENV_KEYS[r.origin].name}) revoked: ${env} holds another value now`);
		}
		const adminId = config.adminToken ? keys.idOfValue(config.adminToken) : undefined;
		const adminKey = adminId ? keys.byId(adminId) : undefined;
		legacyAdminUser = adminKey ? { kind: "key", id: adminKey.id, name: adminKey.name } : undefined;
		const moved = await mobileTokens.adoptAdminTokenRows(config.adminToken ? Sessions.hashToken(config.adminToken) : undefined, adminKey);
		if (moved.adopted || moved.revoked) log(`access: mobile app tokens made with the admin token: ${moved.adopted} now follow API key ${adminKey?.id ?? "-"}, ${moved.revoked} revoked (made with another admin token)`);
		const adminUser = users.ids().some((id) => {
			const held = users.permissionsOf(id);
			return held.has("access:manage");
		});
		if (!adminUser && !keys.anyActiveWith(["access:manage"])) log("access: no admin user and no admin API key yet: set TYPETORCH_ADMIN_TOKEN to a random value (openssl rand -hex 32) and restart; it is saved as an admin API key");
	}
	/**
	 * The sweep after any change to users, roles or keys: everyone who holds nothing any more (a removed user, the last
	 * role taken away, a role cut down to nothing, a revoked key) loses their explorer sessions, their mobile app tokens
	 * and, with the tokens, their push registrations, at once. Also mirrors the users who hold every permission into
	 * access.json, the owner list an older build reads after a rollback (fail closed: never more than this build gives).
	 */
	async function endLostAccess(): Promise<number> {
		mirrorLegacyOwners();
		const ended = sessions.endWhere((s) => auth.userGrants(s.user, s.role) === undefined);
		const revoked = await mobileTokens.revokeWhere((t) => auth.userGrants(t.user, t.role) === undefined, "no access left").catch(() => 0);
		return ended + revoked;
	}
	/** access.json's owners for an older build: the users holding every permission now (see endLostAccess). */
	function mirrorLegacyOwners(): void {
		const admins = users.ids().filter((id) => {
			return holdsAdmin(users.permissionsOf(id));
		});
		try {
			access.mirrorOwners(admins);
		} catch (error) {
			log(`warning: access.json (the owner list an older build reads) could not be written: ${(error as Error).message.slice(0, 160)}`);
		}
	}
	/**
	 * One-time moves into users (plans/38; each runs once, recorded in access_meta, so removing what it added sticks):
	 *   - the old Viewers setting (TYPETORCH_WEB_VIEWERS and the Settings page's list) -> users with the viewer role;
	 *   - the CLI's owner list (access.json) -> users with the admin role (the CLI keeps syncing it: PUT /v1/access).
	 */
	async function migrateLegacyAccess(): Promise<void> {
		const by = "migration (plans/38)";
		if ((await metaGet(sqlite, "migrated:viewers")) === undefined) {
			// A list saved on the Settings page replaced the environment's, so a viewer removed there stays removed.
			const legacy = [...new Set(runtime.legacyViewers() ?? config.legacyWebViewers)];
			let added = 0;
			for (const id of legacy) if (await users.grant(id, "viewer", "migrated", by)) added++;
			await metaSet(sqlite, "migrated:viewers", JSON.stringify({ at: new Date(clock()).toISOString(), count: legacy.length }));
			runtime.dropLegacyViewers();
			if (legacy.length) log(`access: the old Viewers list became users with the viewer role (${added} of ${legacy.length}); the Viewers setting and TYPETORCH_WEB_VIEWERS are gone`);
		} else if (config.legacyWebViewers.length) {
			log("warning: TYPETORCH_WEB_VIEWERS is set but no longer read (its UserIds became users with the viewer role once): remove it, and manage users in the explorer (Settings, Users) or with typetorch users");
		}
		if ((await metaGet(sqlite, "migrated:owners")) === undefined) {
			const owners = access.cliOwners();
			let added = 0;
			for (const id of owners) if (await users.grant(id, "admin", "cli", by)) added++;
			await metaSet(sqlite, "migrated:owners", JSON.stringify({ at: new Date(clock()).toISOString(), count: owners.length }));
			if (owners.length) log(`access: the CLI's owner list became users with the admin role (${added} of ${owners.length})`);
		}
	}
	const proxyOpts = { trustProxy: config.trustProxy, ...(config.publicUrl ? { publicUrl: config.publicUrl } : {}) };
	const proxyTrust = { hops: config.trustProxy, ...(config.trustedProxies ? { proxies: config.trustedProxies } : {}), ...(config.cloudflareIps ? { cloudflare: config.cloudflareIps } : {}) };
	const authFailures = new FailureLimiter(config.loginMaxFailures, config.loginWindowMs, clock);
	// Wrong API keys per address (game routes). Only wrong keys are refused past it, so a real game server behind the same
	// egress address is never blocked.
	const gameKeyFailures = new FailureLimiter(GAME_KEY_MAX_FAILURES, config.loginWindowMs, clock);
	const checkLimiter = new RateLimiter(120, clock);
	const oauthLimiter = new RateLimiter(20, clock);
	const oauth = config.robloxOAuth && config.publicUrl
		? new RobloxOAuth({ clientId: config.robloxOAuth.clientId, clientSecret: config.robloxOAuth.clientSecret, redirectUri: `${config.publicUrl}/v1/auth/roblox/callback`, clock, ...(options.fetch ? { fetch: options.fetch } : {}) })
		: undefined;
	// Sign in with typetorch.dev (TYPETORCH_CENTRAL_LOGIN): the instance key, the login, the origin report. Off: none of it
	// exists and its routes answer 404.
	const central = (() => {
		const c = config.centralLogin;
		if (!c || !config.publicUrl) return undefined;
		const { key, created } = InstanceKey.loadOrCreate(config.dataDir);
		if (created) log(`typetorch.dev login: made the instance key in ${join(config.dataDir, "instance.key")} (fingerprint ${key.fingerprint})`);
		return {
			config: c,
			key,
			login: new CentralLogin({
				issuer: c.issuer,
				fingerprint: key.fingerprint,
				redirectUri: `${config.publicUrl}${CENTRAL_PATH}/callback`,
				...(c.robloxClientId ? { robloxClientId: c.robloxClientId } : {}),
				...(c.robloxDiscoveryUrl ? { robloxDiscoveryUrl: c.robloxDiscoveryUrl } : {}),
				log,
				...(c.kids ? { pinnedKids: c.kids } : {}),
				...(options.fetch ? { fetch: options.fetch } : {}),
				clock,
			}),
			reporter: new CentralReporter({ issuer: c.issuer, key, origin: config.publicUrl, label: c.label, clock, log, ...(options.fetch ? { fetch: options.fetch } : {}), ...(options.reportSleep ? { sleep: options.reportSleep } : {}) }),
		};
	})();

	// Plans/35 D: the busy 503 on POST /v1/ingest (both limits are runtime settings, 0 = off).
	const busy = new IngestBusy({
		maxBytes: () => runtime.get("busyBytes"),
		maxRequests: () => runtime.get("busyRequests"),
		pendingBytes: () => {
			const raw = warehouse?.raw.pendingBytes();
			// Plans/35 C, main: the bucket backlog it has seen counts too.
			return raw === undefined || !mainQueue ? raw : raw + mainQueue.backlogBytes();
		},
		clock,
	});
	// Plans/35 A: the export API (this server as the old one) and the migration job (this server as the new one).
	const bootId = `boot-${randomBytes(8).toString("hex")}`;
	const instanceId = () => central?.key.fingerprint ?? bootId;
	let migrateKey: InstanceKey | undefined;
	const exportApi = new ExportApi({ warehouse: () => warehouse, analytics: config.parts.has("analytics"), sqlite, clock, instance: instanceId, keepOpen: (r) => keepOpen.get(r)?.(), log });
	migration = await Migration.open({
		db: sqlite,
		dataDir: config.dataDir,
		warehouse: () => (analytics === "ready" && !stopping ? warehouse : undefined),
		analytics: config.parts.has("analytics"),
		identities,
		errors,
		runtime,
		instanceKey: () => (migrateKey ??= central?.key ?? InstanceKey.loadOrCreate(config.dataDir).key),
		instanceId,
		defaultRowsPerSecond: config.migrateRowsPerSecond,
		loadSeconds: config.loadSeconds,
		keepDays: () => runtime.get("keepDays"),
		...(config.basinRead ? { basinRead: config.basinRead } : {}),
		...(options.fetch ? { fetch: options.fetch } : {}),
		// In production, only public addresses (TYPETORCH_MIGRATE_ALLOW_PRIVATE=1 lifts it): the job sends the old server's
		// token there and reads whatever answers. http stays loopback-only (checkSourceUrl), so it is refused here too.
		...(config.migrateAllowPrivate
			? {}
			: {
					checkUrl: async (url: string) => {
						await checkPublicUrl(url, { ...(options.resolve ? { resolve: options.resolve } : {}) });
					},
				}),
		...(options.migrate ?? {}),
		clock,
		log,
	});
	const migrator = migration;
	/** The origin challenge, served to the broker (any address): per address per minute. */
	const challengeLimiter = new RateLimiter(60, clock);
	const site = config.webDir ? new StaticSite(config.webDir) : undefined;
	// The allow list is a runtime setting: read on every request.
	const adminIpOk = (ip: string) => {
		const rules = runtime.adminAllowRules();
		return !rules || ipAllowed(rules, ip);
	};

	const ipLimiter = new RateLimiter(() => runtime.get("ipPerMinute"), clock);
	const jobLimiter = new RateLimiter(() => runtime.get("jobPerMinute"), clock);
	const errorJobLimiter = new RateLimiter(ERROR_JOB_PER_MINUTE, clock);
	const errorIpLimiter = new RateLimiter(() => runtime.get("errorsIpPerMinute"), clock);
	// Never-seen error senders (JobIds) per minute, like the fleet's gate (its own count, so one can't starve the other).
	const newErrorJobs = new NewJobLimiter(() => runtime.get("fleetNewJobsPerMinute"), clock);
	const errorSenders = new Map<string, number>();
	// Ingest (security audit 2026-12-06 A2.1): JobIds that sent accepted batches lately, never-seen ones per minute, and
	// one bucket for batches without a JobId (every server shares the game key, so that bucket is the key's).
	let dropBudgetLogAt = -Infinity;
	const ingestSenders = new Map<string, number>();
	const newIngestJobs = new NewJobLimiter(() => runtime.get("fleetNewJobsPerMinute"), clock);
	const noJobLimiter = new RateLimiter(() => runtime.get("ipPerMinute"), clock);
	const fleetLimiters = Object.fromEntries(Object.entries(FLEET_LIMITS).map(([k, n]) => [k, new RateLimiter(n, clock)])) as Record<keyof typeof FLEET_LIMITS, RateLimiter>;
	const newFleetJobs = new NewJobLimiter(() => runtime.get("fleetNewJobsPerMinute"), clock);
	const testAlertLimiter = new RateLimiter(TEST_ALERTS_PER_MINUTE, clock);
	const fleetAuditLimiters = { key: new RateLimiter(FLEET_AUDIT_PER_KEY_MINUTE, clock), job: new RateLimiter(FLEET_AUDIT_PER_JOB_MINUTE, clock) };
	const profileLimiter = new RateLimiter(PROFILE_PER_MINUTE, clock);
	const resolveLimiter = new RateLimiter(RESOLVE_PER_MINUTE, clock);
	// Roblox names and avatars for the player detail: fixed Roblox hosts, cached in memory, capped (server/roblox-profiles.ts).
	const robloxProfiles = new RobloxProfiles({ clock, ...(options.fetch ? { fetch: options.fetch } : {}) });
	// The sidebar's place card: name, live players and icon (server/roblox-place.ts: fixed hosts, no credentials, 60 s cache).
	const robloxPlace = new RobloxPlace({ clock, ...(options.fetch ? { fetch: options.fetch } : {}) });
	const placeLimiter = new RateLimiter(PROFILE_PER_MINUTE, clock);
	// Plans/33: exported map geometry (data/maps) and the read-only Luau Execution export (OPENCLOUD_API_KEY).

	// Plans/36: images from Roblox's public thumbnails API (data/images) and animation clips (data/anims, the animation
	// pass after each map export). The modules' noteImageIds / noteAnimationIds reach these stores.
	const images = new ImageStore({ dataDir: config.dataDir, clock, log, ...(options.fetch ? { fetch: options.fetch } : {}), ...(options.manualJobs ? { auto: false } : {}) });
	const anims = new AnimStore({ dataDir: config.dataDir, clock, log, ...(options.fetch ? { fetch: options.fetch } : {}), ...options.mapExport });
	installImageStore(images);
	// Replays for agents (frames, the UI lint, MCP): queries run as POST /v1/query/<name> would (src/server/agent-replays.ts).
	const agentReplays = createAgentReplays({
		async query(name, filters, options) {
			const res = await query(new Request("http://local/v1/query/" + name, { method: "POST", body: JSON.stringify({ filters, options }) }), name);
			const body = (await res.json()) as { result?: unknown; error?: string };
			return res.ok ? { ok: true, result: body.result } : { ok: false, status: res.status, error: body.error ?? `query failed (${res.status})` };
		},
		queries: describeQueries,
		imageBytes(id) {
			const answer = images.get(id);
			return answer.state === "stored" && answer.type === "png" ? answer.bytes : null;
		},
		now: clock,
		async deploys() {
			if (!fleet) return [];
			const rows = await sqlite.all<{ seq: number; branch: string | null; artifact: string | null; received: number }>("SELECT seq, branch, artifact, received FROM deploys ORDER BY received DESC LIMIT 50");
			return rows.map((r) => ({ seq: r.seq, branch: r.branch, artifact: r.artifact, at: r.received }));
		},
		// MCP passthrough tools: a GET through the router as the caller (their credentials and address; nothing else).
		async read(caller, path, params) {
			const url = new URL(`http://local${path}`);
			for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
			const headers = new Headers();
			for (const name of ["authorization", "cookie"]) {
				const value = caller.req.headers.get(name);
				if (value !== null) headers.set(name, value);
			}
			const res = await route(new Request(url.href, { method: "GET", headers }), url, path, caller.ip);
			const type = res.headers.get("content-type") ?? "";
			return { status: res.status, body: type.includes("json") ? await res.json() : { error: `not JSON (${type || "empty"})` } };
		},
		// One entry per MCP tool call (the POST itself is a read: WEB_POST_ALLOWED skips it): tool, outcome, time. No
		// arguments (they can hold sids, names, UI text).
		audit(caller, entry) {
			const principal = auth.principal(caller.req);
			// A caller with a user (session, app token, named or env key); a lookup or fleet env key has none.
			const signedIn = principal && "user" in principal ? principal : undefined;
			auditNow({
				actor: signedIn ? actorOfUser(signedIn.user) : ANONYMOUS,
				role: (signedIn?.role as AuditRole | undefined) ?? "none",
				via: signedIn?.via ?? "none",
				ip: caller.ip,
				action: "mcp.tool",
				outcome: entry.ok ? "ok" : entry.status === 429 || entry.status === 403 ? "refused" : "failed",
				...(entry.status ? { status: entry.status } : {}),
				details: { tool: entry.tool, ms: entry.ms, ...(signedIn?.user.kind === "key" ? { key: signedIn.user.id } : {}) },
			});
		},
	});
	/** The caller for per-caller work limits: a key's id, a Roblox user, the env token, else the address. Never a secret. */
	const workerId = (p: SignedIn, ip: string): string => (p.user.kind === "key" ? `key:${p.user.id}` : p.user.kind === "roblox" ? `user:${p.user.userId}` : `ip:${ip}`);
	installAnimStore(anims);
	const maps = new MapStore({ dataDir: config.dataDir, clock, log, noteImages: (ids) => images.note(ids), ...(options.fetch ? { fetch: options.fetch } : {}), ...options.mapExport });
	const assetsLimiter = new RateLimiter(1200, clock);
	const animPassDone = (outcome: "ok" | "failed", details: Record<string, unknown>) => auditNow({ actor: { kind: "system", label: "animation pass" }, role: "none", via: "none", ip: "", action: "anims.export.done", outcome, details });
	const mapsPlaceId = async (): Promise<number | null> => {
		if (config.universeId) {
			const { place } = await robloxPlace.get({ universeId: config.universeId });
			if (place.placeId) return place.placeId;
		}
		return fleet ? await fleet.latestPlaceId() : null;
	};
	const mapsRoutes = new MapsRoutes({
		store: maps,
		clock,
		log,
		afterExport: (input) => {
			try {
				startAnimPass(anims, input, { auditDone: animPassDone });
			} catch (error) {
				log(`anims: no pass after the map export (${String((error as Error)?.message ?? error).slice(0, 160)})`);
			}
		},
		...(options.fetch ? { fetch: options.fetch } : {}),
		openCloud: () => (config.openCloudKey && config.universeId ? { apiKey: config.openCloudKey, universeId: config.universeId } : null),
		placeId: mapsPlaceId,
		fleetPlaceVersion: async (placeId, since) => (fleet ? await fleet.latestPlaceVersion(placeId, since) : null),
		positions: async (days) => {
			if (!config.parts.has("analytics") || !warehouse) return null;
			return (await warehouse.query("map-positions", { from: new Date(clock() - days * DAY_MS).toISOString() }, { cell: 2, maxCells: 10_000 })) as MapPositionsResult;
		},
	});
	// Product tooltips: names, prices and icons of game passes and developer products (server/roblox-products.ts: fixed
	// hosts, no credentials, 1 h cache, a cap on Roblox calls), and a per-IP cap on the requests.
	const robloxProducts = new RobloxProducts({ clock, ...(options.fetch ? { fetch: options.fetch } : {}) });
	const productsLimiter = new RateLimiter(PROFILE_PER_MINUTE, clock);
	// Roblox's logs for one game server (server/roblox-servers.ts: Open Cloud with OPENCLOUD_API_KEY, short caches, a cap
	// under Roblox's 100 calls a minute), and a per-IP cap on the requests.
	const robloxServers = new RobloxServers({
		...(config.observabilityKey ? { apiKey: config.observabilityKey } : {}),
		...(config.universeId ? { universeId: config.universeId } : {}),
		clock,
		...(options.fetch ? { fetch: options.fetch } : {}),
	});
	const serversLimiter = new RateLimiter(PROFILE_PER_MINUTE, clock);
	// Roblox Observability (server/roblox-observability.ts): with the Open Cloud key, a sync stores Roblox's status of each
	// gone server and its play sessions (client FPS, memory, crashes), matched to ours. Off without the key.
	const robloxObservability = await RobloxObservability.open(sqlite, {
		...(config.observabilityKey ? { apiKey: config.observabilityKey } : {}),
		...(config.universeId ? { universeId: config.universeId } : {}),
		clock,
		log,
		...(options.fetch ? { fetch: options.fetch } : {}),
		takeServerCall: () => robloxServers.take(),
		ourSessions: async (jobs, from, to) => {
			const w = config.parts.has("analytics") ? warehouse : undefined;
			if (!w) return [];
			const r = (await w.query("job-sessions", { from: new Date(from).toISOString(), to: new Date(to).toISOString() }, { jobs })) as JobSessionsResult;
			return r.rows;
		},
	});
	// Roblox's game server crash dumps (server/crash-dumps.ts, Experimental API): a sync stores each new dump and ties it
	// to the fleet's server and build that crashed; a build's crashes raise the `crash_dumps` alert. Off without the key.
	const crashDumps = await CrashDumps.open(sqlite, {
		...(config.observabilityKey ? { apiKey: config.observabilityKey } : {}),
		...(config.universeId ? { universeId: config.universeId } : {}),
		clock,
		log,
		...(options.fetch ? { fetch: options.fetch } : {}),
		...(fleet ? { alert: (a) => fleet.serverAlert(a) } : {}),
	});
	// Hotfix drafts (server/hotfix-drafts.ts, plans/42; runtime setting `hotfixDrafts`, off by default): a prod error spike,
	// new error or crash dumps alert records a draft with its evidence. Nothing here acts on Roblox or starts an agent: a
	// developer's `typetorch hotfix draft` reads it and ends with a deploy proposal a person approves.
	const hotfixDrafts = await HotfixDrafts.open({
		db: sqlite,
		enabled: () => runtime.get("hotfixDrafts"),
		sources: {
			errors,
			alert: async (id) => (fleet ? fleet.alertById(id) : undefined),
			crashDumps: (artifact, limit) => crashDumps.list({ artifact, limit }),
			...(fleet ? { deploys: async (branch: string | undefined, limit: number) => (await fleet.deployHistory({ ...(branch ? { branch } : {}), limit })).deploys } : {}),
		},
		clock,
		log,
	});
	if (fleet) bus.subscribe("hotfix-drafts", ["alert"], async (_topic, alert) => void (await hotfixDrafts.onAlert(alert)), { mode: "queue", maxQueue: 100 });
	// One player's Roblox bans (server/player-bans.ts: Open Cloud user restrictions, cached a minute); admins ban and unban.
	const playerBans = new PlayerBansReader({
		...(config.openCloudKey ? { apiKey: config.openCloudKey } : {}),
		...(config.universeId ? { universeId: config.universeId } : {}),
		clock,
		...(options.fetch ? { fetch: options.fetch } : {}),
	});
	const bansLimiter = new RateLimiter(PROFILE_PER_MINUTE, clock);
	// Ban changes: per address, for the whole server, and how many refusals of keys that may not ban are audited.
	const banWriteLimiter = new RateLimiter(BAN_WRITES_PER_MINUTE, clock);
	const banWriteAllLimiter = new RateLimiter(BAN_WRITES_ALL_PER_MINUTE, clock);
	const banRefusalLimiter = new RateLimiter(BAN_WRITES_PER_MINUTE, clock);
	// Creator Hub's acquisition numbers (server/roblox-analytics.ts: Open Cloud's Analytics Query API with
	// OPENCLOUD_API_KEY, a 1 h cache, a cap under Roblox's 30 queries a minute), and a per-IP cap on the requests.
	const robloxAnalytics = new RobloxAnalytics({
		...(config.openCloudKey ? { apiKey: config.openCloudKey } : {}),
		...(config.universeId ? { universeId: config.universeId } : {}),
		clock,
		...(options.fetch ? { fetch: options.fetch } : {}),
	});
	const analyticsLimiter = new RateLimiter(PROFILE_PER_MINUTE, clock);
	// Plans/25 remote debug: the kernel's polls and result posts per JobId, the explorer's commands and watches.
	const debugLimiters = {
		poll: new RateLimiter(90, clock),
		results: new RateLimiter(120, clock),
		userCommands: new RateLimiter(30, clock),
		jobCommands: new RateLimiter(60, clock),
		watches: new RateLimiter(30, clock),
		// Plans/37: remote execs per caller a minute (on top of the command limits).
		exec: new RateLimiter(EXEC_PER_MINUTE, clock),
	};
	// Plans/34: stream posts per JobId, live map watches per user (the page repeats every 20 s).
	const liveLimiters = { streams: new RateLimiter(STREAM_POSTS_PER_MINUTE, clock), watches: new RateLimiter(30, clock) };
	// Plans/29: notification calls per address per minute (game servers share egress addresses), admin sends per minute.
	const notifyLimiter = new RateLimiter(NOTIFY_IP_PER_MINUTE, clock);
	const notifyAdminLimiter = new RateLimiter(NOTIFY_ADMIN_PER_MINUTE, clock);
	const notifyExportLimiter = new RateLimiter(NOTIFY_EXPORT_PER_MINUTE, clock);
	// Plans/31: requests per named key per minute (game keys keep the ingest limits).
	const keyLimiter = new RateLimiter(() => runtime.get("keys.ratePerMinute"), clock);
	const keepOpen = new WeakMap<Request, () => void>();
	const backupLimiter = new RateLimiter(BACKUPS_PER_MINUTE, clock);
	// Backups (server/backup.ts): SQLite by VACUUM INTO on a worker, DuckDB between the warehouse's jobs.
	const backups = new Backups({
		dataDir: config.dataDir,
		dir: config.backupDir,
		keep: config.backupKeep,
		everyHours: config.backupHours,
		fleetDb: config.fleetDb,
		notifyDb: notify.dbPath,
		notifyExec: (sql) => notify.db.exec(sql),
		warehouse: () => warehouse,
		analyticsOn: config.parts.has("analytics"),
		sqliteExec: (sql) => sqlite.exec(sql),
		clock,
		log,
	});

	// The data disk (server/disk.ts): measured every 10 minutes; under the threshold the explorer warns and the fleet alerts.
	const diskThresholds = { warnFreePercent: config.diskWarnFreePercent, criticalFreePercent: config.diskCriticalFreePercent };
	const disk = new DiskWatch({
		path: config.dataDir,
		thresholds: diskThresholds,
		...(options.diskUsage ? { usage: options.diskUsage } : {}),
		...(fleet ? { alert: (a) => fleet.diskLow(a) } : {}),
		clock,
		log,
	});
	const diskTick = () => disk.check().then(() => undefined);

	// The audit log's notes ---------------------------------------------------------------------------------------------
	// `handle` writes one audit entry per request that changed something on the admin side, after the route answered:
	// the gate notes who called (authorize), a handler may name the action and add details (and, for the open sign-in
	// routes, who it was). A write nobody named is still recorded under its method and route (routeAction).
	interface AuditNote {
		principal?: Principal;
		actor?: AuditActor;
		role?: AuditRole;
		via?: AuditVia;
		action?: string;
		outcome?: AuditOutcome;
		details?: Record<string, unknown>;
	}
	const auditNotes = new WeakMap<Request, AuditNote>();
	function noteAudit(req: Request, note: AuditNote): void {
		const before = auditNotes.get(req);
		auditNotes.set(req, { ...before, ...note, ...(before?.details || note.details ? { details: { ...before?.details, ...note.details } } : {}) });
	}
	/** The role an audit entry shows for a sign-in: admin for every permission, else web (a session's own role is only its cap). */
	const auditRole = (user: SessionUser, cap: AccessRole): AccessRole => (legacyRole(auth.userGrants(user, cap)?.permissions ?? new Set<Permission>()) === "admin" ? "admin" : "web");
	/** A note for a session that just started: who, with which role, by which sign-in. */
	function noteSignIn(req: Request, user: SessionUser, cap: AccessRole, method: string, extra: Record<string, unknown> = {}): void {
		const role = auditRole(user, cap);
		noteAudit(req, { actor: actorOfUser(user), role, via: "cookie", action: "sign-in", outcome: "ok", details: { method, role, ...extra } });
	}
	/** Records an entry now (no request behind it, or one the handler can't wait for). */
	const auditNow = (input: Parameters<AuditLog["record"]>[0]) => void audit.record(input);

	let settingsCache: { mtime: number; value: Record<string, unknown> } | undefined;
	function liveDials(): Record<string, unknown> {
		const file = join(config.dataDir, "settings.json");
		if (!existsSync(file)) return {};
		const mtime = statSync(file).mtimeMs;
		if (settingsCache?.mtime === mtime) return settingsCache.value;
		const raw = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
		const picked = Object.fromEntries(LIVE_DIALS.filter((k) => raw[k] !== undefined).map((k) => [k, raw[k]]));
		// Same checks as writeSettings (a dummy endpoint stands in for the fields that don't apply here).
		const checked = validateSettings({ backend: "duckdb", events: "https://dials.invalid", ...picked }) as unknown as Record<string, unknown>;
		const value = Object.fromEntries(LIVE_DIALS.filter((k) => checked[k] !== undefined).map((k) => [k, checked[k]]));
		settingsCache = { mtime, value };
		return value;
	}

	/** A gzip-or-plain JSON body within the caps, or the response to send. */
	async function readJsonBody(req: Request, maxBody: number, maxInflate: number): Promise<{ value: unknown; bytes: number } | Response> {
		const body = await readCapped(req, maxBody);
		if (!body) return json(413, { error: `body over ${maxBody} bytes` });
		let bytes: Uint8Array = body;
		if (req.headers.get("content-encoding") === "gzip" || (body[0] === 0x1f && body[1] === 0x8b)) {
			try {
				bytes = gunzipSync(body, { maxOutputLength: maxInflate });
			} catch (error) {
				if ((error as { code?: string }).code === "ERR_BUFFER_TOO_LARGE" || (error as Error).name === "RangeError") return json(413, { error: `inflated body over ${maxInflate} bytes` });
				return json(400, { error: "body is not valid gzip" });
			}
			if (bytes.length > maxInflate) return json(413, { error: `inflated body over ${maxInflate} bytes` });
		}
		try {
			return { value: JSON.parse(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("utf8")), bytes: bytes.length };
		} catch {
			return json(400, { error: "body is not JSON" });
		}
	}

	// Analytics availability ----------------------------------------------------------------------------------------------

	const analyticsOff = () => json(404, { error: "the analytics part is off on this server" });
	/** 503 + Retry-After while DuckDB isn't open: a handover (the previous server still holds it), or a failed start. */
	function analyticsUnavailable(): Response {
		if (analytics === "failed") return json(503, { error: "analytics is unavailable: the server could not open its database (see the server log)" }, { "retry-after": "60" });
		return json(503, { error: "analytics is starting (deploy handover): try again in a few seconds" }, { "retry-after": String(RETRY_AFTER_SECONDS) });
	}
	/** The open warehouse, or the answer: 404 when the analytics part is off, 503 while DuckDB isn't open. */
	function analyticsOr(): Warehouse | Response {
		if (!config.parts.has("analytics")) return analyticsOff();
		return warehouse ?? analyticsUnavailable();
	}
	/** Every request once stop() ran (the senders retry; the next server takes them). */
	const restarting = () => json(503, { error: "the server is restarting: try again in a few seconds" }, { "retry-after": String(RETRY_AFTER_SECONDS) });

	// Game routes -------------------------------------------------------------------------------------------------------

	async function ingest(req: Request, ip: string): Promise<Response> {
		if (!config.parts.has("analytics")) return analyticsOff();
		if (!auth.hasGameKey(req)) return badGameKey(req, ip, "ingest");
		// Plans/35 D: behind (raw backlog, requests in flight) = 503 + Retry-After before the body is read; the sender keeps
		// the batch and backs off. Not counted against the rate limits.
		const refused = busy.check();
		if (refused) return json(503, { error: `busy: ${refused.why}; try again later`, busy: true }, { "retry-after": String(refused.retryAfter) });
		const leave = busy.enter();
		try {
			return await ingestBody(req, ip);
		} finally {
			leave();
		}
	}

	async function ingestBody(req: Request, ip: string): Promise<Response> {
		if (!ipLimiter.take(ip)) return tooMany(ipLimiter.retryAfter(ip));
		// In a handover the batch isn't read: the sender keeps it and sends it again (analytics: backoff from 5 s).
		const warehouse = analyticsOr();
		if (warehouse instanceof Response) return warehouse;
		const read = await readJsonBody(req, config.maxBodyBytes, config.maxInflateBytes);
		if (read instanceof Response) return read;
		const parsed = read.value;
		let batch;
		try {
			batch = validateBatch(parsed);
		} catch (error) {
			if (error instanceof BatchShapeError) return json(400, { error: error.message });
			throw error;
		}
		const job = batch.events[0]?.job ?? batch.recordings[0]?.job;
		if (job) {
			// A JobId never seen (here or by the fleet) counts against the new servers a minute, so random JobIds can't each
			// get a fresh per-server bucket.
			const seen = ingestSenders.get(job);
			const known = (seen !== undefined && clock() - seen < ERROR_SENDER_TTL_MS) || (fleet ? await fleet.knows(job) : false);
			if (!known) {
				const verdict = newIngestJobs.take(job);
				if (verdict !== "ok") {
					if (verdict === "flood") log(`ingest: more than ${newIngestJobs.perMinute} new JobIds this minute; refusing new ones until it ends`);
					return json(429, { error: "rate limited: too many new JobIds this minute" }, { "retry-after": String(newIngestJobs.retryAfter()) });
				}
			}
			if (!jobLimiter.take(`job:${job}`)) return tooMany(jobLimiter.retryAfter(`job:${job}`));
			ingestSenders.delete(job);
			ingestSenders.set(job, clock());
			while (ingestSenders.size > ERROR_SENDERS_MAX) ingestSenders.delete(ingestSenders.keys().next().value as string);
		} else if (!noJobLimiter.take("game-key")) return tooMany(noJobLimiter.retryAfter("game-key"));
		// Identity rows (pid -> UserId) go to the identity table, never into the events.
		const who = parseIdentities(isRecordLike(parsed) ? parsed.identities : undefined, clock());
		const known = who.rows.filter((r) => !warehouse.isErased(r.pid));
		if (known.length) await identities.upsert(known);
		// The writer (awaited) puts the rows in the raw file; the live view and others get the same message.
		try {
			await bus.publish("events", { events: batch.events, recordings: batch.recordings, rejected: batch.rejected, rt: clock() }, read.bytes);
		} catch (error) {
			// Stopping: the raw files are closed (the next server owns them); the sender sends the batch again.
			if (error instanceof RawLogClosed) return restarting();
			throw error;
		}
		metrics.rowsIn(batch.events.length + batch.recordings.length, read.bytes);
		return json(202, {
			accepted: batch.events.length + batch.recordings.length,
			rejected: batch.rejected,
			...(batch.errors.length ? { errors: batch.errors } : {}),
			...(who.rows.length || who.rejected ? { identities: known.length, identitiesRejected: who.rejected } : {}),
		});
	}

	/** A JobId seen by POST /v1/errors (or the fleet) lately: it skips the never-seen gate. */
	async function knownErrorSender(job: string): Promise<boolean> {
		const seen = errorSenders.get(job);
		if (seen !== undefined && clock() - seen < ERROR_SENDER_TTL_MS) return true;
		return fleet ? fleet.knows(job) : false;
	}
	function rememberErrorSender(job: string): void {
		errorSenders.delete(job);
		errorSenders.set(job, clock());
		while (errorSenders.size > ERROR_SENDERS_MAX) errorSenders.delete(errorSenders.keys().next().value as string);
	}

	/**
	 * POST /v1/errors (API key): error logs, templated and fingerprinted by the game. Limits: per address, per JobId (`j`,
	 * required), never-seen JobIds per minute, and the store's queue (429 when full); the store bounds the rest.
	 */
	async function postErrors(req: Request, ip: string): Promise<Response> {
		if (!auth.hasGameKey(req)) return badGameKey(req, ip, "error log");
		if (!ipLimiter.take(ip)) return tooMany(ipLimiter.retryAfter(ip));
		if (!errorIpLimiter.take(ip)) return tooMany(errorIpLimiter.retryAfter(ip));
		if (errors.full) return tooMany(1);
		const read = await readJsonBody(req, Math.min(config.maxBodyBytes, ERRORS_MAX_BODY), Math.min(config.maxInflateBytes, ERRORS_MAX_INFLATE));
		if (read instanceof Response) return read;
		const at = clock();
		let batch;
		try {
			batch = parseErrorBatch(read.value, at, req.headers.get("x-tt-job"));
		} catch (error) {
			if (error instanceof ErrorInputError) return json(400, { error: error.message });
			throw error;
		}
		const job = batch.job;
		if (!(await knownErrorSender(job))) {
			const verdict = newErrorJobs.take(job);
			if (verdict !== "ok") {
				if (verdict === "flood") log(`error logs: more than ${newErrorJobs.perMinute} new JobIds this minute; refusing new ones until it ends`);
				return json(429, { error: "rate limited: too many new JobIds this minute" }, { "retry-after": String(newErrorJobs.retryAfter()) });
			}
		}
		if (!errorJobLimiter.take(`job:${job}`)) return tooMany(errorJobLimiter.retryAfter(`job:${job}`));
		rememberErrorSender(job);
		// Drop rules: matching items end here (counted per rule), never queued or stored.
		const { kept, dropped, overBudget } = currentDropper().filter(batch.items);
		if (overBudget && clock() - dropBudgetLogAt > 60_000) {
			dropBudgetLogAt = clock();
			log(`error drop rules: a batch ran out of its matching time; ${overBudget} item(s) kept unfiltered (slow /regex/ rules?)`);
		}
		if (dropped) batch = { ...batch, items: kept, total: kept.reduce((n, item) => n + item.count, 0) };
		if (batch.items.length) {
			if (errors.full) return tooMany(1);
			try {
				await bus.publish("error", { ...batch, at, ip }, read.bytes);
			} catch (error) {
				if (error instanceof ErrorQueueFull) return tooMany(1);
				throw error;
			}
		}
		return json(202, { accepted: batch.items.length, rejected: batch.rejected, ...(dropped ? { dropped } : {}), ...(batch.errors.length ? { errors: batch.errors } : {}) });
	}

	/** GET /v1/errors/drop-rules: the saved rules, each one's drops since the process started, and parse errors (env rules). */
	function dropRulesView() {
		const dropper = currentDropper();
		const rules = runtime.get("errorDropRules").map((rule) => {
			let error: string | undefined;
			try {
				compileDropExpr(rule.expr);
			} catch (e) {
				error = (e as Error).message;
			}
			return { ...rule, ...(error ? { error } : {}) };
		});
		return { rules, counts: dropper.stats(), since: new Date(dropper.since).toISOString(), source: runtime.source("errorDropRules") };
	}

	/**
	 * POST /v1/errors/drop-rules/preview { expr, days? }: whether the expression parses, and which stored error kinds it
	 * would have dropped (most recently seen first, at most 50, with their occurrences in the last `days`, default 7).
	 * Saving a rule never deletes what is stored; it only stops new ones.
	 */
	async function previewDropRule(req: Request): Promise<Response> {
		const raw = await readCapped(req, 8 * 1024);
		if (!raw) return json(413, { error: "body too large" });
		let body: { expr?: unknown; days?: unknown };
		try {
			body = JSON.parse(Buffer.from(raw).toString("utf8")) as typeof body;
		} catch {
			return json(400, { error: "body is not JSON" });
		}
		if (typeof body.expr !== "string") return json(400, { error: "expr is a string" });
		const days = body.days === undefined ? 7 : body.days;
		if (typeof days !== "number" || !Number.isInteger(days) || days < 1 || days > 90) return json(400, { error: "days is 1 to 90" });
		let test: (s: { message: string; stack: string | null; realm: string; branch: string | null; build: string | null; fp: string }) => boolean;
		try {
			test = compileDropExpr(body.expr).test;
		} catch (error) {
			if (error instanceof DropRuleError) return json(200, { ok: false, error: error.message });
			throw error;
		}
		const kinds = await errors.kindsForPreview(clock() - days * 86_400_000);
		// Time-boxed like ingest's matching: past 300 ms the rest isn't checked (`checked` says how many were).
		const deadline = performance.now() + 300;
		const matched: typeof kinds = [];
		let checked = 0;
		for (const k of kinds) {
			if (performance.now() > deadline) break;
			checked++;
			if (test({ message: k.template, stack: k.stack, realm: k.realm, branch: k.branch, build: k.build, fp: k.fp })) matched.push(k);
		}
		const recent = (list: typeof kinds) => list.reduce((n, k) => n + k.recent, 0);
		return json(200, {
			ok: true,
			days,
			kinds: kinds.length,
			...(checked < kinds.length ? { checked, truncated: true } : {}),
			matchedKinds: matched.length,
			matchedOccurrences: recent(matched),
			allOccurrences: recent(kinds),
			matches: matched.slice(0, 50).map((k) => ({ fp: k.fp, template: k.template, realm: k.realm, lastAt: new Date(k.lastAt).toISOString(), occurrences: k.recent })),
		});
	}

	/**
	 * POST /v1/fleet/audit (API key): one run_luau decision from a game server (fleet/audit.ts), written to the audit log
	 * as `fleet.run_luau` before the answer. The actor is the game key (never the claimed user: anyone holding the key
	 * could send any UserId), the record's fields go in the details. Limits: per key first (before the body is read),
	 * then per JobId (Studio's empty JobId: per address). Refused records (400, 413, 429) write nothing.
	 */
	async function postFleetAudit(req: Request, ip: string): Promise<Response> {
		const key = auth.bearerKey(req);
		if (!key || !auth.hasGameKey(req)) return badGameKey(req, ip, "fleet audit");
		if (!fleetAuditLimiters.key.take(key.id)) return tooMany(fleetAuditLimiters.key.retryAfter(key.id));
		// Plain or gzip like the other game posts; 8 KB sent and 8 KB inflated.
		const read = await readJsonBody(req, FLEET_AUDIT_BODY_MAX, FLEET_AUDIT_BODY_MAX);
		if (read instanceof Response) return read;
		let record;
		try {
			record = parseFleetAudit(read.value);
		} catch (error) {
			if (error instanceof FleetAuditInputError) return json(400, { error: error.message });
			throw error;
		}
		const jobKey = record.job || `ip:${ip}`;
		if (!fleetAuditLimiters.job.take(jobKey)) return tooMany(fleetAuditLimiters.job.retryAfter(jobKey));
		await audit.record({
			actor: actorOfUser({ kind: "key", id: key.id, name: key.name }),
			role: "game",
			via: "bearer",
			ip,
			action: FLEET_AUDIT_ACTION,
			outcome: auditOutcomeOf(record.outcome),
			details: fleetAuditDetails(record),
			textMax: 500,
		});
		return json(200, { ok: true });
	}

	/** POST /v1/identity (API key): identity rows from Basin games (the framework posts them to the fleet API). */
	async function postIdentity(req: Request, ip: string): Promise<Response> {
		if (!auth.hasGameKey(req)) return badGameKey(req, ip, "identity");
		if (!ipLimiter.take(ip)) return tooMany(ipLimiter.retryAfter(ip));
		// The erased list lives in DuckDB: without it an erased player's link could come back, so this waits for a handover.
		if (config.parts.has("analytics") && !warehouse) return analyticsUnavailable();
		const raw = await readCapped(req, 256 * 1024);
		if (!raw) return json(413, { error: "body too large" });
		let body: unknown;
		try {
			body = JSON.parse(Buffer.from(raw).toString("utf8"));
		} catch {
			return json(400, { error: "body is not JSON" });
		}
		const list = isRecordLike(body) && Array.isArray(body.identities) ? body.identities : body;
		const who = parseIdentities(list, clock());
		const known = who.rows.filter((r) => !warehouse?.isErased(r.pid));
		if (known.length) await identities.upsert(known);
		return json(202, { accepted: known.length, rejected: who.rejected });
	}

	/** POST /v1/notify/intents | opened | played (API key): plans/29 intents, opens and plays. */
	async function notifyGame(req: Request, path: string, ip: string): Promise<Response> {
		if (req.method !== "POST") return json(405, { error: "POST only" });
		if (!auth.hasGameKey(req)) return badGameKey(req, ip, "notify");
		if (!ipLimiter.take(ip)) return tooMany(ipLimiter.retryAfter(ip));
		if (!notifyLimiter.take(ip)) return tooMany(notifyLimiter.retryAfter(ip));
		const intents = path === "/v1/notify/intents";
		const read = await readJsonBody(req, intents ? INTENTS_BODY_MAX : SMALL_BODY_MAX, intents ? INTENTS_BODY_MAX * 4 : SMALL_BODY_MAX);
		if (read instanceof Response) return read;
		const r = intents ? await notify.intents(read.value) : path === "/v1/notify/opened" ? await notify.opened(read.value) : await notify.played(read.value);
		return json(r.status, r.body);
	}

	/**
	 * GET /v1/notify/user?uid=|pid=|name= (owners): one player's notifications. The player is found by UserId, by pid
	 * (identities) or by a username / display name already in the profile cache (no Roblox lookup); erased pids are
	 * unknown. Answers the identity, the backend's state from notify.db (consent as inferred and when, mute, every send
	 * with its opens and plays, the intents) and the player's notify rows from the events (prompt checks / shown / closed
	 * with where / secs / err, inferred consent, opens, plays) when analytics is open.
	 */
	/**
	 * GET /v1/notify/recent?limit=&kind= (owners): the newest sends of everyone (default 100, at most 500), each with the
	 * player's username / display name when the profile cache knows it (no Roblox lookup here).
	 */
	async function notifyRecent(url: URL): Promise<Response> {
		const limitText = url.searchParams.get("limit");
		const limit = limitText === null ? 100 : Number(limitText);
		if (!Number.isInteger(limit) || limit < 1 || limit > 500) return json(400, { error: "limit is 1..500" });
		const kind = url.searchParams.get("kind") ?? undefined;
		if (kind !== undefined && !/^[a-z0-9_]{1,24}$/.test(kind)) return json(400, { error: "bad kind" });
		const view = await notify.recentView(limit, kind);
		return json(200, {
			sends: view.sends.map((s) => {
				const profile = robloxProfiles.peek(s.userId)?.profile;
				return { ...s, name: profile?.name ?? null, displayName: profile?.displayName ?? null };
			}),
		});
	}

	/**
	 * GET /v1/notify/users?state=subscribed|not_subscribed|unknown|muted&q=&limit=&cursor=&format=csv (owners): the opt-in
	 * list. Roblox has no API for it: the backend learns a player's answer from Roblox's answer to a send (notify_users).
	 * One keyset page (default 50, at most 200) plus the counts of every state; `q` is a UserId or a name in the profile
	 * cache (no Roblox lookup). `format=csv` walks the pages up to NOTIFY_CSV_MAX rows (rate-limited per owner).
	 */
	async function notifyUsers(req: Request, who: string): Promise<Response> {
		const p = new URL(req.url).searchParams;
		const state = (p.get("state") ?? "subscribed") as OptinState;
		if (!(OPTIN_STATES as readonly string[]).includes(state)) return json(400, { error: `state is one of ${OPTIN_STATES.join(", ")}` });
		const csv = p.get("format") === "csv";
		if (p.get("format") !== null && !csv) return json(400, { error: "format is csv (or leave it out for JSON)" });
		const limitText = p.get("limit");
		const limit = limitText === null ? 50 : Number(limitText);
		if (!Number.isInteger(limit) || limit < 1 || limit > 200) return json(400, { error: "limit is 1..200" });
		let after: OptinCursor | undefined;
		const cursorText = p.get("cursor");
		if (cursorText) {
			after = parseOptinCursor(cursorText);
			if (!after) return json(400, { error: "bad cursor" });
		}
		const q = (p.get("q") ?? "").trim();
		let uids: number[] | undefined;
		if (q) {
			if (q.length > 64) return json(400, { error: "q is at most 64 characters" });
			if (/^\d{1,19}$/.test(q)) {
				const uid = parseUid(q);
				uids = uid === undefined ? [] : [uid];
			} else if (/^@?[A-Za-z0-9_ .-]{1,64}$/.test(q)) uids = robloxProfiles.findByName(q.replace(/^@/, ""), 50);
			else return json(400, { error: "q is a UserId or a username / display name" });
		}
		const named = (u: OptinUser) => {
			const profile = robloxProfiles.peek(u.userId)?.profile;
			return { ...u, name: profile?.name ?? null, displayName: profile?.displayName ?? null };
		};
		if (!csv) {
			const view = await notify.usersView(state, { limit, ...(after ? { after } : {}), ...(uids ? { uids } : {}) });
			return json(200, { counts: view.counts, users: view.users.map(named), next: view.next });
		}
		if (!notifyExportLimiter.take(who)) return tooMany(notifyExportLimiter.retryAfter(who));
		const lines = ["user_id,name,state,optin_at,last_seen,online,mute_until,sends,opened"];
		const isoOr = (ms: number | null) => (ms ? new Date(ms).toISOString() : "");
		let cursor = after;
		let truncated = false;
		for (;;) {
			const view = await notify.usersView(state, { limit: 200, ...(cursor ? { after: cursor } : {}), ...(uids ? { uids } : {}) });
			for (const u of view.users.map(named)) {
				if (lines.length > NOTIFY_CSV_MAX) {
					truncated = true;
					break;
				}
				lines.push([u.userId, csvCell(u.name ?? ""), u.optin ?? "unknown", isoOr(u.optinAt), isoOr(u.lastSeen), u.online ? 1 : 0, isoOr(u.muteUntil), u.sends, u.opened].join(","));
			}
			if (truncated || !view.next) {
				truncated ||= Boolean(view.next) && lines.length > NOTIFY_CSV_MAX;
				break;
			}
			cursor = parseOptinCursor(view.next);
		}
		// Counts only: never a UserId (player data).
		noteAudit(req, { action: "notify.users.export", details: { state, rows: lines.length - 1, truncated, search: Boolean(q) } });
		return new Response(lines.join("\n") + "\n", {
			status: 200,
			headers: { "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="notify-${state}.csv"`, "cache-control": "no-store", "x-truncated": truncated ? "1" : "0" },
		});
	}

	async function notifyUser(url: URL): Promise<Response> {
		const uidText = url.searchParams.get("uid");
		const pidText = url.searchParams.get("pid");
		const name = url.searchParams.get("name");
		let uid: number | undefined;
		let matches: number[] = [];
		if (uidText) {
			uid = parseUid(uidText);
			if (uid === undefined) return json(400, { error: "uid must be a UserId (digits)" });
		} else if (pidText) {
			if (!PID_PATTERN.test(pidText)) return json(400, { error: "bad pid" });
			if (warehouse?.isErased(pidText)) return json(404, { error: "no such player" });
			uid = (await identities.byPid(pidText))?.uid;
			if (uid === undefined) return json(404, { error: "no UserId known for that pid" });
		} else if (name) {
			if (!/^[A-Za-z0-9_ .-]{1,64}$/.test(name)) return json(400, { error: "name is a Roblox username or display name" });
			matches = robloxProfiles.findByName(name);
			uid = matches[0];
			if (uid === undefined) return json(404, { error: "no player with that name in the name cache: search by UserId or pid (names are known once a player card was looked up)" });
		} else return json(400, { error: "give uid, pid or name" });
		const pids = (await identities.byUid(uid)).map((i) => i.pid).filter((p) => !warehouse?.isErased(p));
		const profile = robloxProfiles.peek(uid)?.profile;
		let events: unknown = null;
		let eventsError: string | undefined;
		if (warehouse && analytics === "ready" && pids.length) {
			try {
				events = await warehouse.query("notify-player", { from: new Date(clock() - 400 * DAY_MS).toISOString() }, { pids: pids.slice(0, 20) });
			} catch (error) {
				eventsError = ((error as Error).message ?? String(error)).slice(0, 200);
			}
		} else if (config.parts.has("analytics") && pids.length) eventsError = "analytics is not open yet (a deploy handover): try again in a few seconds";
		return json(200, {
			...(await notify.userView(uid)),
			pids,
			name: profile?.name ?? null,
			displayName: profile?.displayName ?? null,
			...(matches.length > 1 ? { otherMatches: matches.slice(1) } : {}),
			events,
			...(eventsError ? { eventsError } : {}),
		});
	}

	/** The plans/29 admin routes (owners; the gate ran): config, status, keys, test, send. */
	async function notifyAdmin(req: Request, path: string, admin: SignedIn): Promise<Response> {
		const method = req.method;
		const body = async (max: number): Promise<unknown | Response> => {
			if (!/^application\/json\b/i.test(req.headers.get("content-type") ?? "")) return json(415, { error: "send JSON" });
			const raw = await readCapped(req, max);
			if (!raw) return json(413, { error: `body over ${max} bytes` });
			try {
				return JSON.parse(Buffer.from(raw).toString("utf8")) as unknown;
			} catch {
				return json(400, { error: "body is not JSON" });
			}
		};
		const answer = (r: Reply) => json(r.status, r.body);
		if (path === "/v1/notify/status") return method === "GET" ? answer(await notify.status()) : json(405, { error: "GET only" });
		if (path === "/v1/notify/user") return method === "GET" ? notifyUser(new URL(req.url)) : json(405, { error: "GET only" });
		if (path === "/v1/notify/recent") return method === "GET" ? notifyRecent(new URL(req.url)) : json(405, { error: "GET only" });
		if (path === "/v1/notify/users") return method === "GET" ? notifyUsers(req, actorOf(admin).who) : json(405, { error: "GET only" });
		if (path === "/v1/notify/scheduled") {
			if (method !== "GET") return json(405, { error: "GET only" });
			const uid = Number(new URL(req.url).searchParams.get("uid"));
			if (!Number.isSafeInteger(uid) || uid <= 0) return json(400, { error: "give uid (a Roblox UserId)" });
			return json(200, await notify.scheduledView(uid));
		}
		if (path === "/v1/notify/config") {
			if (method === "GET") return answer(await notify.getConfig());
			if (method !== "PUT") return json(405, { error: "GET or PUT only" });
			if (!notifyAdminLimiter.take("admin")) return tooMany(notifyAdminLimiter.retryAfter("admin"));
			const b = await body(CONFIG_BODY_MAX);
			if (b instanceof Response) return b;
			const r = await notify.putConfig(b, actorOf(admin).who);
			noteAudit(req, { action: "notify.config", ...(r.status === 200 ? { details: { kinds: r.kinds ?? [] } } : { outcome: "failed", details: { error: String(r.body.error).slice(0, 200) } }) });
			return answer(r);
		}
		if (path === "/v1/notify/keys") {
			if (method !== "PUT") return json(405, { error: "PUT only" });
			if (!notifyAdminLimiter.take("admin")) return tooMany(notifyAdminLimiter.retryAfter("admin"));
			const b = await body(SMALL_BODY_MAX);
			if (b instanceof Response) return b;
			const r = await notify.putKeys(b);
			// Never the keys: whether a previous one came along, and since when.
			noteAudit(req, { action: "notify.keys", ...(r.status === 200 ? { details: { previous: Boolean((b as { previous?: unknown }).previous), since: (b as { since?: unknown }).since } } : { outcome: "failed" }) });
			return answer(r);
		}
		if (path === "/v1/notify/user/reset-rev") {
			// A player's revs back to 0 (a forged far-future rev held their notifications back). Counts only in the audit.
			if (method !== "POST") return json(405, { error: "POST only" });
			if (!notifyAdminLimiter.take("admin")) return tooMany(notifyAdminLimiter.retryAfter("admin"));
			const b = await body(SMALL_BODY_MAX);
			if (b instanceof Response) return b;
			const r = await notify.resetRevs(b);
			noteAudit(req, { action: "notify.user.reset-rev", details: { status: r.status, ...(r.status === 200 ? { intents: r.body.intents, prefs: r.body.prefs } : {}) } });
			return answer(r);
		}
		if (path === "/v1/notify/test" || path === "/v1/notify/send") {
			if (method !== "POST") return json(405, { error: "POST only" });
			if (!notifyAdminLimiter.take("admin")) return tooMany(notifyAdminLimiter.retryAfter("admin"));
			const b = await body(SMALL_BODY_MAX);
			if (b instanceof Response) return b;
			const test = path === "/v1/notify/test";
			const r = test ? await notify.test(b) : await notify.send(b);
			// Counts and names only: never the UserId (player data).
			noteAudit(req, { action: test ? "notify.test" : "notify.send", details: { status: r.status, ...(typeof r.body.nid === "string" ? { nid: r.body.nid } : {}), ...(typeof r.body.skipped === "string" ? { skipped: r.body.skipped } : {}), ...(test ? { kind: String((b as { kind?: unknown }).kind ?? "").slice(0, 24) } : {}) } });
			return answer(r);
		}
		return notFound();
	}

	// Admin routes ------------------------------------------------------------------------------------------------------

	/** GET /v1/identity (admin): ?pid= or ?uid=, or the count and whether a backfill can run. */
	async function getIdentity(url: URL): Promise<Response> {
		const pid = url.searchParams.get("pid");
		const uidText = url.searchParams.get("uid");
		if (pid) {
			if (!PID_PATTERN.test(pid)) return json(400, { error: "bad pid" });
			const found = await identities.byPid(pid);
			return json(200, { identities: found ? [found] : [] });
		}
		if (uidText) {
			const uid = parseUid(uidText);
			if (uid === undefined) return json(400, { error: "uid must be a UserId (digits)" });
			return json(200, { identities: await identities.byUid(uid) });
		}
		const nameText = url.searchParams.get("name");
		if (nameText) {
			if (!USERNAME_SEARCH.test(nameText)) return json(400, { error: "name must be a Roblox username" });
			const uid = await robloxProfiles.resolveUsername(nameText);
			return json(200, { identities: uid === undefined ? [] : await identities.byUid(uid) });
		}
		return json(200, { count: await identities.count(), backfill: Boolean(config.openCloudKey && config.universeId) });
	}

	/**
	 * GET /v1/identity/resolve?pid=a,b&uid=1,2 (identity:resolve: admins, analysts, support and lookup keys): pid -> UserId and UserId -> pids in bulk, for
	 * scripts and LLM agents. Ids only: no names, avatars or play history. Erased pids are unknown. Viewers don't hold
	 * identity:resolve (the privacy check). Each call is logged with counts, never the ids.
	 */
	async function resolveIdentity(req: Request, url: URL, ip: string): Promise<Response> {
		// The gate let an identity:resolve caller through (permissions.ts ROUTES).
		const principal = gatedPrincipals.get(req);
		if (!principal) return json(401, { error: "not signed in: this needs an API key or a session" });
		const user = "user" in principal ? principal.user : undefined;
		const key = principal.via === "bearer" ? principal.key : undefined;
		const caller = user?.kind === "roblox" ? `member ${user.userId}` : key ? `key ${key.name}` : "session";
		if (req.method !== "GET") return json(405, { error: "GET only" });
		if (!resolveLimiter.take(ip)) return tooMany(resolveLimiter.retryAfter(ip));
		const list = (name: string) => [...new Set(url.searchParams.getAll(name).flatMap((v) => v.split(",")).map((v) => v.trim()).filter(Boolean))];
		const pids = list("pid");
		const uidTexts = list("uid");
		if (!pids.length && !uidTexts.length) return json(400, { error: "give pid=<pid>[,<pid>...] and/or uid=<UserId>[,<UserId>...]" });
		if (pids.length + uidTexts.length > RESOLVE_MAX) return json(400, { error: `at most ${RESOLVE_MAX} pids and UserIds in one request` });
		const badPid = pids.find((p) => !PID_PATTERN.test(p));
		if (badPid !== undefined) return json(400, { error: "bad pid" });
		const uids: number[] = [];
		for (const text of uidTexts) {
			const uid = parseUid(text);
			if (uid === undefined) return json(400, { error: "uid must be a UserId (digits)" });
			if (!uids.includes(uid)) uids.push(uid);
		}
		const erased = (pid: string) => warehouse?.isErased(pid) === true;
		const known = await identities.uids(pids.filter((p) => !erased(p)));
		const byPid = pids.map((pid) => ({ pid, uid: known.get(pid) ?? null }));
		const byUid: { uid: number; pids: string[] }[] = [];
		for (const uid of uids) byUid.push({ uid, pids: (await identities.byUid(uid)).map((i) => i.pid).filter((p) => !erased(p)) });
		log(`identity resolve: ${pids.length} pid(s), ${uids.length} UserId(s) by ${caller} from ${ip}`);
		return json(200, { byPid, byUid });
	}

	/**
	 * GET /v1/identity/<pid>/profile (admin): the pid's UserId and its Roblox username, display name and avatar headshot,
	 * looked up by the server (RobloxProfiles: fixed hosts, timeouts, cached). `linked: false` when no UserId is known;
	 * `roblox` says how the lookup went, and the UserId is there even when Roblox didn't answer.
	 */
	async function playerProfile(pid: string, ip: string): Promise<Response> {
		if (!PID_PATTERN.test(pid)) return json(400, { error: "bad pid" });
		if (!profileLimiter.take(ip)) return tooMany(profileLimiter.retryAfter(ip));
		const found = await identities.byPid(pid);
		if (!found) return json(200, { pid, linked: false });
		const { profile, status, cached } = await robloxProfiles.get(found.uid);
		return json(200, { pid, linked: true, uid: found.uid, roblox: status, cached, name: profile.name, displayName: profile.displayName, avatar: profile.avatar });
	}

	/**
	 * GET /v1/players/<pid>/bans[?fresh=1] (every signed-in role): the player's Roblox bans, current and history
	 * (server/player-bans.ts). Owners get private reasons and who banned; viewers don't. `linked: false` without a UserId.
	 */
	async function playerBansRoute(pid: string, url: URL, ip: string, owner: boolean): Promise<Response> {
		if (!PID_PATTERN.test(pid)) return json(400, { error: "bad pid" });
		if (warehouse?.isErased(pid)) return json(404, { error: "no such player" });
		if (!bansLimiter.take(ip)) return tooMany(bansLimiter.retryAfter(ip));
		const found = await identities.byPid(pid);
		if (!found) return json(200, { pid, linked: false, configured: playerBans.configured });
		if (!playerBans.configured) return json(200, { pid, linked: true, uid: found.uid, configured: false });
		try {
			const bans = await playerBans.get(found.uid, url.searchParams.get("fresh") === "1");
			return json(200, { pid, linked: true, configured: true, owner, ...(owner ? bans : forViewer(bans)) });
		} catch (error) {
			if (error instanceof PlayerBansError) return json(error.status, { error: error.message });
			throw error;
		}
	}

	/**
	 * A ban or unban by a key that can never do it (a fleet, lookup or support key) is
	 * turned away before anything notes its caller: named here so the refusal is audited too. Capped, so a leaked
	 * key can't fill the audit log; callers without any valid key are not recorded.
	 */
	function noteBanRefusal(req: Request, path: string, ip: string): void {
		if (!adminIpOk(ip) || blockedResponse(ip)) return;
		const key = auth.bearerKey(req);
		const principal = key && auth.keyPrincipal(key);
		// The callers with a `user` are named by the gate.
		if (!key || !principal || "user" in principal || !banRefusalLimiter.take(key.id)) return;
		noteAudit(req, { ...routeAction(req.method, path), actor: actorOfUser({ kind: "key", id: key.id, name: key.name }), role: principal.role === "game" ? "game" : "none", via: "bearer" });
	}

	/**
	 * POST /v1/players/<pid>/ban and /unban (admins): through Open Cloud, in the whole experience. The audit entry (written
	 * after the answer, see `handle`) has the pid, UserId and duration, never a reason. Roblox is asked once, never again.
	 */
	async function changeBan(req: Request, pid: string, kind: "ban" | "unban", ip: string): Promise<Response> {
		const note = (details: Record<string, unknown>) => noteAudit(req, { action: `player.${kind}`, details });
		if (!PID_PATTERN.test(pid)) return json(400, { error: "bad pid" });
		note({ pid });
		if (!banWriteLimiter.take(ip)) return tooMany(banWriteLimiter.retryAfter(ip));
		if (!/^application\/json\b/i.test(req.headers.get("content-type") ?? "")) return json(415, { error: "send JSON" });
		const raw = await readCapped(req, BAN_BODY_MAX);
		if (!raw) return json(413, { error: "body too large" });
		let ban: ReturnType<typeof parseBan> | undefined;
		let expected: number | undefined;
		try {
			const body: unknown = JSON.parse(Buffer.from(raw).toString("utf8"));
			if (kind === "ban") ban = parseBan(body);
			expected = ban ? ban.uid : parseUnban(body).uid;
		} catch (error) {
			return json(400, { error: error instanceof BanInputError ? error.message : "body is not JSON" });
		}
		if (ban) note({ duration: ban.durationSeconds === null ? "permanent" : `${ban.durationSeconds}s`, alts: !ban.excludeAltAccounts });
		if (warehouse?.isErased(pid)) return json(404, { error: "no such player" });
		const found = await identities.byPid(pid);
		if (!found) return json(404, { error: "this player has no known UserId" });
		note({ uid: found.uid });
		if (expected !== undefined && expected !== found.uid) return json(409, { error: "this player belongs to another UserId now; reload the page" });
		if (!banWriteAllLimiter.take("all")) return tooMany(banWriteAllLimiter.retryAfter("all"));
		try {
			const current = ban ? await playerBans.ban(found.uid, ban) : await playerBans.unban(found.uid);
			return json(200, { ok: true, pid, uid: found.uid, current });
		} catch (error) {
			if (!(error instanceof PlayerBansError)) throw error;
			// Roblox's answer never came: the log must not read as if nothing happened.
			if (error.unknown) note({ result: "unknown" });
			return json(error.status, { error: error.message, ...(error.unknown ? { unknown: true } : {}) });
		}
	}

	/**
	 * The error -> players and experiment -> players lists' identities: UserIds from the identity table, Roblox names from the profile cache only (a
	 * few uncached ones are looked up in the background, bounded by RobloxProfiles' own caps, so the next refresh has
	 * them), and erased pids as null (left out).
	 */
	async function playerIdentities(pids: string[]): Promise<Map<string, PlayerIdentity | null>> {
		const out = new Map<string, PlayerIdentity | null>();
		const uids = await identities.uids(pids);
		let warm = PLAYER_NAME_WARM;
		for (const pid of pids) {
			if (warehouse?.isErased(pid)) {
				out.set(pid, null);
				continue;
			}
			const uid = uids.get(pid);
			if (uid === undefined) continue;
			const cached = robloxProfiles.peek(uid);
			if (!cached?.fresh && warm-- > 0) void robloxProfiles.get(uid).catch(() => undefined);
			const profile = cached?.profile;
			out.set(pid, { uid, ...(profile?.name ? { name: profile.name } : {}), ...(profile?.displayName ? { displayName: profile.displayName } : {}) });
		}
		return out;
	}

	/**
	 * GET /v1/place (every signed-in role): the game's name, live players and icon for the sidebar card. The game is
	 * TYPETORCH_UNIVERSE_ID, else the PlaceId of the server heard from last; neither: `{ configured: false }`.
	 */
	async function placeCard(ip: string): Promise<Response> {
		if (!placeLimiter.take(ip)) return tooMany(placeLimiter.retryAfter(ip));
		const fleetPlace = fleet ? await fleet.latestPlaceId() : null;
		if (!config.universeId && !fleetPlace) return json(200, { configured: false });
		const { place, status, cached } = await robloxPlace.get(config.universeId ? { universeId: config.universeId } : { placeId: fleetPlace as number });
		const placeId = place.placeId ?? fleetPlace;
		// Roblox gave no count (the experience is hidden from anonymous lookups): the fleet's own, from the heartbeats.
		const playing = place.playing ?? (fleet ? await fleet.livePlayers() : null);
		return json(200, { configured: true, roblox: status, cached, ...place, playing, ...(place.playing === null && playing !== null ? { playingFrom: "fleet" } : {}), placeId, url: placeId ? `https://www.roblox.com/games/${placeId}` : null });
	}

	/**
	 * GET /v1/roblox/products?gamepass=1,2&product=3 (every signed-in role): each game pass and developer product's name,
	 * Robux price and icon, for the explorer's product tooltips. Ids are positive integers, at most MAX_PRODUCT_IDS in all.
	 * An item Roblox doesn't know or doesn't answer for comes back with its id, its status and no name.
	 */
	async function productInfo(url: URL, ip: string): Promise<Response> {
		for (const key of url.searchParams.keys()) {
			if (key !== "gamepass" && key !== "product") return json(400, { error: "only gamepass and product ids" });
		}
		if (url.searchParams.getAll("gamepass").length > 1 || url.searchParams.getAll("product").length > 1) return json(400, { error: "one gamepass and one product list" });
		const gamepass = parseIdList(url.searchParams.get("gamepass"));
		const product = parseIdList(url.searchParams.get("product"));
		if (!gamepass || !product) return json(400, { error: "ids must be comma-separated positive integers" });
		if (!gamepass.length && !product.length) return json(400, { error: "no ids: ?gamepass=1,2&product=3" });
		if (gamepass.length + product.length > MAX_PRODUCT_IDS) return json(400, { error: `at most ${MAX_PRODUCT_IDS} ids` });
		if (!productsLimiter.take(ip)) return tooMany(productsLimiter.retryAfter(ip));
		return json(200, { items: await robloxProducts.get({ gamepass, product }) });
	}

	/**
	 * GET /v1/roblox/servers/<job>/logs (every signed-in role): one page of the errors and warnings Roblox kept for a game
	 * server. Roblox files them under the server's place and place version: the fleet's row has both (heartbeat `p` /
	 * `pv`), `placeId` / `placeVersion` in the query name them for a server the fleet doesn't know or an older kernel.
	 */
	async function serverLogs(job: string, url: URL, ip: string): Promise<Response> {
		const allowed = new Set(["severity", "search", "order", "pageToken", "placeId", "placeVersion"]);
		for (const key of url.searchParams.keys()) {
			if (!allowed.has(key)) return json(400, { error: `unknown parameter ${JSON.stringify(key.slice(0, 40))}` });
			if (url.searchParams.getAll(key).length > 1) return json(400, { error: `one ${key}` });
		}
		if (!/^[A-Za-z0-9-]{1,64}$/.test(job)) return json(400, { error: "bad JobId" });
		const severity = (url.searchParams.get("severity") ?? "").split(",").filter((s) => s !== "");
		if (severity.length > 8 || !severity.every((s) => SEVERITY_PATTERN.test(s))) return json(400, { error: "severity: up to 8 comma-separated words" });
		const search = url.searchParams.get("search") ?? "";
		if (search.length > SEARCH_MAX) return json(400, { error: `search: at most ${SEARCH_MAX} characters` });
		const order = url.searchParams.get("order");
		if (order !== null && order !== "asc" && order !== "desc") return json(400, { error: "order: asc or desc" });
		const pageToken = url.searchParams.get("pageToken") ?? "";
		if (pageToken.length > 2048 || /[^\x21-\x7e]/.test(pageToken)) return json(400, { error: "bad pageToken" });
		const asId = (name: string): number | undefined | null => {
			const raw = url.searchParams.get(name);
			if (raw === null) return undefined;
			return /^[1-9]\d{0,15}$/.test(raw) && Number.isSafeInteger(Number(raw)) ? Number(raw) : null;
		};
		const askedPlace = asId("placeId");
		const askedVersion = asId("placeVersion");
		if (askedPlace === null || askedVersion === null) return json(400, { error: "placeId and placeVersion are positive integers" });
		if (!robloxServers.configured) return json(409, { error: "Roblox server management is off: set OPENCLOUD_API_KEY (scope universe:read) and TYPETORCH_UNIVERSE_ID" });
		const known = fleet ? await fleet.placeOf(job) : null;
		const placeId = askedPlace ?? known?.placeId ?? undefined;
		const placeVersion = askedVersion ?? known?.placeVersion ?? undefined;
		if (!placeId || !placeVersion) {
			return json(409, {
				error: "the server's place version isn't known (its kernel doesn't send `pv` yet): pass placeVersion (and placeId) in the query",
				placeId: placeId ?? null,
				placeVersion: placeVersion ?? null,
			});
		}
		if (!serversLimiter.take(ip)) return tooMany(serversLimiter.retryAfter(ip));
		try {
			const page = await robloxServers.logs({ jobId: job, placeId, placeVersion, severity, search, ascending: order === "asc", ...(pageToken ? { pageToken } : {}) });
			return json(200, { jobId: job, placeId, placeVersion, ...page });
		} catch (error) {
			return robloxServersFailure(error);
		}
	}

	/**
	 * GET /v1/roblox/analytics/acquisition?days=7|14|28 (every signed-in role): Roblox's own play-through rate, users with
	 * impressions and users with qualified plays for the last `days` full UTC days and the `days` before, per day and per
	 * acquisition source. The numbers a game can't compute (they start at the Home impression); cached an hour.
	 */
	async function acquisition(url: URL, ip: string): Promise<Response> {
		for (const key of url.searchParams.keys()) {
			if (key !== "days") return json(400, { error: `unknown parameter ${JSON.stringify(key.slice(0, 40))}` });
		}
		if (url.searchParams.getAll("days").length > 1) return json(400, { error: "one days" });
		const raw = url.searchParams.get("days") ?? "7";
		const days = Number(raw);
		if (!/^[1-9]\d?$/.test(raw) || !(ACQUISITION_DAYS as readonly number[]).includes(days)) return json(400, { error: `days: one of ${ACQUISITION_DAYS.join(", ")}` });
		if (!robloxAnalytics.configured) return json(409, { error: ANALYTICS_OFF });
		if (!analyticsLimiter.take(ip)) return tooMany(analyticsLimiter.retryAfter(ip));
		try {
			return json(200, { source: "roblox", ...(await robloxAnalytics.acquisition(days)) });
		} catch (error) {
			if (error instanceof RobloxAnalyticsError) return error.status === 429 ? tooMany(60) : json(error.status, { error: error.message });
			return json(502, { error: "Roblox analytics failed" });
		}
	}

	/**
	 * GET /v1/roblox/demographics?from&to&dev&players&country: Creator Hub's Demographics cards from Roblox
	 * (server/roblox-analytics.ts) over the filter bar's range (its full UTC days, default the last 28), with its device,
	 * new / returning and country filters as Roblox's Platform / IsNewUser / Country. The other filters have no Roblox
	 * equivalent.
	 */
	async function robloxDemographics(url: URL, ip: string): Promise<Response> {
		const allowed = new Set(["from", "to", "dev", "players", "country"]);
		for (const key of url.searchParams.keys()) {
			if (!allowed.has(key)) return json(400, { error: `unknown parameter ${JSON.stringify(key.slice(0, 40))}` });
			if (url.searchParams.getAll(key).length > 1) return json(400, { error: `one ${key}` });
		}
		let input: { from: number; to: number; dev?: string[]; players?: "new" | "returning"; country?: string[] };
		try {
			const p = (k: string) => url.searchParams.get(k) ?? undefined;
			const raw = (k: string) => {
				const v = p(k);
				return v !== undefined && /^\d{12,14}$/.test(v) ? Number(v) : v;
			};
			const dev = p("dev")?.split(",").filter(Boolean);
			const players = p("players");
			const country = p("country")?.split(",").filter(Boolean);
			const f = normalizeFilters(
				{
					...(raw("from") !== undefined ? { from: raw("from") as string | number } : {}),
					...(raw("to") !== undefined ? { to: raw("to") as string | number } : {}),
					...(dev?.length ? { dev: dev as Device[] } : {}),
					...(players ? { players: players as "new" | "returning" } : {}),
					...(country?.length ? { country } : {}),
				},
				{ now: clock(), defaultDays: 28 },
			);
			input = { from: f.from, to: f.to, ...(f.dev?.length ? { dev: f.dev } : {}), ...(f.players ? { players: f.players } : {}), ...(f.country?.length ? { country: f.country } : {}) };
		} catch (error) {
			return json(400, { error: String((error as Error).message).slice(0, 200) });
		}
		if (!robloxAnalytics.configured) return json(409, { error: ANALYTICS_OFF });
		if (!analyticsLimiter.take(ip)) return tooMany(analyticsLimiter.retryAfter(ip));
		try {
			return json(200, { source: "roblox", ...(await robloxAnalytics.demographics(input)) });
		} catch (error) {
			if (error instanceof RobloxAnalyticsError) return error.status === 429 ? tooMany(60) : json(error.status, { error: error.message });
			return json(502, { error: "Roblox analytics failed" });
		}
	}

	// Roblox Observability routes ----------------------------------------------------------------------------------------

	const JOB_ID = /^[A-Za-z0-9-]{1,64}$/;
	const SESSION_ID = /^[A-Za-z0-9_-]{1,64}$/;
	/** A comma-separated id list from the query: 1 to `max` ids matching `pattern`, or a 400. */
	function idList(url: URL, name: string, pattern: RegExp, max: number): string[] | Response {
		const raw = url.searchParams.get(name) ?? "";
		const ids = [...new Set(raw.split(",").filter((s) => s !== ""))];
		if (!ids.length || ids.length > max || !ids.every((id) => pattern.test(id))) return json(400, { error: `${name}: 1 to ${max} comma-separated ids` });
		return ids;
	}

	/** GET /v1/roblox/observability: whether the sync runs, its last problem, and what it stored. */
	async function observabilityState(): Promise<Response> {
		return json(200, await robloxObservability.state());
	}

	/** POST /v1/roblox/observability/sync (settings:write): one sync now (the timer runs one every 5 minutes). */
	async function observabilitySync(): Promise<Response> {
		if (!robloxObservability.configured) return json(409, { error: "Roblox Observability is off: set OPENCLOUD_OBSERVABILITY_KEY (a personal key; or OPENCLOUD_API_KEY) and TYPETORCH_UNIVERSE_ID" });
		if (!fleet) return json(409, { error: "the fleet part is off: there are no servers to sync" });
		const done = await robloxObservability.sync();
		return json(200, { ...done, state: await robloxObservability.state() });
	}

	/** GET /v1/roblox/servers/status?jobs=a,b (up to 200): Roblox's stored status of each server the sync saw. */
	async function robloxServerStatus(url: URL): Promise<Response> {
		const jobs = idList(url, "jobs", JOB_ID, 200);
		if (jobs instanceof Response) return jobs;
		return json(200, { configured: robloxObservability.configured, servers: await robloxObservability.serversFor(jobs) });
	}

	/** GET /v1/roblox/sessions?sids=a,b (up to 200 of our session ids): the matched Roblox sessions of each. */
	async function robloxSessions(url: URL): Promise<Response> {
		const sids = idList(url, "sids", SESSION_ID, 200);
		if (sids instanceof Response) return sids;
		return json(200, { configured: robloxObservability.configured, sessions: await robloxObservability.sessionsFor(sids) });
	}

	/** GET /v1/roblox/servers/<job>/sessions: Roblox's sessions on one server, matched or not (no pids). */
	async function robloxServerSessions(job: string): Promise<Response> {
		if (!JOB_ID.test(job)) return json(400, { error: "bad JobId" });
		const sessions = await robloxObservability.sessionsOnServer(job);
		return json(200, { configured: robloxObservability.configured, jobId: job, sessions });
	}

	/**
	 * GET /v1/roblox/sessions/<roblox session id>/logs (sensitive:read: the lines are the client's own output, free text
	 * that may name players): one page of the session's client logs, read from Roblox when asked. The session must be one
	 * the sync stored (its server and place come from there).
	 */
	async function robloxClientLogs(id: string, url: URL, ip: string): Promise<Response> {
		const allowed = new Set(["severity", "search", "order", "pageToken"]);
		for (const key of url.searchParams.keys()) {
			if (!allowed.has(key)) return json(400, { error: `unknown parameter ${JSON.stringify(key.slice(0, 40))}` });
			if (url.searchParams.getAll(key).length > 1) return json(400, { error: `one ${key}` });
		}
		if (!/^[A-Za-z0-9-]{1,64}$/.test(id)) return json(400, { error: "bad session id" });
		const severity = (url.searchParams.get("severity") ?? "").split(",").filter((s) => s !== "");
		if (severity.length > 8 || !severity.every((s) => SEVERITY_PATTERN.test(s))) return json(400, { error: "severity: up to 8 comma-separated words" });
		const search = url.searchParams.get("search") ?? "";
		if (search.length > SEARCH_MAX) return json(400, { error: `search: at most ${SEARCH_MAX} characters` });
		const order = url.searchParams.get("order");
		if (order !== null && order !== "asc" && order !== "desc") return json(400, { error: "order: asc or desc" });
		const pageToken = url.searchParams.get("pageToken") ?? "";
		if (pageToken.length > 2048 || /[^\x21-\x7e]/.test(pageToken)) return json(400, { error: "bad pageToken" });
		if (!robloxServers.configured) return json(409, { error: "Roblox server management is off: set OPENCLOUD_API_KEY (scope universe:read) and TYPETORCH_UNIVERSE_ID" });
		const session = await robloxObservability.session(id);
		if (!session) return json(404, { error: "no such Roblox session (the sync stores sessions a few minutes after their server closed)" });
		if (!session.placeId) return json(409, { error: "the session's place isn't known" });
		if (!serversLimiter.take(ip)) return tooMany(serversLimiter.retryAfter(ip));
		try {
			const page = await robloxServers.clientLogs({ sessionId: id, jobId: session.job, placeId: session.placeId, severity, search, ascending: order === "asc", ...(pageToken ? { pageToken } : {}) });
			return json(200, { sessionId: id, jobId: session.job, placeId: session.placeId, ...page });
		} catch (error) {
			return robloxServersFailure(error);
		}
	}

	// Roblox crash dumps (server/crash-dumps.ts) ---------------------------------------------------------------------

	const DUMP_ID = /^[A-Za-z0-9._:-]{1,128}$/;
	const BUILD_ID = /^[A-Za-z0-9._:@+-]{1,128}$/;
	/** The hours a crash list or summary covers (?hours=, 1 to 90 days, default 24). */
	function crashHours(url: URL): number | Response {
		const raw = url.searchParams.get("hours");
		if (raw === null) return 24;
		const n = Number(raw);
		if (!Number.isInteger(n) || n < 1 || n > 90 * 24) return json(400, { error: "hours: 1 to 2160" });
		return n;
	}

	/** GET /v1/roblox/crash-dumps?artifact=&branch=&job=&hours=&limit=: stored dumps, newest first, and the sync's state. */
	async function crashDumpList(url: URL): Promise<Response> {
		for (const key of url.searchParams.keys()) if (!["artifact", "branch", "job", "hours", "limit"].includes(key)) return json(400, { error: `unknown parameter ${JSON.stringify(key.slice(0, 40))}` });
		const hours = crashHours(url);
		if (hours instanceof Response) return hours;
		const artifact = url.searchParams.get("artifact") ?? "";
		const branch = url.searchParams.get("branch") ?? "";
		const job = url.searchParams.get("job") ?? "";
		if (artifact && !BUILD_ID.test(artifact)) return json(400, { error: "bad artifact" });
		if (branch && !BUILD_ID.test(branch)) return json(400, { error: "bad branch" });
		if (job && !JOB_ID.test(job)) return json(400, { error: "bad JobId" });
		const limit = Number(url.searchParams.get("limit") ?? 100);
		if (!Number.isInteger(limit) || limit < 1 || limit > 500) return json(400, { error: "limit: 1 to 500" });
		// A build or a server: every dump kept; otherwise the last `hours`.
		const since = artifact || job ? undefined : clock() - hours * 3_600_000;
		const dumps = await crashDumps.list({ ...(artifact ? { artifact } : {}), ...(branch ? { branch } : {}), ...(job ? { job } : {}), ...(since !== undefined ? { sinceMs: since } : {}), limit });
		return json(200, { state: await crashDumps.state(), dumps });
	}

	/** GET /v1/roblox/crash-dumps/builds?hours=: crashes per build in the last `hours` ("build X crashed N servers"). */
	async function crashDumpBuilds(url: URL): Promise<Response> {
		const hours = crashHours(url);
		if (hours instanceof Response) return hours;
		return json(200, { state: await crashDumps.state(), hours, ...(await crashDumps.byBuild(clock() - hours * 3_600_000)) });
	}

	/** GET /v1/roblox/crash-dumps/<dumpId> (sensitive:read: a DataModel dump may name players): one dump with its JSON. */
	async function crashDumpOne(id: string): Promise<Response> {
		if (!DUMP_ID.test(id)) return json(400, { error: "bad dump id" });
		const dump = await crashDumps.get(id);
		return dump ? json(200, dump) : json(404, { error: "no such crash dump (the sync stores them every 5 minutes)" });
	}

	/**
	 * Hotfix drafts (server/hotfix-drafts.ts): GET the list (explorer:read) and one draft with its evidence
	 * (sensitive:read); POST a draft for an alert, and the CLI's status reports (settings:write). The gate checked the
	 * permission from the route table; `manage` is the second lock.
	 */
	async function hotfixDraftRoute(req: Request, url: URL, path: string): Promise<Response> {
		const method = req.method;
		const one = /^\/v1\/hotfix\/drafts\/(\d{1,12})$/.exec(path);
		if (path !== "/v1/hotfix/drafts" && !one) return json(404, { error: "not found" });
		try {
			if (method === "GET" && !one) {
				const status = url.searchParams.get("status") ?? "";
				if (status && !(DRAFT_STATUSES as readonly string[]).includes(status)) return json(400, { error: `status: one of ${DRAFT_STATUSES.join(", ")}` });
				const limit = Number(url.searchParams.get("limit") ?? 50);
				if (!Number.isInteger(limit) || limit < 1 || limit > 200) return json(400, { error: "limit: 1 to 200" });
				return json(200, { enabled: hotfixDrafts.enabled, drafts: await hotfixDrafts.list({ ...(status ? { status: status as DraftStatus } : {}), limit }) });
			}
			if (method === "GET" && one) {
				const allowed = needs(req, "sensitive:read");
				if (allowed instanceof Response) return allowed;
				const draft = await hotfixDrafts.get(Number(one[1]));
				return draft ? json(200, { draft }) : json(404, { error: "no such hotfix draft" });
			}
			if (method !== "POST") return json(405, { error: "GET or POST" });
			const allowed = needs(req, "settings:write");
			if (allowed instanceof Response) return allowed;
			const body = await smallJson(req);
			if (body instanceof Response) return body;
			if (!one) {
				const alertId = body.alertId;
				if (typeof alertId !== "number" || !Number.isInteger(alertId) || alertId < 1) return json(400, { error: "alertId: the alert's id (a whole number)" });
				const made = await hotfixDrafts.forAlert(alertId);
				return json(made.created ? 201 : 200, made);
			}
			return json(200, { draft: await hotfixDrafts.update(Number(one[1]), body) });
		} catch (error) {
			if (error instanceof HotfixDraftError) return json(error.status, { error: error.message });
			throw error;
		}
	}

	/** POST /v1/roblox/crash-dumps/sync (settings:write): one sync now, even right after a refusal. */
	async function crashDumpSync(): Promise<Response> {
		if (!crashDumps.configured) return json(409, { error: "Roblox crash dumps are off: set OPENCLOUD_OBSERVABILITY_KEY (a personal key with universe.crash-dump:read; or OPENCLOUD_API_KEY) and TYPETORCH_UNIVERSE_ID" });
		if (!fleet) return json(409, { error: "the fleet part is off: there are no servers to tie crashes to" });
		const done = await crashDumps.sync(true);
		return json(200, { ...done, state: await crashDumps.state() });
	}

	function robloxServersFailure(error: unknown): Response {
		if (error instanceof RobloxServersError) return error.status === 429 ? tooMany(60) : json(error.status, { error: error.message });
		return json(502, { error: "Roblox server management failed" });
	}

	/** POST /v1/identity/backfill (admin): pid <-> UserId for players who joined before identity rows existed. */
	async function backfill(req: Request): Promise<Response> {
		if (!config.openCloudKey || !config.universeId) {
			return json(409, { error: "no DataStore access: set OPENCLOUD_API_KEY (universe-datastores.objects:list and :read) and TYPETORCH_UNIVERSE_ID" });
		}
		const raw = await readCapped(req, 16 * 1024);
		let body: { pageToken?: unknown; maxEntries?: unknown } = {};
		try {
			body = raw && raw.length ? JSON.parse(Buffer.from(raw).toString("utf8")) : {};
		} catch {
			return json(400, { error: "body is not JSON" });
		}
		try {
			const result = await backfillIdentities({
				apiKey: config.openCloudKey,
				universeId: config.universeId,
				store: identities,
				clock,
				...(typeof body.pageToken === "string" ? { pageToken: body.pageToken } : {}),
				...(typeof body.maxEntries === "number" ? { maxEntries: body.maxEntries } : {}),
				...(options.fetch ? { fetch: options.fetch } : {}),
			});
			noteAudit(req, { action: "identity.backfill", details: { scanned: result.scanned, added: result.added, known: result.known } });
			return json(200, result);
		} catch (error) {
			noteAudit(req, { action: "identity.backfill", outcome: "failed" });
			return json(502, { error: `backfill failed: ${((error as Error).message ?? String(error)).slice(0, 300)}` });
		}
	}

	/** POST /v1/query/<name>; `owner`: the caller may read owner-only data (the notification opt-in state on `churn`). */
	async function query(req: Request, name: string, owner = false): Promise<Response> {
		const warehouse = analyticsOr();
		if (warehouse instanceof Response) return warehouse;
		if (!isQueryName(name)) return json(404, { error: `unknown query ${JSON.stringify(name)}` });
		const raw = await readCapped(req, 64 * 1024);
		if (!raw) return json(413, { error: "body too large" });
		let body: { filters?: object; options?: object } = {};
		if (raw.length) {
			try {
				body = JSON.parse(Buffer.from(raw).toString("utf8"));
			} catch {
				return json(400, { error: "body is not JSON" });
			}
		}
		// pid <-> UserId from the identity table: a UserId instead of a pid, or a UserId as a players search.
		const queryOptions: Record<string, unknown> = { ...(isRecordLike(body.options) ? body.options : {}) };
		if ((name === "timeline" || name === "player-graph" || name === "player-stats" || name === "events" || name === "feedback-list") && queryOptions.pid === undefined && queryOptions.uid !== undefined) {
			const uid = parseUid(queryOptions.uid);
			if (uid === undefined) return json(400, { error: "uid must be a UserId (digits)" });
			const known = await identities.byUid(uid);
			if (!known.length) return json(404, { error: `no pid known for UserId ${uid}` });
			queryOptions.pid = known[0].pid;
		}
		delete queryOptions.uid;
		if (name === "players" && typeof queryOptions.search === "string" && /^\d{1,16}$/.test(queryOptions.search)) {
			const known = await identities.byUid(Number(queryOptions.search));
			const given = Array.isArray(queryOptions.pids) ? (queryOptions.pids as unknown[]) : [];
			if (known.length) queryOptions.pids = [...given, ...known.map((k) => k.pid)].slice(0, 50);
		}
		// A Roblox username as a players search: its UserId's pids (the pid substring search still runs too).
		if (name === "players" && typeof queryOptions.search === "string" && !/^\d+$/.test(queryOptions.search) && USERNAME_SEARCH.test(queryOptions.search)) {
			const uid = await robloxProfiles.resolveUsername(queryOptions.search);
			const known = uid === undefined ? [] : await identities.byUid(uid);
			const given = Array.isArray(queryOptions.pids) ? (queryOptions.pids as unknown[]) : [];
			if (known.length) queryOptions.pids = [...given, ...known.map((k) => k.pid)].slice(0, 50);
		}
		try {
			renderQuery(warehouse.context(), name, body.filters, queryOptions); // input errors -> 400
		} catch (error) {
			return json(400, { error: (error as Error).message });
		}
		try {
			const started = performance.now();
			let result = await warehouse.query(name, body.filters, queryOptions);
			// A Graph answers through its toJSON; as plain data it can carry the uid too.
			const asJson = result as { toJSON?: () => unknown };
			if (typeof asJson.toJSON === "function") result = asJson.toJSON();
			if (name === "players") {
				const players = (result as { players: { pid: string; uid?: number }[] }).players;
				const uids = await identities.uids(players.map((p) => p.pid));
				for (const p of players) {
					const uid = uids.get(p.pid);
					if (uid !== undefined) p.uid = uid;
				}
			}
			if (name === "experiment-players" || name === "funnel-players" || name === "monetization-players")
				result = await withPlayerIdentities(result as ExperimentPlayersResult | FunnelPlayersResult | MonetizationPlayersResult);
			if (name === "monetization-purchases") {
				const found = result as MonetizationPurchasesResult;
				const { total, players } = await withPlayerIdentities({ total: found.total, players: found.purchases });
				result = { ...found, total, more: Math.max(0, total - players.length), purchases: players };
			}
			if (name === "feedback-list") {
				// UserIds and Roblox names from identities (never on the row); erased players left out.
				const found = result as FeedbackListResult;
				const { total, players } = await withPlayerIdentities({ total: found.total, players: found.rows });
				result = { ...found, total, rows: players };
			}
			if (name === "churn") {
				// UserIds and names (erased players left out), and for owners each player's notification opt-in as the
				// backend learned it (subscribed / not_subscribed / null): who a win-back notification can reach.
				const found = result as ChurnResult;
				const { total, players } = await withPlayerIdentities({ total: found.total, players: found.list });
				const optin = owner ? await notify.store.optinOf(players.flatMap((p) => (p.uid !== undefined ? [p.uid] : []))) : undefined;
				const list = optin ? players.map((p) => ({ ...p, optin: p.uid !== undefined ? (optin.get(p.uid) ?? null) : null })) : players;
				result = { ...found, total, more: Math.max(0, total - list.length), list };
			}
			if (name === "timeline" || name === "player-graph" || name === "player-stats") {
				const r = result as { pid?: string; uid?: number };
				const found = r.pid ? await identities.byPid(r.pid) : undefined;
				if (found) r.uid = found.uid;
			}
			return json(200, { result, ms: Math.round(performance.now() - started) });
		} catch (error) {
			const message = (error as Error).message ?? String(error);
			if (/interrupt/i.test(message)) return json(504, { error: `query took longer than ${config.queryTimeoutSeconds} s` });
			log(`query ${name} failed: ${message.slice(0, 300)}`);
			return json(500, { error: "query failed", detail: message.slice(0, 300) });
		}
	}

	/** An experiment / funnel -> players list with UserIds and Roblox names joined in and erased players left out (as the error list). */
	async function withPlayerIdentities<R extends { total: number; players: { pid: string }[] }>(found: R): Promise<R> {
		const who = await playerIdentities([...new Set(found.players.map((p) => p.pid))]);
		const shown = found.players.filter((p) => who.get(p.pid) !== null);
		const erased = found.players.length - shown.length;
		return {
			...found,
			total: Math.max(0, found.total - erased),
			players: shown.map((p) => {
				const id = who.get(p.pid);
				return { ...p, ...(id?.uid !== undefined ? { uid: id.uid } : {}), ...(id?.name ? { name: id.name } : {}), ...(id?.displayName ? { displayName: id.displayName } : {}) };
			}),
		};
	}

	/**
	 * GET /v1/experiments (every signed-in reader, like the Experiments page): only the `experiments` overrides of the
	 * settings file (active, weights, variant), never the file's other fields. The live record is the game's signed
	 * settings in its DataStore; this server only knows the copy in data/settings.json, so `source` says which.
	 */
	function experimentOverrides(): Response {
		let dials: Record<string, unknown>;
		try {
			dials = liveDials();
		} catch {
			return json(200, { source: "unreadable", experiments: {} });
		}
		const found = dials.experiments as Record<string, { active?: boolean; weights?: number[]; variant?: string }> | undefined;
		if (!found) return json(200, { source: "none", experiments: {} });
		const experiments = Object.fromEntries(
			Object.entries(found).map(([name, e]) => [
				name,
				{ ...(e.active !== undefined ? { active: e.active } : {}), ...(e.weights ? { weights: e.weights } : {}), ...(e.variant !== undefined ? { variant: e.variant } : {}) },
			]),
		);
		return json(200, { source: "settings-file", experiments });
	}

	/**
	 * POST /v1/experiments/<key>/change (owners): the checked change and the signed CLI command that applies it
	 * (experiment-change.ts: the signing keys never reach this server), recorded in the audit log.
	 */
	async function experimentChange(req: Request, rawName: string): Promise<Response> {
		let experiment: string;
		try {
			experiment = decodeURIComponent(rawName);
		} catch {
			return json(400, { error: "bad experiment name" });
		}
		if (!EXPERIMENT_NAME.test(experiment)) return json(400, { error: "experiment name: 1-64 letters, digits and _ - . /" });
		if (!/^application\/json\b/i.test(req.headers.get("content-type") ?? "")) return json(415, { error: "send JSON: { action, weights?, variant?, variants? }" });
		const raw = await readCapped(req, CHANGE_BODY_MAX);
		if (!raw) return json(413, { error: "body too large" });
		let body: unknown;
		try {
			body = JSON.parse(Buffer.from(raw).toString("utf8"));
		} catch {
			return json(400, { error: "body is not JSON" });
		}
		let prepared: PreparedChange;
		let request: ChangeRequest;
		try {
			request = parseChange(body);
			prepared = prepareChange(experiment, request);
		} catch (error) {
			if (error instanceof ExperimentChangeInput) {
				noteAudit(req, { action: "experiment.prepare", outcome: "failed", details: { experiment, error: error.message.slice(0, 200) } });
				return json(400, { error: error.message });
			}
			throw error;
		}
		noteAudit(req, {
			action: "experiment.prepare",
			details: {
				experiment,
				change: request.action,
				...(request.weights ? { weights: request.weights } : {}),
				...(request.variant !== undefined ? { variant: request.variant } : {}),
				...(request.variants ? { variants: request.variants } : {}),
				command: prepared.command,
			},
		});
		return json(200, prepared);
	}

	/** GET /v1/experiments/<key>/players (every signed-in reader, like the Experiments page's queries). */
	async function experimentPlayersRead(path: string, url: URL): Promise<Response> {
		const warehouse = analyticsOr();
		if (warehouse instanceof Response) return warehouse;
		let input: ReturnType<typeof parseExperimentPlayers>;
		try {
			input = parseExperimentPlayers(path, url.searchParams, clock());
			renderQuery(warehouse.context(), "experiment-players", input.filters, input.options); // input errors -> 400
		} catch (error) {
			if (error instanceof ExperimentPlayersInput && error.message === "not found") return json(404, { error: "not found" });
			return json(400, { error: (error as Error).message.slice(0, 300) });
		}
		try {
			const found = (await warehouse.query("experiment-players", input.filters, input.options)) as ExperimentPlayersResult;
			return json(200, await withPlayerIdentities(found));
		} catch (error) {
			const message = (error as Error).message ?? String(error);
			if (/interrupt/i.test(message)) return json(504, { error: `query took longer than ${config.queryTimeoutSeconds} s` });
			log(`experiment players failed: ${message.slice(0, 300)}`);
			return json(500, { error: "query failed" });
		}
	}

	const STORAGE_CACHE_SECONDS = 30;
	let storageCache: { at: number; report: Promise<StorageReport> } | undefined;

	/** The storage report, measured at most every 30 s (the explorer polls it). */
	function storage(): Promise<StorageReport> {
		const now = clock();
		if (storageCache && now - storageCache.at < STORAGE_CACHE_SECONDS * 1000) return storageCache.report;
		const w = warehouse;
		const report = measureStorage({
			layout: w?.layout ?? dataLayout(config.dataDir),
			...(fleet ? { fleetDb: config.fleetDb } : {}),
			...(w ? { sql: (s: string) => w.sql(s), liveRows: () => w.liveRows() } : {}),
			clock,
			cacheSeconds: STORAGE_CACHE_SECONDS,
			diskThresholds,
			...(options.diskUsage ? { diskUsage: options.diskUsage } : {}),
		});
		storageCache = { at: now, report };
		report.catch(() => (storageCache = undefined));
		return report;
	}

	let sandbox: Promise<SqlSandbox> | undefined;

	async function adhocSql(req: Request): Promise<Response> {
		const warehouse = analyticsOr();
		if (warehouse instanceof Response) return warehouse;
		if (!config.sql) return json(404, { error: "ad-hoc SQL is off on this server (TYPETORCH_SQL=0)" });
		const raw = await readCapped(req, 64 * 1024);
		if (!raw) return json(413, { error: "body too large" });
		let body: { sql?: unknown; limit?: unknown };
		try {
			body = JSON.parse(Buffer.from(raw).toString("utf8") || "{}");
		} catch {
			return json(400, { error: "body is not JSON" });
		}
		const w = warehouse;
		sandbox ??= SqlSandbox.open({
			layout: w.layout,
			memoryLimit: config.sqlMemoryLimit,
			timeoutSeconds: config.queryTimeoutSeconds,
			snapshot: (tables) => w.snapshotLive(tables),
		});
		let box: SqlSandbox;
		try {
			box = await sandbox;
		} catch (error) {
			sandbox = undefined;
			log(`sql sandbox failed to open: ${((error as Error).message ?? String(error)).slice(0, 300)}`);
			return json(500, { error: "the SQL sandbox failed to open" });
		}
		const started = performance.now();
		try {
			const result = await box.run(body.sql, typeof body.limit === "number" ? body.limit : undefined);
			return json(200, { ...result, ms: Math.round(performance.now() - started) });
		} catch (error) {
			const message = ((error as Error).message ?? String(error)).slice(0, 500);
			if (/interrupt/i.test(message)) return json(504, { error: `query took longer than ${config.queryTimeoutSeconds} s` });
			// Parser, binder and permission errors are the query's own; answer them as input errors.
			return json(400, { error: error instanceof SqlInputError ? message : `query failed: ${message}` });
		}
	}

	async function rollups(url: URL, kind: string): Promise<Response> {
		const warehouse = analyticsOr();
		if (warehouse instanceof Response) return warehouse;
		const q = url.searchParams;
		const limit = Math.min(10_000, Math.max(1, Number(q.get("limit") ?? 1000) || 1000));
		const pid = q.get("pid");
		if (pid && !/^[A-Za-z0-9_-]{1,64}$/.test(pid)) return json(400, { error: "bad pid" });
		const dir = join(warehouse.layout.rollups, kind === "players" ? "" : kind);
		let source: string;
		if (kind === "players") {
			const file = join(warehouse.layout.rollups, "players.parquet");
			if (!existsSync(file)) return json(200, { rows: [] });
			source = `read_parquet(${pathLit(file)})`;
		} else {
			// Dates (inclusive) or exact instants (unix ms or ISO; widened to the days they touch).
			let days: { first: number; last: number };
			try {
				days = rollupDays(q.get("from"), q.get("to"));
			} catch (error) {
				return json(400, { error: (error as Error).message.slice(0, 200) });
			}
			const files = dayFiles(dir).filter((f) => f.day >= days.first && f.day <= days.last);
			if (!files.length) return json(200, { rows: [] });
			source = `read_parquet([${files.map((f) => pathLit(f.path)).join(", ")}])`;
		}
		const where = pid && kind !== "daily" ? ` WHERE pid = '${pid}'` : "";
		const rows = await warehouse.sql(`SELECT * FROM ${source}${where} LIMIT ${limit}`);
		return json(200, { rows: rows.map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, v instanceof Date ? v.toISOString().slice(0, 10) : v]))) });
	}

	// Bundle scans for erasures, one at a time (each reads every stored bundle).
	let bundleErasure: Promise<void> = Promise.resolve();
	/**
	 * What an erasure removes by UserId, whether or not a pid is known: the notification rows, the cached Roblox profile,
	 * and (in the background) the debug bundles that mention the UserId. Backups are not rewritten: they age out
	 * (backupKeepDays).
	 */
	async function eraseUserKeyed(userId: number): Promise<void> {
		await notify.eraseUser(userId);
		robloxProfiles.forget(userId);
		const f = fleet;
		if (f)
			bundleErasure = bundleErasure
				.then(() => f.eraseUserBundles(userId))
				.then((n) => {
					if (n) log(`erasure: deleted ${n} debug bundle(s) that named the player`);
				})
				.catch((e) => log(`erasure: the debug bundle scan failed (${(e as Error).message.slice(0, 160)})`));
	}

	/** POST /v1/erasure: the Roblox webhook (signed), or the admin token / an admin session erasing by pid. */
	async function erasure(req: Request, ip: string): Promise<Response> {
		if (!config.parts.has("analytics")) return analyticsOff();
		const raw = await readCapped(req, 64 * 1024);
		if (!raw) return json(413, { error: "body too large" });
		const text = Buffer.from(raw).toString("utf8");
		let body: unknown;
		try {
			body = JSON.parse(text);
		} catch {
			return json(400, { error: "body is not JSON" });
		}
		// A caller with data:manage erases; a signed-in caller or a named key without it is refused; anything else is the
		// webhook (its own secret, below).
		// A wrong Bearer counts toward the sign-in lockout, as on /healthz.
		const given = bearer(req) !== undefined;
		const principal = adminIpOk(ip) && !(given && authFailures.blocked(ip)) ? auth.principal(req) : undefined;
		if (!principal && given && adminIpOk(ip)) failedAuth(ip, "erasure", "bearer");
		if (principal && "user" in principal) noteAudit(req, { principal });
		const namedKey = principal?.via === "bearer" && principal.key !== undefined && !principal.key.builtIn;
		if (principal && !can(principal, "data:manage") && (principal.role === "admin" || principal.role === "web" || namedKey)) return refusal(principal, "data:manage");
		if (principal && can(principal, "data:manage")) {
			if (principal.via === "cookie") {
				const problem = cookieMutationProblem(req, proxyOpts);
				if (problem) return json(403, { error: problem });
			}
			const w = analyticsOr();
			if (w instanceof Response) return w;
			const b = body as { pid?: unknown; pids?: unknown };
			const pids = (Array.isArray(b.pids) ? b.pids : [b.pid]).filter((p): p is string => typeof p === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(p));
			if (!pids.length) return json(400, { error: "give pid or pids" });
			const { liveRows } = await w.erase(pids);
			// Their notification rows (by UserId) before the link between the pids and the UserId goes.
			for (const uid of new Set((await identities.uids(pids)).values())) await eraseUserKeyed(uid);
			await identities.deletePids(pids);
			await errors.erasePids(pids);
			await robloxObservability.erasePids(pids);
			void w.rewriteErased().catch((e) => log(`erasure rewrite failed: ${(e as Error).message}`));
			logErasure(w.layout.erasure, { source: "admin", pids: pids.length, liveRows });
			// Counts only: the pids themselves are player data.
			noteAudit(req, { action: "erasure", details: { source: "admin", pids: pids.length, liveRows } });
			return json(200, { erased: pids.length, liveRows, files: "rewriting in the background" });
		}
		if (!config.webhookSecret) return json(401, { error: "erasure webhook secret not configured" });
		const check = verifyRobloxSignature(req.headers.get("roblox-signature"), text, config.webhookSecret, clock());
		if (!check.ok) return json(401, { error: check.reason });
		const request = parseErasureBody(body);
		// Roblox's signed webhook: recorded with the outcome below (never the UserId: player data).
		const webhook = (outcome: string, extra: Record<string, unknown> = {}) =>
			noteAudit(req, { actor: { kind: "roblox-webhook", label: "roblox erasure webhook" }, role: "none", via: "signature", action: "erasure", details: { source: "webhook", event: String(request.eventType).slice(0, 40), outcome, ...extra } });
		webhook("received");
		if (request.eventType === "SampleNotification") return json(200, { ok: true, sample: true });
		if (request.eventType !== "RightToErasureRequest") return json(200, { ok: true, ignored: request.eventType });
		// A handover: 503, and Roblox sends the notification again.
		const w = analyticsOr();
		if (w instanceof Response) return w;
		if (config.universeId && request.gameIds.length && !request.gameIds.includes(config.universeId)) {
			logErasure(w.layout.erasure, { source: "webhook", notification: request.notificationId, outcome: "another game" });
			webhook("another game");
			return json(200, { ok: true, ignored: "another game" });
		}
		if (!request.userId) return json(400, { error: "no UserId in the payload" });
		// UserId -> pids: the identity table first, then the DataStore link (which also deletes it when configured).
		const pids = (await identities.byUid(request.userId)).map((i) => i.pid);
		// What is keyed by the UserId goes now, in every outcome below (pending, no pid, a failed lookup Roblox retries).
		await eraseUserKeyed(request.userId);
		if (config.openCloudKey && config.universeId) {
			try {
				const linked = await lookupPid({ apiKey: config.openCloudKey, universeId: config.universeId, deleteLink: config.erasureDeleteLink, ...(options.fetch ? { fetch: options.fetch } : {}) }, request.userId);
				if (linked && !pids.includes(linked)) pids.push(linked);
			} catch (error) {
				if (!pids.length) {
					logErasure(w.layout.erasure, { source: "webhook", notification: request.notificationId, outcome: `lookup failed: ${(error as Error).message.slice(0, 200)}` });
					webhook("lookup failed");
					return json(502, { error: "pid lookup failed; Roblox will retry" });
				}
			}
		} else if (!pids.length) {
			logErasure(w.layout.erasure, { source: "webhook", notification: request.notificationId, outcome: "no identity row and no Open Cloud key for the DataStore lookup" });
			webhook("pending: no pid known");
			return json(202, { ok: true, pending: "no pid known for this UserId: configure OPENCLOUD_API_KEY and TYPETORCH_UNIVERSE_ID, or erase by pid with an admin API key" });
		}
		if (!pids.length) {
			logErasure(w.layout.erasure, { source: "webhook", notification: request.notificationId, outcome: "no pid link (already anonymous)" });
			webhook("no pid link");
			return json(200, { ok: true, erased: 0 });
		}
		const { liveRows } = await w.erase(pids);
		// The rows first, then the link between the UserId and its pids.
		await identities.deleteUid(request.userId);
		await identities.deletePids(pids);
		await errors.erasePids(pids);
		await robloxObservability.erasePids(pids);
		void w.rewriteErased().catch((e) => log(`erasure rewrite failed: ${(e as Error).message}`));
		logErasure(w.layout.erasure, { source: "webhook", notification: request.notificationId, outcome: "erased", pids: pids.length, liveRows });
		webhook("erased", { pids: pids.length, liveRows });
		return json(200, { ok: true, erased: pids.length });
	}

	/**
	 * GET /healthz: { ok } for everyone (the container health check); the full view for the admin token. A Bearer header
	 * counts toward the same lockout as the login, and a blocked address gets the plain answer without its token being
	 * looked at, so this is no token oracle.
	 */
	async function health(req: Request, ip: string): Promise<Response> {
		const plain = () => json(200, { ok: true });
		if (!adminIpOk(ip)) return plain();
		const given = bearer(req) !== undefined;
		if (given && authFailures.blocked(ip)) return plain();
		const principal = auth.principal(req);
		if (!principal && given) failedAuth(ip, "health check token", "bearer");
		if (!can(principal, "sensitive:read")) return plain();
		const memory = process.memoryUsage();
		const out: Record<string, unknown> = {
			ok: true,
			// ready | handover | failed | stopping (ServerState): only the admin view says it.
			state: serverState(),
			version: PACKAGE.version,
			runtime: runtimeName(),
			uptimeSeconds: Math.round(process.uptime()),
			rssMb: Math.round(memory.rss / 1048576),
			heapMb: Math.round(memory.heapUsed / 1048576),
		};
		if (warehouse) {
			const oldest = warehouse.raw.oldestPending();
			out.analytics = {
				...warehouse.stats,
				loaderLagSeconds: oldest === undefined ? 0 : Math.round((clock() - oldest) / 100) / 10,
				pendingBytes: warehouse.raw.pendingBytes(),
				live: await warehouse.liveRows(),
			};
		} else if (analytics === "handover" || analytics === "failed") {
			out.analytics = { state: analytics, waitingSeconds: Math.round((Date.now() - handover.since) / 1000), giveUpSeconds: config.handoverSeconds };
		}
		if (mainQueue) out.queue = { ...mainQueue.stats };
		if (fleet) out.fleet = { ...(await fleet.counts()), streams: fleet.subscribers, ...(notifier.configured ? { webhook: notifier.stats } : {}) };
		// Plans/25: counters and what is held in memory (never an answer).
		if (remoteDebug) out.remoteDebug = { ...remoteDebug.stats, ...remoteDebug.memory, exec: { ...remoteDebug.execStats }, ...(waker?.enabled ? { wake: waker.stats } : { wake: "off" }) };
		// Plans/34: counts only (never a frame).
		if (liveDebug) out.liveDebug = { ...liveDebug.stats, ...liveDebug.memory };
		// The bus: per subscriber what was handled, what is waiting and what was dropped (full queue).
		out.bus = bus.stats();
		out.live = live.stats;
		out.errors = errors.stats;
		out.sessions = sessions.size;
		if (disk.status) out.disk = { freeBytes: disk.status.freeBytes, totalBytes: disk.status.totalBytes, freePercent: disk.status.freePercent, level: disk.status.level };
		if (central) {
			const last = central.reporter.last;
			out.central = {
				fingerprint: central.key.fingerprint,
				issuer: central.config.issuer,
				report: last ? { at: new Date(last.at).toISOString(), result: last.result, ...(last.status !== undefined ? { status: last.status } : {}) } : "not yet",
			};
		}
		return json(200, out);
	}

	// Auth routes -------------------------------------------------------------------------------------------------------

	// `dashboard`: the typetorch.dev broker's origin (public, the same issuer the login redirects to), for the explorer's
	// "TypeTorch Dashboard" link. Only while Sign in with typetorch.dev is on.
	const dashboard = () => (central ? { dashboard: central.config.issuer } : {});
	const loginOptions = () => ({ token: runtime.get("tokenLogin"), roblox: Boolean(oauth), ...(central ? { typetorch: true, ...dashboard() } : {}) });
	const secureCookie = (req: Request) => isHttps(req, proxyOpts);
	const notFound = () => json(404, { error: "not found" });
	const blockedResponse = (ip: string): Response | undefined => {
		const wait = authFailures.blocked(ip);
		return wait ? tooMany(wait) : undefined;
	};
	/** A game route without the API key: 401, counted per address when a (wrong) key was sent; 429 past the limit. */
	function badGameKey(req: Request, ip: string, what: string): Response {
		if (bearer(req) === undefined) return json(401, { error: "API key required" });
		const wait = gameKeyFailures.blocked(ip);
		if (wait) return tooMany(wait);
		const first = gameKeyFailures.count(ip) === 0;
		gameKeyFailures.fail(ip);
		if (first) log(`${what}: wrong API key from ${ip}`);
		if (gameKeyFailures.blocked(ip)) log(`${ip}: wrong API keys are refused for ${Math.ceil(config.loginWindowMs / 60_000)} min after ${GAME_KEY_MAX_FAILURES} tries`);
		return json(401, { error: "API key required" });
	}
	/**
	 * A failed sign-in or a wrong admin token: counted toward the lockout, logged, and in the audit log (with the method:
	 * `token` login, `bearer` token on a route, `typetorch.dev`, `device`); the lockout it may cause gets its own entry.
	 */
	function failedAuth(ip: string, what: string, method: string): void {
		authFailures.fail(ip);
		log(`${what} failed from ${ip}`);
		auditNow({ actor: ANONYMOUS, role: "none", via: "none", ip, action: "sign-in", outcome: "failed", details: { method, what } });
		if (authFailures.blocked(ip)) {
			log(`${ip} is blocked for ${Math.ceil(config.loginWindowMs / 60_000)} min after ${config.loginMaxFailures} failed attempts`);
			auditNow({ actor: ANONYMOUS, role: "none", via: "none", ip, action: "sign-in.lockout", outcome: "refused", details: { failures: config.loginMaxFailures, minutes: Math.ceil(config.loginWindowMs / 60_000) } });
		}
	}
	function sessionCookie(req: Request, value: string): string {
		return setCookie(SESSION_COOKIE, value, { secure: secureCookie(req), sameSite: "Strict", maxAgeSeconds: config.sessionMaxMs / 1000 });
	}
	const describeUser = (p: Principal) => ("user" in p ? p.user : undefined);
	/** Which game this backend is for, so the mobile app can match a backend to a Roblox universe. */
	const gameInfo = () => ({ universeId: config.universeId ?? null, label: central?.config.label ?? (config.publicUrl ? new URL(config.publicUrl).host : null) });

	/**
	 * GET /v1/auth/check (and its alias GET /v1/auth/me, plans/38): who the credentials are, their permissions and groups,
	 * the derived role (kept for older clients). No side effects (a rejected Bearer only counts toward the limit).
	 */
	function authCheck(req: Request, ip: string): Response {
		// A key that only writes game data (the fleet key): it may check itself from any address, like its routes.
		// Behind the allow list the rest of the admin side doesn't exist for other addresses.
		if (!adminIpOk(ip)) {
			const key = auth.bearerKey(req);
			if (!key || auth.keyPrincipal(key).role !== "game") return notFound();
		}
		const blocked = blockedResponse(ip);
		if (blocked) return blocked;
		if (!checkLimiter.take(ip)) return tooMany(checkLimiter.retryAfter(ip));
		const principal = auth.principal(req);
		if (principal && (principal.role === "game" || adminIpOk(ip))) {
			const user = describeUser(principal);
			// `parts`: what this server runs, so `typetorch fleet setup` / `settings set analytics` can refuse a game key for a
			// part that is off (a game key writes to every part that runs; the admin token reads them).
			const parts = { analytics: config.parts.has("analytics"), fleet: config.parts.has("fleet") };
			const key = principal.via === "bearer" ? principal.key : undefined;
			const stored = key && !key.builtIn ? keys.get(key.id) : undefined;
			const ref = principal.via === "bearer" && "mobile" in principal ? principal.mobile : undefined;
			const permissions = PERMISSIONS.filter((p) => principal.permissions.has(p));
			// A support key said role "support" before roles (plans/31); kept for its clients.
			// `role` (deprecated): "web" for a caller that only reads, as before roles, so a released app hides the admin side.
			const role = stored?.role === "support" && principal.role === "lookup" ? "support" : principal.role === "admin" && permissions.every((p) => READ_ONLY_PERMISSIONS.has(p)) ? "web" : principal.role;
			return json(200, {
				ok: true,
				role,
				via: principal.via,
				// Plans/38: what the caller may do (the explorer and the app hide what it can't), and its roles.
				permissions,
				roles: [...principal.roles],
				...(user ? { user } : {}),
				// `origin`: the env token this key was saved from (TYPETORCH_ADMIN_TOKEN = env:admin, ...); `builtIn` (deprecated) is true then.
				...(key ? { key: { id: key.id, name: key.name, role: stored?.role ?? role, roles: [...key.roles], builtIn: key.builtIn, ...(key.origin ? { origin: key.origin } : {}) }, scopes: permissions } : {}),
				...(principal.role === "lookup" && permissions.length === 1 && permissions[0] === "identity:resolve" ? { routes: ["GET /v1/identity/resolve"] } : {}),
				...(ref ? { mobile: { id: ref.id, expiresAt: new Date(ref.expires).toISOString() } } : {}),
				service: "typetorch-backend",
				version: PACKAGE.version,
				parts,
				game: gameInfo(),
				...dashboard(),
			});
		}
		const dead = deadMobile(req);
		if (dead) return dead;
		if (bearer(req) !== undefined) failedAuth(ip, "token check", "bearer");
		return json(401, { error: "sign in required", login: loginOptions(), game: gameInfo(), mobileLogin: mobileLoginPath() !== undefined });
	}

	async function login(req: Request, ip: string): Promise<Response> {
		if (!adminIpOk(ip)) return notFound();
		if (!runtime.get("tokenLogin")) return json(404, { error: "API key login is off on this server" });
		const blocked = blockedResponse(ip);
		if (blocked) return blocked;
		const problem = cookieMutationProblem(req, proxyOpts);
		if (problem) return json(403, { error: problem });
		if (!/^application\/json\b/i.test(req.headers.get("content-type") ?? "")) return json(415, { error: "send JSON: { token }" });
		const raw = await readCapped(req, 4096);
		let token: unknown;
		try {
			token = raw ? (JSON.parse(Buffer.from(raw).toString("utf8")) as { token?: unknown }).token : undefined;
		} catch {
			return json(400, { error: "body is not JSON" });
		}
		// Any active API key that reads the explorer (its roles give explorer:read); the session follows the key (revoked =
		// ended). The env admin token is one (saved as a key at start).
		const named = typeof token === "string" ? keys.resolve(token) : undefined;
		if (!named) {
			failedAuth(ip, "API key login", "token");
			return json(401, { error: "unknown, revoked or expired API key" });
		}
		const grants = auth.grants(named.roles);
		if (!grants.permissions.has("explorer:read")) return json(403, { error: "this API key can't read the explorer (its roles don't give explorer:read): sign in with Roblox or use a key that reads", need: "explorer:read" });
		authFailures.reset(ip);
		const user: SessionUser = { kind: "key", id: named.id, name: named.name };
		const role = legacyRole(grants.permissions) === "admin" ? "admin" : "web";
		const id = sessions.create(user, "admin");
		noteSignIn(req, user, role, "token");
		return json(200, { ok: true, role, via: "cookie", user, permissions: PERMISSIONS.filter((p) => grants.permissions.has(p)), roles: grants.roles }, { "set-cookie": sessionCookie(req, id) });
	}

	function logout(req: Request): Response {
		const cookie = readCookie(req, SESSION_COOKIE);
		const session = cookie ? sessions.get(cookie) : undefined;
		if (cookie && session) {
			const problem = cookieMutationProblem(req, proxyOpts);
			if (problem) return json(403, { error: problem });
			sessions.destroy(cookie);
			noteAudit(req, { actor: actorOfUser(session.user), role: auditRole(session.user, session.role), via: "cookie", action: "sign-out", outcome: "ok" });
		}
		return json(200, { ok: true }, { "set-cookie": clearCookie(SESSION_COOKIE, { secure: secureCookie(req), sameSite: "Strict" }) });
	}

	const redirect = (location: string, cookies: string[] = []): Response => {
		const headers = new Headers({ location, "cache-control": "no-store" });
		for (const c of cookies) headers.append("set-cookie", c);
		return new Response(null, { status: 302, headers });
	};

	async function robloxStart(req: Request, ip: string): Promise<Response> {
		if (!oauth) return json(404, { error: "Sign in with Roblox is off on this server" });
		if (!adminIpOk(ip)) return notFound();
		if (!oauthLimiter.take(`start:${ip}`)) return tooMany(oauthLimiter.retryAfter(`start:${ip}`));
		try {
			const { url, state } = await oauth.start(ip);
			const cookie = setCookie(OAUTH_COOKIE, state, { secure: secureCookie(req), sameSite: "Lax", maxAgeSeconds: 600, path: OAUTH_PATH });
			return redirect(url, [cookie, ...dropStaleMobile(req)]);
		} catch (error) {
			log(`roblox sign-in could not start: ${error instanceof OAuthError ? error.detail : "unexpected error"}`);
			return redirect("/?login_error=failed");
		}
	}

	async function robloxCallback(req: Request, url: URL, ip: string): Promise<Response> {
		if (!oauth) return json(404, { error: "Sign in with Roblox is off on this server" });
		if (!adminIpOk(ip)) return notFound();
		if (!oauthLimiter.take(`callback:${ip}`)) return tooMany(oauthLimiter.retryAfter(`callback:${ip}`));
		const clear = clearCookie(OAUTH_COOKIE, { secure: secureCookie(req), sameSite: "Lax", path: OAUTH_PATH });
		const mobile = mobilePendingOf(req);
		try {
			const who = await oauth.complete(
				{ code: url.searchParams.get("code"), state: url.searchParams.get("state"), error: url.searchParams.get("error") },
				readCookie(req, OAUTH_COOKIE),
			);
			const role = auth.roleOfRobloxUser(who.userId);
			if (!role) {
				log(`roblox sign-in refused from ${ip}: Roblox user ${who.userId} is not a user here (no role)`);
				noteAudit(req, { actor: { kind: "roblox", label: `roblox user ${who.userId}`, userId: who.userId }, role: "none", via: "none", action: "sign-in", outcome: "refused", details: { method: "roblox", reason: "not a user (no role)" } });
				return mobile ? mobileFailed(req, mobile, "not_owner", [clear]) : redirect("/?login_error=not_owner", [clear]);
			}
			const user: SessionUser = { kind: "roblox", userId: who.userId, name: who.name, ...(who.displayName ? { displayName: who.displayName } : {}), ...(who.avatar ? { avatar: who.avatar } : {}) };
			// Started by the mobile app: no explorer session here, the consent page instead.
			if (mobile) return mobileSignedIn(req, mobile, user, role, "roblox", [clear]);
			const id = sessions.create(user, role);
			noteSignIn(req, user, role, "roblox");
			return redirect("/", [clear, sessionCookie(req, id)]);
		} catch (error) {
			if (error instanceof OAuthError) {
				log(`roblox sign-in failed from ${ip}: ${error.code}: ${error.detail}`);
				noteAudit(req, { actor: ANONYMOUS, role: "none", via: "none", action: "sign-in", outcome: "failed", details: { method: "roblox", code: error.code } });
				return mobile ? mobileFailed(req, mobile, error.code, [clear]) : redirect(`/?login_error=${error.code}`, [clear]);
			}
			log(`roblox sign-in failed from ${ip}: unexpected error`);
			noteAudit(req, { actor: ANONYMOUS, role: "none", via: "none", action: "sign-in", outcome: "failed", details: { method: "roblox", code: "failed" } });
			return mobile ? mobileFailed(req, mobile, "failed", [clear]) : redirect("/?login_error=failed", [clear]);
		}
	}

	// Sign in with typetorch.dev -----------------------------------------------------------------------------------------

	const centralOff = () => json(404, { error: "Sign in with typetorch.dev is off on this server" });
	/** Browser blessing was removed: its routes answer this for released clients. */
	const blessingRemoved = () => json(410, { error: "blessing_removed", message: "Browser blessing was removed; a user's roles decide access." });

	/** GET /auth/typetorch/start: state, nonce and a PKCE verifier, then off to typetorch.dev's /authorize. */
	function centralStart(req: Request, ip: string): Response {
		if (!central) return centralOff();
		if (!adminIpOk(ip)) return notFound();
		const blocked = blockedResponse(ip);
		if (blocked) return blocked;
		if (!oauthLimiter.take(`central-start:${ip}`)) return tooMany(oauthLimiter.retryAfter(`central-start:${ip}`));
		const { url, state } = central.login.start(ip);
		const cookie = setCookie(CENTRAL_COOKIE, state, { secure: secureCookie(req), sameSite: "Lax", maxAgeSeconds: 600, path: CENTRAL_PATH });
		return redirect(url, [cookie, ...dropStaleMobile(req)]);
	}

	/**
	 * GET /auth/typetorch/callback: redeem the code, check the broker's assertion and Roblox's ID token, then the role from
	 * this backend's users (the per-game sign-in's code path): the user's roles, on any browser. A fresh session every time.
	 */
	async function centralCallback(req: Request, url: URL, ip: string): Promise<Response> {
		if (!central) return centralOff();
		if (!adminIpOk(ip)) return notFound();
		const blocked = blockedResponse(ip);
		if (blocked) return blocked;
		if (!oauthLimiter.take(`central-callback:${ip}`)) return tooMany(oauthLimiter.retryAfter(`central-callback:${ip}`));
		const clear = clearCookie(CENTRAL_COOKIE, { secure: secureCookie(req), sameSite: "Lax", path: CENTRAL_PATH });
		const mobile = mobilePendingOf(req);
		let who;
		try {
			who = await central.login.complete({ code: url.searchParams.get("code"), state: url.searchParams.get("state"), error: url.searchParams.get("error") }, readCookie(req, CENTRAL_COOKIE));
		} catch (error) {
			const code = error instanceof OAuthError ? error.code : "failed";
			failedAuth(ip, `typetorch.dev login (${error instanceof OAuthError ? `${error.code}: ${error.detail}` : "unexpected error"})`, "typetorch.dev");
			return mobile ? mobileFailed(req, mobile, code, [clear]) : redirect(`/?login_error=${code}`, [clear]);
		}
		const listed = auth.roleOfRobloxUser(who.userId);
		if (!listed) {
			failedAuth(ip, `typetorch.dev login (Roblox user ${who.userId} is not a user here)`, "typetorch.dev");
			return mobile ? mobileFailed(req, mobile, "not_owner", [clear]) : redirect("/?login_error=not_owner", [clear]);
		}
		const role = listed;
		const cookies = [clear];
		// Started by the mobile app: the same role this browser would get, no explorer session, the consent page instead.
		if (mobile) {
			authFailures.reset(ip);
			const appUser: SessionUser = { kind: "roblox", userId: who.userId, name: who.name, login: "typetorch.dev" };
			return mobileSignedIn(req, mobile, appUser, role, "typetorch.dev", cookies);
		}
		// Never reuse a session id from before the login.
		sessions.destroy(readCookie(req, SESSION_COOKIE));
		authFailures.reset(ip);
		const user: SessionUser = { kind: "roblox", userId: who.userId, name: who.name, ...(who.displayName ? { displayName: who.displayName } : {}), ...(who.avatar ? { avatar: who.avatar } : {}), login: "typetorch.dev" };
		const id = sessions.create(user, role);
		noteSignIn(req, user, role, "typetorch.dev");
		log(`login: typetorch.dev user ${who.userId} from ${ip}`);
		return redirect("/", [...cookies, sessionCookie(req, id)]);
	}

	// Mobile app sign-in (README "Mobile app") ---------------------------------------------------------------------------
	// GET /auth/mobile/start keeps the app's request (redirect_uri, state, PKCE challenge, device) under a short-lived
	// HttpOnly cookie, then sends the browser through this backend's own login (typetorch.dev when it is on, else Sign in
	// with Roblox). Their callbacks see the cookie and, instead of an explorer session, show the consent page; Continue
	// sends a one-time 60-second code to the app's redirect_uri, which POST /v1/auth/mobile/token trades (with the PKCE
	// verifier) for a mobile app token. The role is what the browser login would have given.

	interface MobileLogin {
		user: MobileUser;
		role: AccessRole;
		method: "roblox" | "typetorch.dev";
		/** The consent form's token (only this page knows it). */
		form: string;
	}
	interface MobilePending {
		redirectUri: string;
		state: string;
		challenge: string;
		device: string;
		created: number;
		ip: string;
		login?: MobileLogin;
	}
	/** sha256(cookie) -> the pending app sign-in. */
	const mobilePending = new Map<string, MobilePending>();
	/** sha256(code) -> a finished sign-in waiting for POST /v1/auth/mobile/token. */
	const mobileCodes = new Map<string, MobilePending & { login: MobileLogin; expires: number }>();
	const mobileLimiter = new RateLimiter(30, clock);
	const sha256Hex = (value: string) => createHash("sha256").update(value).digest("hex");
	const sameSecret = (a: string, b: string) => {
		const x = createHash("sha256").update(a).digest();
		const y = createHash("sha256").update(b).digest();
		return timingSafeEqual(x, y);
	};
	/**
	 * A real mobile app token that no longer works (revoked, expired): `401 { error, code: "mobile_token_dead", reason }`,
	 * not counted as a wrong token (the phone signs in again); undefined for anything else.
	 */
	function deadMobile(req: Request): Response | undefined {
		const reason = auth.deadMobileToken(req);
		return reason ? json(401, { error: "this mobile app token no longer works: sign in again", code: "mobile_token_dead", reason }) : undefined;
	}

	/** The browser login the app's sign-in goes through: typetorch.dev when it is on, else Sign in with Roblox. */
	function mobileLoginPath(): string | undefined {
		if (central) return `${CENTRAL_PATH}/start`;
		if (oauth) return `${OAUTH_PATH}/start`;
		return undefined;
	}
	const mobileCookie = (req: Request, value: string) => setCookie(MOBILE_COOKIE, value, { secure: secureCookie(req), sameSite: "Lax", maxAgeSeconds: MOBILE_PENDING_MS / 1000 });
	const clearMobileCookie = (req: Request) => clearCookie(MOBILE_COOKIE, { secure: secureCookie(req), sameSite: "Lax" });

	function sweepMobile(now: number): void {
		for (const [k, v] of mobilePending) if (now - v.created > MOBILE_PENDING_MS) mobilePending.delete(k);
		for (const [k, v] of mobileCodes) if (now >= v.expires) mobileCodes.delete(k);
	}

	/**
	 * The app's redirect_uri: `typetorch://...`, or Expo Go's exp:// / exps:// on a host TYPETORCH_MOBILE_DEV_REDIRECTS
	 * allows (`on`: loopback and private-network addresses; else the listed host[:port]).
	 */
	function mobileRedirectProblem(raw: string | null): string | undefined {
		if (!raw || raw.length > 512 || /[\u0000- \u007f]/.test(raw)) return "redirect_uri is missing, too long or has spaces";
		let u: URL;
		try {
			u = new URL(raw);
		} catch {
			return "redirect_uri is not a URL";
		}
		if (raw.includes("#")) return "redirect_uri may not have a fragment";
		if (u.username || u.password) return "redirect_uri may not carry a user or password";
		if (u.protocol === "typetorch:") return undefined;
		if (isDevRedirect(raw)) {
			if (!config.mobileDevRedirects) return "Expo Go redirects (exp://) are off on this server (TYPETORCH_MOBILE_DEV_REDIRECTS turns them on)";
			return mobileDevRedirectAllowed(config.mobileDevRedirects, u.host, u.hostname) ? undefined : "this Expo Go address is not allowed on this server (TYPETORCH_MOBILE_DEV_REDIRECTS: on allows private-network addresses; list any other host[:port])";
		}
		return "redirect_uri must start with typetorch://";
	}

	/** An Expo Go redirect (a development build): its sign-in never gets the admin role. */
	function isDevRedirect(redirectUri: string): boolean {
		return /^exps?:/i.test(redirectUri);
	}

	function appRedirect(redirectUri: string, params: Record<string, string>): string {
		const u = new URL(redirectUri);
		for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
		return u.toString();
	}

	const esc = (v: string) => v.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] as string);

	/** A small self-contained page (no script, nothing loaded): the consent page, and the sign-in's errors. */
	function mobilePage(status: number, title: string, body: string, cookies: string[] = []): Response {
		const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="referrer" content="same-origin"><title>${esc(title)}</title><style>
:root{color-scheme:light dark;--bg:#fff;--fg:#0a0a0a;--muted:#737373;--border:#e5e5e5;--primary:#171717;--primary-fg:#fafafa;--warn:#b45309}
@media (prefers-color-scheme:dark){:root{--bg:#0a0a0a;--fg:#fafafa;--muted:#a3a3a3;--border:#262626;--primary:#fafafa;--primary-fg:#171717;--warn:#f59e0b}}
body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:420px;margin:48px auto;padding:0 16px}.card{border:1px solid var(--border);border-radius:12px;padding:20px}
h1{font-size:18px;margin:0 0 12px}p{margin:0 0 12px;overflow-wrap:anywhere}.muted{color:var(--muted);font-size:13px}.warn{color:var(--warn);font-size:13px}
.row{display:flex;gap:8px;margin-top:16px}button{flex:1;font:inherit;padding:10px 12px;border-radius:8px;border:1px solid var(--border);background:transparent;color:var(--fg);cursor:pointer}
button.primary{background:var(--primary);color:var(--primary-fg);border-color:var(--primary)}code{font-size:13px}
</style></head><body><main><div class="card"><h1>${esc(title)}</h1>${body}</div></main></body></html>`;
		// same-origin, not no-referrer: with no-referrer browsers may send `Origin: null` on the consent form's POST. The
		// Referer never leaves this site either way (the code goes to the app in a redirect, not a link).
		const headers = new Headers({ "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "content-security-policy": MOBILE_CONSENT_CSP, "referrer-policy": "same-origin" });
		for (const c of cookies) headers.append("set-cookie", c);
		return new Response(html, { status, headers });
	}

	/** The pending app sign-in behind this browser's cookie (not yet signed in), or undefined. */
	function mobilePendingOf(req: Request): { key: string; pending: MobilePending } | undefined {
		const cookie = readCookie(req, MOBILE_COOKIE);
		if (!cookie || cookie.length > 128) return undefined;
		const key = sha256Hex(cookie);
		const pending = mobilePending.get(key);
		if (!pending || clock() - pending.created > MOBILE_PENDING_MS || pending.login) return undefined;
		return { key, pending };
	}

	/** A plain explorer login start drops an app sign-in this browser left pending (so it can't capture the login). */
	function dropStaleMobile(req: Request): string[] {
		if (new URL(req.url).searchParams.get("mobile") === "1") return [];
		const cookie = readCookie(req, MOBILE_COOKIE);
		if (!cookie) return [];
		if (cookie.length <= 128) mobilePending.delete(sha256Hex(cookie));
		return [clearMobileCookie(req)];
	}

	/** GET /auth/mobile/start?redirect_uri=&state=&code_challenge=&code_challenge_method=S256&device= */
	function mobileStart(req: Request, url: URL, ip: string): Response {
		if (!adminIpOk(ip)) return notFound();
		const blocked = blockedResponse(ip);
		if (blocked) return blocked;
		if (!mobileLimiter.take(`start:${ip}`)) return tooMany(mobileLimiter.retryAfter(`start:${ip}`));
		const q = url.searchParams;
		const redirectUri = q.get("redirect_uri");
		const problem = mobileRedirectProblem(redirectUri);
		// Never redirect to a redirect_uri that failed the check: the answer is a page.
		if (problem) return mobilePage(400, "Can't sign in", `<p>${esc(problem)}.</p>`);
		const state = q.get("state") ?? "";
		const challenge = q.get("code_challenge") ?? "";
		if (!/^[\x21-\x7e]{1,512}$/.test(state)) return mobilePage(400, "Can't sign in", "<p>The app's request has no valid <code>state</code>.</p>");
		if (q.get("code_challenge_method") !== "S256" || !/^[A-Za-z0-9_-]{43}$/.test(challenge)) return mobilePage(400, "Can't sign in", "<p>The app's request needs a PKCE <code>code_challenge</code> with <code>code_challenge_method=S256</code>.</p>");
		const login = mobileLoginPath();
		if (!login) return mobilePage(404, "No browser sign-in here", "<p>This backend has neither Sign in with typetorch.dev nor Sign in with Roblox on. Sign the app in with an API key instead.</p>");
		const now = clock();
		sweepMobile(now);
		// At most a few pending per address (its oldest go), and MOBILE_PENDING_MAX in all (the oldest go).
		const fromIp = [...mobilePending.entries()].filter(([, v]) => v.ip === ip);
		for (const [k] of fromIp.slice(0, Math.max(0, fromIp.length + 1 - MOBILE_PENDING_PER_IP))) mobilePending.delete(k);
		while (mobilePending.size >= MOBILE_PENDING_MAX) mobilePending.delete(mobilePending.keys().next().value as string);
		const value = randomBytes(32).toString("base64url");
		mobilePending.set(sha256Hex(value), { redirectUri: redirectUri as string, state, challenge, device: deviceName(q.get("device")), created: now, ip });
		return redirect(`${login}?mobile=1`, [mobileCookie(req, value)]);
	}

	/** The browser login finished for an app sign-in: keep who and which role, then the consent page. */
	function mobileSignedIn(req: Request, m: { key: string; pending: MobilePending }, user: MobileUser, given: AccessRole, method: MobileLogin["method"], cookies: string[]): Response {
		// A development build (Expo Go) reads only: an exp:// address could be someone else's development server.
		const role: AccessRole = isDevRedirect(m.pending.redirectUri) ? "web" : given;
		m.pending.login = { user, role, method, form: randomBytes(24).toString("base64url") };
		const shown = auditRole(user, role);
		noteAudit(req, { actor: actorOfUser(user), role: shown, via: "none", action: "mobile.sign-in", outcome: "ok", details: { method, role: shown, device: m.pending.device } });
		return redirect(`${MOBILE_PATH}/consent`, cookies);
	}

	/** The browser login failed or was refused for an app sign-in: the app hears `error` (and its state); nothing is kept. */
	function mobileFailed(req: Request, m: { key: string; pending: MobilePending }, code: string, cookies: string[]): Response {
		mobilePending.delete(m.key);
		return redirect(appRedirect(m.pending.redirectUri, { error: /^[a-z_]{1,40}$/.test(code) ? code : "failed", state: m.pending.state }), [...cookies, clearMobileCookie(req)]);
	}

	/** The signed-in app sign-in behind this browser's cookie, or undefined. */
	function mobileConsentOf(req: Request): { key: string; pending: MobilePending & { login: MobileLogin } } | undefined {
		const cookie = readCookie(req, MOBILE_COOKIE);
		if (!cookie || cookie.length > 128) return undefined;
		const key = sha256Hex(cookie);
		const pending = mobilePending.get(key);
		if (!pending?.login || clock() - pending.created > MOBILE_PENDING_MS) return undefined;
		return { key, pending: pending as MobilePending & { login: MobileLogin } };
	}

	/** The consent routes' lockout (wrong tokens from this address) and per-address limit, or undefined. */
	function consentLimited(ip: string): Response | undefined {
		const blocked = blockedResponse(ip);
		if (blocked) return blocked;
		return mobileLimiter.take(`consent:${ip}`) ? undefined : tooMany(mobileLimiter.retryAfter(`consent:${ip}`));
	}

	/**
	 * The consent form's origin check: a foreign Origin (or a cross-site fetch) is refused; `Origin: null` is accepted,
	 * as some browsers send it on a form POST from a page with a strict referrer policy. CSRF is stopped by the form's
	 * token (only the page has it) and the SameSite=Lax pending cookie either way.
	 */
	function consentOriginProblem(req: Request): string | undefined {
		if (req.headers.get("sec-fetch-site") === "cross-site") return "cross-origin request refused";
		if (req.headers.get("origin") === "null") return undefined;
		return originProblem(req, proxyOpts);
	}

	const expiredPage = (req: Request) => mobilePage(400, "This sign-in expired", "<p>Start again from the TypeTorch app.</p>", [clearMobileCookie(req)]);

	/** GET /auth/mobile/consent: "Sign in to <game> on the TypeTorch app (<device>) as <name>, role <role>?" */
	function mobileConsentPage(req: Request, ip: string): Response {
		if (!adminIpOk(ip)) return notFound();
		const limited = consentLimited(ip);
		if (limited) return limited;
		const m = mobileConsentOf(req);
		if (!m) return expiredPage(req);
		const { login, device, redirectUri } = m.pending;
		const label = gameInfo().label ?? "this backend";
		const who = login.user.kind === "roblox" ? login.user.name : `the API key ${login.user.name}`;
		// What the user's roles give under this sign-in's cap, in plain words (their roles decide, not the cap alone).
		const grants = auth.userGrants(login.user, login.role);
		const roleNamesText = (grants?.roles ?? []).join(", ").slice(0, 120) || "none";
		const roleText = !grants || [...grants.permissions].every((p) => READ_ONLY_PERMISSIONS.has(p)) ? `${roleNamesText} (read-only)` : `${roleNamesText} (reads and manages)`;
		const target = new URL(redirectUri);
		const dev = target.protocol !== "typetorch:";
		// The device name is whatever the app sent: shown as its claim, never as a fact; where the code goes is the fact.
		const goesTo = dev
			? `<p class="warn">Development build: the code goes to the Expo Go server at <strong><code>${esc(target.host.slice(0, 120))}</code></strong> (<code>${esc(redirectUri.slice(0, 120))}</code>). Continue only if that is your own development server. A development build gets the read-only role.</p>`
			: `<p>The code goes to <strong><code>typetorch://</code></strong>: the TypeTorch app on this phone.</p>`;
		const body = `<p>Sign in to <strong>${esc(label)}</strong> on the TypeTorch app as <strong>${esc(who)}</strong>, role <strong>${esc(roleText)}</strong>?</p>
${goesTo}
<p class="muted">The app calls itself "${esc(device)}" (its own claim: this server can't check it).</p>
<p class="muted">The app stays signed in for ${config.mobileTokenDays} days unless it is revoked (Settings, Mobile app sessions). Continue only if you just started this sign-in in the app yourself.</p>
<form method="post" action="${MOBILE_PATH}/consent"><input type="hidden" name="form" value="${esc(login.form)}"><div class="row"><button type="submit" name="decision" value="deny">Cancel</button><button class="primary" type="submit" name="decision" value="allow">Continue</button></div></form>`;
		return mobilePage(200, "Sign in to the TypeTorch app", body);
	}

	/** POST /auth/mobile/consent (the page's form): Continue sends a one-time code to the app; Cancel, access_denied. */
	async function mobileConsent(req: Request, ip: string): Promise<Response> {
		if (!adminIpOk(ip)) return notFound();
		const limited = consentLimited(ip);
		if (limited) return limited;
		const problem = consentOriginProblem(req);
		if (problem) return mobilePage(403, "Can't sign in", `<p>${esc(problem)}.</p>`);
		if (!/^application\/x-www-form-urlencoded\b/i.test(req.headers.get("content-type") ?? "")) return mobilePage(415, "Can't sign in", "<p>Use the page's buttons.</p>");
		const raw = await readCapped(req, 2048);
		if (!raw) return mobilePage(413, "Can't sign in", "<p>Use the page's buttons.</p>");
		const form = new URLSearchParams(Buffer.from(raw).toString("utf8"));
		const m = mobileConsentOf(req);
		if (!m) return expiredPage(req);
		const given = form.get("form") ?? "";
		if (!sameSecret(given, m.pending.login.form)) {
			// The form token is a secret only the page had: a wrong one counts toward the lockout.
			failedAuth(ip, "mobile app consent (wrong form token)", "mobile");
			return mobilePage(403, "Can't sign in", "<p>This page is out of date. Start again from the TypeTorch app.</p>");
		}
		// One answer per sign-in, whatever it is.
		mobilePending.delete(m.key);
		const { login, redirectUri, state } = m.pending;
		const cookies = [clearMobileCookie(req)];
		if (form.get("decision") !== "allow") {
			noteAudit(req, { actor: actorOfUser(login.user), role: auditRole(login.user, login.role), via: "none", action: "mobile.sign-in", outcome: "refused", details: { method: login.method, reason: "cancelled on the consent page" } });
			return seeOther(appRedirect(redirectUri, { error: "access_denied", state }), cookies);
		}
		// Time passed since the login: the role must still hold.
		if (login.user.kind === "roblox" && !auth.robloxStillHolds(login.user.userId, login.role)) return seeOther(appRedirect(redirectUri, { error: "access_denied", state }), cookies);
		const now = clock();
		sweepMobile(now);
		while (mobileCodes.size >= MOBILE_CODES_MAX) mobileCodes.delete(mobileCodes.keys().next().value as string);
		const code = randomBytes(32).toString("base64url");
		mobileCodes.set(sha256Hex(code), { ...m.pending, login, expires: now + MOBILE_CODE_MS });
		return seeOther(appRedirect(redirectUri, { code, state }), cookies);
	}

	function seeOther(location: string, cookies: string[] = []): Response {
		const headers = new Headers({ location, "cache-control": "no-store" });
		for (const c of cookies) headers.append("set-cookie", c);
		return new Response(null, { status: 303, headers });
	}

	/** Reads a small JSON object body, or the answer. */
	async function smallJson(req: Request, max = 4096): Promise<Record<string, unknown> | Response> {
		if (!/^application\/json\b/i.test(req.headers.get("content-type") ?? "")) return json(415, { error: "send JSON" });
		const raw = await readCapped(req, max);
		if (!raw) return json(413, { error: `body over ${max} bytes` });
		if (!raw.length) return {};
		try {
			const value = JSON.parse(Buffer.from(raw).toString("utf8")) as unknown;
			return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : json(400, { error: "send a JSON object" });
		} catch {
			return json(400, { error: "body is not JSON" });
		}
	}

	/** Makes a token and answers `{ token, id, expiresAt, role, user }` (the only time the token is shown). */
	async function mintAnswer(req: Request, input: Parameters<MobileTokens["mint"]>[0] | { refresh: string }, action: string, details: Record<string, unknown>): Promise<Response> {
		let made: { token: string; record: MobileTokenRecord; replaced?: MobileTokenRecord };
		try {
			made = "refresh" in input ? await mobileTokens.refresh(input.refresh) : await mobileTokens.mint(input);
		} catch (error) {
			if (error instanceof MobileTokenError) return json(error.status, { error: error.message, ...(error.code ? { code: error.code } : {}) });
			throw error;
		}
		const { token, record, replaced: replacing } = made;
		// The phone's push registration follows its token (one registration per token; the old token is gone).
		if (replacing) await mobilePush.move(replacing.id, record.id).catch((e) => log(`mobile push: could not move a registration (${(e as Error).message.slice(0, 120)})`));
		const view = viewOf(record);
		const held = auditRole(record.user, record.role);
		noteAudit(req, { actor: actorOfUser(record.user), role: held, via: "bearer", action, outcome: "ok", details: { mobile: record.id, device: record.device, role: held, ...details } });
		log(`mobile app token ${record.id} ${replacing ? `refreshed (was ${replacing.id})` : "made"} for ${actorOfUser(record.user).label}, role ${record.role}`);
		// `role` (deprecated) as auth/check says it: "web" for a user whose roles only read.
		// "web" for a key too, unless it holds every permission.
		const readsOnly = record.user.kind === "roblox" ? !auth.robloxHoldsMoreThanReadOnly(record.user.userId) : legacyRole(auth.userGrants(record.user, record.role)?.permissions ?? new Set()) !== "admin";
		const shownRole = record.role === "admin" && readsOnly ? "web" : record.role;
		return json(200, { token, id: record.id, expiresAt: view.expiresAt, role: shownRole, user: view.user });
	}

	/**
	 * POST /v1/auth/mobile/token: `{ code, code_verifier, device? }` (the browser sign-in's one-time code and the PKCE
	 * verifier), or an API key as Bearer with `{ device }` (the app's "paste an API key": it keeps the new token, never the
	 * key). Any active key whose roles give explorer:read (else 403 naming it); the token has the key's roles and dies
	 * with the key. Off with the API key login (403).
	 */
	async function mobileToken(req: Request, ip: string): Promise<Response> {
		if (!adminIpOk(ip)) return notFound();
		const blocked = blockedResponse(ip);
		if (blocked) return blocked;
		if (!mobileLimiter.take(`token:${ip}`)) return tooMany(mobileLimiter.retryAfter(`token:${ip}`));
		const body = await smallJson(req);
		if (body instanceof Response) return body;
		if (bearer(req) !== undefined) {
			const key = auth.bearerKey(req);
			if (!key) {
				if (auth.mobilePrincipal(req)) return json(400, { error: "a mobile app token renews itself with POST /v1/auth/mobile/refresh" });
				failedAuth(ip, "mobile app token (API key)", "bearer");
				return json(401, { error: "unknown, revoked or expired API key" });
			}
			// Pasting a key into the app is the API key login's mobile twin: off with it.
			if (!runtime.get("tokenLogin")) return json(403, { error: "the API key login is off on this server: sign the app in through the browser" });
			if (!auth.grants(key.roles).permissions.has("explorer:read")) return json(403, { error: "this API key can't sign the app in: its roles don't give explorer:read", need: "explorer:read" });
			authFailures.reset(ip);
			return mintAnswer(req, { user: { kind: "key", id: key.id, name: key.name }, role: "admin", device: deviceName(body.device) }, "mobile.token.mint", { method: "api key", key: key.id });
		}
		const code = body.code;
		const verifier = body.code_verifier;
		if (typeof code !== "string" || !/^[A-Za-z0-9_-]{20,128}$/.test(code) || typeof verifier !== "string" || !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) {
			return json(400, { error: "invalid_request", detail: "send { code, code_verifier } (or an API key as Bearer)" });
		}
		const key = sha256Hex(code);
		const entry = mobileCodes.get(key);
		// Single use, whatever happens next.
		mobileCodes.delete(key);
		if (!entry || clock() >= entry.expires) {
			failedAuth(ip, "mobile app sign-in (unknown or expired code)", "mobile");
			return json(400, { error: "invalid_grant" });
		}
		const computed = createHash("sha256").update(verifier).digest("base64url");
		if (!sameSecret(computed, entry.challenge)) {
			failedAuth(ip, "mobile app sign-in (PKCE verifier does not match)", "mobile");
			return json(400, { error: "invalid_grant" });
		}
		if (typeof body.redirect_uri === "string" && body.redirect_uri !== entry.redirectUri) return json(400, { error: "invalid_grant" });
		const { login } = entry;
		// Never admin through Expo Go (mobileSignedIn caps it already; this is the second lock).
		const role: AccessRole = isDevRedirect(entry.redirectUri) ? "web" : login.role;
		if (login.user.kind === "roblox" && !auth.robloxStillHolds(login.user.userId, role)) return json(403, { error: "access_denied" });
		const device = entry.device !== "Mobile app" ? entry.device : deviceName(body.device);
		return mintAnswer(req, { user: login.user, role, device }, "mobile.token.mint", { method: login.method });
	}

	/** The mobile app token behind the request (allow list, lockout and a wrong Bearer counted like every Bearer), or the answer. */
	function mobileGate(req: Request, ip: string): { principal: Principal & { role: AccessRole; via: "bearer"; mobile: { id: string; expires: number } } } | { response: Response } {
		if (!adminIpOk(ip)) return { response: notFound() };
		const blocked = blockedResponse(ip);
		if (blocked) return { response: blocked };
		const principal = auth.mobilePrincipal(req);
		if (principal) return { principal };
		const dead = deadMobile(req);
		if (dead) return { response: dead };
		if (bearer(req) !== undefined && !auth.principal(req)) failedAuth(ip, "mobile app token", "bearer");
		return { response: json(401, { error: "a mobile app token is required (Authorization: Bearer ttm_...)" }) };
	}

	/**
	 * POST /v1/auth/mobile/refresh (a mobile app token): a new token with a fresh expiry; the old one is revoked. The store
	 * claims the old token before anything awaits (a parallel refresh gets 409), keeps the sign-in's time (403
	 * `mobile_signin_too_old` past TYPETORCH_MOBILE_TOKEN_MAX_DAYS) and its family (limited per family, so a new id each
	 * time doesn't reset the limit).
	 */
	async function mobileRefresh(req: Request, ip: string): Promise<Response> {
		const gate = mobileGate(req, ip);
		if ("response" in gate) return gate.response;
		const id = gate.principal.mobile.id;
		const record = mobileTokens.get(id);
		if (!record) return json(401, { error: "a mobile app token is required (Authorization: Bearer ttm_...)" });
		const key = `refresh:${record.family}`;
		if (!mobileLimiter.take(key, 5)) return tooMany(mobileLimiter.retryAfter(key, 5));
		return mintAnswer(req, { refresh: id }, "mobile.token.refresh", { replaced: id });
	}

	/** POST /v1/auth/mobile/logout (a mobile app token): revokes that token. */
	async function mobileLogout(req: Request, ip: string): Promise<Response> {
		const gate = mobileGate(req, ip);
		if ("response" in gate) return gate.response;
		const p = gate.principal;
		await mobileTokens.revoke(p.mobile.id, "signed out in the app");
		noteAudit(req, { principal: p, action: "mobile.token.revoke", outcome: "ok", details: { mobile: p.mobile.id, reason: "signed out in the app" } });
		return json(200, { ok: true });
	}

	/** GET /v1/auth/mobile/tokens (?all=1 adds revoked and expired ones): access:manage sees every token, others their own. */
	async function mobileTokenList(p: SignedIn, all: boolean): Promise<Record<string, unknown>> {
		const records = await mobileTokens.list({ all, ...(can(p, "access:manage") ? {} : { owner: p.user }) });
		const current = p.via === "bearer" ? p.mobile?.id : undefined;
		return { tokens: records.map((t) => viewOf(t, current)), lifetimeDays: config.mobileTokenDays };
	}

	/** GET /v1/auth/mobile/tokens, DELETE /v1/auth/mobile/tokens/<id>: every signed-in role (the web role: its own tokens). */
	async function mobileTokensRoute(req: Request, url: URL, path: string, ip: string): Promise<Response> {
		const gate = gated(req);
		if ("response" in gate) return gate.response;
		const p = gate.principal;
		if (path === "/v1/auth/mobile/tokens") {
			if (req.method !== "GET") return json(405, { error: "GET only" });
			return json(200, await mobileTokenList(p, url.searchParams.get("all") === "1"));
		}
		// Every phone signed out at once (access:manage): revoking an API key ends only the tokens made with it.
		if (path === "/v1/auth/mobile/tokens/revoke-all") {
			if (req.method !== "POST") return json(405, { error: "POST only" });
			if (!can(p, "access:manage")) return refusal(p, "access:manage");
			// Sign-ins on their way go too: a one-time code not yet redeemed, a browser signed in but not past the consent page
			// (a phished sign-in partway through gets nothing). A mint already writing its row is refused by the store.
			mobileCodes.clear();
			mobilePending.clear();
			const revoked = await mobileTokens.revokeAll("every token revoked on the Settings page");
			// Also the registrations of tokens another process held (a rolling deploy's): no live token, no registration.
			await mobilePush.prune().catch((e) => log(`mobile push: prune failed (${(e as Error).message.slice(0, 120)})`));
			noteAudit(req, { action: "mobile.token.revoke-all", outcome: "ok", details: { revoked } });
			log(`mobile app tokens: all ${revoked} revoked by ${actorOf(p).who}`);
			return json(200, { ok: true, revoked, ...(await mobileTokenList(p, url.searchParams.get("all") === "1")) });
		}
		if (req.method !== "DELETE") return json(405, { error: "DELETE only" });
		const id = path.slice("/v1/auth/mobile/tokens/".length);
		if (!MOBILE_ID_PATTERN.test(id)) return json(400, { error: "bad token id" });
		const record = await mobileTokens.find(id);
		if (!record || (!can(p, "access:manage") && !sameUser(record.user, p.user))) return json(404, { error: "no such token" });
		const revoked = record.revoked === null ? await mobileTokens.revoke(id, "revoked on the Settings page") : false;
		noteAudit(req, { action: "mobile.token.revoke", outcome: "ok", details: { mobile: id, device: record.device, reason: "revoked", ...(revoked ? {} : { already: true }) } });
		return json(200, { ok: true, ...(await mobileTokenList(p, url.searchParams.get("all") === "1")) });
	}

	// The mobile app's live numbers and push (README "Mobile app"; mobile-live.ts, mobile-push.ts) ------------------------
	// GET /v1/mobile/live: players online now (the Fleet page's count), their history, the last hour's sessions; polled
	// every 30 s per phone and 30 min per widget, so it reads one indexed aggregate (cached LIVE_TOTALS_MS) and memory.
	// POST / DELETE /v1/mobile/push: this token's Expo push registration; POST /v1/mobile/push/test: one push to it.
	const LIVE_TOTALS_MS = 5000;
	const GAME_NAME_MS = 10 * 60_000;
	const mobileLiveLimiter = new RateLimiter(20, clock);
	const mobilePushLimiter = new RateLimiter(10, clock);
	/** Mobile token id -> when its last test push went (1 per 10 s); bounded by the active tokens, swept as it grows. */
	const pushTests = new Map<string, number>();
	let liveTotals: { at: number; value: Promise<{ servers: number; players: number }> } | undefined;
	let gameName: { at: number; name: string | null; universeId: number | null } | undefined;
	let gameNameLookup: Promise<void> | undefined;
	const lastHour = new LastHourCache(
		async (now) => {
			if (!warehouse || analytics !== "ready") return undefined;
			const r = (await warehouse.query("session-time", { from: now - 3_600_000, to: now }, { bucketMinutes: 60, mergeGapMinutes: 0, by: "end" })) as SessionTimeResult;
			return lastHourOf(r.summary, now);
		},
		clock,
		log,
	);
	// Widget stats (?metrics=): named queries over the warehouse, cached per source (mobile-metrics.ts).
	// `releases`: the fleet's deploy history (the Deploys page's rows) per UTC day.
	const mobileMetrics = new MobileMetrics({
		run: () => (warehouse && analytics === "ready" ? (name, filters, options) => (warehouse as Warehouse).query(name, filters, options) : undefined),
		releases: () => (fleet ? (from, to) => fleet.releasesBetween(from, to) : undefined),
		clock,
		log,
	});
	// The health card (`health`): the Errors page's count, the Fleet page's servers and alerts, cached 60 s (mobile-health.ts).
	const mobileHealth = new MobileHealth({ sources: () => (fleet ? { errors, fleet } : undefined), clock, log });
	// The game's icon at a widget's size (thumbnails.roblox.com through the place card's client), kept 6 hours.
	const gameIcon = new IconCache((universeId) => robloxPlace.gameIcon(universeId), clock, log);

	function fleetTotals(): Promise<{ servers: number; players: number }> {
		const now = clock();
		if (!liveTotals || now - liveTotals.at >= LIVE_TOTALS_MS) {
			const value = (fleet as FleetService).liveTotals();
			liveTotals = { at: now, value };
			value.catch(() => (liveTotals = undefined));
		}
		return liveTotals.value;
	}

	/** The game's name (Roblox's, cached GAME_NAME_MS; looked up in the background) and universe; the label until known. */
	async function liveGame(): Promise<{ name: string; universeId: number | null }> {
		const now = clock();
		if (!gameName || now - gameName.at >= GAME_NAME_MS) {
			gameNameLookup ??= (async () => {
				try {
					const fleetPlace = fleet ? await fleet.latestPlaceId() : null;
					if (!config.universeId && !fleetPlace) {
						gameName = { at: clock(), name: null, universeId: null };
						return;
					}
					const { place } = await robloxPlace.get(config.universeId ? { universeId: config.universeId } : { placeId: fleetPlace as number });
					gameName = { at: clock(), name: place.name ?? gameName?.name ?? null, universeId: config.universeId ?? place.universeId ?? gameName?.universeId ?? null };
				} catch (error) {
					gameName = { at: clock(), name: gameName?.name ?? null, universeId: config.universeId ?? gameName?.universeId ?? null };
					log(`mobile live: the game's name lookup failed (${(error as Error).message.slice(0, 120)})`);
				}
			})().finally(() => (gameNameLookup = undefined));
			// The first one waits (briefly) for the name; later ones answer with the one they have.
			if (!gameName) await Promise.race([gameNameLookup, new Promise((r) => setTimeout(r, 2000).unref?.())]);
		}
		return { name: gameName?.name ?? gameInfo().label ?? "TypeTorch game", universeId: gameName?.universeId ?? config.universeId ?? null };
	}

	/** The coarse history before this process's first sample, once (the metrics rollups since 00:00 UTC, 6 h at least). */
	async function ccuBackfill(now: number): Promise<void> {
		if (ccuHistory.hasBackfill || !fleet) return;
		const since = Math.min(utcMidnight(now), now - 6 * 3_600_000);
		try {
			ccuHistory.backfill((await fleet.playersPerBucket(since)).map((p) => ({ t: p.t, ccu: p.players })));
		} catch (error) {
			// Tried once: the per-minute samples alone from here on.
			ccuHistory.backfill([]);
			throw error;
		}
	}

	/** GET /v1/mobile/live?minutes=30&metrics=dau,d1,... (a mobile app token). */
	async function mobileLive(req: Request, url: URL, ip: string): Promise<Response> {
		const gate = mobileGate(req, ip);
		if ("response" in gate) return gate.response;
		const id = gate.principal.mobile.id;
		if (!mobileLiveLimiter.take(id)) return tooMany(mobileLiveLimiter.retryAfter(id));
		for (const key of url.searchParams.keys()) if (key !== "minutes" && key !== "metrics") return json(400, { error: "only minutes and metrics" });
		if (url.searchParams.getAll("metrics").length > 1) return json(400, { error: "metrics once, comma-separated" });
		const minutes = seriesMinutes(url.searchParams.get("minutes"));
		if (minutes === undefined) return json(400, { error: "minutes is a whole number from 1 to 360" });
		const asked = parseMetricsParam(url.searchParams.get("metrics"));
		if (asked && "error" in asked) return json(400, { error: asked.error });
		if (!fleet) return json(404, { error: "the fleet part is off on this server" });
		const now = clock();
		await ccuBackfill(now).catch((e) => log(`mobile live: the CCU backfill failed (${(e as Error).message.slice(0, 120)})`));
		const [totals, game, hour] = await Promise.all([fleetTotals(), liveGame(), lastHour.get()]);
		const iconUrl = await gameIcon.get(game.universeId);
		const before = ccuHistory.at(now - 5 * 60_000);
		const peakToday = Math.max(ccuHistory.peakSince(utcMidnight(now)) ?? 0, totals.players);
		// Only when asked: without `metrics` the answer and its cost stay as before.
		const metrics = asked ? await mobileMetrics.answer(asked.ids, { ccu: totals.players, ccuPrev: before, servers: totals.servers, peakToday }) : undefined;
		// The release garden's data on every answer (cached 5 min, one cheap read): the widget APK in the field keeps
		// unknown top-level fields but only value / prev / unit / label of a metric, and a live watch's poll asks for no
		// metrics; this copy is what the widgets draw from.
		const garden = metrics?.releases !== undefined ? metrics.releases : ((await mobileMetrics.answer(["releases"], { ccu: totals.players, ccuPrev: before, servers: totals.servers, peakToday }).catch(() => undefined))?.releases ?? null);
		// The health card on every answer (cached 60 s, one computation at a time), null without the fleet part.
		const health = await mobileHealth.get();
		return json(200, {
			at: new Date(now).toISOString(),
			game: { ...game, iconUrl },
			ccu: totals.players,
			servers: totals.servers,
			delta: before === null ? null : totals.players - before,
			peakToday,
			series: ccuHistory.series(now, minutes),
			lastHour: hour,
			releases: garden,
			health,
			...(metrics ? { metrics } : {}),
		});
	}

	/** POST /v1/mobile/push { token, milestones } | DELETE /v1/mobile/push (a mobile app token): its push registration. */
	async function mobilePushRoute(req: Request, ip: string): Promise<Response> {
		const gate = mobileGate(req, ip);
		if ("response" in gate) return gate.response;
		const p = gate.principal;
		const id = p.mobile.id;
		if (!mobilePushLimiter.take(id)) return tooMany(mobilePushLimiter.retryAfter(id));
		if (req.method === "DELETE") {
			const removed = await mobilePush.remove(id);
			noteAudit(req, { principal: p, action: "mobile.push.remove", outcome: "ok", details: { mobile: id, ...(removed ? {} : { already: true }) } });
			return json(200, { ok: true });
		}
		const body = await smallJson(req, 1024);
		if (body instanceof Response) return body;
		for (const key of Object.keys(body)) if (key !== "token" && key !== "milestones" && key !== "alerts") return json(400, { error: "send { token, milestones, alerts? } only" });
		if (typeof body.token !== "string" || typeof body.milestones !== "boolean" || (body.alerts !== undefined && typeof body.alerts !== "boolean"))
			return json(400, { error: 'send { "token": "ExponentPushToken[...]", "milestones": true | false, "alerts": true | false }' });
		const alerts = body.alerts === true;
		try {
			await mobilePush.set(id, body.token, body.milestones, alerts);
		} catch (error) {
			if (error instanceof MobilePushError) return json(error.status, { error: error.message, ...(error.code ? { code: error.code } : {}) });
			throw error;
		}
		noteAudit(req, { principal: p, action: "mobile.push.register", outcome: "ok", details: { mobile: id, milestones: body.milestones, alerts } });
		return json(200, { ok: true, milestones: body.milestones, alerts });
	}

	/** POST /v1/mobile/push/test (a mobile app token): one push to this token's registration, 1 per 10 s. */
	async function mobilePushTest(req: Request, ip: string): Promise<Response> {
		const gate = mobileGate(req, ip);
		if ("response" in gate) return gate.response;
		const id = gate.principal.mobile.id;
		const now = clock();
		const last = pushTests.get(id);
		if (last !== undefined && now - last < 10_000) return tooMany(Math.ceil((10_000 - (now - last)) / 1000));
		// Nothing to send to: answered without using up the token's one test per 10 s.
		if (!(await mobilePush.get(id))) return json(409, { error: "not_registered" });
		if (pushTests.size >= 4096) for (const [k, t] of pushTests) if (now - t >= 10_000) pushTests.delete(k);
		if (pushTests.size >= 4096) pushTests.delete(pushTests.keys().next().value as string);
		pushTests.set(id, now);
		const game = await liveGame();
		let ticket: { status: "ok" | "error"; error?: string } | undefined;
		try {
			ticket = await mobilePush.sendOne(id, (to) => ({ to, title: "Test from TypeTorch", body: `${game.name} · pushes work`, channelId: "milestones", priority: "high", sound: "default", data: { kind: "test", backendUrl: config.publicUrl ?? null } }));
		} catch (error) {
			if (error instanceof MobilePushError) return json(error.status, { error: error.message, ...(error.code ? { code: error.code } : {}) });
			throw error;
		}
		if (!ticket) return json(409, { error: "not_registered" });
		return json(200, { ok: true, ticket });
	}

	/** A raised alert meant for phones (uiRegression) as a push to every registration with alerts on. Never throws. */
	async function alertPush(message: string, details: Record<string, unknown>): Promise<void> {
		const game = await liveGame();
		await mobilePush.sendAlerts(
			(to): ExpoMessage => ({
				to,
				title: `${game.name}: UI regression`,
				body: message.replace(/^UI regression after /, "").slice(0, 178),
				channelId: "alerts",
				priority: "high",
				sound: "default",
				// ids only: the app opens the session (sid, at) from its own signed-in backend
				data: { kind: "uiRegression", backendUrl: config.publicUrl ?? null, sid: typeof details.sid === "string" ? details.sid : null, at: typeof details.at === "number" ? details.at : null },
			}),
		);
	}

	/**
	 * Plans/37 v2: an exec is about to be queued: its append-only audit row (with the full bytecode), then its alert (the
	 * fleet's alert store: the Fleet page, the stream, the webhook), then a push to every phone with alerts on (not
	 * awaited). The first two throw on failure, and the exec is then refused (remote-debug-http.ts).
	 */
	async function execQueued(e: ExecQueued): Promise<void> {
		if (!execAudits || !fleet) throw new Error("the fleet part is off");
		await execAudits.queued(e);
		// Prod unless both the signed request and the server's row say dev (a row without rules: an older kernel, prod).
		const rules = e.rules === "dev" && e.serverRules === "dev" ? "dev" : "prod";
		await fleet.execAlert({ id: e.id, job: e.job, branch: e.branch, rules, who: e.who, label: e.label, h: e.h, bytes: e.bytes });
		void execPush(e, rules).catch((error) => log(`mobile push: exec alert failed (${(error as Error).message.slice(0, 160)})`));
	}

	/** Plans/37 v2: an exec as a push to every registration with alerts on (ids only in data). Never throws. */
	async function execPush(e: ExecQueued, rules: "dev" | "prod"): Promise<void> {
		const game = await liveGame();
		await mobilePush.sendAlerts(
			(to): ExpoMessage => ({
				to,
				title: `${game.name}: remote exec queued on ${rules === "prod" ? "a PROD" : "a dev"} server`,
				body: `${e.who} queued${e.label ? ` "${e.label}"` : " a snippet"} on ${e.job.slice(0, 8)}${e.branch ? ` (${e.branch})` : ""}`.slice(0, 178),
				channelId: "alerts",
				priority: "high",
				sound: "default",
				data: { kind: "exec", backendUrl: config.publicUrl ?? null, job: e.job, id: e.id, rules },
			}),
		);
	}

	/** GET /v1/fleet/exec/audit (newest first, no bytecode) and GET /v1/fleet/exec/audit/<id> (with the bytecode). */
	async function execAuditRoute(req: Request, url: URL, path: string): Promise<Response> {
		const principal = needs(req, "sensitive:read");
		if (principal instanceof Response) return principal;
		if (req.method !== "GET" && req.method !== "HEAD") return json(405, { error: "GET only" });
		if (!execAudits) return json(404, { error: "the fleet part is off on this server" });
		if (path === "/v1/fleet/exec/audit") {
			const job = url.searchParams.get("job") ?? undefined;
			const before = url.searchParams.get("before");
			const limit = url.searchParams.get("limit");
			if (job !== undefined && !/^[A-Za-z0-9_.:{}-]{1,64}$/.test(job)) return json(400, { error: "bad JobId" });
			if (before !== null && !/^[0-9]{1,15}$/.test(before)) return json(400, { error: "before: an entry's seq" });
			if (limit !== null && !/^[0-9]{1,3}$/.test(limit)) return json(400, { error: "limit: 1..200" });
			return json(200, await execAudits.list({ ...(job !== undefined ? { job } : {}), ...(before !== null ? { before: Number(before) } : {}), ...(limit !== null ? { limit: Number(limit) } : {}) }));
		}
		const id = path.slice("/v1/fleet/exec/audit/".length);
		if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) return json(404, { error: "no such exec" });
		const entry = await execAudits.get(id);
		return entry ? json(200, entry) : json(404, { error: "no such exec" });
	}

	/** A raised CCU milestone (its alert details) as a push to every registration with milestones on. Never throws. */
	async function milestonePush(details: Record<string, unknown>): Promise<void> {
		const milestone = Number(details.milestone);
		const ccu = Number(details.ccu);
		if (!Number.isFinite(milestone) || !Number.isFinite(ccu)) return;
		const [game, hour] = await Promise.all([liveGame(), lastHour.get()]);
		const body = milestoneBody(game.name, hour, ccu);
		await mobilePush.sendMilestones(
			(to): ExpoMessage => ({
				to,
				title: `Reached ${milestone.toLocaleString("en-US")} CCU`,
				body,
				channelId: "milestones",
				priority: "high",
				sound: "default",
				data: { kind: "ccuMilestone", backendUrl: config.publicUrl ?? null, universeId: game.universeId, ccu, milestone },
			}),
		);
	}

	/** GET /api/typetorch/challenge/<token>: the origin challenge, answered only while a report is pending. */
	function originChallenge(token: string, ip: string): Response {
		if (!central || token.length > 128) return notFound();
		if (!challengeLimiter.take(ip)) return tooMany(challengeLimiter.retryAfter(ip));
		const answer = central.reporter.challengeAnswer(token);
		if (!answer) return notFound();
		return new Response(answer, { status: 200, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });
	}

	/**
	 * PUT /v1/access (deprecated, kept for the released CLI): the owner sync does nothing any more. Owners are users with
	 * the admin role, added once with POST /v1/admin/users; the body is not read. GET /v1/access keeps returning the last
	 * list the CLI sent.
	 */
	function putAccess(req: Request): Response {
		noteAudit(req, { action: "access.owners", details: { ignored: true } });
		return json(200, { ok: true, ignored: true, message: "the owner sync was removed: owners are users with the admin role (POST /v1/admin/users)" });
	}

	// Runtime settings (the explorer's Settings page) -------------------------------------------------------------------

	/** Who is changing settings, for the audit list and the log: never a token; a Roblox name made safe. */
	function actorOf(principal: SignedIn): SettingsActor {
		const app = principal.via === "bearer" && principal.mobile ? " (mobile app)" : "";
		if (principal.user.kind === "key") return { who: `key ${principal.user.name} (${principal.user.id})${app}`, via: principal.via === "cookie" ? "session" : "bearer" };
		// The username (Roblox allows letters, digits and _); the "Roblox user <id>" stand-in adds nothing.
		const raw = principal.user.name;
		const name = /^Roblox user \d+$/.test(raw) ? "" : raw.replace(/[^A-Za-z0-9_.-]/g, "").slice(0, 32);
		return { who: `roblox user ${principal.user.userId}${name ? ` (${name})` : ""}${app}`, via: app ? "bearer" : "session" };
	}
	/** A Roblox sign-in: an explorer session, or a mobile app token made by one. */
	const isRobloxSession = (p: SignedIn) => p.user.kind === "roblox" && (p.via === "cookie" || Boolean(p.mobile));

	/** GET /v1/admin/settings: every editable setting (secrets as set / not set), the env-only names, the audit list. */
	function settingsView(ip: string, principal: SignedIn): Record<string, unknown> {
		return {
			enabled: runtime.enabled,
			settings: runtime.view(),
			envOnly: [...ENV_ONLY],
			audit: runtime.audit(),
			// For the page's guards: the caller's address as this server sees it, and whether Roblox sign-in is usable.
			you: { ip, roblox: isRobloxSession(principal) },
			robloxSignIn: Boolean(oauth),
			// Read-only line on the Settings page: whether Sign in with typetorch.dev is on (set in the environment only).
			centralLogin: central ? { on: true, issuer: central.config.issuer, fingerprint: central.key.fingerprint } : { on: false },
		};
	}

	/** PATCH /v1/admin/settings { key: value | null }: checked, guarded, saved, applied at once. */
	async function patchSettings(req: Request, ip: string, principal: SignedIn): Promise<Response> {
		if (!/^application\/json\b/i.test(req.headers.get("content-type") ?? "")) return json(415, { error: "send JSON: { key: value, ... }" });
		const raw = await readCapped(req, SETTINGS_BODY_MAX);
		if (!raw) return json(413, { error: "body too large" });
		let body: unknown;
		try {
			body = JSON.parse(Buffer.from(raw).toString("utf8"));
		} catch {
			return json(400, { error: "body is not JSON" });
		}
		// S1: each setting needs its own permission (settingPermission): settings:write alone never changes who gets in,
		// notifications or retention. Checked for every key before anything applies (all or nothing).
		for (const key of touchedSettings(body)) {
			const def = SETTINGS.find((d) => d.key === key);
			if (!def) continue; // runtime.patch names unknown keys
			const needed = settingPermission(def.key);
			if (!can(principal, needed)) {
				noteAudit(req, { action: "settings.change", outcome: "refused", details: { key: def.key, permission: needed } });
				return json(403, { error: `changing ${def.key} needs ${needed}`, key: def.key, permission: needed });
			}
		}
		// The values before, for the audit entry's old -> new (secrets only as set / not set: settingChanges).
		const before = new Map(SETTINGS.map((d) => [d.key, runtime.get(d.key)]));
		try {
			const result = runtime.patch(body, { ...actorOf(principal), ip, robloxSession: isRobloxSession(principal), robloxSignIn: Boolean(oauth) });
			// The API key login turned off: sessions and app tokens made by pasting a key end too (the caller's is a Roblox session).
			// A notification kind switched back on loses its S1b halt (the owner fixed the template).
			if (result.changed.includes("notify.kinds")) {
				const kinds = runtime.get("notify.kinds");
				await notify.clearHalts(notify.haltedKinds().filter((k) => kinds[k] !== false));
			}
			// Notifications turned back on: the auth halt (a refused Open Cloud key) ends.
			if (result.changed.includes("notify.enabled") && runtime.get("notify.enabled")) await notify.resume();
			const sessionsEnded = result.tokenLoginTurnedOff ? sessions.endWhere((s) => s.user.kind === "key") + (await endTokenMobileTokens()) : 0;
			noteAudit(req, {
				action: "settings.change",
				details: { changes: settingChanges(result.changed, (k) => before.get(k), (k) => runtime.get(k), (k) => runtime.source(k)), ...(sessionsEnded ? { sessionsEnded } : {}) },
			});
			// The full view only to a caller that may read it (sensitive:read); others get what changed.
			return json(200, { ...(can(principal, "sensitive:read") ? settingsView(ip, principal) : {}), changed: result.changed, ...(sessionsEnded ? { sessionsEnded } : {}) });
		} catch (error) {
			if (error instanceof SettingsError) {
				// The refusal's message names the key and the rule, never a value.
				noteAudit(req, { action: "settings.change", outcome: error.status === 409 ? "refused" : "failed", details: { error: error.message, ...(error.key ? { key: error.key } : {}), ...(error.guard ? { guard: error.guard } : {}) } });
				return json(error.status, { error: error.message, ...(error.key ? { key: error.key } : {}), ...(error.guard ? { guard: error.guard } : {}) });
			}
			throw error;
		}
	}

	/** POST /v1/admin/settings/test-alert: one info alert through the current webhook. Answers a status, never the URL. */
	async function testAlert(req: Request, principal: SignedIn): Promise<Response> {
		if (!testAlertLimiter.take("test-alert")) return tooMany(testAlertLimiter.retryAfter("test-alert"));
		if (!notifier.configured) return json(409, { ok: false, error: "no alert webhook is set: save one first" });
		const actor = actorOf(principal);
		const at = clock();
		const alert: Alert = {
			id: 0,
			level: "info",
			code: "test_alert",
			message: "Test alert from the TypeTorch backend's Settings page: the webhook works.",
			job: null,
			branch: null,
			artifact: null,
			seq: null,
			generation: null,
			kernel: null,
			source: "server",
			details: null,
			createdAt: new Date(at).toISOString(),
			at,
			acked: false,
			ackedAt: null,
			ackedBy: null,
		};
		const result = await notifier.test(alert);
		runtime.recordTest(actor, result.ok ? `sent (HTTP ${result.status})` : `failed: ${result.error}`);
		noteAudit(req, { action: "settings.test-alert", details: { result: result.ok ? `sent (HTTP ${result.status})` : `failed: ${result.error}` } });
		return json(result.ok ? 200 : 502, result);
	}

	// Named API keys (plans/31) ------------------------------------------------------------------------------------------

	// Live events ------------------------------------------------------------------------------------------------------

	/** The signed settings record as last read (Open Cloud), shared by every reader; read again after LIVE_SIGNED_TTL_MS. */
	let signedView: SignedView | undefined;
	let signedRead: Promise<SignedView> | undefined;
	const LIVE_SIGNED_TTL_MS = 60_000;
	const LIVE_SIGNED_REFRESH_MS = 10_000;
	async function readSigned(refresh: boolean): Promise<SignedView> {
		const now = clock();
		const age = signedView ? now - Date.parse(signedView.readAt) : Infinity;
		if (signedView && age < (refresh ? LIVE_SIGNED_REFRESH_MS : LIVE_SIGNED_TTL_MS)) return signedView;
		if (!config.openCloudKey || !config.universeId) return { state: "unconfigured", readAt: new Date(now).toISOString() };
		signedRead ??= (async () => {
			try {
				const value = await getDataStoreEntry({ apiKey: config.openCloudKey as string, universeId: config.universeId as number, dataStore: "TypeTorch", entry: "settings", attempts: 1, timeoutMs: 10_000, ...(options.fetch ? { fetch: options.fetch } : {}) });
				// The signing keys are not known here any more (they came with browser blessing): "unchecked".
				return signedViewOf(value, [], clock());
			} catch (error) {
				return { state: "error" as const, error: ((error as Error).message ?? String(error)).slice(0, 300), readAt: new Date(clock()).toISOString() };
			}
		})().finally(() => {
			signedRead = undefined;
		});
		signedView = await signedRead;
		return signedView;
	}

	/** Lift reports by event and options, for a few minutes (each runs a multi-window scan). */
	const liftCache = new Map<string, { at: number; report: LiftReport }>();
	const LIFT_CACHE_MS = 5 * 60_000;

	/**
	 * GET /v1/live-events (every signed-in reader: the events with their sync state, the schedule and the CLI command),
	 * POST /v1/live-events (owners: create), POST /v1/live-events/<id>/cancel (owners), GET /v1/live-events/<id>/lift
	 * (every reader: the lift report).
	 */
	async function liveEventsRoute(req: Request, path: string, url: URL, manage: () => (SignedIn) | Response): Promise<Response> {
		const method = req.method;
		if (path === "/v1/live-events") {
			if (method === "GET") {
				const signed = await readSigned(url.searchParams.get("refresh") === "1");
				const now = clock();
				const schedule = liveEvents.schedule();
				const events = liveEvents.list().map((e) => ({ ...e, sync: syncOf(e, signed, now) }));
				const needsSigning = events.some((e) => e.sync === "unsigned" || e.sync === "outdated" || e.sync === "cancel-unsigned");
				return json(200, { now: new Date(now).toISOString(), events, schedule, commands: signCommands(schedule), signed, needsSigning });
			}
			if (method !== "POST") return json(405, { error: "GET or POST only" });
			const admin = manage();
			if (admin instanceof Response) return admin;
			if (!/^application\/json\b/i.test(req.headers.get("content-type") ?? "")) return json(415, { error: "send JSON: { name, values, start, end, note? }" });
			const raw = await readCapped(req, 16 * 1024);
			if (!raw) return json(413, { error: "body too large" });
			let body: unknown;
			try {
				body = JSON.parse(Buffer.from(raw).toString("utf8"));
			} catch {
				return json(400, { error: "body is not JSON" });
			}
			try {
				const made = await liveEvents.create(body, actorOf(admin).who);
				noteAudit(req, { action: "live-events.create", details: { id: made.id, name: made.name, keys: Object.keys(made.values), start: made.start, end: made.end } });
				log(`live event ${made.id} (${made.name}, ${made.start} to ${made.end}) scheduled by ${actorOf(admin).who}`);
				return json(201, { event: made, commands: signCommands(liveEvents.schedule()) });
			} catch (error) {
				if (error instanceof LiveEventError) {
					noteAudit(req, { action: "live-events.create", outcome: error.status === 409 ? "refused" : "failed", details: { error: error.message } });
					return json(error.status, { error: error.message });
				}
				throw error;
			}
		}
		const m = /^\/v1\/live-events\/(ev_[0-9a-z]{10})\/(cancel|lift)$/.exec(path);
		if (!m) return json(404, { error: "not found" });
		const id = m[1] as string;
		if (m[2] === "cancel") {
			if (method !== "POST") return json(405, { error: "POST only" });
			const admin = manage();
			if (admin instanceof Response) return admin;
			try {
				const done = await liveEvents.cancel(id, actorOf(admin).who);
				noteAudit(req, { action: "live-events.cancel", details: { id, name: done.name } });
				log(`live event ${id} (${done.name}) cancelled by ${actorOf(admin).who}`);
				return json(200, { event: done, commands: signCommands(liveEvents.schedule()) });
			} catch (error) {
				if (error instanceof LiveEventError) {
					noteAudit(req, { action: "live-events.cancel", outcome: "refused", details: { id, error: error.message } });
					return json(error.status, { error: error.message });
				}
				throw error;
			}
		}
		if (method !== "GET") return json(405, { error: "GET only" });
		const event = liveEvents.get(id);
		if (!event) return json(404, { error: "no such event" });
		const warehouse = analyticsOr();
		if (warehouse instanceof Response) return warehouse;
		const int = (name: string, fallback: number, max: number, min: number) => {
			const v = url.searchParams.get(name);
			if (v === null || v === "") return fallback;
			const n = Number(v);
			return Number.isInteger(n) && n >= min && n <= max ? n : undefined;
		};
		const weeks = int("weeks", 3, WEEKS_MAX, 1);
		const afterDays = int("afterDays", 3, AFTER_DAYS_MAX, 0);
		if (weeks === undefined) return json(400, { error: `weeks is a whole number from 1 to ${WEEKS_MAX}` });
		if (afterDays === undefined) return json(400, { error: `afterDays is a whole number from 0 to ${AFTER_DAYS_MAX}` });
		const now = clock();
		let plan: ReturnType<typeof planLiftWindows>;
		try {
			plan = planLiftWindows({ start: Date.parse(event.start), end: event.status === "cancelled" && event.cancelledAt ? Math.min(Date.parse(event.end), Date.parse(event.cancelledAt)) : Date.parse(event.end) }, now, { weeks, afterDays }, liveEvents.windowsExcept(id));
		} catch (error) {
			return json(409, { error: (error as Error).message });
		}
		const key = `${id}:${weeks}:${afterDays}`;
		const cached = liftCache.get(key);
		// A finished report (event and after window over) keeps; one still running is read again after a few minutes.
		if (cached && (!cached.report.plan.partial && !cached.report.plan.afterPartial ? true : now - cached.at < LIFT_CACHE_MS)) return json(200, { event, report: cached.report, cached: true });
		try {
			const lo = Math.min(...plan.windows.map((w) => w.from));
			const hi = Math.max(...plan.windows.map((w) => w.to));
			const result = (await warehouse.query("live-event-lift", { from: lo, to: hi }, { windows: plan.windows })) as LiveEventLiftResult;
			const report = buildLiftReport(plan, result.windows);
			liftCache.set(key, { at: now, report });
			if (liftCache.size > 200) liftCache.delete(liftCache.keys().next().value as string);
			return json(200, { event, report, cached: false });
		} catch (error) {
			const message = (error as Error).message ?? String(error);
			if (/interrupt/i.test(message)) return json(504, { error: `query took longer than ${config.queryTimeoutSeconds} s` });
			log(`live event lift failed: ${message.slice(0, 300)}`);
			return json(500, { error: "query failed" });
		}
	}

	// API keys, roles and users (plans/38) ---------------------------------------------------------------------------------

	/** The JSON body of an access change (4 KB at most), or the answer. */
	async function accessBody(req: Request, shape: string): Promise<unknown | Response> {
		if (!/^application\/json\b/i.test(req.headers.get("content-type") ?? "")) return json(415, { error: `send JSON: ${shape}` });
		const raw = await readCapped(req, 4096);
		if (!raw) return json(413, { error: "body too large" });
		try {
			return JSON.parse(Buffer.from(raw).toString("utf8"));
		} catch {
			return json(400, { error: "body is not JSON" });
		}
	}

	/**
	 * The escalation rule: a caller gives (and takes away) only what it holds itself. Throws RoleError 403 naming the
	 * first permission it lacks. `touched` are the permissions an entry has now (to change or remove it) and will have.
	 */
	function grantable(principal: SignedIn, touched: Iterable<Permission>): void {
		for (const p of touched) if (!principal.permissions.has(p)) throw new RoleError(`you can't give or take away ${p}: you don't hold it`, 403);
	}
	const permsOf = (names: readonly string[]) => roles.permissionsOf(names);
	/**
	 * The escalation rule for a user's roles: `grantable` on their roles' permissions, and the admin role needs
	 * `fleet:exec` too (plans/37 v2: an admin user's browser session holds it), so only a caller holding fleet:exec can
	 * make or unmake an owner (an admin API key can't give an account remote exec).
	 */
	const grantableUser = (principal: SignedIn, names: readonly string[]) => {
		if (names.includes("admin") && !principal.permissions.has("fleet:exec"))
			throw new RoleError(
				"only the admin token (TYPETORCH_ADMIN_TOKEN from env) or an owner can give or take away the admin role: an admin user's session holds fleet:exec (remote exec), and you don't",
				403,
			);
		grantable(principal, permsOf(names));
	};
	/** Plans/37 v2: whether a key holds fleet:exec through its origin (the env admin key with the admin role; auth.ts). */
	const execByOrigin = (key: { origin?: string | null; roles: readonly string[] }) => key.origin === "env:admin" && key.roles.includes("admin");
	/**
	 * The escalation rule for an existing key: `grantable` on its permissions, and the env admin key (fleet:exec through
	 * its origin) needs fleet:exec to change, revoke or regenerate.
	 */
	const grantableKey = (principal: SignedIn, key: { origin?: string | null; roles: readonly string[]; permissions: readonly Permission[] }) => {
		if (execByOrigin(key) && !principal.permissions.has("fleet:exec"))
			throw new RoleError("only the admin token (TYPETORCH_ADMIN_TOKEN from env) or an owner can change, revoke or regenerate the env admin key: it holds fleet:exec (remote exec), and you don't", 403);
		grantable(principal, key.permissions);
	};
	const roleNames = (v: unknown): string[] => (Array.isArray(v) ? v.filter((g): g is string => typeof g === "string") : []);
	/** The key a caller is (its Bearer, or the key a pasted-key session was made with). */
	const ownKeyId = (p: SignedIn) => (p.via === "bearer" && p.key ? p.key.id : p.user.kind === "key" ? p.user.id : undefined);
	const ownUserId = (p: SignedIn) => (p.user.kind === "roblox" ? p.user.userId : undefined);
	/**
	 * Whether someone can still manage access once this key or user is gone: another active key or user with
	 * access:manage. (Recovery without one: set a new TYPETORCH_ADMIN_TOKEN and restart.)
	 */
	const adminKeepsAWayIn = (without: { key?: string; user?: number }) =>
		keys.anyActiveWith(["access:manage"], { ...(without.key ? { except: without.key } : {}) }) || users.ids().some((id) => id !== without.user && users.permissionsOf(id).has("access:manage"));
	const NO_WAY_IN = "nobody could manage access any more (no other key or user with access:manage); recovery would need a new TYPETORCH_ADMIN_TOKEN and a restart";

	function accessError(req: Request, action: string, error: unknown, details: Record<string, unknown> = {}): Response {
		if (error instanceof KeyError || error instanceof RoleError) {
			noteAudit(req, { action, outcome: error.status === 403 ? "refused" : "failed", details: { ...details, error: error.message } });
			return json(error.status, { error: error.message });
		}
		throw error;
	}

	/** Remembers a key just made, so it is scrubbed from error text. */
	function rememberMadeKey(key: string): void {
		madeKeys.push(key);
		if (madeKeys.length > 200) madeKeys.shift();
	}

	/** POST /v1/admin/keys/<id>/regenerate { keepOldHours? }: a new secret for a key, with its name, roles and expiry. */
	async function regenerateKey(req: Request, id: string, admin: SignedIn): Promise<Response> {
		const body = await accessBody(req, "{ keepOldHours? }");
		if (body instanceof Response) return body;
		try {
			const done = await keys.regenerate(
				id,
				body,
				actorOf(admin).who,
				(key, hours) => {
					grantableKey(admin, key);
					// The caller's own key must outlive this answer: if it got lost, the old key still works to try again.
					if (ownKeyId(admin) === id && hours === 0) throw new RoleError(`this is the key you are using: send keepOldHours (1-${KEEP_OLD_MAX_HOURS}) so it keeps working while you switch, or use another key`, 403);
				},
				// The env admin key's exec came from its origin, which the new key doesn't have: it keeps it as the exec role
				// (grantableKey checked the caller holds fleet:exec), so rotating TYPETORCH_ADMIN_TOKEN doesn't lose exec.
				(key) => (execByOrigin(key) ? [...new Set([...key.roles, "exec"])] : undefined),
			);
			rememberMadeKey(done.key);
			const ended = await endLostAccess();
			noteAudit(req, { action: "keys.regenerate", details: { id: done.info.id, name: done.info.name, roles: done.info.roles, replaced: id, oldStopsAt: done.stopsAt, ...(ended ? { sessionsEnded: ended } : {}) } });
			log(`api key ${id} (${done.old.name}) regenerated as ${done.info.id} by ${actorOf(admin).who}; the old value stops at ${done.stopsAt}`);
			const { id: newId, name, roles: keyRoles, permissions, role, scopes, createdAt, expiresAt } = done.info;
			const env = done.old.origin ? ENV_KEYS[done.old.origin].env : undefined;
			return json(
				201,
				{
					id: newId,
					key: done.key,
					name,
					roles: keyRoles,
					permissions,
					role,
					scopes,
					createdAt,
					expiresAt,
					replaced: { id, name: done.old.name, stopsAt: done.stopsAt, ...(done.old.origin ? { origin: done.old.origin, env } : {}) },
					...(env ? { note: `${env} on the server, and any .env with the same value, still holds the old value: it stops working at ${done.stopsAt}, and a restart doesn't bring it back. Put the new key wherever the old one is used; the server itself no longer needs ${env}.${done.old.origin?.startsWith("env:fleet") || done.old.origin === "env:admin" ? " (Separate ingest nodes check their own environment: set the new key there too.)" : ""}` } : {}),
				},
				{ "cache-control": "no-store" },
			);
		} catch (error) {
			return accessError(req, "keys.regenerate", error, { id });
		}
	}

	/**
	 * GET|POST /v1/admin/keys, PATCH|DELETE /v1/admin/keys/<id>, POST /v1/admin/keys/<id>/regenerate (access:manage). The
	 * secret is in the POST answers only, never audited.
	 */
	async function keysRoute(req: Request, path: string, url: URL, admin: SignedIn): Promise<Response> {
		const method = req.method;
		if (path === "/v1/admin/keys") {
			if (method === "GET") return json(200, { keys: keys.list(url.searchParams.get("all") === "1") });
			if (method !== "POST") return json(405, { error: "GET or POST only" });
			const body = await accessBody(req, "{ name, roles, expiresDays? }");
			if (body instanceof Response) return body;
			try {
				const made = await keys.create(body, actorOf(admin).who, (names) => grantable(admin, permsOf(names)));
				rememberMadeKey(made.key);
				noteAudit(req, { action: "keys.create", details: { id: made.info.id, name: made.info.name, roles: made.info.roles, expiresAt: made.info.expiresAt } });
				log(`api key ${made.info.id} (${made.info.name}, roles ${made.info.roles.join(",")}) created by ${actorOf(admin).who}`);
				const { id, name, roles: keyRoles, permissions, role, scopes, createdAt, expiresAt } = made.info;
				return json(201, { id, key: made.key, name, roles: keyRoles, permissions, role, scopes, createdAt, expiresAt }, { "cache-control": "no-store" });
			} catch (error) {
				return accessError(req, "keys.create", error);
			}
		}
		const regenerate = /^\/v1\/admin\/keys\/([^/]+)\/regenerate$/.exec(path);
		if (regenerate) {
			if (method !== "POST") return json(405, { error: "POST only" });
			const id = regenerate[1] as string;
			return /^[0-9a-z]{10}$/.test(id) ? regenerateKey(req, id, admin) : json(400, { error: "bad key id" });
		}
		const id = decodeURIComponent(path.slice("/v1/admin/keys/".length));
		if (method !== "DELETE" && method !== "PATCH") return json(405, { error: "PATCH or DELETE only" });
		// The `env:*` ids of the built-in keys before API keys answer 404 (they are ordinary keys now: see the list).
		if (!/^([0-9a-z]{10}|env:[a-z-]{1,20})$/.test(id)) return json(400, { error: "bad key id" });
		const action = method === "PATCH" ? "keys.update" : "keys.revoke";
		try {
			const current = keys.get(id);
			if (current) {
				grantableKey(admin, current);
				if (ownKeyId(admin) === id) throw new RoleError("you can't change or revoke the key you are using: use another key", 403);
				if (method === "DELETE" && current.permissions.includes("access:manage") && !adminKeepsAWayIn({ key: id })) throw new RoleError(NO_WAY_IN, 409);
			}
			if (method === "PATCH") {
				const body = await accessBody(req, "{ roles }");
				if (body instanceof Response) return body;
				const { before, after } = await keys.update(id, body, (names) => {
					const next = permsOf(names);
					// The new roles too: giving the env admin key its admin role back restores fleet:exec through its origin.
					grantableKey(admin, { origin: current?.origin, roles: names, permissions: [...next] });
					// A caller on a regenerated key's old value, which stops soon, isn't a way in.
					if (current?.permissions.includes("access:manage") && !next.has("access:manage") && !adminKeepsAWayIn({ key: id })) throw new RoleError(NO_WAY_IN, 409);
				});
				const ended = await endLostAccess();
				noteAudit(req, { action, details: { id, name: after.name, before: before.roles, after: after.roles, ...(ended ? { sessionsEnded: ended } : {}) } });
				log(`api key ${id} roles ${before.roles.join(",")} -> ${after.roles.join(",")} by ${actorOf(admin).who}`);
				return json(200, { ok: true, key: after });
			}
			const done = await keys.revoke(id);
			const ended = await endLostAccess();
			noteAudit(req, { action, details: { id, ...(current ? { name: current.name, roles: current.roles } : {}), ...(ended ? { sessionsEnded: ended } : {}) } });
			log(`api key ${id} revoked by ${actorOf(admin).who}`);
			return json(200, { ok: true, ...done });
		} catch (error) {
			return accessError(req, action, error, { id });
		}
	}

	/** Who has a role: active keys and users (a role in use can't be deleted). */
	const roleUse = (name: string) => ({ keys: keys.withRole(name).length, users: users.usersOfRole(name).length });

	/**
	 * After a role's permissions change or it goes: the legacy columns of the keys (rollback safety, keys.ts) and the sweep
	 * (who holds nothing any more loses sessions, app tokens and pushes at once).
	 */
	async function afterRoleChange(): Promise<number> {
		await keys.syncLegacy();
		return endLostAccess();
	}

	/** GET|POST /v1/admin/roles, PATCH|DELETE /v1/admin/roles/<name> (access:manage). admin and fleet are fixed. */
	async function rolesRoute(req: Request, path: string, admin: SignedIn): Promise<Response> {
		const method = req.method;
		if (path === "/v1/admin/roles") {
			if (method === "GET") return json(200, { roles: roles.list().map((g) => ({ ...g, ...roleUse(g.name) })), permissions: PERMISSIONS.map((name) => ({ name, description: PERMISSION_INFO[name] })) });
			if (method !== "POST") return json(405, { error: "GET or POST only" });
			const body = await accessBody(req, "{ name, description?, permissions }");
			if (body instanceof Response) return body;
			try {
				const b = (typeof body === "object" && body !== null ? body : {}) as Record<string, unknown>;
				if (Array.isArray(b.permissions)) grantable(admin, b.permissions.filter(isPermission));
				const made = await roles.create(body, actorOf(admin).who);
				noteAudit(req, { action: "roles.create", details: { name: made.name, permissions: made.permissions } });
				log(`role ${made.name} created by ${actorOf(admin).who}`);
				return json(201, { role: { ...made, ...roleUse(made.name) } });
			} catch (error) {
				return accessError(req, "roles.create", error);
			}
		}
		const name = decodeURIComponent(path.slice("/v1/admin/roles/".length));
		if (method !== "PATCH" && method !== "DELETE") return json(405, { error: "PATCH or DELETE only" });
		const action = method === "PATCH" ? "roles.update" : "roles.delete";
		try {
			const current = roles.get(name);
			if (current && !current.editable) throw new RoleError(`${name} is a built-in role whose permissions are fixed`, 400);
			if (current?.builtIn && method === "DELETE") throw new RoleError(`${name} is a built-in role: it can't be deleted`, 400);
			if (current) grantable(admin, current.permissions);
			if (method === "PATCH") {
				const body = await accessBody(req, "{ description?, permissions? }");
				if (body instanceof Response) return body;
				const b = (typeof body === "object" && body !== null ? body : {}) as Record<string, unknown>;
				if (Array.isArray(b.permissions)) grantable(admin, b.permissions.filter(isPermission));
				// A caller with this role can't take access:manage away from itself through it.
				if (current && admin.roles.includes(name) && Array.isArray(b.permissions) && current.permissions.includes("access:manage") && !b.permissions.includes("access:manage")) {
					const without = roles.permissionsOf(admin.roles.filter((g) => g !== name));
					if (!without.has("access:manage")) throw new RoleError("you would lose access:manage: ask another admin", 403);
				}
				const { before, after } = await roles.update(name, body, actorOf(admin).who);
				const ended = await afterRoleChange();
				noteAudit(req, { action, details: { name, before: before.permissions, after: after.permissions, ...(ended ? { sessionsEnded: ended } : {}) } });
				log(`role ${name} changed by ${actorOf(admin).who}`);
				return json(200, { ok: true, role: { ...after, ...roleUse(name) }, sessionsEnded: ended });
			}
			const use = roleUse(name);
			if (current && (use.keys || use.users)) throw new RoleError(`role ${name} is in use (${use.keys} key(s), ${use.users} user(s)): give them other roles first`, 409);
			const gone = await roles.delete(name);
			await afterRoleChange();
			noteAudit(req, { action, details: { name, permissions: gone.permissions } });
			log(`role ${name} deleted by ${actorOf(admin).who}`);
			return json(200, { ok: true, name });
		} catch (error) {
			return accessError(req, action, error, { name });
		}
	}

	/** GET|POST /v1/admin/users, PATCH|DELETE /v1/admin/users/<userId> (access:manage). */
	async function usersRoute(req: Request, path: string, admin: SignedIn): Promise<Response> {
		const method = req.method;
		const view = (m: UserInfo) => ({ ...m, permissions: [...permsOf(m.roles)] });
		if (path === "/v1/admin/users") {
			if (method === "GET") {
				const list = users.list();
				// `names=1` (the explorer): usernames and avatars too. Without it the answer never waits for Roblox.
				if (new URL(req.url).searchParams.get("names") !== "1") return json(200, { users: list.map(view) });
				const profiles = await robloxProfiles.getMany(list.map((m) => m.userId), 1500);
				return json(200, {
					users: list.map((m) => {
						const found = profiles.get(m.userId);
						return { ...view(m), name: found?.name ?? null, displayName: found?.displayName ?? null, avatar: found?.avatar ?? null };
					}),
				});
			}
			if (method !== "POST") return json(405, { error: "GET or POST only" });
			const body = await accessBody(req, "{ userId or username, roles, note? }");
			if (body instanceof Response) return body;
			try {
				const b = (typeof body === "object" && body !== null ? body : {}) as Record<string, unknown>;
				grantableUser(admin, roleNames(b.roles));
				let input: unknown = body;
				if (b.userId === undefined && b.username !== undefined) {
					const userId = typeof b.username === "string" ? await robloxProfiles.resolveUsername(b.username.trim()) : undefined;
					if (userId === undefined) throw new RoleError("no Roblox user with that username was found: check the spelling, or use their UserId", 404);
					input = { ...b, userId };
				}
				const made = await users.add(input, actorOf(admin).who);
				mirrorLegacyOwners();
				noteAudit(req, { action: "users.add", details: { userId: made.userId, roles: made.roles } });
				log(`user ${made.userId} (${made.roles.join(",")}) added by ${actorOf(admin).who}`);
				return json(201, { user: view(made) });
			} catch (error) {
				return accessError(req, "users.add", error);
			}
		}
		const userId = parseUserId(path.slice("/v1/admin/users/".length));
		if (method !== "PATCH" && method !== "DELETE") return json(405, { error: "PATCH or DELETE only" });
		if (userId === undefined) return json(400, { error: "bad UserId" });
		const action = method === "PATCH" ? "users.update" : "users.remove";
		try {
			const current = users.get(userId);
			if (current) grantableUser(admin, current.roles);
			if (method === "PATCH") {
				const body = await accessBody(req, "{ roles?, note? }");
				if (body instanceof Response) return body;
				const b = (typeof body === "object" && body !== null ? body : {}) as Record<string, unknown>;
				if (Array.isArray(b.roles)) {
					grantableUser(admin, roleNames(b.roles));
					const next = permsOf(roleNames(b.roles));
					if (ownUserId(admin) === userId && current && permsOf(current.roles).has("access:manage") && !next.has("access:manage")) throw new RoleError("you can't take your own access:manage away: ask another admin", 403);
					if (current && permsOf(current.roles).has("access:manage") && !next.has("access:manage") && !adminKeepsAWayIn({ user: userId })) throw new RoleError(NO_WAY_IN, 409);
				}
				const { before, after } = await users.update(userId, body);
				const ended = await endLostAccess();
				noteAudit(req, { action, details: { userId, before: before.roles, after: after.roles, ...(ended ? { sessionsEnded: ended } : {}) } });
				log(`user ${userId} roles ${before.roles.join(",")} -> ${after.roles.join(",")} by ${actorOf(admin).who}`);
				return json(200, { ok: true, user: view(after), sessionsEnded: ended });
			}
			if (ownUserId(admin) === userId && current && permsOf(current.roles).has("access:manage")) throw new RoleError("you can't remove yourself while you manage access: ask another admin", 403);
			if (current && permsOf(current.roles).has("access:manage") && !adminKeepsAWayIn({ user: userId })) throw new RoleError(NO_WAY_IN, 409);
			const gone = await users.remove(userId);
			const ended = await endLostAccess();
			noteAudit(req, { action, details: { userId, roles: gone.roles, sessionsEnded: ended } });
			log(`user ${userId} removed by ${actorOf(admin).who}${ended ? ` (${ended} session(s) / app token(s) ended)` : ""}`);
			return json(200, { ok: true, userId, sessionsEnded: ended });
		} catch (error) {
			return accessError(req, action, error, { userId });
		}
	}

	/**
	 * GET /v1/players/by-uid/<uid>/events | summary (plans/31): players:read (support keys, admins). The UserId comes from the path, its pids from `identities` (erased ones left out); the event names
	 * must be in `players.supportEvents` unless the caller reads the explorer. Every call is audited (who, the route template,
	 * the status, a pid count), never the UserId.
	 */
	async function playerSupport(req: Request, url: URL, uidText: string, which: "events" | "summary", ip: string): Promise<Response> {
		// The gate let a players:read caller through. One who reads the explorer sees every event there anyway, so the
		// support allow-list binds only the others (support keys).
		const principal = gatedPrincipals.get(req);
		if (!principal) return json(401, { error: "not signed in: this needs an API key or a session" });
		const named = principal.via === "bearer" && principal.key && !principal.key.builtIn ? principal.key : undefined;
		const caller: { key?: CallerKey; admin: boolean; principal: Principal } = { ...(named ? { key: named } : {}), admin: can(principal, "explorer:read"), principal };
		let pidCount = 0;
		const response = await (async (): Promise<Response> => {
			const uid = parseUid(uidText);
			if (uid === undefined) return json(400, { error: "uid must be a UserId (digits)" });
			const now = clock();
			const num = (name: string): number | undefined | null => {
				const v = url.searchParams.get(name);
				if (v === null || v === "") return undefined;
				return /^\d{1,16}$/.test(v) ? Number(v) : null;
			};
			const since = num("since");
			const before = which === "events" ? num("before") : undefined;
			if (since === null || before === null) return json(400, { error: "since / before are unix ms" });
			const from = since ?? now - 30 * DAY_MS;
			const to = before ?? now + 1;
			if (from >= to) return json(400, { error: "since must be before before" });
			const allowed = runtime.get("players.supportEvents");
			let names = allowed;
			if (which === "events") {
				const limitText = url.searchParams.get("limit");
				if (limitText !== null && (!/^\d{1,4}$/.test(limitText) || Number(limitText) < 1 || Number(limitText) > 100)) return json(400, { error: "limit is 1 to 100" });
				const given = url.searchParams.get("names");
				if (given !== null && given !== "") {
					names = [...new Set(given.split(",").map((n) => n.trim()).filter(Boolean))];
					if (names.length > NAMES_MAX || names.some((n) => !/^[A-Za-z0-9_.:-]{1,128}$/.test(n))) return json(400, { error: "names is a comma list of event names" });
					if (!caller.admin) {
						const bad = names.find((n) => !allowed.includes(n));
						if (bad) return json(403, { error: "event_not_allowed", name: bad });
					}
				}
			}
			const pids = (await identities.byUid(uid)).map((i) => i.pid).filter((p) => !warehouse?.isErased(p));
			pidCount = pids.length;
			if (!pids.length) {
				return json(200, which === "events" ? { uid, known: false, pids: [], rows: [], more: false } : { uid, known: false, pids: [], since: from, byName: Object.fromEntries(names.map((n) => [n, 0])), byCategory: {}, sessions: 0, lastSeen: null, playtimeSecs: 0, robuxSpent: 0, purchases: 0 });
			}
			const w = analyticsOr();
			if (w instanceof Response) return w;
			const filters = { from, to };
			const options = { pids: pids.slice(0, 50), names, ...(which === "events" ? { limit: Number(url.searchParams.get("limit") ?? 50) } : {}) };
			if (which === "events") {
				const r = (await w.query("player-events", filters, options)) as { rows: unknown[]; more: boolean };
				return json(200, { uid, known: true, pids, rows: r.rows, more: r.more });
			}
			const r = (await w.query("player-summary", filters, options)) as { byName: Record<string, number>; byCategory: Record<string, number>; sessions: number; lastSeen: number | null; playtimeSecs: number; robuxSpent: number; purchases: number };
			return json(200, { uid, known: true, pids, since: from, ...r });
		})();
		// The audit row: who, the route template, the status, a pid count. Never the UserId (the audit log is read more widely).
		const actor = caller.key ? { kind: "api-key" as const, label: `key ${caller.key.name} (${caller.key.id})` } : caller.principal && "user" in caller.principal ? actorOfUser(caller.principal.user) : ANONYMOUS;
		await audit.record({
			actor,
			role: caller.admin ? "admin" : "none",
			via: caller.principal?.via ?? "bearer",
			ip,
			action: "players.read",
			outcome: response.status < 400 ? "ok" : response.status === 403 || response.status === 429 ? "refused" : "failed",
			status: response.status,
			details: { route: `/v1/players/by-uid/:uid/${which}`, ...(caller.key ? { key: caller.key.id, keyName: caller.key.name, keyRoles: [...caller.key.roles], keyRole: keys.get(caller.key.id)?.role ?? "none" } : {}), pids: pidCount },
		});
		return response;
	}

	// The audit log and backups (owners only) ----------------------------------------------------------------------------

	/** POST /v1/admin/migrate { action, ... }: answers the status. The old server's token is never echoed, logged or audited. */
	async function migrateAction(req: Request): Promise<Response> {
		const raw = await readCapped(req, 16 * 1024);
		if (!raw) return json(413, { error: "body over 16 KB" });
		let body: StartBody;
		try {
			body = JSON.parse(Buffer.from(raw).toString("utf8")) as StartBody;
		} catch {
			return json(400, { error: "body is not JSON" });
		}
		if (!isRecordLike(body)) return json(400, { error: "send { action: ... }" });
		const action = typeof body.action === "string" && /^[a-z_]{1,16}$/.test(body.action) ? body.action : "unknown";
		const from = isRecordLike(body.from) && typeof body.from.url === "string" ? body.from.url : undefined;
		let origin: string | undefined;
		try {
			origin = from ? new URL(from).origin : undefined;
		} catch {}
		noteAudit(req, {
			action: `migrate.${action}`,
			details: {
				...(origin ? { from: origin } : {}),
				...(isRecordLike(body.from) && typeof body.from.kind === "string" ? { kind: body.from.kind.slice(0, 16) } : {}),
				...(isRecordLike(body.to) && typeof body.to.kind === "string" ? { to: body.to.kind.slice(0, 16) } : {}),
				...(action === "resolve" && typeof body.page === "string" ? { page: body.page.slice(0, 200), choice: String(body.choice).slice(0, 8) } : {}),
			},
		});
		try {
			return json(200, await migrator.act(body));
		} catch (error) {
			if (error instanceof MigrateError) return json(error.status, { error: error.message });
			throw error;
		}
	}

	/** GET /v1/admin/audit?actor=&action=&outcome=&since=&until=&before=&limit=&facets=1: newest first, a page at a time. */
	async function auditRead(url: URL): Promise<Response> {
		const allowed = new Set(["actor", "action", "outcome", "since", "until", "before", "limit", "facets"]);
		for (const key of url.searchParams.keys()) {
			if (!allowed.has(key)) return json(400, { error: `unknown parameter ${JSON.stringify(key.slice(0, 40))}` });
			if (url.searchParams.getAll(key).length > 1) return json(400, { error: `one ${key}` });
		}
		const q = url.searchParams;
		const actor = q.get("actor") ?? undefined;
		if (actor !== undefined && (actor.length === 0 || actor.length > 120)) return json(400, { error: "actor: 1 to 120 characters" });
		const action = q.get("action") ?? undefined;
		if (action !== undefined && !/^[\w .:/*-]{1,80}$/.test(action)) return json(400, { error: "action: up to 80 letters, digits and . : / - * (a trailing * matches a prefix)" });
		const outcome = q.get("outcome") ?? undefined;
		if (outcome !== undefined && outcome !== "ok" && outcome !== "failed" && outcome !== "refused") return json(400, { error: "outcome: ok, failed or refused" });
		const time = (name: string): number | undefined | null => {
			const raw = q.get(name);
			if (raw === null) return undefined;
			const n = /^\d{1,16}$/.test(raw) ? Number(raw) : raw.length <= 40 ? Date.parse(raw) : Number.NaN;
			return Number.isFinite(n) ? n : null;
		};
		const since = time("since");
		const until = time("until");
		if (since === null || until === null) return json(400, { error: "since and until: unix ms or an ISO time" });
		const int = (name: string, max: number): number | undefined | null => {
			const raw = q.get(name);
			if (raw === null) return undefined;
			return /^\d{1,16}$/.test(raw) && Number(raw) >= 1 && Number(raw) <= max ? Number(raw) : null;
		};
		const before = int("before", Number.MAX_SAFE_INTEGER);
		const limit = int("limit", AUDIT_PAGE_MAX);
		if (before === null) return json(400, { error: "before: an entry id" });
		if (limit === null) return json(400, { error: `limit: 1 to ${AUDIT_PAGE_MAX}` });
		const page = await audit.list({
			...(actor !== undefined ? { actor } : {}),
			...(action !== undefined ? { action } : {}),
			...(outcome !== undefined ? { outcome } : {}),
			...(since !== undefined ? { since } : {}),
			...(until !== undefined ? { until } : {}),
			...(before !== undefined ? { before } : {}),
			...(limit !== undefined ? { limit } : {}),
		});
		const facets = q.get("facets") === "1" ? { facets: await audit.facets() } : {};
		return json(200, { ...page, keepDays: runtime.get("auditKeepDays"), ...facets });
	}

	function backupFailure(error: unknown): Response {
		if (error instanceof BackupError) return json(error.status, { error: error.message }, error.status === 503 ? { "retry-after": String(RETRY_AFTER_SECONDS) } : {});
		// The message may name a path in the data folder (owners only see it), never a secret.
		return json(500, { error: `the backup failed: ${((error as Error).message ?? String(error)).slice(0, 200)}` });
	}

	/** GET /v1/admin/backups: the schedule, the last outcome and the local backups. POST: one now. */
	async function backupsRoute(req: Request): Promise<Response> {
		if (req.method === "GET") return json(200, { ...backups.status(), backups: backups.list(), disk: disk.status });
		if (!backupLimiter.take("backup")) return tooMany(backupLimiter.retryAfter("backup"));
		// A big folder takes a while: the connection must not time out meanwhile.
		keepOpen.get(req)?.();
		try {
			const manifest = await backups.runLocal("manual");
			noteAudit(req, { action: "backup.create", details: { name: manifest.name, bytes: manifest.bytes, files: manifest.files, duckdb: manifest.duckdb, seconds: manifest.seconds } });
			return json(200, { ok: true, manifest, ...backups.status(), backups: backups.list() });
		} catch (error) {
			noteAudit(req, { action: "backup.create" });
			return backupFailure(error);
		}
	}

	/** POST /v1/admin/backups/download: a tar of a fresh backup, streamed (without the webhook URL and instance.key). */
	async function backupDownload(req: Request): Promise<Response> {
		if (!backupLimiter.take("backup")) return tooMany(backupLimiter.retryAfter("backup"));
		keepOpen.get(req)?.();
		try {
			const { name, manifest, stream } = await backups.download();
			noteAudit(req, { action: "backup.download", details: { name, bytes: manifest.bytes, files: manifest.files, duckdb: manifest.duckdb } });
			return new Response(stream, {
				status: 200,
				headers: { "content-type": "application/x-tar", "content-disposition": `attachment; filename="${name}.tar"`, "cache-control": "no-store", "x-backup-bytes": String(manifest.bytes) },
			});
		} catch (error) {
			noteAudit(req, { action: "backup.download" });
			return backupFailure(error);
		}
	}

	/** The schedule: a local backup when one is due (recorded in the audit log as the server's). */
	async function backupTick(): Promise<void> {
		if (!backups.due() || stopping) return;
		const system: AuditActor = { kind: "system", label: "server (scheduled)" };
		try {
			const manifest = await backups.runLocal("scheduled");
			await audit.record({ actor: system, role: "none", via: "none", ip: "", action: "backup.create", outcome: "ok", details: { name: manifest.name, bytes: manifest.bytes, files: manifest.files, duckdb: manifest.duckdb, seconds: manifest.seconds } });
		} catch (error) {
			// Busy, or a deploy handover: the next check tries again.
			if (error instanceof BackupError && error.status !== 500) return;
			await audit.record({ actor: system, role: "none", via: "none", ip: "", action: "backup.create", outcome: "failed", details: { error: ((error as Error).message ?? String(error)).slice(0, 200) } });
		}
	}

	/**
	 * The audit entry for one request, after its route answered (see "The audit log's notes"): what the handler named,
	 * or any write by a signed-in caller under its route, or the CLI's release starts and marks (the game key).
	 */
	async function auditRequest(req: Request, path: string, ip: string, status: number): Promise<void> {
		const note = auditNotes.get(req);
		const method = req.method;
		const principal = note?.principal;
		let action = note?.action;
		let details = note?.details;
		let gameKey = false;
		if (!action) {
			// POST /v1/admin/export/hash only reads (its body is a list of pids): not an audited write.
			if (READ_METHODS.has(method) || method === "OPTIONS" || WEB_POST_ALLOWED.test(path) || path === "/v1/admin/export/hash") return;
			gameKey = method === "POST" && (path === "/v1/fleet/deploy" || path === "/v1/fleet/mark") && auth.hasGameKey(req);
			if (!principal && !gameKey) return;
			const named = routeAction(method, path);
			action = named.action;
			if (named.details) details = { ...named.details, ...details };
		}
		const actor = note?.actor ?? (principal && "user" in principal ? actorOfUser(principal.user) : gameKey ? { kind: "api-key" as const, label: "api key" } : ANONYMOUS);
		const outcome = note?.outcome ?? (status < 400 ? "ok" : status === 401 || status === 403 || status === 409 || status === 429 ? "refused" : "failed");
		await audit.record({
			actor,
			role: note?.role ?? (principal?.role as AuditRole | undefined) ?? (gameKey ? "game" : "none"),
			via: note?.via ?? principal?.via ?? (gameKey ? "bearer" : "none"),
			ip,
			action,
			outcome,
			status,
			...(details ? { details } : {}),
		});
	}

	// Routing -----------------------------------------------------------------------------------------------------------

	/**
	 * The gate (plans/38): one check before any handler, from the route table (permissions.ts ROUTES). Open routes pass
	 * (their handlers check a sign-in, a code or a secret). Every other route needs its permission:
	 *   - game routes (`only: key`): a Bearer key with ingest:write (never the env admin token), from any address; a wrong
	 *     key is counted per address;
	 *   - the rest: the allow list (404 outside it), the failure lockout, a caller (401, a wrong token counted), the
	 *     cookie's extra checks, the route's `only`, then the permission (403 { error, need }), then the per-key rate.
	 * The principal is kept for the handler (`gated`). A path no rule names (a wrong method, a sub-route the docs don't
	 * list) needs explorer:read to read and every permission to change anything; its handler answers 404 / 405.
	 */
	const gatedPrincipals = new WeakMap<Request, Principal>();
	const ENV_FLEET_ORIGINS = new Set(["env:fleet", "env:fleet-previous"]);

	/** The answer to a caller without the permission: the legacy words for the env tokens and sessions, else forbidden. */
	function refusal(principal: Principal, need: Permission | "admin"): Response {
		const origin = principal.via === "bearer" ? principal.key?.origin : undefined;
		if (origin !== undefined && ENV_FLEET_ORIGINS.has(origin)) return json(401, { error: "this API key can write game data, not read: use a key or a session whose roles allow it", need });
		if (origin === "env:lookup") return json(403, { error: LOOKUP_ONLY, need });
		if (principal.via === "cookie" || (principal.via === "bearer" && "mobile" in principal && principal.mobile)) return json(403, { error: READ_ONLY, need });
		return json(403, { error: "forbidden", need });
	}

	/** A game route (ingest:write from a Bearer key): the old game-key checks, without the allow list. */
	function gameGate(req: Request, ip: string, what: string): Principal | Response {
		if (bearer(req) === undefined) return json(401, { error: "API key required" });
		const key = auth.bearerKey(req);
		if (!key) {
			if (KeyStore.looksLikeKey(bearer(req))) {
				const blocked = blockedResponse(ip);
				if (blocked) return blocked;
				failedAuth(ip, "api key", "bearer");
				return json(401, { error: "unknown, revoked or expired key" });
			}
			return badGameKey(req, ip, what);
		}
		const principal = auth.keyPrincipal(key);
		// The admin token from the env is never a game key (it must not live in game servers), though its role holds ingest:write.
		if (key.origin === "env:admin" || !can(principal, "ingest:write")) return key.builtIn ? json(401, { error: "API key required" }) : json(403, { error: "forbidden", need: "ingest:write" });
		return principal;
	}

	/** The signed-in part of the gate: who calls, or the answer. */
	function callerOf(req: Request, ip: string): Principal | Response {
		if (!adminIpOk(ip)) return notFound();
		const blocked = blockedResponse(ip);
		if (blocked) return blocked;
		const principal = auth.principal(req);
		if (!principal) {
			const dead = deadMobile(req);
			if (dead) return dead;
			const given = bearer(req);
			if (given !== undefined) {
				if (KeyStore.looksLikeKey(given)) {
					failedAuth(ip, "api key", "bearer");
					return json(401, { error: "unknown, revoked or expired key" });
				}
				failedAuth(ip, "admin request", "bearer");
			}
			return json(401, { error: "not signed in: this needs an API key or a session" });
		}
		// Who called, for the audit entry `handle` writes after the route (a write by this caller is recorded).
		// A key without a user (fleet, lookup) has no name to record here.
		if ("user" in principal) noteAudit(req, { principal });
		if (principal.via === "cookie") {
			const problem = cookieMutationProblem(req, proxyOpts);
			if (problem) return json(403, { error: problem });
		}
		return principal;
	}

	/** Runs the gate for a rule (or a path no rule names); returns the answer when the caller may not go on. */
	function authorize(req: Request, ip: string, path: string, rule: RouteRule | undefined): Response | undefined {
		if (rule && rule.permission === null) return undefined;
		const need: Permission | "admin" = rule?.permission ?? (READ_METHODS.has(req.method) ? "explorer:read" : "admin");
		let principal: Principal;
		if (rule?.only === "key") {
			const found = gameGate(req, ip, path.slice(path.lastIndexOf("/") + 1));
			if (found instanceof Response) return found;
			principal = found;
		} else {
			const found = callerOf(req, ip);
			if (found instanceof Response) return found;
			principal = found;
			if (rule?.only === "mobile" && !(principal.via === "bearer" && "mobile" in principal && principal.mobile)) return json(401, { error: "a mobile app token is required (Authorization: Bearer ttm_...)" });
			// Plans/37 v2: "admin" (a path no rule names) means the admin role's set (fleet:exec not needed); a rule's `alt`
			// permissions also let a caller through (GET a server row or a command's answer with fleet:exec).
			const held = need === "admin" ? holdsAdmin(principal.permissions) : can(principal, need) || (rule?.alt ?? []).some((p) => can(principal, p));
			if (!held) return refusal(principal, need);
			// Plans/31: `keys.ratePerMinute` per key, except the env tokens saved as keys (the CLI's admin token, as before
			// API keys); game routes keep the ingest limits.
			const keyId = principal.via === "bearer" ? principal.key?.id : undefined;
			if (keyId !== undefined && principal.via === "bearer" && !principal.key?.builtIn && !keyLimiter.take(keyId)) return json(429, { error: "rate_limited" }, { "retry-after": String(keyLimiter.retryAfter(keyId)) });
		}
		gatedPrincipals.set(req, principal);
		return undefined;
	}

	/** The principal the gate let through for this request (every gated handler has one). */
	function gated(req: Request): { principal: SignedIn } | { response: Response } {
		const principal = gatedPrincipals.get(req);
		if (!principal || (principal.role !== "admin" && principal.role !== "web")) return { response: json(401, { error: "not signed in: this needs an API key or a session" }) };
		return { principal: principal as SignedIn };
	}

	/** A permission inside a gated handler (a second lock, and the routes the table doesn't name): the principal or 403. */
	function needs(req: Request, permission: Permission): SignedIn | Response {
		const g = gated(req);
		if ("response" in g) return g.response;
		return can(g.principal, permission) ? g.principal : refusal(g.principal, permission);
	}

	/** `gated`, plus a permission when one is given (the fleet debug handlers' "manage" calls). */
	function gatedFor(req: Request, permission: Permission | undefined): { principal: SignedIn } | { response: Response } {
		if (!permission) return gated(req);
		const p = needs(req, permission);
		return p instanceof Response ? { response: p } : { principal: p };
	}

	/**
	 * For a long-lived stream: whether its caller still is who opened it, asked again on every keep-alive ping. The same
	 * checks as a new request (auth.principal: a mobile app token still live and its user still a member, a session not
	 * signed out or revoked, a named key not revoked), the allow list, and every permission it held when the stream opened
	 * (what the stream sends, owner-only fields too, was decided then: a demoted caller's stream closes).
	 */
	function stillSignedIn(req: Request, ip: string, first: Principal): () => boolean {
		return () => {
			if (!adminIpOk(ip)) return false;
			const now = auth.principal(req);
			return now !== undefined && now.via === first.via && [...first.permissions].every((p) => now.permissions.has(p));
		};
	}

	/** The route of a request, with the explorer's /api prefix taken off (as `handle` does). */
	function routePath(req: Request): string {
		const path = new URL(req.url).pathname;
		return path.startsWith("/api/") ? path.slice(4) : path;
	}

	/** GET /openapi.json, /docs (+ its script), /llms.txt. Absolute links when TYPETORCH_PUBLIC_URL is set. */
	function docs(req: Request, path: string): Response {
		const o = { ...(config.publicUrl ? { publicUrl: config.publicUrl } : {}), prefix: routePath(req) === new URL(req.url).pathname ? "" : "/api" };
		const text = (body: string, type: string, csp?: string) =>
			new Response(body, { status: 200, headers: { "content-type": type, "cache-control": "no-cache", ...(csp ? { "content-security-policy": csp } : {}) } });
		if (path === "/openapi.json") return json(200, openApiSpec(o), { "cache-control": "no-cache" });
		if (path === "/docs") return text(swaggerPage(), "text/html; charset=utf-8", DOCS_CSP);
		if (path === "/docs/swagger-init.js") return text(SWAGGER_INIT, "text/javascript; charset=utf-8");
		return text(llmsTxt(o), "text/markdown; charset=utf-8");
	}

	async function route(req: Request, url: URL, path: string, ip: string): Promise<Response> {
		const method = req.method;
		if (method === "OPTIONS") return json(405, { error: "no CORS here: use the same origin or a Bearer token" });
		if (method === "POST" && BAN_ROUTE.test(path)) noteBanRefusal(req, path, ip);
		// The gate (plans/38): the route's permission before any handler.
		const rule = ruleFor(method, path);
		if (rule) {
			const refused = authorize(req, ip, path, rule);
			if (refused) return refused;
		} else if (path.startsWith("/v1/")) {
			// A method the route doesn't take: the gate of one of the path's rules (the handler answers 405), else a path no
			// rule names (explorer:read to read, every permission to change anything).
			// The game routes outside /v1/fleet answer 405 themselves, before any key (as they always did).
			const named = pathRules(path);
			const gameOnly = named.length > 0 && named.every((r) => r.only === "key") && !path.startsWith("/v1/fleet/");
			if (!gameOnly && !named.some((r) => r.permission === null)) {
				let refused: Response | undefined;
				for (const r of named.length ? named : [undefined]) {
					refused = authorize(req, ip, path, r);
					if (!refused) break;
				}
				if (refused) return refused;
				// A caller that only reads changes nothing, known route or not.
				const principal = gatedPrincipals.get(req);
				if (principal && !READ_METHODS.has(method) && [...principal.permissions].every((p) => READ_ONLY_PERMISSIONS.has(p))) return refusal(principal, "admin");
			}
		}
		if (path === "/healthz" && method === "GET") return health(req, ip);
		// The machine-readable docs (openapi.ts), for the allow list's addresses like the explorer.
		if (path === "/openapi.json" || path === "/docs" || path === "/docs/swagger-init.js" || path === "/llms.txt") {
			if (!adminIpOk(ip)) return notFound();
			if (method !== "GET" && method !== "HEAD") return json(405, { error: "GET only" });
			return docs(req, path);
		}

		// Open: who am I, log in and out, Sign in with Roblox.
		if (path === "/v1/auth/check" || path === "/v1/auth/me") return method === "GET" ? authCheck(req, ip) : json(405, { error: "GET only" });
		if (path === "/v1/auth/login") return method === "POST" ? login(req, ip) : json(405, { error: "POST only" });
		if (path === "/v1/auth/logout") return method === "POST" ? logout(req) : json(405, { error: "POST only" });
		if (path === "/v1/auth/roblox/start") return method === "GET" ? robloxStart(req, ip) : json(405, { error: "GET only" });
		if (path === "/v1/auth/roblox/callback") return method === "GET" ? robloxCallback(req, url, ip) : json(405, { error: "GET only" });
		// Sign in with typetorch.dev, the origin challenge (404 while TYPETORCH_CENTRAL_LOGIN is off).
		if (path === `${CENTRAL_PATH}/start`) return method === "GET" ? centralStart(req, ip) : json(405, { error: "GET only" });
		if (path === `${CENTRAL_PATH}/callback`) return method === "GET" ? centralCallback(req, url, ip) : json(405, { error: "GET only" });
		// Browser blessing was removed (released clients hear 410, whoever asks).
		if (path === "/auth/device" || path === "/auth/bless/challenge" || path === "/auth/bless" || path === "/v1/access/keys" || path === "/v1/admin/devices" || path.startsWith("/v1/admin/devices/")) return blessingRemoved();
		if (path.startsWith("/typetorch/challenge/")) return method === "GET" ? originChallenge(path.slice("/typetorch/challenge/".length), ip) : json(405, { error: "GET only" });
		// The mobile app: its browser sign-in and consent page, its tokens (README "Mobile app").
		if (path === `${MOBILE_PATH}/start`) return method === "GET" ? mobileStart(req, url, ip) : json(405, { error: "GET only" });
		if (path === `${MOBILE_PATH}/consent`) return method === "GET" ? mobileConsentPage(req, ip) : method === "POST" ? mobileConsent(req, ip) : json(405, { error: "GET or POST only" });
		if (path === "/v1/auth/mobile/token") return method === "POST" ? mobileToken(req, ip) : json(405, { error: "POST only" });
		if (path === "/v1/auth/mobile/refresh") return method === "POST" ? mobileRefresh(req, ip) : json(405, { error: "POST only" });
		if (path === "/v1/auth/mobile/logout") return method === "POST" ? mobileLogout(req, ip) : json(405, { error: "POST only" });
		if (path === "/v1/auth/mobile/tokens" || path.startsWith("/v1/auth/mobile/tokens/")) return mobileTokensRoute(req, url, path, ip);
		// The mobile app's live numbers and push (a mobile app token only: the registration belongs to the token).
		if (path === "/v1/mobile/live") return method === "GET" ? mobileLive(req, url, ip) : json(405, { error: "GET only" });
		if (path === "/v1/mobile/push") return method === "POST" || method === "DELETE" ? mobilePushRoute(req, ip) : json(405, { error: "POST or DELETE only" });
		if (path === "/v1/mobile/push/test") return method === "POST" ? mobilePushTest(req, ip) : json(405, { error: "POST only" });

		// Game routes (API key).
		if (path === "/v1/ingest") return method === "POST" ? ingest(req, ip) : json(405, { error: "POST only" });
		if (path === "/v1/errors" && method === "POST") return postErrors(req, ip);
		if (path === "/v1/identity" && method === "POST") return postIdentity(req, ip);
		if (path === "/v1/notify/intents" || path === "/v1/notify/opened" || path === "/v1/notify/played") return notifyGame(req, path, ip);
		if (path === "/v1/fleet/audit") return method === "POST" ? postFleetAudit(req, ip) : json(405, { error: "POST only" });
		// Plans/37 v2: the append-only remote exec audit (fleet:debug by the route table, and sensitive:read here: addresses
		// and code).
		if (path === "/v1/fleet/exec/audit" || path.startsWith("/v1/fleet/exec/audit/")) return execAuditRoute(req, url, path);
		if (path.startsWith("/v1/fleet/") && isLiveDebugPath(path)) {
			if (!fleet || !liveDebug) return json(404, { error: "the fleet part is off on this server" });
			return handleLiveDebug(req, url, path, {
				hub: liveDebug,
				fleet,
				isGame: (r) => auth.hasGameKey(r),
				badGameKey: (r) => badGameKey(r, ip, "streams"),
				admin: (r, need) => {
					const gate = gatedFor(r, need === "read" ? undefined : "fleet:debug");
					if ("response" in gate) return gate;
					const user = gate.principal.user;
					return { caller: user.kind === "roblox" ? { kind: "roblox", userId: user.userId } : { kind: "token" } };
				},
				limiters: liveLimiters,
				readCapped,
			});
		}
		if (path.startsWith("/v1/fleet/") && isRemoteDebugPath(path)) {
			if (!fleet || !remoteDebug) return json(404, { error: "the fleet part is off on this server" });
			return handleRemoteDebug(req, url, path, {
				hub: remoteDebug,
				fleet,
				isGame: (r) => auth.hasGameKey(r),
				badGameKey: (r) => badGameKey(r, ip, "remote debug"),
				admin: (r, need) => {
					// Plans/37 v2: "exec" (queue an exec) needs fleet:exec; a command's answer and the server's row were let in by
					// the route table on fleet:exec too (ROUTES `alt`); "manage" needs fleet:debug.
					const gate = need === "manage" ? gatedFor(r, "fleet:debug") : gated(r);
					if ("response" in gate) return gate;
					const principal = gate.principal;
					if (need === "exec" && !can(principal, "fleet:exec")) return { response: refusal(principal, "fleet:exec") };
					if (need === "answer" && !can(principal, "fleet:exec") && !can(principal, "fleet:debug")) return { response: refusal(principal, "fleet:debug") };
					if (need === "read" && !can(principal, "explorer:read") && !can(principal, "fleet:exec")) return { response: refusal(principal, "explorer:read") };
					const user = principal.user;
					// An API key other than the admin token keeps its own commands and answers (callerKey key:<id>).
					// A pasted-key session is its key too (the admin token's stays the plain token, as before).
					const viaKey = principal.via === "bearer" ? principal.key : user.kind === "key" ? keys.byId(user.id) : undefined;
					const caller: Caller =
						user.kind === "roblox" ? { kind: "roblox", userId: user.userId } : viaKey ? (viaKey.origin === "env:admin" ? { kind: "token" } : { kind: "token", key: viaKey.id }) : user.kind === "key" ? { kind: "token", key: user.id } : { kind: "token" };
					return { caller, ips: can(principal, "sensitive:read"), reads: can(principal, "explorer:read") };
				},
				limiters: debugLimiters,
				...(waker?.enabled ? { waker } : {}),
				readCapped,
				keepOpen: (r) => keepOpen.get(r)?.(),
				ip,
				...(execAudits ? { execAudit: { queued: execQueued, outcome: (e) => void execAudits.outcome(e).catch((error) => log(`remote exec: the audit outcome of ${e.id} could not be written: ${(error as Error).message.slice(0, 160)}`)), usage: (who, since) => execAudits.usage(who, since) } } : {}),
			});
		}
		if (path.startsWith("/v1/fleet/")) {
			if (!fleet) return json(404, { error: "the fleet part is off on this server" });
			const gameWrite = method === "POST" && FLEET_GAME_ROUTES.has(path.slice("/v1/fleet/".length));
			let gate: ReturnType<typeof gated> | undefined;
			if (!gameWrite) {
				// Reads (the lists, the streams) with explorer:read; the alert ack with settings:write (the gate checked both).
				gate = gated(req);
				if ("response" in gate) return gate.response;
			} else if (!auth.hasGameKey(req)) return badGameKey(req, ip, "fleet");
			// Event streams are capped like /v1/live (each holds a connection and a listener).
			if (path === "/v1/fleet/stream" && method === "GET" && fleet.subscribers >= config.liveMaxClients) {
				return json(429, { error: "too many fleet streams open" }, { "retry-after": "10" });
			}
			// Per-JobId limits and a cap on never-seen JobIds, no per-IP limit: many game servers can share one egress IP.
			return (
				(await handleFleet(
					req,
					url,
					{
						service: fleet,
						isAdmin: () => gate !== undefined,
						isIngest: (r) => auth.hasGameKey(r),
						limiters: fleetLimiters,
						newJobs: newFleetJobs,
						keepOpen: (r) => keepOpen.get(r)?.(),
						...(options.ssePingSeconds ? { pingSeconds: options.ssePingSeconds } : {}),
						// The stream's pings re-check its caller: a revoked token or session closes it.
						...(gate && "principal" in gate ? { stillAllowed: stillSignedIn(req, ip, gate.principal) } : {}),
						accept: (topic, message) => bus.publish(topic, message as never),
						// Plans/25: a watched JobId's heartbeat reply wakes its kernel's debug poll.
						// Plans/34: `xq: 1` (send the declarations again) and `lm: 1` (the live map is watched).
						heartbeatReply: (job, body) => ({ ...(remoteDebug?.heartbeatReply(job) ?? {}), ...(liveDebug?.heartbeat(job, body) ?? {}) }),
						// A debug bundle's player logs (what each client logged) are for owners: the web role reads the rest.
						canReadPlayerLogs: () => gate !== undefined && "principal" in gate && can(gate.principal, "sensitive:read"),
						// Game servers' addresses likewise (their locations go to every signed-in role).
						canSeeIps: () => gate !== undefined && "principal" in gate && can(gate.principal, "sensitive:read"),
					},
					ip,
				)) ?? json(404, { error: "not found" })
			);
		}
		if (path === "/v1/erasure") return method === "POST" ? erasure(req, ip) : json(405, { error: "POST only" });
		// pid <-> UserId with identity:resolve (admins, analysts, support and lookup keys; the gate checked it).
		if (path === "/v1/identity/resolve") return resolveIdentity(req, url, ip);

		// Plans/31: one player's support rows (a players:read key, or an admin).
		const byUid = /^\/v1\/players\/by-uid\/([^/]+)\/(events|summary)$/.exec(path);
		if (byUid) return method === "GET" ? playerSupport(req, url, byUid[1] as string, byUid[2] as "events" | "summary", ip) : json(405, { error: "GET only" });

		// Everything else under /v1: the gate let the caller through with the route's permission (permissions.ts ROUTES).
		if (path.startsWith("/v1/")) {
			const gate = gated(req);
			if ("response" in gate) return gate.response;
			// The gate checked the route's permission; `manage` checks it again where the handler changes something (a second
			// lock, and the sub-routes the table doesn't name).
			const manage = (permission: Permission): SignedIn | Response => needs(req, permission);
			// The server's own settings file and its disk: owners only (a viewer sees game data, never the server's configuration).
			if (path === "/v1/settings" && method === "GET") {
				const admin = manage("sensitive:read");
				return admin instanceof Response ? admin : json(200, liveDials());
			}
			if (path === "/v1/queries" && method === "GET") return json(200, { queries: describeQueries() });
			if (path === "/v1/sql") return method === "POST" ? adhocSql(req) : json(405, { error: "POST only" });
			if (path === "/v1/storage" && method === "GET") {
				const admin = manage("sensitive:read");
				if (admin instanceof Response) return admin;
				if (config.parts.has("analytics") && !warehouse) return analyticsUnavailable();
				return json(200, await storage());
			}
			if (path === "/v1/identity" && method === "GET") return getIdentity(url);
			if (path === "/v1/identity/backfill") {
				if (method !== "POST") return json(405, { error: "POST only" });
				const admin = manage("data:manage");
				return admin instanceof Response ? admin : backfill(req);
			}
			const profile = /^\/v1\/identity\/([^/]+)\/profile$/.exec(path);
			if (profile) return method === "GET" ? playerProfile(profile[1], ip) : json(405, { error: "GET only" });
			if (path === "/v1/place") return method === "GET" ? placeCard(ip) : json(405, { error: "GET only" });
			if (path === "/v1/maps" || path.startsWith("/v1/maps/")) {
				return mapsRoutes.handle(req, path, {
					manage: () => {
						const admin = manage("maps:manage");
						return admin instanceof Response ? admin : actorOf(admin).who;
					},
					owner: can(gate.principal, "maps:manage"),
					note: (n) => noteAudit(req, n),
					auditDone: (outcome, details) => auditNow({ actor: { kind: "system", label: "map export" }, role: "none", via: "none", ip: "", action: "maps.export.done", outcome, details }),
				});
			}
			if (isAssetsPath(path)) {
				return handleAssets(
					req,
					path,
					ip,
					{
						manage: () => {
							const admin = manage("maps:manage");
							return admin instanceof Response ? admin : actorOf(admin).who;
						},
						note: (n) => noteAudit(req, n),
						auditDone: animPassDone,
					},
					{ images, anims, limiter: assetsLimiter, openCloud: () => (config.openCloudKey && config.universeId ? { apiKey: config.openCloudKey, universeId: config.universeId } : null), placeId: mapsPlaceId },
				);
			}
			if (path === "/v1/roblox/products") return method === "GET" ? productInfo(url, ip) : json(405, { error: "GET only" });
			if (path === "/v1/roblox/analytics/acquisition") return method === "GET" ? acquisition(url, ip) : json(405, { error: "GET only" });
			if (path === "/v1/roblox/demographics") return method === "GET" ? robloxDemographics(url, ip) : json(405, { error: "GET only" });
			if (path === "/v1/roblox/observability") return method === "GET" ? observabilityState() : json(405, { error: "GET only" });
			if (path === "/v1/roblox/observability/sync") return method === "POST" ? observabilitySync() : json(405, { error: "POST only" });
			if (path === "/v1/roblox/servers/status") return method === "GET" ? robloxServerStatus(url) : json(405, { error: "GET only" });
			if (path === "/v1/roblox/sessions") return method === "GET" ? robloxSessions(url) : json(405, { error: "GET only" });
			if (path === "/v1/roblox/crash-dumps") return method === "GET" ? crashDumpList(url) : json(405, { error: "GET only" });
			if (path === "/v1/roblox/crash-dumps/builds") return method === "GET" ? crashDumpBuilds(url) : json(405, { error: "GET only" });
			if (path === "/v1/roblox/crash-dumps/sync") return method === "POST" ? crashDumpSync() : json(405, { error: "POST only" });
			if (path === "/v1/hotfix/drafts" || path.startsWith("/v1/hotfix/drafts/")) return hotfixDraftRoute(req, url, path);
			const crashDump = /^\/v1\/roblox\/crash-dumps\/([^/]+)$/.exec(path);
			if (crashDump) return method === "GET" ? crashDumpOne(decodeURIComponent(crashDump[1] as string)) : json(405, { error: "GET only" });
			const serverSessions = /^\/v1\/roblox\/servers\/([^/]+)\/sessions$/.exec(path);
			if (serverSessions) return method === "GET" ? robloxServerSessions(serverSessions[1] as string) : json(405, { error: "GET only" });
			const clientLogs = /^\/v1\/roblox\/sessions\/([^/]+)\/logs$/.exec(path);
			if (clientLogs) return method === "GET" ? robloxClientLogs(clientLogs[1] as string, url, ip) : json(405, { error: "GET only" });
			const logs = /^\/v1\/roblox\/servers\/([^/]+)\/logs$/.exec(path);
			if (logs) return method === "GET" ? serverLogs(logs[1] as string, url, ip) : json(405, { error: "GET only" });
			if (path === "/v1/experiments") return method === "GET" ? experimentOverrides() : json(405, { error: "GET only" });
			const change = /^\/v1\/experiments\/([^/]+)\/change$/.exec(path);
			if (change) {
				if (method !== "POST") return json(405, { error: "POST only" });
				const admin = manage("experiments:write");
				return admin instanceof Response ? admin : experimentChange(req, change[1] as string);
			}
			if (path.startsWith("/v1/experiments/")) return method === "GET" ? experimentPlayersRead(path, url) : json(405, { error: "GET only" });
			const playerErrors = /^\/v1\/players\/([^/]+)\/errors$/.exec(path);
			if (playerErrors) {
				if (method !== "GET") return json(405, { error: "GET only" });
				const pid = playerErrors[1] as string;
				if (!PID_PATTERN.test(pid)) return json(400, { error: "bad pid" });
				if (warehouse?.isErased(pid)) return json(404, { error: "no such player" });
				return handlePlayerErrors(errors, pid, url, { now: clock(), keepDays: runtime.get("errorKeepDays") });
			}
			const bans = /^\/v1\/players\/([^/]+)\/bans$/.exec(path);
			if (bans) return method === "GET" ? playerBansRoute(bans[1] as string, url, ip, can(gate.principal, "sensitive:read")) : json(405, { error: "GET only" });
			const banChange = BAN_ROUTE.exec(path);
			if (banChange) {
				if (method !== "POST") return json(405, { error: "POST only" });
				const admin = manage("players:ban");
				return admin instanceof Response ? admin : changeBan(req, banChange[1] as string, banChange[2] as "ban" | "unban", ip);
			}
			const serverErrors = /^\/v1\/servers\/([^/]+)\/errors$/.exec(path);
			if (serverErrors) return method === "GET" ? handleServerErrors(errors, serverErrors[1] as string, url, { now: clock(), keepDays: runtime.get("errorKeepDays") }) : json(405, { error: "GET only" });
			// Saved queries: every signed-in role lists them (and runs them through /v1/sql); admins change them.
			if (path === "/v1/saved-queries" || path.startsWith("/v1/saved-queries/")) {
				return handleSavedQueries(req, path, {
					store: savedQueries,
					writer: () => {
						const admin = manage("queries:write");
						return admin instanceof Response ? admin : actorOf(admin).who;
					},
					allowWrite: () => savedQueryLimiter.take(ip),
				});
			}
			// Drop rules: the rules and their counters (every role reads), a preview of an expression (owners).
			if (path === "/v1/errors/drop-rules") return method === "GET" ? json(200, dropRulesView()) : json(405, { error: "GET only" });
			if (path === "/v1/errors/drop-rules/preview") {
				if (method !== "POST") return json(405, { error: "POST only" });
				const admin = manage("settings:write");
				return admin instanceof Response ? admin : previewDropRule(req);
			}
			if ((path === "/v1/errors" || path.startsWith("/v1/errors/")) && method === "GET") return handleErrorReads(errors, url, { now: clock(), keepDays: runtime.get("errorKeepDays"), identify: playerIdentities });
			if (path === "/v1/admin/keys" || path.startsWith("/v1/admin/keys/")) {
				const admin = manage("access:manage");
				return admin instanceof Response ? admin : keysRoute(req, path, url, admin);
			}
			// Plans/38: roles, users, and the permission list (with their descriptions) for the Access tab and the CLI.
			if (path === "/v1/admin/roles" || path.startsWith("/v1/admin/roles/")) {
				const admin = manage("access:manage");
				return admin instanceof Response ? admin : rolesRoute(req, path, admin);
			}
			if (path === "/v1/admin/users" || path.startsWith("/v1/admin/users/")) {
				const admin = manage("access:manage");
				return admin instanceof Response ? admin : usersRoute(req, path, admin);
			}
			if (path === "/v1/admin/permissions") {
				if (method !== "GET") return json(405, { error: "GET only" });
				const admin = manage("access:manage");
				return admin instanceof Response ? admin : json(200, { permissions: PERMISSIONS.map((name) => ({ name, description: PERMISSION_INFO[name] })), roles: roles.list(), routes: ROUTES.map((r) => ({ method: r.method, path: r.path, permission: r.permission, ...(r.only ? { only: r.only } : {}), ...(r.alt ? { alt: r.alt } : {}) })) });
			}
			if (path === "/v1/admin/settings") {
				if (method !== "GET" && method !== "PATCH") return json(405, { error: "GET or PATCH only" });
				const admin = manage(method === "GET" ? "sensitive:read" : "settings:write");
				if (admin instanceof Response) return admin;
				return method === "GET" ? json(200, settingsView(ip, admin)) : patchSettings(req, ip, admin);
			}
			if (path === "/v1/admin/stats") {
				if (method !== "GET") return json(405, { error: "GET only" });
				const admin = manage("data:manage");
				if (admin instanceof Response) return admin;
				const window = parseStatsWindow(url.searchParams.get("window"));
				if (!window) return json(400, { error: `window must be one of ${STATS_WINDOWS.join(", ")}` });
				const queue: { queue?: QueueStats } = mainQueue ? { queue: { ...mainQueue.stats } } : {};
				return json(200, { ...metrics.view(window), state: serverState(), version: PACKAGE.version, runtime: runtimeName(), ingest: busy.view(), ...queue });
			}
			// Plans/35 A: the export API (an API key with data:manage, as a Bearer) and the migration job.
			if (path.startsWith("/v1/admin/export/")) {
				const admin = manage("data:manage");
				if (admin instanceof Response) return admin;
				// Every row and the pid <-> UserId table in one go: for the CLI and the migration job, never a browser.
				if (admin.via !== "bearer" || admin.mobile) return json(403, { error: "the export API takes an API key with data:manage as a Bearer (the CLI, the migration job), not a browser session or a mobile app token" });
				return exportApi.handle(req, path, url);
			}
			if (path === "/v1/admin/migrate") {
				if (method !== "GET" && method !== "POST") return json(405, { error: "GET or POST only" });
				const admin = manage("data:manage");
				if (admin instanceof Response) return admin;
				if (method === "GET") return json(200, await migrator.status());
				return migrateAction(req);
			}
			if (path === "/v1/admin/alert-rules") {
				if (method !== "GET") return json(405, { error: "GET only" });
				const admin = manage("sensitive:read");
				if (admin instanceof Response) return admin;
				return backendAlerts ? json(200, backendAlerts.status()) : json(404, { error: "backend alerts need the fleet part (its alert store)" });
			}
			if (path === "/v1/admin/audit") {
				if (method !== "GET") return json(405, { error: "GET only" });
				const admin = manage("sensitive:read");
				return admin instanceof Response ? admin : auditRead(url);
			}
			if (path === "/v1/admin/backups" || path === "/v1/admin/backups/download") {
				const download = path === "/v1/admin/backups/download";
				if (download ? method !== "POST" : method !== "GET" && method !== "POST") return json(405, { error: download ? "POST only" : "GET or POST only" });
				const admin = manage("data:manage");
				if (admin instanceof Response) return admin;
				return download ? backupDownload(req) : backupsRoute(req);
			}
			if (path.startsWith("/v1/notify/")) {
				const admin = manage(path === "/v1/notify/user" || path === "/v1/notify/users" || path === "/v1/notify/scheduled" ? "sensitive:read" : "notify:manage");
				return admin instanceof Response ? admin : notifyAdmin(req, path, admin);
			}
			if (path === "/v1/admin/settings/test-alert") {
				if (method !== "POST") return json(405, { error: "POST only" });
				const admin = manage("settings:write");
				return admin instanceof Response ? admin : testAlert(req, admin);
			}
			if (path === "/v1/live" && method === "GET") return live.connect(req, url, () => keepOpen.get(req)?.(), stillSignedIn(req, ip, gate.principal));
			// Sign in with typetorch.dev: a report now.
			if (path === "/v1/central/report") {
				if (method !== "POST") return json(405, { error: "POST only" });
				const admin = manage("access:manage");
				if (admin instanceof Response) return admin;
				if (!central) return centralOff();
				const result = await central.reporter.report();
				return json(result === "ok" ? 200 : 502, { ok: result === "ok", fingerprint: central.key.fingerprint });
			}
			if (path === "/v1/access") {
				if (method !== "GET" && method !== "PUT") return json(405, { error: "GET or PUT only" });
				const admin = manage("access:manage");
				if (admin instanceof Response) return admin;
				return method === "GET" ? json(200, access.get()) : putAccess(req);
			}
			// Live events: every reader sees them and their reports; owners schedule and cancel (`manage`, audited).
			if (path === "/v1/live-events" || path.startsWith("/v1/live-events/")) return liveEventsRoute(req, path, url, () => manage("experiments:write"));
			// Replays for agents: frames, the UI lint, a summary, and the MCP server (read-only, every signed-in role).
			if (isAgentReplayPath(path)) {
				if (path !== "/v1/mcp") {
					const warehouse = analyticsOr();
					if (warehouse instanceof Response) return warehouse;
				}
				return agentReplays.handle(req, path, url, ip, workerId(gate.principal, ip));
			}
			const q = /^\/v1\/query\/([A-Za-z-]+)$/.exec(path);
			if (q) return method === "POST" ? query(req, q[1], can(gate.principal, "sensitive:read")) : json(405, { error: "POST only" });
			const r = /^\/v1\/rollups\/(daily|players|edges|player_days)$/.exec(path);
			if (r && method === "GET") return rollups(url, r[1]);
			return notFound();
		}

		// The explorer (open to the allow list's addresses; its data still needs a signed-in role).
		if (site && adminIpOk(ip)) {
			const page = await site.serve(method, path);
			if (page) return page;
		}
		return notFound();
	}

	/** Requests running now (a stream counts until its Response is returned): stop() lets them finish. */
	let inflight = 0;

	async function handle(req: Request, peer = ""): Promise<Response> {
		const original = new URL(req.url);
		const ip = clientIp(req, peer, proxyTrust);
		// The explorer's base path is /api (its dev proxy strips it); take it off here too.
		let path = original.pathname;
		let url = original;
		if (path.startsWith("/api/")) {
			path = path.slice(4);
			url = new URL(original);
			url.pathname = path;
		}
		let response: Response;
		const started = performance.now();
		if (stopping) {
			// Stopping: nothing new starts (the next server takes it; the senders retry on 503).
			response = restarting();
		} else {
			inflight++;
			try {
				response = await route(req, url, path, ip);
			} catch (error) {
				log(`${req.method} ${path} failed: ${((error as Error).message ?? String(error)).slice(0, 300)}`);
				response = json(500, { error: "internal error" });
			} finally {
				inflight--;
			}
			try {
				await auditRequest(req, path, ip, response.status);
			} catch (error) {
				log(`audit log: ${((error as Error).message ?? String(error)).slice(0, 200)}`);
			}
		}
		metrics.request(req.method, path, response.status, performance.now() - started);
		const html = (response.headers.get("content-type") ?? "").startsWith("text/html");
		return withSecurityHeaders(response, { https: isHttps(req, proxyOpts), csp: html ? EXPLORER_CSP : API_CSP });
	}

	const served: Served = await serve({
		hostname: config.host,
		port: config.port,
		// Twice the ingest cap, so a body a bit over it gets a clear 413 from readCapped instead of a reset connection.
		maxRequestBodySize: config.maxBodyBytes * 2 + 64 * 1024,
		...(options.backend ? { backend: options.backend } : {}),
		fetch: (req, ctx) => {
			keepOpen.set(req, () => ctx.timeout(0));
			return handle(req, ctx.ip);
		},
		error: () => withSecurityHeaders(json(500, { error: "internal error" }), { https: false, csp: API_CSP }),
	});

	// Jobs: the loader every loadSeconds, the nightly export when the UTC day changes (and every 6 h for late rows), the
	// fleet sweep every 10 s, the erasure rewrite after each erasure and at start, the error-log prune hourly.
	const timers: ReturnType<typeof setInterval>[] = [];
	/** The warehouse's jobs: at start, or when a handover ends. */
	function startWarehouseJobs(w: Warehouse): void {
		let loading = false;
		let lastNightlyDay = -1;
		let lastNightlyAt = 0;
		const jobs = [
			setInterval(() => {
				if (loading) return;
				loading = true;
				loadTick(w)
					.catch((e) => log(`loader failed: ${(e as Error).message}`))
					.finally(() => (loading = false));
			}, config.loadSeconds * 1000),
		];
		const nightlyCheck = () => {
			const now = clock();
			const day = Math.floor(now / DAY_MS);
			if (day === lastNightlyDay && now - lastNightlyAt < 6 * 3_600_000) return;
			// Five minutes past midnight, so the day's last batches are in.
			if (now - day * DAY_MS < 5 * 60_000 && lastNightlyDay !== -1) return;
			lastNightlyDay = day;
			lastNightlyAt = now;
			w.nightly().catch((e) => log(`nightly failed: ${(e as Error).message}`));
		};
		jobs.push(setInterval(nightlyCheck, 60_000));
		for (const t of jobs) t.unref?.();
		timers.push(...jobs);
		nightlyCheck();
		void w.rewriteErased().catch((e) => log(`erasure rewrite failed: ${(e as Error).message}`));
	}
	// The metrics sampler (memory, CPU, event loop lag) once a second; one reading now so the page never starts empty.
	metrics.sample();
	if (!options.manualJobs) {
		if (warehouse) startWarehouseJobs(warehouse);
		const jobs = [
			setInterval(() => void errors.prune().catch((e) => log(`error log prune failed: ${(e as Error).message}`)), 10 * 60_000),
			setInterval(() => void robloxObservability.prune().catch((e) => log(`roblox observability prune failed: ${(e as Error).message}`)), 10 * 60_000),
			setInterval(() => void crashDumps.prune().catch((e) => log(`crash dump prune failed: ${(e as Error).message}`)), 10 * 60_000),
			setInterval(() => void audit.prune().catch((e) => log(`audit log prune failed: ${(e as Error).message}`)), 10 * 60_000),
			setInterval(() => void mobileTokens.prune().catch((e) => log(`mobile token prune failed: ${(e as Error).message}`)), 10 * 60_000),
			// Push registrations of tokens that died elsewhere, and Expo's receipts (DeviceNotRegistered removes one).
			setInterval(() => void mobilePush.prune().catch((e) => log(`mobile push prune failed: ${(e as Error).message}`)), 10 * 60_000),
			setInterval(() => void mobilePush.checkReceipts().catch((e) => log(`mobile push receipts failed: ${(e as Error).message}`)), 5 * 60_000),
			setInterval(() => metrics.sample(), 1000),
		];
		if (config.backupHours > 0) jobs.push(setInterval(() => void backupTick(), BACKUP_CHECK_MS));
		jobs.push(setInterval(() => void diskTick(), BACKUP_CHECK_MS));
		void diskTick();
		if (fleet && crashDumps.configured) jobs.push(setInterval(() => void crashDumps.sync().catch((e) => log(`crash dump sync failed: ${(e as Error).message}`)), 5 * 60_000));
		if (fleet && robloxObservability.configured) jobs.push(setInterval(() => void robloxObservability.sync().catch((e) => log(`roblox observability sync failed: ${(e as Error).message}`)), 5 * 60_000));
		if (fleet) jobs.push(setInterval(() => void fleet.sweep().catch((e) => log(`fleet sweep failed: ${(e as Error).message}`)), 10_000));
		if (liveDebug) jobs.push(setInterval(() => liveDebug?.sweep(), 10_000));
		// Plans/29: the planner every 30 s, the sender every second, the kv sweep every minute, the prune every 10 minutes.
		jobs.push(
			setInterval(() => void notify.planTick().catch((e) => log(`notify planner failed: ${(e as Error).message}`)), 30_000),
			setInterval(() => void notify.sendTick().catch((e) => log(`notify sender failed: ${(e as Error).message}`)), 1000),
			// The outbox: rows written while analytics was not open (start, a handover) go out once it is.
			setInterval(() => void notify.flushRows().catch((e) => log(`notify rows failed: ${(e as Error).message}`)), 5000),
			setInterval(() => void notify.sweep().catch((e) => log(`notify sweep failed: ${(e as Error).message}`)), 60_000),
			setInterval(() => void notify.prune().catch((e) => log(`notify prune failed: ${(e as Error).message}`)), 10 * 60_000),
		);
		if (backendAlerts) jobs.push(setInterval(() => void backendAlerts.tick().catch((e) => log(`backend alerts failed: ${(e as Error).message}`)), ALERT_TICK_MS));
		for (const t of jobs) t.unref?.();
		timers.push(...jobs);
		// TYPETORCH_GEOIP=dbip: the download a minute after start when the files are missing or from an earlier month, then daily.
		if (fleet) geoip.start();
	}
	// Sign in with typetorch.dev: the origin report right after the start (never awaited: the start never waits on
	// typetorch.dev), then daily; after a failure again in 10 minutes. POST /v1/central/report sends one now.
	let reportTimer: ReturnType<typeof setTimeout> | undefined;
	if (central && !options.manualJobs) {
		const next = (ms: number) => {
			if (stopping) return;
			reportTimer = setTimeout(() => void central.reporter.report().then((result) => next(result === "ok" ? 86_400_000 : 10 * 60_000)), ms);
			reportTimer.unref?.();
		};
		next(0);
	}

	// Rolling deploys ---------------------------------------------------------------------------------------------------
	// Coolify starts the new container while the old one still runs, both on the same volume, and DuckDB allows one process
	// per file. So a server that finds the files held starts anyway (handover: /healthz is 200, so the rolling update goes
	// on and stops the old container; fleet, error logs and auth work; analytics answers 503 + Retry-After) and opens
	// DuckDB as soon as the old one has let go (it closes on SIGTERM within seconds), then runs as usual.
	const retryMs = options.handoverRetryMs ?? HANDOVER_RETRY_MS;
	const scheduleHandover = () => {
		if (stopping) return;
		handover.timer = setTimeout(() => {
			handover.timer = undefined;
			handover.attempt = tryHandover()
				.catch((error) => giveUp(error instanceof Error ? error : new Error(String(error))))
				.finally(() => (handover.attempt = undefined));
		}, retryMs);
	};
	const giveUp = (error: Error) => {
		analytics = "failed";
		log(`error: ${error.message}`);
		options.onFatal?.(error);
	};
	async function tryHandover(): Promise<void> {
		let opened: Warehouse;
		try {
			opened = await openWarehouse();
		} catch (error) {
			if (stopping) return;
			const waited = Date.now() - handover.since;
			if (!(error instanceof DataFolderLocked)) return giveUp(new Error(`analytics could not open its data folder: ${((error as Error).message ?? String(error)).slice(0, 300)}`));
			if (waited >= config.handoverSeconds * 1000) {
				return giveUp(
					new Error(
						`gave up after ${Math.round(waited / 1000)} s waiting for ${error.file}: another process still holds it. Only one server may use a data folder: stop the other container or process using ${config.dataDir}, then restart this one (TYPETORCH_HANDOVER_SECONDS sets the wait)`,
					),
				);
			}
			if (Date.now() - handover.lastWarn >= HANDOVER_WARN_MS) {
				handover.lastWarn = Date.now();
				log(`warning: handover: still waiting for ${error.file} after ${Math.round(waited / 1000)} s (another process holds it); giving up after ${config.handoverSeconds} s`);
			}
			scheduleHandover();
			return;
		}
		if (stopping) {
			await opened.close();
			return;
		}
		attachWarehouse(opened);
		if (!options.manualJobs) startWarehouseJobs(opened);
		log(`handover: DuckDB is open after ${((Date.now() - handover.since) / 1000).toFixed(1)} s; analytics is on`);
		// The previous server is gone now; what it saved while both ran (the Settings page, the CLI's owner sync, users,
		// roles and API keys made or changed there) applies here too: roles first (keys and users read them), then the
		// sweep ends what lost its access meanwhile.
		const changed = runtime.reload();
		sessions.reload();
		await mobileTokens.reload().catch((e) => log(`handover: mobile app tokens could not be read again (${(e as Error).message.slice(0, 120)})`));
		access.reload();
		const reread = async (what: string, run: () => Promise<void>) => run().catch((e) => log(`handover: ${what} could not be read again (${(e as Error).message.slice(0, 120)})`));
		await reread("roles", () => roles.reload());
		await reread("users", () => users.reload());
		await reread("API keys", () => keys.reload());
		const tokenLoginOff = changed.includes("tokenLogin") && !runtime.get("tokenLogin");
		const ended = (await endLostAccess()) + (tokenLoginOff ? sessions.endWhere((s) => s.user.kind === "key") + (await endTokenMobileTokens()) : 0);
		if (changed.length || ended) log(`handover: picked up what the previous server saved meanwhile${changed.length ? ` (settings: ${changed.join(", ")})` : ""}${ended ? `; ${ended} session(s) ended` : ""}`);
	}
	if (lockedAtStart) {
		// DuckDB's own words name the other process where it can ("Conflicting lock is held in ... (PID n)").
		const detail = lockedAtStart.detail.replace(/\s+/g, " ").slice(0, 300);
		log(
			`handover: ${lockedAtStart.file} is held by another process (the previous container of a rolling deploy?): the fleet, error logs and sign-in work now, analytics answers 503 until it lets go; trying every ${retryMs / 1000} s for up to ${config.handoverSeconds} s (${detail})`,
		);
		scheduleHandover();
	}
	// Plans/25 "Instant wake": one line at the start saying whether it is on (names only, never the key).
	if (waker) log(waker.describe());

	let stopped: Promise<void> | undefined;
	/**
	 * Stops promptly, so a deploy hands the data folder over within seconds: new requests get 503 + Retry-After, the
	 * running ones get up to STOP_DRAIN_MS, then the server closes; queued subscribers get a moment; the raw files are
	 * synced (the next server loads them), a running DuckDB job is interrupted after STOP_JOB_GRACE_MS, DuckDB is
	 * checkpointed and closed (its file locks go with it), then SQLite (WAL checkpoint).
	 */
	async function stopNow(): Promise<void> {
		stopping = true;
		if (handover.timer) clearTimeout(handover.timer);
		for (const t of timers) clearInterval(t);
		if (reportTimer) clearTimeout(reportTimer);
		live.stop();
		remoteDebug?.stop();
		geoip.stop();
		images.stop();
		anims.stop();
		if (imageStore() === images) installImageStore(null);
		if (animStore() === anims) installAnimStore(null);
		const drainUntil = Date.now() + STOP_DRAIN_MS;
		while (inflight > 0 && Date.now() < drainUntil) await new Promise((done) => setTimeout(done, 20));
		await served.stop();
		// The migration job: its state stays in SQLite (a running job goes on at the next start).
		await migrator.stop();
		// A handover attempt that is opening DuckDB right now closes what it opened (it sees `stopping`).
		await handover.attempt;
		// Queued subscribers get a moment to finish (a stuck webhook must not hold the shutdown).
		await bus.idle(2000);
		if (sandbox) await (await sandbox.catch(() => undefined))?.close();
		if (warehouse) await warehouse.close(STOP_JOB_GRACE_MS);
		// Alerts already handed to the webhook (each send has its own 5 s timeout), and wake publishes on their way.
		await Promise.race([Promise.all([notifier.flush(), waker?.idle()]), new Promise((done) => setTimeout(done, 2000))]);
		// Sends in flight get a moment; one still out keeps its lease, so the next server neither loses nor repeats it.
		await notify.close();
		if (fleet) await fleet.close();
		else await sqlite.close();
	}

	return {
		port: served.port,
		get state() {
			return serverState();
		},
		get warehouse() {
			return warehouse;
		},
		...(fleet ? { fleet } : {}),
		geo,
		geoip,
		notifier,
		settings: runtime,
		...(remoteDebug ? { remoteDebug } : {}),
		...(waker ? { waker } : {}),
		...(liveDebug ? { liveDebug } : {}),
		notify,
		crashDumps,
		migration: migrator,
		busy,
		...(mainQueue ? { queue: mainQueue } : {}),
		bus,
		errors,
		access,
		live,
		metrics,
		...(backendAlerts ? { backendAlerts } : {}),
		mobilePush,
		audit,
		backups,
		maps,
		images,
		anims,
		disk,
		backupTick,
		diskTick,
		...(central ? { central: { fingerprint: central.key.fingerprint, report: () => central.reporter.report() } } : {}),
		sessionCount: () => sessions.size,
		sessions,
		handle,
		load: () => (warehouse ? loadTick(warehouse) : Promise.resolve({ files: 0, rows: 0 })),
		nightly: () => (warehouse ? warehouse.nightly() : Promise.resolve({ days: [], pruned: 0, compacted: false })),
		stop() {
			stopped ??= stopNow();
			return stopped;
		},
	};
}

function isRecordLike(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Kept for callers that import the header name.
export { CSRF_HEADER };
