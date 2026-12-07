/**
 * Roblox Observability, optional: what Roblox itself knows about our game servers and player sessions, collected with
 * the backend's Open Cloud key (OPENCLOUD_OBSERVABILITY_KEY, else OPENCLOUD_API_KEY, on TYPETORCH_UNIVERSE_ID). Roblox
 * serves these to user-owned keys only: a group key gets 403. Off without the key;
 * when the key lacks the scope, the sync notes it and tries again later, and nothing else changes.
 *
 * A sync every few minutes takes game servers that closed or were lost a few minutes ago (Roblox is a few minutes
 * behind) and stores, in the fleet SQLite file:
 *   - roblox_servers: Roblox's own status of each server (`crashed`, `out_of_memory`, `developer_restarted`, ...), its
 *     termination time, memory, frame rate and region (Open Cloud server management, beta: GameServers_ListGameServers).
 *   - roblox_sessions: Roblox's play sessions on those servers (experimental: PlaySession_QueryPlaySessions) with the
 *     client's lowest FPS, memory, device RAM, platform and exit reason (`Crashed`, `Ended`). Roblox doesn't say whose
 *     session it is, and the game can't read its Roblox session id, so each one is matched to one of our sessions on the
 *     same server by start time and device (matchSessions), with how sure the match is. Unmatched sessions are kept
 *     without a player (they still count for the server).
 *
 * The rows hold a pid (ours) only on matched sessions: erasure removes them by pid (erasePids). Everything is kept
 * KEEP_DAYS and pruned. Roblox allows 50 play session queries a minute and 100 server management calls (shared with the
 * explorer's log views, through RobloxServers.take), so a sync makes few calls and stops early when the budget is out.
 */
import { listGameServers, OpenCloudError, queryPlaySessions } from "../opencloud.ts";
import type { FleetDb } from "../fleet/db.ts";
import { RateLimiter } from "./http.ts";

/** How long the rows are kept. */
export const KEEP_DAYS = 90;
/** Roblox's data is a few minutes behind: a server is synced this long after it closed. */
export const SETTLE_MS = 5 * 60_000;
/** Servers gone longer than this are left alone (Roblox answers play sessions for 31 days; this keeps a sync small). */
export const LOOKBACK_MS = 2 * 86_400_000;
/** Servers per sync. */
export const SYNC_JOBS = 60;
/** JobIds per play session query (Roblox returns at most 500 sessions, so a busy batch is split). */
const SESSION_BATCH = 20;
/** Tries per server before it is given up. */
const MAX_TRIES = 3;
/** After a 401 / 403 (the key lacks the scope), the sync waits this long. */
const SCOPE_RETRY_MS = 60 * 60_000;
/** A Roblox session may start this long before our first event on the server (loading) or this long after. */
export const MATCH_BEFORE_MS = 3 * 60_000;
export const MATCH_AFTER_MS = 60_000;
/** A match whose next-best candidate is this much further off is "likely", not "unsure". */
const CLEAR_GAP_MS = 20_000;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS roblox_servers (
	job TEXT PRIMARY KEY, place_id INTEGER, place_version INTEGER, status TEXT, terminated_at INTEGER, memory_mb REAL, frame_rate REAL,
	region TEXT, engine_version TEXT, fetched_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS roblox_servers_fetched ON roblox_servers (fetched_at);
CREATE TABLE IF NOT EXISTS roblox_sessions (
	id TEXT PRIMARY KEY, job TEXT NOT NULL, place_id INTEGER, place_version INTEGER, sid TEXT, pid TEXT, confidence TEXT, started_at INTEGER,
	stopped_at INTEGER, duration_ms INTEGER, exit_reason TEXT, platform TEXT, os TEXT, min_fps REAL, min_fps_at INTEGER, memory_mb REAL,
	memory_pct REAL, device_ram_mb REAL, client_version TEXT, fetched_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS roblox_sessions_job ON roblox_sessions (job);
CREATE INDEX IF NOT EXISTS roblox_sessions_sid ON roblox_sessions (sid);
CREATE INDEX IF NOT EXISTS roblox_sessions_pid ON roblox_sessions (pid);
CREATE INDEX IF NOT EXISTS roblox_sessions_fetched ON roblox_sessions (fetched_at);
CREATE TABLE IF NOT EXISTS roblox_sync (
	job TEXT PRIMARY KEY, tries INTEGER NOT NULL, done INTEGER NOT NULL, sessions INTEGER, matched INTEGER, truncated INTEGER, error TEXT,
	at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS roblox_sync_at ON roblox_sync (at);
`;

// Reading Roblox's answers ---------------------------------------------------------------------------------------------

export type Confidence = "sure" | "likely" | "unsure";

export interface RobloxSession {
	id: string;
	jobId: string;
	placeId: number | null;
	placeVersion: number | null;
	/** Roblox's platform word (Phone, Tablet, Computer, Console, VR, TV, Web). */
	platform: string | null;
	os: string | null;
	startedAt: number;
	stoppedAt: number | null;
	durationMs: number | null;
	/** Crashed, Ended or Active. */
	exitReason: string | null;
	minFps: number | null;
	minFpsAt: number | null;
	memoryMb: number | null;
	memoryPct: number | null;
	deviceRamMb: number | null;
	clientVersion: string | null;
}

export interface RobloxServerStatus {
	jobId: string;
	/** Roblox's word: active, shut_down, restarted, roblox_restarted, crashed, out_of_memory, moderated, developer_restarted... */
	status: string | null;
	terminatedAt: number | null;
	memoryMb: number | null;
	frameRate: number | null;
	region: string | null;
	engineVersion: string | null;
}

const text = (v: unknown, max = 100): string | null => (typeof v === "string" && v.trim() !== "" ? v.replace(/[\u0000-\u001f\u007f]/g, "").slice(0, max) : typeof v === "number" && Number.isFinite(v) ? String(v) : null);
const number = (v: unknown): number | null => {
	const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : Number.NaN;
	return Number.isFinite(n) ? n : null;
};
const time = (v: unknown): number | null => {
	if (typeof v !== "string" || !v) return null;
	const ms = Date.parse(v);
	return Number.isFinite(ms) && ms > 0 ? ms : null;
};
/** Enums may come as words or numbers; words are what the explorer shows. */
const word = (v: unknown, words: readonly string[]): string | null => {
	if (typeof v === "number" && Number.isInteger(v)) return words[v] ?? String(v);
	return text(v, 40);
};
const PLATFORMS = ["Unspecified", "Phone", "Tablet", "Computer", "Console", "VR", "TV", "Web"] as const;
const EXIT_REASONS = ["Unspecified", "Crashed", "Ended", "Active"] as const;
const SERVER_STATUS = ["unspecified", "active", "shut_down", "restarted", "roblox_restarted", "crashed", "out_of_memory", "moderated", "pending", "developer_restarted"] as const;
const SAFE_ID = /^[A-Za-z0-9-]{1,64}$/;

/** One play session from Roblox's answer, or null when it lacks an id, a JobId or a start. */
export function readPlaySession(r: Record<string, unknown>): RobloxSession | null {
	const id = text(r.playSessionId, 64);
	const jobId = text(r.jobId, 64);
	const startedAt = time(r.startedTime);
	if (!id || !SAFE_ID.test(id) || !jobId || !SAFE_ID.test(jobId) || startedAt === null) return null;
	const memoryMb = number(r.clientUsedMemoryMegabytes);
	return {
		id,
		jobId,
		placeId: number(r.placeId),
		placeVersion: number(r.placeVersion),
		platform: word(r.platform, PLATFORMS),
		os: text(r.os, 40),
		startedAt,
		stoppedAt: time(r.stoppedTime),
		durationMs: number(r.durationMilliseconds),
		exitReason: word(r.exitReason, EXIT_REASONS),
		minFps: number(r.minFps),
		minFpsAt: time(r.minFpsTime),
		memoryMb,
		memoryPct: number(r.clientUsedMemoryPercentage),
		deviceRamMb: number(r.clientDeviceRamMegabytes),
		clientVersion: text(r.clientRobloxVersion, 40),
	};
}

/** One game server from Roblox's list, or null without a JobId. */
export function readGameServer(r: Record<string, unknown>): RobloxServerStatus | null {
	const jobId = text(r.jobId, 64);
	if (!jobId || !SAFE_ID.test(jobId)) return null;
	const bytes = number(r.memoryUsageBytes);
	return {
		jobId,
		status: word(r.status, SERVER_STATUS),
		terminatedAt: time(r.terminationTime),
		memoryMb: bytes === null ? null : Math.round((bytes / 1048576) * 10) / 10,
		frameRate: number(r.frameRate),
		region: text(r.serverRegion, 60),
		engineVersion: text(r.engineVersion, 40),
	};
}

// Matching ----------------------------------------------------------------------------------------------------------

/** One of our sessions on one server (queries/job-sessions.ts). */
export interface OurSession {
	pid: string;
	sid: string;
	job: string;
	t0: number;
	t1: number;
	dev: string | null;
}

export interface SessionMatch {
	session: RobloxSession;
	/** Ours, or null when none fit. */
	ours: OurSession | null;
	confidence: Confidence | null;
}

/** Our device words (schema DEVICES) for Roblox's platform words; a missing one fits any. */
const DEVICE_OF: Record<string, string> = { Phone: "phone", Tablet: "tablet", Computer: "desktop", Console: "console", TV: "console", VR: "vr" };

function fits(theirs: RobloxSession, ours: OurSession): boolean {
	if (theirs.jobId !== ours.job) return false;
	const delta = ours.t0 - theirs.startedAt;
	if (delta > MATCH_BEFORE_MS || delta < -MATCH_AFTER_MS) return false;
	const want = theirs.platform ? DEVICE_OF[theirs.platform] : undefined;
	if (want && ours.dev && ours.dev !== "unknown" && ours.dev !== want) return false;
	// A session can't have stopped long before our first event or started after our last.
	if (theirs.stoppedAt !== null && theirs.stoppedAt < ours.t0 - MATCH_AFTER_MS) return false;
	return theirs.startedAt <= ours.t1 + MATCH_AFTER_MS;
}

/**
 * Pairs Roblox's sessions with ours one to one: every pair on the same server whose start fits (ours begins up to
 * MATCH_BEFORE_MS after Roblox's start, or MATCH_AFTER_MS before it) and whose device agrees, closest starts first.
 * "sure": neither side had another candidate; "likely": the next-best candidate of either side was CLEAR_GAP_MS further
 * off; else "unsure" (two players with the same device joining one server within seconds).
 */
export function matchSessions(theirs: RobloxSession[], ours: OurSession[]): SessionMatch[] {
	const pairs: { a: number; b: number; d: number }[] = [];
	const byJob = new Map<string, number[]>();
	ours.forEach((o, i) => {
		const list = byJob.get(o.job) ?? [];
		list.push(i);
		byJob.set(o.job, list);
	});
	theirs.forEach((t, a) => {
		for (const b of byJob.get(t.jobId) ?? []) {
			const o = ours[b] as OurSession;
			if (fits(t, o)) pairs.push({ a, b, d: Math.abs(o.t0 - t.startedAt) });
		}
	});
	pairs.sort((x, y) => x.d - y.d || x.a - y.a || x.b - y.b);
	const candidatesA = new Map<number, number[]>();
	const candidatesB = new Map<number, number[]>();
	for (const p of pairs) {
		(candidatesA.get(p.a) ?? candidatesA.set(p.a, []).get(p.a)!).push(p.d);
		(candidatesB.get(p.b) ?? candidatesB.set(p.b, []).get(p.b)!).push(p.d);
	}
	const usedA = new Map<number, { b: number; d: number }>();
	const usedB = new Set<number>();
	for (const p of pairs) {
		if (usedA.has(p.a) || usedB.has(p.b)) continue;
		usedA.set(p.a, { b: p.b, d: p.d });
		usedB.add(p.b);
	}
	return theirs.map((session, a) => {
		const hit = usedA.get(a);
		if (!hit) return { session, ours: null, confidence: null };
		// The other candidates' distances (each list is sorted; this pair's own distance is taken out once).
		const others = (list: number[]) => {
			const copy = [...list];
			copy.splice(copy.indexOf(hit.d), 1);
			return copy;
		};
		const rivals = [...others(candidatesA.get(a) ?? []), ...others(candidatesB.get(hit.b) ?? [])];
		const confidence: Confidence = rivals.length === 0 ? "sure" : Math.min(...rivals) - hit.d >= CLEAR_GAP_MS ? "likely" : "unsure";
		return { session, ours: ours[hit.b] as OurSession, confidence };
	});
}

// The store and the sync ----------------------------------------------------------------------------------------------

/** What the explorer shows for a session (by our sid). */
export interface StoredSession {
	id: string;
	sid: string | null;
	job: string;
	placeId: number | null;
	confidence: Confidence | null;
	startedAt: string | null;
	stoppedAt: string | null;
	durationMs: number | null;
	exitReason: string | null;
	platform: string | null;
	os: string | null;
	minFps: number | null;
	memoryMb: number | null;
	memoryPct: number | null;
	deviceRamMb: number | null;
}

export interface StoredServer {
	job: string;
	status: string | null;
	terminatedAt: string | null;
	memoryMb: number | null;
	frameRate: number | null;
	region: string | null;
	/** Roblox's sessions on it, and how many of them ended in a crash. */
	sessions: number;
	crashed: number;
}

export interface ObservabilityState {
	/** The key and the universe are set. */
	configured: boolean;
	/** The last sync's problem (e.g. the key lacks universe:read), or null. */
	error: string | null;
	lastSyncAt: string | null;
	/** Servers synced so far (kept KEEP_DAYS). */
	servers: number;
	sessions: number;
	matched: number;
}

export interface RobloxObservabilityOptions {
	apiKey?: string;
	universeId?: number;
	fetch?: typeof fetch;
	clock?: () => number;
	log?: (line: string) => void;
	/** Takes one server management call from the budget shared with the explorer (RobloxServers.take). */
	takeServerCall?: () => boolean;
	/** Our sessions on these servers between from and to; undefined when analytics don't run here (no matching then). */
	ourSessions?: (jobs: string[], from: number, to: number) => Promise<OurSession[]>;
	/** Play session queries a minute at most (default 40, under Roblox's 50). */
	sessionsPerMinute?: number;
	timeoutMs?: number;
}

interface GoneRow {
	job: string;
	place_id: number | null;
	place_version: number | null;
	started_at: number | null;
	first_seen: number;
	gone_at: number;
}

const toIso = (ms: unknown): string | null => (typeof ms === "number" && Number.isFinite(ms) ? new Date(ms).toISOString() : null);
const toNum = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

export class RobloxObservability {
	private readonly clock: () => number;
	private readonly sessionLimiter: RateLimiter;
	private pausedUntil = 0;
	private lastError: string | null = null;
	private lastSyncAt: number | null = null;
	private running: Promise<{ servers: number; sessions: number; matched: number }> | null = null;

	private constructor(
		private readonly db: FleetDb,
		private readonly o: RobloxObservabilityOptions,
	) {
		this.clock = o.clock ?? Date.now;
		this.sessionLimiter = new RateLimiter(o.sessionsPerMinute ?? 40, this.clock);
	}

	static async open(db: FleetDb, options: RobloxObservabilityOptions = {}): Promise<RobloxObservability> {
		await db.exec(SCHEMA);
		return new RobloxObservability(db, options);
	}

	get configured(): boolean {
		return Boolean(this.o.apiKey && this.o.universeId);
	}

	async state(): Promise<ObservabilityState> {
		const n = async (sql: string) => Number((await this.db.first<{ n: number }>(sql))?.n ?? 0);
		return {
			configured: this.configured,
			error: this.lastError,
			lastSyncAt: toIso(this.lastSyncAt),
			servers: await n("SELECT COUNT(*) AS n FROM roblox_servers"),
			sessions: await n("SELECT COUNT(*) AS n FROM roblox_sessions"),
			matched: await n("SELECT COUNT(*) AS n FROM roblox_sessions WHERE sid IS NOT NULL"),
		};
	}

	/** One sync (one at a time; a call during a sync waits for it). */
	sync(): Promise<{ servers: number; sessions: number; matched: number }> {
		if (!this.running) this.running = this.syncOnce().finally(() => (this.running = null));
		return this.running;
	}

	private async syncOnce(): Promise<{ servers: number; sessions: number; matched: number }> {
		const done = { servers: 0, sessions: 0, matched: 0 };
		const now = this.clock();
		if (!this.configured || now < this.pausedUntil) return done;
		const gone = await this.db.all<GoneRow>(
			"SELECT s.job AS job, s.place_id AS place_id, s.place_version AS place_version, s.started_at AS started_at, s.first_seen AS first_seen, COALESCE(s.closed_at, s.lost_at) AS gone_at " +
				"FROM servers s LEFT JOIN roblox_sync y ON y.job = s.job " +
				"WHERE (s.closed_at IS NOT NULL OR s.lost_at IS NOT NULL) AND COALESCE(s.closed_at, s.lost_at) BETWEEN ? AND ? AND COALESCE(s.server_type, '') <> 'studio' " +
				"AND s.place_id IS NOT NULL AND (y.job IS NULL OR (y.done = 0 AND y.tries < ? AND y.at < ?)) ORDER BY gone_at DESC LIMIT ?",
			[now - LOOKBACK_MS, now - SETTLE_MS, MAX_TRIES, now - 30 * 60_000, SYNC_JOBS],
		);
		if (!gone.length) {
			this.lastSyncAt = now;
			return done;
		}
		const failed = new Map<string, string>();
		try {
			done.servers = await this.syncServers(gone, failed);
			const s = await this.syncSessions(gone, failed);
			done.sessions = s.sessions;
			done.matched = s.matched;
			this.lastError = null;
		} catch (error) {
			const status = error instanceof OpenCloudError ? error.status : 0;
			const message = String((error as Error)?.message ?? error).slice(0, 300);
			if (status === 401 || status === 403) {
				// The key lacks the scope: nothing is marked tried, the sync waits.
				this.pausedUntil = now + SCOPE_RETRY_MS;
				this.lastError = `the Open Cloud key can't read Roblox's servers and sessions: Roblox serves them to a personal (user-owned) key with the game's server management and play session permissions, not a group key; set OPENCLOUD_OBSERVABILITY_KEY (${message})`;
				this.o.log?.(`roblox observability: ${this.lastError}`);
				this.lastSyncAt = now;
				return done;
			}
			this.lastError = message;
			this.o.log?.(`roblox observability sync failed: ${message}`);
			for (const g of gone) if (!failed.has(g.job)) failed.set(g.job, message);
		}
		// Servers that weren't synced this time: one more try noted (a later sync retries them, MAX_TRIES at most).
		if (failed.size) {
			await this.db.transaction((tx) => {
				for (const [job, error] of failed) {
					tx.run(
						"INSERT INTO roblox_sync (job, tries, done, error, at) VALUES (?, 1, 0, ?, ?) ON CONFLICT (job) DO UPDATE SET tries = roblox_sync.tries + 1, error = excluded.error, at = excluded.at WHERE roblox_sync.done = 0",
						[job, error.slice(0, 300), this.clock()],
					);
				}
			});
		}
		this.lastSyncAt = now;
		return done;
	}

	/** Roblox's status of each server: one list call per place version, filtered to the JobIds. */
	private async syncServers(gone: GoneRow[], failed: Map<string, string>): Promise<number> {
		const groups = new Map<string, GoneRow[]>();
		for (const g of gone) {
			if (g.place_version === null) continue;
			const key = `${g.place_id}:${g.place_version}`;
			groups.set(key, [...(groups.get(key) ?? []), g]);
		}
		let stored = 0;
		for (const rows of groups.values()) {
			for (let i = 0; i < rows.length; i += 25) {
				const chunk = rows.slice(i, i + 25);
				if (this.o.takeServerCall && !this.o.takeServerCall()) {
					for (const g of chunk) failed.set(g.job, "server management budget used up");
					continue;
				}
				const first = chunk[0] as GoneRow;
				const page = await listGameServers({
					apiKey: this.o.apiKey as string,
					universeId: this.o.universeId as number,
					placeId: first.place_id as number,
					placeVersion: first.place_version as number,
					filter: `jobId in [${chunk.map((g) => JSON.stringify(g.job)).join(", ")}]`,
					maxPageSize: 100,
					timeoutMs: this.o.timeoutMs ?? 15_000,
					attempts: 2,
					...(this.o.fetch ? { fetch: this.o.fetch } : {}),
				});
				const now = this.clock();
				const wanted = new Set(chunk.map((g) => g.job));
				const servers = page.servers.map(readGameServer).filter((s): s is RobloxServerStatus => s !== null && wanted.has(s.jobId));
				await this.db.transaction((tx) => {
					for (const s of servers) {
						tx.run(
							"INSERT INTO roblox_servers (job, place_id, place_version, status, terminated_at, memory_mb, frame_rate, region, engine_version, fetched_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
								"ON CONFLICT (job) DO UPDATE SET status = excluded.status, terminated_at = excluded.terminated_at, memory_mb = excluded.memory_mb, frame_rate = excluded.frame_rate, region = excluded.region, engine_version = excluded.engine_version, fetched_at = excluded.fetched_at",
							[s.jobId, first.place_id, first.place_version, s.status, s.terminatedAt, s.memoryMb, s.frameRate, s.region, s.engineVersion, now],
						);
					}
				});
				stored += servers.length;
			}
		}
		return stored;
	}

	/** Roblox's play sessions on the servers, matched to ours, a batch of servers per query. */
	private async syncSessions(gone: GoneRow[], failed: Map<string, string>): Promise<{ sessions: number; matched: number }> {
		const out = { sessions: 0, matched: 0 };
		const batches: GoneRow[][] = [];
		for (let i = 0; i < gone.length; i += SESSION_BATCH) batches.push(gone.slice(i, i + SESSION_BATCH));
		while (batches.length) {
			const batch = batches.shift() as GoneRow[];
			if (!this.sessionLimiter.take("sessions")) {
				for (const g of [batch, ...batches].flat()) if (!failed.has(g.job)) failed.set(g.job, "play session budget used up");
				break;
			}
			const now = this.clock();
			const from = Math.max(now - 31 * 86_400_000 + 60_000, Math.min(...batch.map((g) => g.started_at ?? g.first_seen)) - 10 * 60_000);
			const to = Math.min(now, Math.max(...batch.map((g) => g.gone_at)) + 60_000);
			const answer = await queryPlaySessions({
				apiKey: this.o.apiKey as string,
				universeId: this.o.universeId as number,
				query: { startTime: new Date(from).toISOString(), endTime: new Date(to).toISOString(), jobIds: batch.map((g) => g.job) },
				timeoutMs: this.o.timeoutMs ?? 15_000,
				...(this.o.fetch ? { fetch: this.o.fetch } : {}),
			});
			// Over 500: Roblox cut the answer. Split the batch; a single server keeps what came (marked truncated).
			const truncated = answer.totalCount > answer.sessions.length;
			if (truncated && batch.length > 1) {
				const half = Math.ceil(batch.length / 2);
				batches.unshift(batch.slice(0, half), batch.slice(half));
				continue;
			}
			const theirs = answer.sessions.map(readPlaySession).filter((s): s is RobloxSession => s !== null && batch.some((g) => g.job === s.jobId));
			let ours: OurSession[] = [];
			if (this.o.ourSessions && theirs.length) {
				try {
					ours = await this.o.ourSessions(
						batch.map((g) => g.job),
						from - MATCH_AFTER_MS,
						to + MATCH_BEFORE_MS + 60 * 60_000,
					);
				} catch (error) {
					this.o.log?.(`roblox observability: reading our sessions failed (${String((error as Error)?.message ?? error).slice(0, 200)}); stored unmatched`);
				}
			}
			const matches = matchSessions(theirs, ours);
			const placeOf = new Map(batch.map((g) => [g.job, g] as const));
			await this.db.transaction((tx) => {
				for (const m of matches) {
					const s = m.session;
					tx.run(
						"INSERT INTO roblox_sessions (id, job, place_id, place_version, sid, pid, confidence, started_at, stopped_at, duration_ms, exit_reason, platform, os, min_fps, min_fps_at, memory_mb, memory_pct, device_ram_mb, client_version, fetched_at) " +
							"VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET sid = excluded.sid, pid = excluded.pid, confidence = excluded.confidence, " +
							"stopped_at = excluded.stopped_at, duration_ms = excluded.duration_ms, exit_reason = excluded.exit_reason, min_fps = excluded.min_fps, min_fps_at = excluded.min_fps_at, " +
							"memory_mb = excluded.memory_mb, memory_pct = excluded.memory_pct, device_ram_mb = excluded.device_ram_mb, fetched_at = excluded.fetched_at",
						[
							s.id,
							s.jobId,
							s.placeId ?? placeOf.get(s.jobId)?.place_id ?? null,
							s.placeVersion ?? placeOf.get(s.jobId)?.place_version ?? null,
							m.ours?.sid ?? null,
							m.ours?.pid ?? null,
							m.confidence,
							s.startedAt,
							s.stoppedAt,
							s.durationMs,
							s.exitReason,
							s.platform,
							s.os,
							s.minFps,
							s.minFpsAt,
							s.memoryMb,
							s.memoryPct,
							s.deviceRamMb,
							s.clientVersion,
							now,
						],
					);
				}
				const per = new Map<string, { n: number; matched: number }>();
				for (const m of matches) {
					const c = per.get(m.session.jobId) ?? { n: 0, matched: 0 };
					c.n++;
					if (m.ours) c.matched++;
					per.set(m.session.jobId, c);
				}
				for (const g of batch) {
					const c = per.get(g.job) ?? { n: 0, matched: 0 };
					tx.run(
						"INSERT INTO roblox_sync (job, tries, done, sessions, matched, truncated, error, at) VALUES (?, 1, 1, ?, ?, ?, NULL, ?) " +
							"ON CONFLICT (job) DO UPDATE SET tries = roblox_sync.tries + 1, done = 1, sessions = excluded.sessions, matched = excluded.matched, truncated = excluded.truncated, error = NULL, at = excluded.at",
						[g.job, c.n, c.matched, truncated ? 1 : 0, now],
					);
				}
			});
			out.sessions += matches.length;
			out.matched += matches.filter((m) => m.ours).length;
		}
		return out;
	}

	/** Stored sessions by our sid (each sid may have several: one per server it ran on). */
	async sessionsFor(sids: string[]): Promise<Record<string, StoredSession[]>> {
		const out: Record<string, StoredSession[]> = {};
		for (let i = 0; i < sids.length; i += 200) {
			const chunk = sids.slice(i, i + 200);
			const rows = await this.db.all<Record<string, unknown>>(`SELECT * FROM roblox_sessions WHERE sid IN (${chunk.map(() => "?").join(", ")}) ORDER BY started_at`, chunk);
			for (const r of rows) (out[String(r.sid)] ??= []).push(storedSession(r));
		}
		return out;
	}

	/** One stored session by Roblox's id (the client log view needs its server and place). */
	async session(id: string): Promise<StoredSession | null> {
		const row = await this.db.first<Record<string, unknown>>("SELECT * FROM roblox_sessions WHERE id = ?", [id]);
		return row ? storedSession(row) : null;
	}

	/** Roblox's sessions on one server, matched or not. */
	async sessionsOnServer(job: string): Promise<StoredSession[]> {
		const rows = await this.db.all<Record<string, unknown>>("SELECT * FROM roblox_sessions WHERE job = ? ORDER BY started_at LIMIT 1000", [job]);
		return rows.map(storedSession);
	}

	/** Stored server statuses by JobId, with their session and crash counts. */
	async serversFor(jobs: string[]): Promise<Record<string, StoredServer>> {
		const out: Record<string, StoredServer> = {};
		for (let i = 0; i < jobs.length; i += 200) {
			const chunk = jobs.slice(i, i + 200);
			const marks = chunk.map(() => "?").join(", ");
			const rows = await this.db.all<Record<string, unknown>>(
				`SELECT r.*, (SELECT COUNT(*) FROM roblox_sessions s WHERE s.job = r.job) AS n, (SELECT COUNT(*) FROM roblox_sessions s WHERE s.job = r.job AND s.exit_reason = 'Crashed') AS crashed ` +
					`FROM roblox_servers r WHERE r.job IN (${marks})`,
				chunk,
			);
			for (const r of rows) {
				out[String(r.job)] = {
					job: String(r.job),
					status: (r.status as string | null) ?? null,
					terminatedAt: toIso(r.terminated_at),
					memoryMb: toNum(r.memory_mb),
					frameRate: toNum(r.frame_rate),
					region: (r.region as string | null) ?? null,
					sessions: Number(r.n ?? 0),
					crashed: Number(r.crashed ?? 0),
				};
			}
		}
		return out;
	}

	/** Erasure: the matched sessions of these pids lose their player (the Roblox numbers stay, about nobody). */
	async erasePids(pids: string[]): Promise<number> {
		let changed = 0;
		for (let i = 0; i < pids.length; i += 200) {
			const chunk = pids.slice(i, i + 200);
			changed += (await this.db.run(`UPDATE roblox_sessions SET pid = NULL, sid = NULL, confidence = NULL WHERE pid IN (${chunk.map(() => "?").join(", ")})`, chunk)).changes;
		}
		return changed;
	}

	/** Drops rows older than KEEP_DAYS. */
	async prune(): Promise<number> {
		const before = this.clock() - KEEP_DAYS * 86_400_000;
		let n = 0;
		n += (await this.db.run("DELETE FROM roblox_sessions WHERE fetched_at < ?", [before])).changes;
		n += (await this.db.run("DELETE FROM roblox_servers WHERE fetched_at < ?", [before])).changes;
		n += (await this.db.run("DELETE FROM roblox_sync WHERE at < ?", [before])).changes;
		return n;
	}
}

function storedSession(r: Record<string, unknown>): StoredSession {
	return {
		id: String(r.id),
		sid: (r.sid as string | null) ?? null,
		job: String(r.job),
		placeId: toNum(r.place_id),
		confidence: (r.confidence as Confidence | null) ?? null,
		startedAt: toIso(r.started_at),
		stoppedAt: toIso(r.stopped_at),
		durationMs: toNum(r.duration_ms),
		exitReason: (r.exit_reason as string | null) ?? null,
		platform: (r.platform as string | null) ?? null,
		os: (r.os as string | null) ?? null,
		minFps: toNum(r.min_fps),
		memoryMb: toNum(r.memory_mb),
		memoryPct: toNum(r.memory_pct),
		deviceRamMb: toNum(r.device_ram_mb),
	};
}
