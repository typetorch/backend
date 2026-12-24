/**
 * Roblox game server crash dumps, optional (Open Cloud, Experimental: GET /gameserver-datamodel-dumps/v1/crash-dumps).
 * With the Observability key (OPENCLOUD_OBSERVABILITY_KEY, else OPENCLOUD_API_KEY; scope universe.crash-dump:read) and
 * TYPETORCH_UNIVERSE_ID, a sync every few minutes (and POST /v1/roblox/crash-dumps/sync) lists the universe's new crash
 * dumps, stores each once (by Roblox's dump id) in the fleet SQLite file, reads its full JSON, and ties it to the fleet's
 * record of the server that crashed, so a dump says which build (artifact, branch, channel, generation, kernel) ran at
 * the crash and the explorer can say "build X crashed 3 servers".
 *
 * Tying a dump to a server: Roblox's list names the place, the place version, the time and the server's uptime but not
 * the JobId. When the dump's own JSON names a JobId the fleet knows, the match is `job` (sure). Otherwise the dump goes to
 * the fleet's server of the same place (and place version, when both are known) whose heartbeats stopped around the
 * crash, closest first, one dump per server: `likely` when no other server came close, `unsure` when another did. A dump
 * nothing fits stays unmatched (it still counts for the place), and is tried again for MATCH_TRIES syncs (the fleet may
 * learn of the server later).
 *
 * An alert (code `crash_dumps`, critical, through the fleet's alert path and webhook) goes out when a build's crashed
 * servers in the last ALERT_WINDOW_MS reach the threshold, and again when that count doubles.
 *
 * The API is Experimental: answers are read loosely (a few names for each field), a 404 turns the sync off for an hour
 * with a note (the endpoint moved or isn't open to this key), 401 / 403 do the same with the scope named. Calls stay
 * far under Roblox's 500 a minute per key owner. Everything is kept KEEP_DAYS and pruned.
 */
import { getCrashDump, listCrashDumps, OpenCloudError } from "../opencloud.ts";
import type { FleetDb } from "../fleet/db.ts";
import type { Alert } from "../fleet/service.ts";
import { RateLimiter } from "./http.ts";

/** How long dumps are kept. */
export const KEEP_DAYS = 90;
/** The first sync reaches back this far; later ones from the newest stored dump minus OVERLAP_MS. */
export const LOOKBACK_MS = 2 * 86_400_000;
/** Roblox may list a dump some time after the crash: each sync re-reads this much before the newest stored one. */
export const OVERLAP_MS = 2 * 60 * 60_000;
/** List pages per sync (100 dumps each). */
const MAX_PAGES = 10;
/** Full dumps read per sync (newest first). */
export const DETAILS_PER_SYNC = 20;
/** A full dump larger than this is stored as a summary (its top-level fields, cut short). */
export const DETAIL_MAX_BYTES = 256 * 1024;
const DETAIL_TRIES = 3;
/** Syncs an unmatched dump is tried again (12 = an hour at one sync every 5 minutes). */
export const MATCH_TRIES = 12;
/** After a 401 / 403 / 404, the sync waits this long. */
const PAUSE_MS = 60 * 60_000;
/** A crashed server's last heartbeat is at most this long before the crash (heartbeats come every ~30 s)... */
export const LAST_SEEN_BEFORE_MS = 3 * 60_000;
/** ...and at most this long after it (clocks differ; the crash time is Roblox's). */
export const LAST_SEEN_AFTER_MS = 60_000;
/** A match whose next-best server is this much further off is "likely", not "unsure". */
const CLEAR_GAP_MS = 30_000;
/** The alert: this many crashed servers of one build within ALERT_WINDOW_MS (default). */
export const ALERT_SERVERS = 3;
export const ALERT_WINDOW_MS = 3 * 60 * 60_000;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS crash_dumps (
	dump_id TEXT PRIMARY KEY, place_id INTEGER, place_version INTEGER, engine_version TEXT, uptime_s REAL, crashed_at INTEGER,
	job TEXT, match TEXT, artifact TEXT, branch TEXT, channel TEXT, generation INTEGER, kernel TEXT, server_type TEXT,
	match_tries INTEGER NOT NULL DEFAULT 0, detail TEXT, detail_bytes INTEGER, detail_at INTEGER, detail_tries INTEGER NOT NULL DEFAULT 0,
	extra TEXT, fetched_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS crash_dumps_at ON crash_dumps (crashed_at);
CREATE INDEX IF NOT EXISTS crash_dumps_artifact ON crash_dumps (artifact, crashed_at);
CREATE INDEX IF NOT EXISTS crash_dumps_job ON crash_dumps (job);
CREATE TABLE IF NOT EXISTS crash_dump_alerts (artifact TEXT PRIMARY KEY, servers INTEGER NOT NULL, at INTEGER NOT NULL);
`;

// Reading Roblox's answers ---------------------------------------------------------------------------------------------

/** One crash dump as Roblox lists it. */
export interface ListedDump {
	dumpId: string;
	placeId: number | null;
	placeVersion: number | null;
	engineVersion: string | null;
	/** The server's uptime at the crash, in seconds (Roblox doesn't name the unit; seconds is assumed). */
	uptimeS: number | null;
	crashedAt: number | null;
	/** Other plain fields Roblox sent (the API is Experimental: new ones show up here). */
	extra: Record<string, string | number | boolean>;
}

const DUMP_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const JOB_ID = /^[A-Za-z0-9-]{8,64}$/;
const text = (v: unknown, max = 100): string | null => (typeof v === "string" && v.trim() !== "" ? v.replace(/[\u0000-\u001f\u007f]/g, "").slice(0, max) : typeof v === "number" && Number.isFinite(v) ? String(v) : null);
const number = (v: unknown): number | null => {
	const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : Number.NaN;
	return Number.isFinite(n) ? n : null;
};
/** An ISO / RFC 3339 time, or epoch seconds / milliseconds. */
const time = (v: unknown): number | null => {
	if (typeof v === "number" && Number.isFinite(v) && v > 0) return v < 1e11 ? Math.round(v * 1000) : Math.round(v);
	if (typeof v !== "string" || !v) return null;
	if (/^\d+(\.\d+)?$/.test(v)) return time(Number(v));
	const ms = Date.parse(v);
	return Number.isFinite(ms) && ms > 0 ? ms : null;
};
const pick = (r: Record<string, unknown>, names: string[]): unknown => {
	for (const n of names) if (r[n] !== undefined && r[n] !== null) return r[n];
	return undefined;
};
const KNOWN = new Set(["dump_id", "dumpId", "id", "place_id", "placeId", "place_version", "placeVersion", "engine_version", "engineVersion", "server_uptime", "serverUptime", "timestamp", "time", "createTime", "created_at"]);

/** One listed dump, or null without a usable id. */
export function readListedDump(r: Record<string, unknown>): ListedDump | null {
	const dumpId = text(pick(r, ["dump_id", "dumpId", "id"]), 128);
	if (!dumpId || !DUMP_ID.test(dumpId)) return null;
	const extra: Record<string, string | number | boolean> = {};
	for (const [k, v] of Object.entries(r)) {
		if (KNOWN.has(k) || Object.keys(extra).length >= 20 || !/^[A-Za-z0-9_]{1,40}$/.test(k)) continue;
		if (typeof v === "string") extra[k] = v.replace(/[\u0000-\u001f\u007f]/g, "").slice(0, 200);
		else if ((typeof v === "number" && Number.isFinite(v)) || typeof v === "boolean") extra[k] = v;
	}
	return {
		dumpId,
		placeId: number(pick(r, ["place_id", "placeId"])),
		placeVersion: number(pick(r, ["place_version", "placeVersion"])),
		engineVersion: text(pick(r, ["engine_version", "engineVersion"]), 60),
		uptimeS: number(pick(r, ["server_uptime", "serverUptime"])),
		crashedAt: time(pick(r, ["timestamp", "time", "createTime", "created_at"])),
		extra,
	};
}

/**
 * The JobId a full dump names, if any: the first string value under a key like `job_id` / `jobId` / `JobId` /
 * `game_id` (Roblox's DataModel calls it JobId), searched a few levels deep. Undefined when none looks like one.
 */
export function jobIdIn(dump: unknown, depth = 0): string | undefined {
	if (depth > 4 || typeof dump !== "object" || dump === null) return undefined;
	const entries = Array.isArray(dump) ? dump.slice(0, 50).map((v, i) => [String(i), v] as const) : Object.entries(dump).slice(0, 200);
	for (const [k, v] of entries) if (/^(job_?id|game_?id|server_?job_?id)$/i.test(k) && typeof v === "string" && JOB_ID.test(v)) return v;
	for (const [, v] of entries) {
		const found = jobIdIn(v, depth + 1);
		if (found) return found;
	}
	return undefined;
}

/** A full dump as stored: its JSON when small enough, else a summary of its top level. */
export function storableDetail(body: unknown, bytes: number): string {
	const raw = typeof body === "string" ? body : JSON.stringify(body);
	if (raw.length <= DETAIL_MAX_BYTES) return raw;
	const top: Record<string, unknown> = {};
	if (typeof body === "object" && body !== null && !Array.isArray(body)) {
		for (const [k, v] of Object.entries(body).slice(0, 100)) {
			if (typeof v === "string") top[k] = v.slice(0, 1000);
			else if (typeof v === "number" || typeof v === "boolean" || v === null) top[k] = v;
			else top[k] = Array.isArray(v) ? `[${v.length} items]` : `{${Object.keys(v as object).length} fields}`;
		}
	}
	return JSON.stringify({ _truncated: true, _bytes: bytes, ...top });
}

// Matching ----------------------------------------------------------------------------------------------------------

export type MatchKind = "job" | "likely" | "unsure";

/** One of the fleet's servers (the `servers` table). */
export interface FleetServer {
	job: string;
	place_id: number | null;
	place_version: number | null;
	started_at: number | null;
	first_seen: number;
	last_seen: number;
	closed_at: number | null;
	artifact: string | null;
	branch: string | null;
	channel: string | null;
	generation: number | null;
	kernel: string | null;
	server_type: string | null;
}

/** How far a server is from a dump (ms), or null when it can't be the one that crashed. */
export function distance(d: { crashedAt: number; uptimeS: number | null; placeVersion: number | null }, s: FleetServer): number | null {
	if (d.placeVersion !== null && s.place_version !== null && d.placeVersion !== s.place_version) return null;
	const gap = d.crashedAt - s.last_seen;
	if (gap > LAST_SEEN_BEFORE_MS || gap < -LAST_SEEN_AFTER_MS) return null;
	// A server that closed cleanly before the crash didn't crash.
	if (s.closed_at !== null && s.closed_at < d.crashedAt - LAST_SEEN_AFTER_MS) return null;
	let dist = Math.abs(gap);
	const start = s.started_at ?? s.first_seen;
	if (d.uptimeS !== null && d.uptimeS > 0) {
		const off = Math.abs(d.crashedAt - d.uptimeS * 1000 - start);
		// The uptime agrees (within 10 min): it decides between servers; far off, it's ignored (unit or clock unknown).
		if (off <= 10 * 60_000) dist += off;
		else dist += 10 * 60_000;
	}
	return dist;
}

export interface DumpToMatch {
	id: string;
	crashedAt: number;
	uptimeS: number | null;
	placeVersion: number | null;
}

/**
 * Ties dumps to servers one to one: every pair that fits (distance), closest first, skipping servers in `taken` (tied to
 * a dump before). "likely" when the dump's next-best server is CLEAR_GAP_MS further off (or there is none), else "unsure".
 */
export function matchDumps(dumps: DumpToMatch[], candidates: Map<string, FleetServer[]>, taken: ReadonlySet<string>): Map<string, { server: FleetServer; match: MatchKind }> {
	const pairs: { dump: DumpToMatch; s: FleetServer; d: number }[] = [];
	const options = new Map<string, number[]>();
	for (const dump of dumps) {
		for (const s of candidates.get(dump.id) ?? []) {
			if (taken.has(s.job)) continue;
			const d = distance(dump, s);
			if (d === null) continue;
			pairs.push({ dump, s, d });
			(options.get(dump.id) ?? options.set(dump.id, []).get(dump.id)!).push(d);
		}
	}
	pairs.sort((x, y) => x.d - y.d || x.dump.id.localeCompare(y.dump.id) || x.s.job.localeCompare(y.s.job));
	const out = new Map<string, { server: FleetServer; match: MatchKind }>();
	const used = new Set<string>();
	for (const p of pairs) {
		if (out.has(p.dump.id) || used.has(p.s.job)) continue;
		used.add(p.s.job);
		const others = [...(options.get(p.dump.id) ?? [])].sort((a, b) => a - b);
		others.splice(others.indexOf(p.d), 1);
		const next = others[0];
		out.set(p.dump.id, { server: p.s, match: next === undefined || next - p.d >= CLEAR_GAP_MS ? "likely" : "unsure" });
	}
	return out;
}

/** One dump's server among candidates not taken yet: the closest, and how sure (matchDumps for one dump). */
export function chooseServer(d: { crashedAt: number; uptimeS: number | null; placeVersion: number | null }, candidates: FleetServer[], taken: ReadonlySet<string>): { server: FleetServer; match: MatchKind } | null {
	return matchDumps([{ id: "one", ...d }], new Map([["one", candidates]]), taken).get("one") ?? null;
}

// The store and the sync ----------------------------------------------------------------------------------------------

/** A stored dump as the explorer and the routes show it. */
export interface StoredDump {
	dumpId: string;
	placeId: number | null;
	placeVersion: number | null;
	engineVersion: string | null;
	uptimeS: number | null;
	crashedAt: string | null;
	jobId: string | null;
	/** How the dump was tied to the server: job (its JSON named the JobId), likely, unsure; null = unmatched. */
	match: MatchKind | null;
	artifact: string | null;
	branch: string | null;
	channel: string | null;
	generation: number | null;
	kernel: string | null;
	serverType: string | null;
	/** The full dump was read (GET /v1/roblox/crash-dumps/<id> shows it). */
	hasDetail: boolean;
	detailBytes: number | null;
	extra: Record<string, string | number | boolean>;
}

export interface StoredDumpWithDetail extends StoredDump {
	/** The full dump Roblox gave (parsed JSON), or a summary of its top level when it was over DETAIL_MAX_BYTES. */
	detail: unknown;
}

/** One build's crashes: "build X crashed N servers". */
export interface BuildCrashes {
	artifact: string;
	branch: string | null;
	channel: string | null;
	/** Dumps, and the distinct servers they came from. */
	crashes: number;
	servers: number;
	kernels: string[];
	generations: number[];
	firstAt: string | null;
	lastAt: string | null;
}

export interface CrashDumpState {
	configured: boolean;
	/** The last sync's problem (the key lacks the scope, the endpoint answered 404...), or null. */
	error: string | null;
	lastSyncAt: string | null;
	/** The sync waits until then after a refusal or a 404. */
	pausedUntil: string | null;
	dumps: number;
	matched: number;
}

export interface CrashDumpsOptions {
	apiKey?: string;
	universeId?: number;
	fetch?: typeof fetch;
	/** Base URL override (tests). */
	base?: string;
	clock?: () => number;
	log?: (line: string) => void;
	/** The fleet's alert path (FleetService.serverAlert); no alerts without it. */
	alert?: (a: { level: "critical" | "warning" | "info"; code: string; message: string; branch: string | null; artifact: string | null; seq: number | null; details: Record<string, unknown> | null }) => Promise<Alert | unknown>;
	/** Crashed servers of one build within ALERT_WINDOW_MS that raise the alert (default ALERT_SERVERS). */
	alertServers?: () => number;
	/** Roblox calls a minute at most (default 60, far under Roblox's 500 per key owner). */
	callsPerMinute?: number;
	timeoutMs?: number;
}

export interface SyncResult {
	listed: number;
	added: number;
	details: number;
	matched: number;
	alerts: number;
}

const toIso = (ms: unknown): string | null => (typeof ms === "number" && Number.isFinite(ms) ? new Date(ms).toISOString() : null);
const toNum = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const SERVER_COLUMNS = "job, place_id, place_version, started_at, first_seen, last_seen, closed_at, artifact, branch, channel, generation, kernel, server_type";

export class CrashDumps {
	private readonly clock: () => number;
	private readonly limiter: RateLimiter;
	private pausedUntil = 0;
	private lastError: string | null = null;
	private lastSyncAt: number | null = null;
	private running: Promise<SyncResult> | null = null;

	private constructor(
		private readonly db: FleetDb,
		private readonly o: CrashDumpsOptions,
	) {
		this.clock = o.clock ?? Date.now;
		this.limiter = new RateLimiter(o.callsPerMinute ?? 60, this.clock);
	}

	static async open(db: FleetDb, options: CrashDumpsOptions = {}): Promise<CrashDumps> {
		await db.exec(SCHEMA);
		return new CrashDumps(db, options);
	}

	get configured(): boolean {
		return Boolean(this.o.apiKey && this.o.universeId);
	}

	async state(): Promise<CrashDumpState> {
		const n = async (sql: string) => Number((await this.db.first<{ n: number }>(sql))?.n ?? 0);
		return {
			configured: this.configured,
			error: this.lastError,
			lastSyncAt: toIso(this.lastSyncAt),
			pausedUntil: this.pausedUntil > this.clock() ? toIso(this.pausedUntil) : null,
			dumps: await n("SELECT COUNT(*) AS n FROM crash_dumps"),
			matched: await n("SELECT COUNT(*) AS n FROM crash_dumps WHERE job IS NOT NULL"),
		};
	}

	/** One sync (one at a time; a call during a sync waits for it). `force` ignores a pause after a refusal. */
	sync(force = false): Promise<SyncResult> {
		if (force) this.pausedUntil = 0;
		if (!this.running) this.running = this.syncOnce().finally(() => (this.running = null));
		return this.running;
	}

	private opts() {
		return {
			apiKey: this.o.apiKey as string,
			timeoutMs: this.o.timeoutMs ?? 15_000,
			attempts: 2,
			...(this.o.fetch ? { fetch: this.o.fetch } : {}),
			...(this.o.base ? { base: this.o.base } : {}),
		};
	}

	private async syncOnce(): Promise<SyncResult> {
		const done: SyncResult = { listed: 0, added: 0, details: 0, matched: 0, alerts: 0 };
		const now = this.clock();
		if (!this.configured || now < this.pausedUntil) return done;
		try {
			await this.fetchList(done, now);
			await this.readDetails(done);
			done.matched = await this.match();
			done.alerts = await this.checkAlerts();
			this.lastError = null;
		} catch (error) {
			const status = error instanceof OpenCloudError ? error.status : 0;
			const message = String((error as Error)?.message ?? error).slice(0, 300);
			if (status === 401 || status === 403) {
				this.pausedUntil = now + PAUSE_MS;
				this.lastError = `the Open Cloud key can't read crash dumps: it needs universe.crash-dump:read on the game (a personal key in OPENCLOUD_OBSERVABILITY_KEY if the main key is a group key); retried in an hour (${message})`;
			} else this.lastError = message;
			this.o.log?.(`roblox crash dumps: ${this.lastError}`);
			// What was stored before the failure still gets matched.
			try {
				done.matched = await this.match();
			} catch {}
		}
		this.lastSyncAt = now;
		return done;
	}

	/** Lists dumps since the newest stored one (minus OVERLAP_MS) and stores the new ones. */
	private async fetchList(done: SyncResult, now: number): Promise<void> {
		const newest = Number((await this.db.first<{ t: number | null }>("SELECT MAX(crashed_at) AS t FROM crash_dumps"))?.t ?? 0);
		const from = Math.max(now - LOOKBACK_MS, newest ? newest - OVERLAP_MS : 0);
		for (let page = 0, offset = 0; page < MAX_PAGES; page++) {
			if (!this.limiter.take("list")) break;
			const answer = await listCrashDumps({ ...this.opts(), universeId: this.o.universeId as number, startTime: new Date(from).toISOString(), offset, limit: 100 });
			if (answer.notFound) {
				this.pausedUntil = now + PAUSE_MS;
				throw new Error("Roblox answered 404 for the crash dump list (the Experimental endpoint moved, or isn't open to this key or universe); retried in an hour");
			}
			const dumps = answer.dumps.map(readListedDump).filter((d): d is ListedDump => d !== null);
			done.listed += dumps.length;
			const stamp = this.clock();
			await this.db.transaction((tx) => {
				for (const d of dumps) {
					const r = tx.run(
						"INSERT INTO crash_dumps (dump_id, place_id, place_version, engine_version, uptime_s, crashed_at, extra, fetched_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (dump_id) DO NOTHING",
						[d.dumpId, d.placeId, d.placeVersion, d.engineVersion, d.uptimeS, d.crashedAt, Object.keys(d.extra).length ? JSON.stringify(d.extra) : null, stamp],
					);
					done.added += r.changes;
				}
			});
			offset += answer.dumps.length;
			if (answer.dumps.length < 100 || (answer.total !== null && offset >= answer.total)) break;
		}
	}

	/** Reads the full JSON of dumps that don't have it yet, newest first. */
	private async readDetails(done: SyncResult): Promise<void> {
		const rows = await this.db.all<{ dump_id: string }>("SELECT dump_id FROM crash_dumps WHERE detail_at IS NULL AND detail_tries < ? ORDER BY crashed_at DESC LIMIT ?", [DETAIL_TRIES, DETAILS_PER_SYNC]);
		for (const r of rows) {
			if (!this.limiter.take("detail")) break;
			let got: { body: unknown; bytes: number } | undefined;
			try {
				got = await getCrashDump({ ...this.opts(), dumpId: r.dump_id });
			} catch (error) {
				if (error instanceof OpenCloudError && (error.status === 401 || error.status === 403)) throw error;
				await this.db.run("UPDATE crash_dumps SET detail_tries = detail_tries + 1 WHERE dump_id = ?", [r.dump_id]);
				this.o.log?.(`roblox crash dumps: reading ${r.dump_id} failed (${String((error as Error)?.message ?? error).slice(0, 200)})`);
				continue;
			}
			if (!got) {
				// Gone (404): not tried again.
				await this.db.run("UPDATE crash_dumps SET detail_tries = ? WHERE dump_id = ?", [DETAIL_TRIES, r.dump_id]);
				continue;
			}
			const job = jobIdIn(got.body) ?? null;
			await this.db.run("UPDATE crash_dumps SET detail = ?, detail_bytes = ?, detail_at = ?, detail_tries = detail_tries + 1 WHERE dump_id = ?", [storableDetail(got.body, got.bytes), got.bytes, this.clock(), r.dump_id]);
			// The dump names its server: that wins over a match by time (the build is copied by match()).
			if (job) await this.db.run("UPDATE crash_dumps SET job = ?, match = 'job', artifact = NULL, branch = NULL, channel = NULL, generation = NULL, kernel = NULL, server_type = NULL, match_tries = 0 WHERE dump_id = ? AND (job IS NULL OR job <> ? OR match <> 'job')", [job, r.dump_id, job]);
			done.details++;
		}
	}

	/**
	 * Ties dumps to the fleet's servers: a dump whose JSON named a JobId takes that server's build; the rest are matched
	 * by place, version and time (chooseServer). Returns how many dumps got a server this time.
	 */
	private async match(): Promise<number> {
		let matched = 0;
		// Named by the dump: copy the server's build once the fleet has it.
		const named = await this.db.all<{ dump_id: string; job: string }>("SELECT dump_id, job FROM crash_dumps WHERE match = 'job' AND artifact IS NULL AND match_tries < ?", [MATCH_TRIES]);
		for (const d of named) {
			const s = await this.db.first<FleetServer>(`SELECT ${SERVER_COLUMNS} FROM servers WHERE job = ?`, [d.job]);
			if (s) {
				await this.setServer(d.dump_id, s, "job");
				matched++;
			} else await this.db.run("UPDATE crash_dumps SET match_tries = match_tries + 1 WHERE dump_id = ?", [d.dump_id]);
		}
		const open = await this.db.all<{ dump_id: string; place_id: number | null; place_version: number | null; crashed_at: number; uptime_s: number | null }>(
			"SELECT dump_id, place_id, place_version, crashed_at, uptime_s FROM crash_dumps WHERE job IS NULL AND crashed_at IS NOT NULL AND place_id IS NOT NULL AND match_tries < ? ORDER BY crashed_at LIMIT 500",
			[MATCH_TRIES],
		);
		if (!open.length) return matched;
		const taken = new Set((await this.db.all<{ job: string }>("SELECT job FROM crash_dumps WHERE job IS NOT NULL AND crashed_at >= ?", [Math.min(...open.map((d) => d.crashed_at)) - 86_400_000])).map((r) => r.job));
		const candidates = new Map<string, FleetServer[]>();
		for (const d of open) {
			candidates.set(
				d.dump_id,
				await this.db.all<FleetServer>(
					`SELECT ${SERVER_COLUMNS} FROM servers WHERE place_id = ? AND COALESCE(server_type, '') <> 'studio' AND last_seen BETWEEN ? AND ? AND COALESCE(started_at, first_seen) <= ? LIMIT 200`,
					[d.place_id as number, d.crashed_at - LAST_SEEN_BEFORE_MS, d.crashed_at + LAST_SEEN_AFTER_MS, d.crashed_at],
				),
			);
		}
		const picks = matchDumps(
			open.map((d) => ({ id: d.dump_id, crashedAt: d.crashed_at, uptimeS: d.uptime_s, placeVersion: d.place_version })),
			candidates,
			taken,
		);
		for (const d of open) {
			const pick = picks.get(d.dump_id);
			if (!pick) {
				await this.db.run("UPDATE crash_dumps SET match_tries = match_tries + 1 WHERE dump_id = ?", [d.dump_id]);
				continue;
			}
			await this.setServer(d.dump_id, pick.server, pick.match);
			matched++;
		}
		return matched;
	}

	private async setServer(dumpId: string, s: FleetServer, match: MatchKind): Promise<void> {
		await this.db.run(
			"UPDATE crash_dumps SET job = ?, match = ?, artifact = ?, branch = ?, channel = ?, generation = ?, kernel = ?, server_type = ?, match_tries = match_tries + 1 WHERE dump_id = ?",
			[s.job, match, s.artifact, s.branch, s.channel, s.generation, s.kernel, s.server_type, dumpId],
		);
	}

	/**
	 * The `crash_dumps` alert: a build whose crashed servers within ALERT_WINDOW_MS reach the threshold, once, and again
	 * each time that count doubles. Returns how many alerts were raised.
	 */
	private async checkAlerts(): Promise<number> {
		if (!this.o.alert) return 0;
		const now = this.clock();
		const threshold = Math.max(1, this.o.alertServers?.() ?? ALERT_SERVERS);
		const rows = await this.db.all<{ artifact: string; branch: string | null; channel: string | null; servers: number; crashes: number }>(
			"SELECT artifact, MAX(branch) AS branch, MAX(channel) AS channel, COUNT(DISTINCT job) AS servers, COUNT(*) AS crashes FROM crash_dumps WHERE artifact IS NOT NULL AND crashed_at >= ? GROUP BY artifact HAVING COUNT(DISTINCT job) >= ?",
			[now - ALERT_WINDOW_MS, threshold],
		);
		let raised = 0;
		for (const r of rows) {
			const last = await this.db.first<{ servers: number; at: number }>("SELECT servers, at FROM crash_dump_alerts WHERE artifact = ?", [r.artifact]);
			if (last && last.at >= now - ALERT_WINDOW_MS && r.servers < last.servers * 2) continue;
			const hours = Math.round(ALERT_WINDOW_MS / 3_600_000);
			await this.o.alert({
				level: "critical",
				code: "crash_dumps",
				message: `build ${r.artifact}${r.branch ? ` (${r.branch})` : ""} crashed ${r.servers} game servers in the last ${hours} hours (Roblox crash dumps)`,
				branch: r.branch,
				artifact: r.artifact,
				seq: null,
				details: { servers: r.servers, crashes: r.crashes, windowHours: hours, threshold },
			});
			await this.db.run("INSERT INTO crash_dump_alerts (artifact, servers, at) VALUES (?, ?, ?) ON CONFLICT (artifact) DO UPDATE SET servers = excluded.servers, at = excluded.at", [r.artifact, r.servers, now]);
			raised++;
		}
		return raised;
	}

	// Reads ------------------------------------------------------------------------------------------------------------

	/** Stored dumps, newest first, filtered by build, branch or server. */
	async list(filter: { artifact?: string; branch?: string; job?: string; sinceMs?: number; limit?: number } = {}): Promise<StoredDump[]> {
		const where: string[] = [];
		const params: (string | number)[] = [];
		if (filter.artifact) where.push("artifact = ?"), params.push(filter.artifact);
		if (filter.branch) where.push("branch = ?"), params.push(filter.branch);
		if (filter.job) where.push("job = ?"), params.push(filter.job);
		if (filter.sinceMs !== undefined) where.push("crashed_at >= ?"), params.push(filter.sinceMs);
		const limit = Math.min(500, Math.max(1, filter.limit ?? 100));
		const rows = await this.db.all<Record<string, unknown>>(
			`SELECT dump_id, place_id, place_version, engine_version, uptime_s, crashed_at, job, match, artifact, branch, channel, generation, kernel, server_type, detail_at, detail_bytes, extra FROM crash_dumps${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY crashed_at DESC, dump_id LIMIT ${limit}`,
			params,
		);
		return rows.map(storedDump);
	}

	/** One stored dump with its full JSON. */
	async get(dumpId: string): Promise<StoredDumpWithDetail | null> {
		const row = await this.db.first<Record<string, unknown>>("SELECT * FROM crash_dumps WHERE dump_id = ?", [dumpId]);
		if (!row) return null;
		let detail: unknown = null;
		if (typeof row.detail === "string") {
			try {
				detail = JSON.parse(row.detail);
			} catch {
				detail = row.detail;
			}
		}
		return { ...storedDump(row), detail };
	}

	/**
	 * The latest crashes of one build, with their full dumps: what a hotfix draft reads ("what crashed, where, in which
	 * generation"). Newest first.
	 */
	async latestForArtifact(artifact: string, limit = 10): Promise<StoredDumpWithDetail[]> {
		const ids = await this.db.all<{ dump_id: string }>("SELECT dump_id FROM crash_dumps WHERE artifact = ? ORDER BY crashed_at DESC LIMIT ?", [artifact, Math.min(50, Math.max(1, limit))]);
		const out: StoredDumpWithDetail[] = [];
		for (const r of ids) {
			const d = await this.get(r.dump_id);
			if (d) out.push(d);
		}
		return out;
	}

	/** Crashes per build since `sinceMs`, most crashed servers first: "build X crashed N servers". Plus the unmatched. */
	async byBuild(sinceMs: number): Promise<{ builds: BuildCrashes[]; unmatched: number; total: number }> {
		const rows = await this.db.all<Record<string, unknown>>(
			"SELECT artifact, MAX(branch) AS branch, MAX(channel) AS channel, COUNT(*) AS crashes, COUNT(DISTINCT job) AS servers, GROUP_CONCAT(DISTINCT kernel) AS kernels, GROUP_CONCAT(DISTINCT generation) AS generations, MIN(crashed_at) AS first_at, MAX(crashed_at) AS last_at " +
				"FROM crash_dumps WHERE artifact IS NOT NULL AND crashed_at >= ? GROUP BY artifact ORDER BY servers DESC, last_at DESC LIMIT 200",
			[sinceMs],
		);
		const counts = await this.db.first<{ total: number; unmatched: number }>("SELECT COUNT(*) AS total, COALESCE(SUM(CASE WHEN artifact IS NULL THEN 1 ELSE 0 END), 0) AS unmatched FROM crash_dumps WHERE crashed_at >= ?", [sinceMs]);
		const split = (v: unknown) => (typeof v === "string" && v ? v.split(",") : []);
		return {
			builds: rows.map((r) => ({
				artifact: String(r.artifact),
				branch: (r.branch as string | null) ?? null,
				channel: (r.channel as string | null) ?? null,
				crashes: Number(r.crashes ?? 0),
				servers: Number(r.servers ?? 0),
				kernels: split(r.kernels),
				generations: split(r.generations)
					.map(Number)
					.filter(Number.isFinite)
					.sort((a, b) => a - b),
				firstAt: toIso(r.first_at),
				lastAt: toIso(r.last_at),
			})),
			unmatched: Number(counts?.unmatched ?? 0),
			total: Number(counts?.total ?? 0),
		};
	}

	/** Dumps by JobId (the fleet's Recently gone list and the server page). */
	async forJobs(jobs: string[]): Promise<Record<string, StoredDump[]>> {
		const out: Record<string, StoredDump[]> = {};
		for (let i = 0; i < jobs.length; i += 200) {
			const chunk = jobs.slice(i, i + 200);
			const rows = await this.db.all<Record<string, unknown>>(
				`SELECT dump_id, place_id, place_version, engine_version, uptime_s, crashed_at, job, match, artifact, branch, channel, generation, kernel, server_type, detail_at, detail_bytes, extra FROM crash_dumps WHERE job IN (${chunk.map(() => "?").join(", ")}) ORDER BY crashed_at`,
				chunk,
			);
			for (const r of rows) (out[String(r.job)] ??= []).push(storedDump(r));
		}
		return out;
	}

	/** Drops dumps older than KEEP_DAYS (by crash time, else by when they were stored). */
	async prune(): Promise<number> {
		const before = this.clock() - KEEP_DAYS * 86_400_000;
		let n = (await this.db.run("DELETE FROM crash_dumps WHERE COALESCE(crashed_at, fetched_at) < ?", [before])).changes;
		n += (await this.db.run("DELETE FROM crash_dump_alerts WHERE at < ?", [before])).changes;
		return n;
	}
}

function storedDump(r: Record<string, unknown>): StoredDump {
	let extra: Record<string, string | number | boolean> = {};
	if (typeof r.extra === "string") {
		try {
			extra = JSON.parse(r.extra) as typeof extra;
		} catch {}
	}
	return {
		dumpId: String(r.dump_id),
		placeId: toNum(r.place_id),
		placeVersion: toNum(r.place_version),
		engineVersion: (r.engine_version as string | null) ?? null,
		uptimeS: toNum(r.uptime_s),
		crashedAt: toIso(r.crashed_at),
		jobId: (r.job as string | null) ?? null,
		match: (r.match as MatchKind | null) ?? null,
		artifact: (r.artifact as string | null) ?? null,
		branch: (r.branch as string | null) ?? null,
		channel: (r.channel as string | null) ?? null,
		generation: toNum(r.generation),
		kernel: (r.kernel as string | null) ?? null,
		serverType: (r.server_type as string | null) ?? null,
		hasDetail: r.detail_at !== null && r.detail_at !== undefined,
		detailBytes: toNum(r.detail_bytes),
		extra,
	};
}
