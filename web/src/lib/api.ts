/**
 * The backend's API under `/api` (the backend takes the prefix off itself; the dev proxy forwards it and adds the admin
 * token). In the browser the session cookie does the authentication: requests that change something carry the
 * X-TypeTorch header the backend wants with a cookie. Every call answers parsed JSON or throws an ApiError carrying the
 * server's own message.
 */
import type {
	AccessKey,
	AccessRole,
	AccessUser,
	CreatedKey,
	RegeneratedKey,
	RoleList,
	Permission,
	AlertRulesStatus,
	AuditFilters,
	AuditPage,
	AuthInfo,
	BackupsStatus,
	BackendStats,
	BackfillResult,
	MobileTokenList,
	DebugAuditEntry,
	DebugBundle,
	ErrorDetail,
	ErrorList,
	ErrorPlayers,
	PlayerErrors,
	ExperimentChangeRequest,
	ExperimentOverrides,
	ExperimentPlayers,
	PreparedExperimentChange,
	Filters,
	FleetAlert,
	FleetReports,
	FleetServerDetail,
	FleetServers,
	GoneServer,
	NotifyConfigView,
	NotifyStatus,
	NotifyTestInput,
	NotifyTestResult,
	NotifyRecentView,
	NotifyUserLookup,
	NotifyUserView,
	NotifyUsersParams,
	NotifyUsersView,
	Health,
	Identity,
	PlaceCardInfo,
	RobloxAcquisition,
	RobloxDemographics,
	ErrorDropRules,
	DropPreview,
	RobloxProductInfo,
	RobloxServerLogs,
	RobloxClientLogs,
	RobloxObservabilityState,
	RobloxServerStatus,
	BuildCrashes,
	CrashDump,
	CrashDumpState,
	CrashDumpWithDetail,
	RobloxSession,
	BanChanged,
	BanRequest,
	PlayerBans,
	PlayerProfile,
	QueryInfo,
	SavedQuery,
	SavedQueryInput,
	ServerErrors,
	QueryName,
	QueryResults,
	RemoteCommand,
	RemoteOp,
	GameColumn,
	LiveMapServer,
	MigrateAction,
	MigrateStartInput,
	MigrateStatus,
	ServerStreams,
	SettingsSaved,
	SettingsView,
	SqlResult,
	StatsWindow,
	StorageReport,
	TestAlertResult,
	WatchReply,
} from "./types";
import type { DeployMark, PerfServer, ServerMetricPoint } from "./perf";
import type { DeployDetail, DeployPage } from "./deploys";
import type { LiftReport, LiveEvent, LiveEventInput, LiveEventsView, SignCommands } from "./live-events";

/** The header the backend wants on cookie-authenticated requests that change something. */
export const CSRF_HEADER = "x-typetorch";

export class ApiError extends Error {
	override name = "ApiError";
	constructor(
		readonly status: number,
		message: string,
		readonly path: string,
		/** The parsed JSON body of the answer, when it had one (a 401 from the auth check says which logins are on). */
		readonly body?: unknown,
	) {
		super(message);
	}

	/** Not signed in (or the session ended). */
	get unauthorized(): boolean {
		return this.status === 401;
	}

	/** The endpoint doesn't exist on this server (an older server version, or the part is off). */
	get notFound(): boolean {
		return this.status === 404;
	}
}

export interface ApiOptions {
	/** Base path or URL (default "/api"). */
	base?: string;
	fetch?: typeof fetch;
}

/** The filters and options of GET /v1/experiments/<key>/players as URL parameters (lists repeat; the variant filter as inExperiment + inVariant). */
export function experimentPlayerQuery(filters: Filters, options: { variant?: string; limit?: number } = {}): string {
	const params = new URLSearchParams();
	const f = cleanFilters(filters);
	for (const [key, value] of Object.entries(f)) {
		if (key === "variant") {
			const v = value as NonNullable<Filters["variant"]>;
			params.set("inExperiment", v.experiment);
			for (const one of Array.isArray(v.variant) ? v.variant : [v.variant]) params.append("inVariant", one);
		} else if (Array.isArray(value)) for (const one of value) params.append(key, String(one));
		else params.set(key, String(value));
	}
	if (options.variant) params.set("variant", options.variant);
	if (options.limit !== undefined) params.set("limit", String(options.limit));
	const text = params.toString();
	return text ? `?${text}` : "";
}

/** Drops empty values so the server sees only the filters that are set (and cache keys stay stable). */
export function cleanFilters(filters: Filters): Filters {
	const out: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(filters)) {
		if (value === undefined || value === null || value === "") continue;
		if (Array.isArray(value) && value.length === 0) continue;
		if (key === "variant") {
			const v = value as Filters["variant"];
			if (!v?.experiment || !v.variant || (Array.isArray(v.variant) && !v.variant.length)) continue;
		}
		out[key] = value;
	}
	return out as Filters;
}

export function createApi(options: ApiOptions = {}) {
	const base = (options.base ?? "/api").replace(/\/+$/, "");
	const doFetch = options.fetch ?? ((input: RequestInfo | URL, init?: RequestInit) => fetch(input, init));

	async function request<T>(path: string, init?: RequestInit): Promise<T> {
		let response: Response;
		try {
			response = await doFetch(`${base}${path}`, {
				...init,
				credentials: "same-origin",
				headers: {
					accept: "application/json",
					...(init?.body ? { "content-type": "application/json" } : {}),
					...(init?.method && init.method !== "GET" ? { [CSRF_HEADER]: "1" } : {}),
					...init?.headers,
				},
			});
		} catch (error) {
			throw new ApiError(0, `cannot reach the backend: ${(error as Error).message}`, path);
		}
		const text = await response.text();
		let body: unknown = undefined;
		try {
			body = text ? JSON.parse(text) : undefined;
		} catch {
			// a proxy error page, not JSON
		}
		if (!response.ok) {
			const b = body as { error?: string; detail?: string } | undefined;
			const message = b?.error
				? b.detail
					? `${b.error}: ${b.detail}`
					: b.error
				: response.status === 502 || response.status === 504
					? "the backend is not answering"
					: `HTTP ${response.status}`;
			throw new ApiError(response.status, message, path, body);
		}
		if (body === undefined) throw new ApiError(response.status, "the answer is not JSON", path);
		return body as T;
	}

	const post = <T>(path: string, body: unknown, signal?: AbortSignal) =>
		request<T>(path, { method: "POST", body: JSON.stringify(body), ...(signal ? { signal } : {}) });
	const get = <T>(path: string, signal?: AbortSignal) => request<T>(path, signal ? { signal } : undefined);
	const qs = (params: Record<string, string | number | boolean | undefined | null>) => {
		const entries = Object.entries(params).filter(([, v]) => v !== undefined && v !== null && v !== "" && v !== false);
		return entries.length ? `?${new URLSearchParams(entries.map(([k, v]) => [k, v === true ? "1" : String(v)])).toString()}` : "";
	};

	return {
		/** A named query: POST /v1/query/<name> { filters, options } -> result. */
		async query<N extends QueryName>(name: N, filters: Filters = {}, queryOptions: object = {}, signal?: AbortSignal): Promise<QueryResults[N]> {
			const answer = await post<{ result: QueryResults[N]; ms: number }>(
				`/v1/query/${encodeURIComponent(name)}`,
				{ filters: cleanFilters(filters), options: queryOptions },
				signal,
			);
			return answer.result;
		},
		/** The raw answer of any named query (the Query page). */
		raw(name: string, body: unknown, signal?: AbortSignal): Promise<{ result: unknown; ms: number }> {
			return post(`/v1/query/${encodeURIComponent(name)}`, body, signal);
		},
		queries: (signal?: AbortSignal) => get<{ queries: QueryInfo[] }>("/v1/queries", signal).then((r) => r.queries),
		sql: (sql: string, limit?: number, signal?: AbortSignal) => post<SqlResult>("/v1/sql", { sql, ...(limit ? { limit } : {}) }, signal),
		health: (signal?: AbortSignal) => get<Health>("/healthz", signal),
		/** Who is signed in; a 401 (ApiError.body.login) says which logins this backend offers. */
		authCheck: (signal?: AbortSignal) => get<AuthInfo>("/v1/auth/check", signal),
		login: (token: string, signal?: AbortSignal) => post<AuthInfo>("/v1/auth/login", { token }, signal),
		logout: (signal?: AbortSignal) => post<{ ok: boolean }>("/v1/auth/logout", {}, signal),
		/** Error kinds seen in a window (see backend README "Error logs"). */
		errors: (params: ErrorParams = {}, signal?: AbortSignal) => get<ErrorList>(`/v1/errors${qs({ ...params })}`, signal),
		errorKind: (fp: string, params: ErrorParams = {}, signal?: AbortSignal) => get<ErrorDetail>(`/v1/errors/${encodeURIComponent(fp)}${qs({ ...params })}`, signal),
		/** The players who hit one kind (at most 200), under the same window and filters. */
		errorPlayers: (fp: string, params: ErrorParams = {}, signal?: AbortSignal) => get<ErrorPlayers>(`/v1/errors/${encodeURIComponent(fp)}/players${qs({ ...params })}`, signal),
		/** The error kinds one player hit (most occurrences first, at most 200). */
		playerErrors: (pid: string, params: ErrorParams = {}, signal?: AbortSignal) => get<PlayerErrors>(`/v1/players/${encodeURIComponent(pid)}/errors${qs({ ...params })}`, signal),
		/** The error kinds one game server reported (most occurrences first, at most 200). */
		serverErrors: (job: string, params: ErrorParams = {}, signal?: AbortSignal) => get<ServerErrors>(`/v1/servers/${encodeURIComponent(job)}/errors${qs({ ...params })}`, signal),
		/** Saved queries (every signed-in role reads; admins change them). Run one with `sql(query.sql)`. */
		savedQueries: (signal?: AbortSignal) => get<{ queries: SavedQuery[] }>("/v1/saved-queries", signal).then((r) => r.queries),
		createSavedQuery: (input: SavedQueryInput & { name: string; sql: string }) => post<{ query: SavedQuery }>("/v1/saved-queries", input).then((r) => r.query),
		updateSavedQuery: (id: number, patch: SavedQueryInput) => request<{ query: SavedQuery }>(`/v1/saved-queries/${id}`, { method: "PATCH", body: JSON.stringify(patch) }).then((r) => r.query),
		deleteSavedQuery: (id: number) => request<{ ok: boolean }>(`/v1/saved-queries/${id}`, { method: "DELETE" }),
		/** The experiment overrides the server knows (weights, active, forced variant; read-only). */
		experimentOverrides: (signal?: AbortSignal) => get<ExperimentOverrides>("/v1/experiments", signal),
		/** The players in one experiment (at most 200; one variant or all), under the filter bar's range and filters. */
		/** Owners: the checked change and the signed `typetorch experiment ...` command that applies it (audited; applies nothing). */
		experimentChange: (experiment: string, change: ExperimentChangeRequest, signal?: AbortSignal) =>
			post<PreparedExperimentChange>(`/v1/experiments/${encodeURIComponent(experiment)}/change`, change, signal),
		experimentPlayers: (experiment: string, filters: Filters = {}, options: { variant?: string; limit?: number } = {}, signal?: AbortSignal) =>
			get<ExperimentPlayers>(`/v1/experiments/${encodeURIComponent(experiment)}/players${experimentPlayerQuery(filters, options)}`, signal),
		/** The live SSE stream's URL (EventSource sends the session cookie; the dev proxy adds the token). */
		liveUrl: (topics: string[] = []) => `${base}/v1/live${qs({ topics: topics.join(",") })}`,
		/** What the server keeps on disk (measured at most every 30 s). */
		storage: (signal?: AbortSignal) => get<StorageReport>("/v1/storage", signal),
		/** pid <-> UserId: the identities of a pid or a UserId (most recently seen first). */
		identity: (who: { pid: string } | { uid: number | string } | { name: string }, signal?: AbortSignal) =>
			get<{ identities: Identity[] }>(`/v1/identity${qs("pid" in who ? { pid: who.pid } : "uid" in who ? { uid: String(who.uid) } : { name: who.name })}`, signal).then((r) => r.identities),
		/** How many pids are mapped, and whether the server can backfill older ones from the DataStore. */
		identitySummary: (signal?: AbortSignal) => get<{ count: number; backfill: boolean }>("/v1/identity", signal),
		backfillIdentities: (pageToken?: string, signal?: AbortSignal) => post<BackfillResult>("/v1/identity/backfill", pageToken ? { pageToken } : {}, signal),
		/** A pid's UserId and its Roblox name, display name and headshot (the backend asks Roblox and caches the answer). */
		playerProfile: (pid: string, signal?: AbortSignal) => get<PlayerProfile>(`/v1/identity/${encodeURIComponent(pid)}/profile`, signal),
		/** The player's Roblox bans: the current one and the history (owners also get private reasons and who banned). */
		playerBans: (pid: string, fresh = false, signal?: AbortSignal) => get<PlayerBans>(`/v1/players/${encodeURIComponent(pid)}/bans${fresh ? "?fresh=1" : ""}`, signal),
		/** Bans the player from the whole experience (admins). Never sent twice on its own: an unconfirmed ban may have gone through. */
		banPlayer: (pid: string, ban: BanRequest) => post<BanChanged>(`/v1/players/${encodeURIComponent(pid)}/ban`, ban),
		/** Ends the player's experience-wide ban (admins). */
		unbanPlayer: (pid: string, uid: number) => post<BanChanged>(`/v1/players/${encodeURIComponent(pid)}/unban`, { uid }),
		/** The game's name, live players and icon for the sidebar card. */
		place: (signal?: AbortSignal) => get<PlaceCardInfo>("/v1/place", signal),
		/** Game pass and developer product names, prices and icons (at most 50 ids in all; the backend asks Roblox). */
		robloxProducts: (ids: { gamepass?: number[]; product?: number[] }, signal?: AbortSignal) =>
			get<{ items: RobloxProductInfo[] }>(`/v1/roblox/products${qs({ gamepass: ids.gamepass?.join(","), product: ids.product?.join(",") })}`, signal).then((r) => r.items),
		/**
		 * One page of the errors and warnings Roblox kept for a game server (the backend asks Open Cloud). The place and
		 * version come from the server's heartbeats; a 409 with `placeVersion: null` means it must be given here.
		 */
		/**
		 * Roblox's own play-through rate, impressions and qualified plays for the last `days` full UTC days and the days
		 * before (the backend asks Open Cloud's Analytics Query API; 409 while the key lacks universe.analytics:read).
		 */
		robloxAcquisition: (days: number, signal?: AbortSignal) => get<RobloxAcquisition>(`/v1/roblox/analytics/acquisition${qs({ days })}`, signal),
		robloxDemographics: (params: { from?: string; to?: string; dev?: string; players?: string; country?: string }, signal?: AbortSignal) => get<RobloxDemographics>(`/v1/roblox/demographics${qs(params)}`, signal),
		robloxServerLogs: (job: string, params: { search?: string; order?: "asc" | "desc"; pageToken?: string; placeId?: number; placeVersion?: number } = {}, signal?: AbortSignal) =>
			get<RobloxServerLogs>(`/v1/roblox/servers/${encodeURIComponent(job)}/logs${qs(params)}`, signal),
		/** Roblox Observability: whether the backend's Roblox server and session sync runs, and its last problem. */
		robloxObservability: (signal?: AbortSignal) => get<RobloxObservabilityState>("/v1/roblox/observability", signal),
		/** The Roblox play sessions matched to our sessions (up to 200 sids). */
		robloxSessions: (sids: string[], signal?: AbortSignal) =>
			get<{ configured: boolean; sessions: Record<string, RobloxSession[]> }>(`/v1/roblox/sessions${qs({ sids: sids.join(",") })}`, signal),
		/** Roblox's play sessions on one server, matched or not. */
		robloxServerSessions: (job: string, signal?: AbortSignal) => get<{ configured: boolean; jobId: string; sessions: RobloxSession[] }>(`/v1/roblox/servers/${encodeURIComponent(job)}/sessions`, signal),
		/** Roblox's stored status of gone servers (up to 200 JobIds). */
		robloxServerStatus: (jobs: string[], signal?: AbortSignal) =>
			get<{ configured: boolean; servers: Record<string, RobloxServerStatus> }>(`/v1/roblox/servers/status${qs({ jobs: jobs.join(",") })}`, signal),
		/** Roblox's crash dumps tied to our builds: one build's or one server's (all kept), else the last `hours`. */
		crashDumps: (params: { artifact?: string; job?: string; branch?: string; hours?: number; limit?: number } = {}, signal?: AbortSignal) =>
			get<{ state: CrashDumpState; dumps: CrashDump[] }>(`/v1/roblox/crash-dumps${qs(params)}`, signal),
		/** Crashes per build in the last `hours` ("build X crashed N servers"). */
		crashDumpBuilds: (hours: number, signal?: AbortSignal) =>
			get<{ state: CrashDumpState; hours: number; builds: BuildCrashes[]; unmatched: number; total: number }>(`/v1/roblox/crash-dumps/builds${qs({ hours })}`, signal),
		/** One crash dump with the full JSON Roblox gave (sensitive:read). */
		crashDump: (id: string, signal?: AbortSignal) => get<CrashDumpWithDetail>(`/v1/roblox/crash-dumps/${encodeURIComponent(id)}`, signal),
		/** One Roblox play session's client logs (sensitive:read). */
		robloxClientLogs: (id: string, params: { search?: string; order?: "asc" | "desc"; pageToken?: string } = {}, signal?: AbortSignal) =>
			get<RobloxClientLogs>(`/v1/roblox/sessions/${encodeURIComponent(id)}/logs${qs(params)}`, signal),
		fleetServers: (branch?: string, signal?: AbortSignal) => get<FleetServers>(`/v1/fleet/servers${qs({ branch })}`, signal),
		fleetAlerts: (params: { since?: number; level?: string; unacked?: boolean; limit?: number } = {}, signal?: AbortSignal) =>
			get<{ alerts: FleetAlert[] }>(`/v1/fleet/alerts${qs(params)}`, signal).then((r) => r.alerts),
		fleetReport: (params: { seq?: number; artifact?: string; branch?: string } = {}, signal?: AbortSignal) =>
			get<FleetReports>(
				`/v1/fleet/reports${params.seq || params.artifact ? qs(params) : `?latest${params.branch ? `&branch=${encodeURIComponent(params.branch)}` : ""}`}`,
				signal,
			),
		errorDropRules: (signal?: AbortSignal) => get<ErrorDropRules>("/v1/errors/drop-rules", signal),
		previewDropRule: (expr: string, signal?: AbortSignal) => post<DropPreview>("/v1/errors/drop-rules/preview", { expr }, signal),
		/** Runtime settings: values, sources, bounds and the audit list (the webhook only as set / not set). */
		settings: (signal?: AbortSignal) => get<SettingsView>("/v1/admin/settings", signal),
		/**
		 * Saves a partial change: { key: value }, or { key: null } to go back to the environment. Answers the new view, or
		 * only what changed when the caller may not read the settings (no sensitive:read).
		 */
		saveSettings: (changes: Record<string, unknown>, signal?: AbortSignal) =>
			request<SettingsSaved>("/v1/admin/settings", { method: "PATCH", body: JSON.stringify(changes), ...(signal ? { signal } : {}) }),
		/** One test alert through the saved webhook (the backend allows 3 a minute). */
		testAlert: (signal?: AbortSignal) => post<TestAlertResult>("/v1/admin/settings/test-alert", {}, signal),
		/** Experience notifications (plans/29, owners only): switches, the live queue, the token bucket, halted kinds. */
		notifyStatus: (signal?: AbortSignal) => get<NotifyStatus>("/v1/notify/status", signal),
		/** The pushed `notifications` config (read-only in the explorer; `typetorch notify push` changes it). */
		notifyConfig: (signal?: AbortSignal) => get<NotifyConfigView>("/v1/notify/config", signal),
		/** One test send now to a UserId, outside the caps and marked `test`. */
		notifyTest: (input: NotifyTestInput, signal?: AbortSignal) => post<NotifyTestResult>("/v1/notify/test", input, signal),
		/** One player's notifications (owners): consent, sends, intents and their notify rows, by UserId, pid or a cached name. */
		notifyUser: (lookup: NotifyUserLookup, signal?: AbortSignal) => get<NotifyUserView>(`/v1/notify/user${qs(lookup)}`, signal),
		notifyRecent: (options: { limit?: number; kind?: string } = {}, signal?: AbortSignal) =>
			get<NotifyRecentView>(`/v1/notify/recent${qs({ ...(options.limit ? { limit: String(options.limit) } : {}), ...(options.kind ? { kind: options.kind } : {}) })}`, signal),
		/** The opt-in list (owners): one page of a state (subscribed by default) and the counts of every state. */
		notifyUsers: (params: NotifyUsersParams = {}, signal?: AbortSignal) => get<NotifyUsersView>(`/v1/notify/users${qs({ ...params })}`, signal),
		/** The opt-in list of a state as CSV (at most 10 000 rows; `truncated` when there were more). */
		async notifyUsersCsv(params: Omit<NotifyUsersParams, "limit" | "cursor"> = {}, signal?: AbortSignal): Promise<{ name: string; blob: Blob; truncated: boolean }> {
			const path = `/v1/notify/users${qs({ ...params, format: "csv" })}`;
			let response: Response;
			try {
				response = await doFetch(`${base}${path}`, { credentials: "same-origin", ...(signal ? { signal } : {}) });
			} catch (error) {
				throw new ApiError(0, `cannot reach the backend: ${(error as Error).message}`, path);
			}
			if (!response.ok) {
				const body = (await response.json().catch(() => undefined)) as { error?: string } | undefined;
				throw new ApiError(response.status, body?.error ?? `HTTP ${response.status}`, path, body);
			}
			const name = /filename="([^"]+)"/.exec(response.headers.get("content-disposition") ?? "")?.[1] ?? "notify-users.csv";
			return { name, blob: await response.blob(), truncated: response.headers.get("x-truncated") === "1" };
		},
		/** The backend alert rules' state on the last run (the rules themselves are the backendAlerts setting). */
		alertRules: (signal?: AbortSignal) => get<AlertRulesStatus>("/v1/admin/alert-rules", signal),
		/** The server's own metrics (the Backend stats page): rates, latency, memory, per route group over `window`. */
		backendStats: (window: StatsWindow, signal?: AbortSignal) => get<BackendStats>(`/v1/admin/stats${qs({ window })}`, signal),
		/** The audit log (owners only): newest first, a page at a time; `facets` adds the actors and actions to filter by. */
		audit: (filters: AuditFilters & { facets?: boolean } = {}, signal?: AbortSignal) =>
			get<AuditPage>(`/v1/admin/audit${qs({ actor: filters.actor, action: filters.action, outcome: filters.outcome, before: filters.before, limit: filters.limit, facets: filters.facets ? 1 : undefined })}`, signal),
		/** A move from another server (owners only): the state, per step and per day. */
		migrateStatus: (signal?: AbortSignal) => get<MigrateStatus>("/v1/admin/migrate", signal),
		/** Pause, resume or cancel the running move; answers the new status (409 when the action doesn't apply). */
		migrateAction: (action: MigrateAction, signal?: AbortSignal) => post<MigrateStatus>("/v1/admin/migrate", { action }, signal),
		/** A page cut off mid-send to Basin: send it again or leave it out; answers the new status. */
		migrateResolve: (page: string, choice: "resend" | "skip", signal?: AbortSignal) => post<MigrateStatus>("/v1/admin/migrate", { action: "resolve", page, choice }, signal),
		/** Starts a move from the old server; the token goes in the body once and is never sent back. */
		migrateStart: (input: MigrateStartInput, signal?: AbortSignal) => post<MigrateStatus>("/v1/admin/migrate", { action: "start", ...input }, signal),
		/** Backups (owners only): the schedule, the last outcome, the local backups. */
		backups: (signal?: AbortSignal) => get<BackupsStatus>("/v1/admin/backups", signal),
		/** A local backup now; answers the new status. */
		backupNow: (signal?: AbortSignal) => post<BackupsStatus>("/v1/admin/backups", {}, signal),
		/** A fresh backup as a tar file (the backend leaves the webhook URL and instance.key out). */
		async downloadBackup(signal?: AbortSignal): Promise<{ name: string; blob: Blob }> {
			const path = "/v1/admin/backups/download";
			let response: Response;
			try {
				response = await doFetch(`${base}${path}`, { method: "POST", credentials: "same-origin", headers: { [CSRF_HEADER]: "1" }, ...(signal ? { signal } : {}) });
			} catch (error) {
				throw new ApiError(0, `cannot reach the backend: ${(error as Error).message}`, path);
			}
			if (!response.ok) {
				const body = (await response.json().catch(() => undefined)) as { error?: string } | undefined;
				throw new ApiError(response.status, body?.error ?? `HTTP ${response.status}`, path, body);
			}
			const name = /filename="([^"]+)"/.exec(response.headers.get("content-disposition") ?? "")?.[1] ?? "typetorch-backup.tar";
			return { name, blob: await response.blob() };
		},
		/** The mobile app's tokens (owners: every one; a viewer: their own). No hash, no secret. */
		mobileTokens: (signal?: AbortSignal) => get<MobileTokenList>("/v1/auth/mobile/tokens", signal),
		revokeMobileToken: (id: string, signal?: AbortSignal) => request<MobileTokenList & { ok: boolean }>(`/v1/auth/mobile/tokens/${encodeURIComponent(id)}`, { method: "DELETE", ...(signal ? { signal } : {}) }),
		/** Every mobile app token revoked at once (owners): every phone signs out. Audited. */
		revokeAllMobileTokens: (signal?: AbortSignal) => request<MobileTokenList & { ok: boolean; revoked: number }>("/v1/auth/mobile/tokens/revoke-all", { method: "POST", ...(signal ? { signal } : {}) }),
		/** Keys (plans/38): the built-in env keys first, then named keys; never a secret. */
		accessKeys: (all = false, signal?: AbortSignal) => get<{ keys: AccessKey[] }>(`/v1/admin/keys${qs({ all: all ? 1 : undefined })}`, signal).then((r) => r.keys),
		/** A new key in roles: the answer carries the key once. */
		createKey: (body: { name: string; roles: string[]; expiresDays?: number }, signal?: AbortSignal) => post<CreatedKey>("/v1/admin/keys", body, signal),
		updateKey: (id: string, roles: string[], signal?: AbortSignal) =>
			request<{ ok: boolean; key: AccessKey }>(`/v1/admin/keys/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify({ roles }), ...(signal ? { signal } : {}) }).then((r) => r.key),
		/** A new secret for a key (same roles and expiry), shown once; the old one works `keepOldHours` more. */
		regenerateKey: (id: string, body: { keepOldHours?: number }, signal?: AbortSignal) => post<RegeneratedKey>(`/v1/admin/keys/${encodeURIComponent(id)}/regenerate`, body, signal),
		revokeKey: (id: string, signal?: AbortSignal) => request<{ ok: boolean; id: string; revokedAt: string }>(`/v1/admin/keys/${encodeURIComponent(id)}`, { method: "DELETE", ...(signal ? { signal } : {}) }),
		/** Roles (built-in and custom) and the permission list with descriptions. */
		accessRoles: (signal?: AbortSignal) => get<RoleList>("/v1/admin/roles", signal),
		createRole: (body: { name: string; description: string; permissions: Permission[] }, signal?: AbortSignal) => post<{ role: AccessRole }>("/v1/admin/roles", body, signal).then((r) => r.role),
		updateRole: (name: string, body: { description?: string; permissions?: Permission[] }, signal?: AbortSignal) =>
			request<{ ok: boolean; role: AccessRole }>(`/v1/admin/roles/${encodeURIComponent(name)}`, { method: "PATCH", body: JSON.stringify(body), ...(signal ? { signal } : {}) }).then((r) => r.role),
		deleteRole: (name: string, signal?: AbortSignal) => request<{ ok: boolean }>(`/v1/admin/roles/${encodeURIComponent(name)}`, { method: "DELETE", ...(signal ? { signal } : {}) }),
		/** Users: Roblox accounts with one or more roles (Sign in with Roblox: explorer and mobile app). */
		accessUsers: (signal?: AbortSignal) => get<{ users: AccessUser[] }>("/v1/admin/users?names=1", signal).then((r) => r.users),
		addUser: (body: ({ userId: number } | { username: string }) & { roles: string[]; note?: string }, signal?: AbortSignal) => post<{ user: AccessUser }>("/v1/admin/users", body, signal).then((r) => r.user),
		/** roles must be non-empty: to take all access away, remove the user. */
		updateUser: (userId: number, body: { roles?: string[]; note?: string }, signal?: AbortSignal) =>
			request<{ ok: boolean; user: AccessUser; sessionsEnded?: number }>(`/v1/admin/users/${userId}`, { method: "PATCH", body: JSON.stringify(body), ...(signal ? { signal } : {}) }).then((r) => r.user),
		/** Ends the user's explorer sessions, app tokens and push registrations at once. */
		removeUser: (userId: number, signal?: AbortSignal) => request<{ ok: boolean; userId: number; sessionsEnded?: number }>(`/v1/admin/users/${userId}`, { method: "DELETE", ...(signal ? { signal } : {}) }),
		/** Scheduled live events, the schedule servers should hold and whether the signed record has it (`refresh`: read it again). */
		liveEvents: (refresh = false, signal?: AbortSignal) => get<LiveEventsView>(`/v1/live-events${qs({ refresh: refresh ? 1 : undefined })}`, signal),
		/** Schedule a live event (owners); the answer carries the CLI commands that sign the new schedule. */
		createLiveEvent: (input: LiveEventInput, signal?: AbortSignal) => post<{ event: LiveEvent; commands: SignCommands }>("/v1/live-events", input, signal),
		cancelLiveEvent: (id: string, signal?: AbortSignal) => post<{ event: LiveEvent; commands: SignCommands }>(`/v1/live-events/${encodeURIComponent(id)}/cancel`, {}, signal),
		/** An event's lift report against the same weekdays and hours of earlier weeks. */
		liveEventLift: (id: string, params: { weeks?: number; afterDays?: number } = {}, signal?: AbortSignal) =>
			get<{ event: LiveEvent; report: LiftReport; cached: boolean }>(`/v1/live-events/${encodeURIComponent(id)}/lift${qs(params)}`, signal),
		/** Chart marks: releases, kernel publishes and backup refreshes in a window, oldest first (GET /v1/fleet/marks). */
		fleetMarks: (params: { since?: number; until?: number; branch?: string; kinds?: string; limit?: number } = {}, signal?: AbortSignal) =>
			get<{ marks: DeployMark[] }>(`/v1/fleet/marks${qs(params)}`, signal).then((r) => r.marks),
		/** The deploy history, newest first, one page (`before`: the last page's `next`). */
		fleetDeploys: (params: { branch?: string; before?: number; limit?: number } = {}, signal?: AbortSignal) => get<DeployPage>(`/v1/fleet/deploys${qs(params)}`, signal),
		/** One release: its outcome, its report while the reports are kept, its alerts, the releases before and after it. */
		fleetDeploy: (seq: number, signal?: AbortSignal) => get<DeployDetail>(`/v1/fleet/deploys/${encodeURIComponent(String(seq))}`, signal),
		/** Live servers with the heartbeat-metrics fields when the backend has them (tps, memMb...). */
		perfServers: (branch?: string, signal?: AbortSignal) => get<{ servers: PerfServer[]; players: number }>(`/v1/fleet/servers${qs({ branch })}`, signal),
		/** One server's TPS / memory history (the heartbeat-metrics contract; 404 on backends before it). */
		/** Closed and lost servers, the most recently gone first (the Fleet page's Recently gone). */
		fleetGoneServers: (branch?: string, signal?: AbortSignal) => get<{ servers: GoneServer[] }>(`/v1/fleet/servers${qs({ gone: 1, branch, limit: 200 })}`, signal).then((r) => r.servers),
		/** Kernel 0.5.3: one debug bundle with its body (no playerLogs for the read-only role). */
		debugBundle: (id: string, signal?: AbortSignal) => get<{ bundle: DebugBundle }>(`/v1/fleet/bundles/${encodeURIComponent(id)}`, signal).then((r) => r.bundle),
		serverMetrics: (job: string, since?: number, signal?: AbortSignal) =>
			get<{ points: ServerMetricPoint[] }>(`/v1/fleet/servers/${encodeURIComponent(job)}/metrics${qs({ since })}`, signal).then((r) => r.points),
		/** Plans/25: one server by JobId (any age), its state and its remote debug session. */
		fleetServer: (job: string, signal?: AbortSignal) => get<FleetServerDetail>(`/v1/fleet/servers/${encodeURIComponent(job)}`, signal),
		/** The server page is open: the server polls for commands from its next heartbeat on, or at once when the backend can wake it (lapses after 60 s). */
		watchServer: (job: string, signal?: AbortSignal) => post<WatchReply>(`/v1/fleet/servers/${encodeURIComponent(job)}/watch`, {}, signal),
		/** Queues one read-only op; the answer comes back through remoteResult. */
		remoteCommand: (job: string, op: RemoteOp, args?: Record<string, unknown>, signal?: AbortSignal) =>
			post<RemoteCommand>(`/v1/fleet/servers/${encodeURIComponent(job)}/commands`, { op, ...(args ? { args } : {}) }, signal),
		/** A queued command's state and, once answered, its result (only for whoever queued it; answers are kept 3 minutes). */
		remoteResult: (job: string, id: string, signal?: AbortSignal) => get<RemoteCommand>(`/v1/fleet/servers/${encodeURIComponent(job)}/commands/${encodeURIComponent(id)}`, signal),
		/** Plans/34: what the server's game declared (commands, streams) and its stream frames after `since` (admin; memory only). */
		serverStreams: (job: string, since?: number, signal?: AbortSignal) => get<ServerStreams>(`/v1/fleet/servers/${encodeURIComponent(job)}/streams${qs({ since })}`, signal),
		/** Plans/34: the /live page is open (every 20 s; lapses after 60 s). */
		watchLiveMap: (signal?: AbortSignal) => post<{ ok: true; until: number; wake: boolean }>("/v1/fleet/live-map/watch", {}, signal),
		/** Plans/34: every live server's latest player positions. */
		liveMap: (signal?: AbortSignal) => get<{ servers: LiveMapServer[]; watchedUntil: number | null }>("/v1/fleet/live-map", signal),
		/** Plans/34: the game's custom fleet columns (the live servers' declarations); [] on backends before it. */
		fleetColumns: (signal?: AbortSignal) => get<{ columns: GameColumn[] }>("/v1/fleet/columns", signal).then((r) => r.columns),
		/** The remote debug audit: the last queued commands, newest first (who, op, job, an args summary; never an answer). */
		debugAudit: (limit = 100, signal?: AbortSignal) => get<{ entries: DebugAuditEntry[] }>(`/v1/fleet/debug/audit${qs({ limit })}`, signal).then((r) => r.entries),
		/** The SSE stream's URL (EventSource can't set headers; the proxy adds the token). */
		streamUrl: (params: { branch?: string; types?: string } = {}) => `${base}/v1/fleet/stream${qs(params)}`,
	};
}

/** Window and filters of the error log reads. `window` is a number and m, h or d (30m, 24h, 7d). */
export interface ErrorParams {
	window?: string;
	from?: number;
	to?: number;
	branch?: string;
	build?: string;
	realm?: string;
	q?: string;
	limit?: number;
	/** The list's order: count, lastAt, firstAt, total or realm, `-` in front for largest first (default -count). */
	sort?: string;
	bucket?: number;
}

export type Api = ReturnType<typeof createApi>;

export const api = createApi();
