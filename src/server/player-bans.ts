/**
 * One player's Roblox bans (Open Cloud user restrictions) for the player pages (explorer and mobile app): the current
 * experience-wide ban and the ban history (every ban and unban, experience-wide or per place, by a moderator or by a game
 * server script such as an anti-cheat `Players:BanAsync`). Read with OPENCLOUD_API_KEY (scope
 * universe.user-restriction:read) on TYPETORCH_UNIVERSE_ID. Read only: banning stays in Creator Hub / the mobile app's
 * Open Cloud screens.
 *
 * Owners see everything. Viewers (the read-only role) get the state, times, durations, places and the reason the player
 * was shown, but not the private reason or who banned them (moderator notes and staff UserIds are owner business).
 *
 * Roblox allows a limited number of calls a minute per key owner, shared with every other use of the key: answers are
 * kept `ttlMs` (60 s) per UserId, one lookup per UserId at a time, at most `perMinute` (default 30) leave the server;
 * over that an older answer is served when there is one, else 429.
 */
import { getUserRestriction, listUserRestrictionLogs, OpenCloudError } from "../opencloud.ts";
import { RateLimiter } from "./http.ts";

export interface BanState {
	active: boolean;
	/** When the ban started (ISO), or null. */
	start: string | null;
	/** Its length in seconds; null = permanent (while active). */
	durationSeconds: number | null;
	/** When it ends (ISO), for a timed active ban. */
	ends: string | null;
	/** The message the player saw. */
	displayReason: string | null;
	/** Owners only. */
	privateReason?: string | null;
	excludeAltAccounts: boolean;
	/** The ban came from another account (an alt ban), as Roblox says. */
	inherited: boolean;
	/** When Roblox last changed it (ISO). */
	updated: string | null;
}

export interface BanLog {
	time: string | null;
	/** true = a ban, false = an unban. */
	active: boolean;
	/** The PlaceId for a ban on one place, null for the whole experience. */
	placeId: number | null;
	start: string | null;
	durationSeconds: number | null;
	displayReason: string | null;
	excludeAltAccounts: boolean;
	/** Owners only: "user" (a person, with their UserId) or "script" (a game server, e.g. the anti-cheat). Viewers: "hidden". */
	by: { kind: "user"; uid: number } | { kind: "script" } | { kind: "unknown" } | { kind: "hidden" };
	privateReason?: string | null;
}

export interface PlayerBans {
	uid: number;
	current: BanState | null;
	history: BanLog[];
	/** More history than the first page (100) exists. */
	more: boolean;
	/** When it was read from Roblox (ISO). */
	readAt: string;
	/** Served from the cache because Roblox's rate cap was hit. */
	stale?: boolean;
}

export class PlayerBansError extends Error {
	override name = "PlayerBansError";
	constructor(
		message: string,
		/** 409 (not configured), 429, 502 (Roblox failed or refused the key). */
		readonly status: number,
	) {
		super(message);
	}
}

export interface PlayerBansOptions {
	apiKey?: string;
	universeId?: number;
	fetch?: typeof fetch;
	clock?: () => number;
	ttlMs?: number;
	perMinute?: number;
}

const str = (v: unknown): string | null => (typeof v === "string" && v ? v.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "").slice(0, 2000) : null);
const iso = (v: unknown): string | null => {
	const s = str(v);
	return s && Number.isFinite(Date.parse(s)) ? new Date(Date.parse(s)).toISOString() : null;
};
/** "86400s" / "1.5s" -> seconds. */
const seconds = (v: unknown): number | null => {
	const m = typeof v === "string" ? /^(\d+(?:\.\d+)?)s$/.exec(v) : null;
	return m ? Math.round(Number(m[1])) : null;
};
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const idOf = (v: unknown, kind: string): number | null => {
	const m = typeof v === "string" ? new RegExp(`^${kind}/(\\d{1,19})$`).exec(v) : null;
	const n = m ? Number(m[1]) : Number.NaN;
	return Number.isSafeInteger(n) && n > 0 ? n : null;
};

export function readBanState(resource: Record<string, unknown> | null): BanState | null {
	if (!resource) return null;
	const r = obj(resource.gameJoinRestriction);
	const start = iso(r.startTime);
	const durationSeconds = seconds(r.duration);
	const ends = start && durationSeconds !== null ? new Date(Date.parse(start) + durationSeconds * 1000).toISOString() : null;
	return {
		active: r.active === true,
		start,
		durationSeconds,
		ends,
		displayReason: str(r.displayReason),
		privateReason: str(r.privateReason),
		excludeAltAccounts: r.excludeAltAccounts === true,
		inherited: r.inherited === true,
		updated: iso(resource.updateTime),
	};
}

export function readBanLog(log: Record<string, unknown>): BanLog {
	const moderator = obj(log.moderator);
	const uid = idOf(moderator.robloxUser, "users");
	return {
		time: iso(log.createTime),
		active: log.active === true,
		placeId: idOf(log.place, "places"),
		start: iso(log.startTime),
		durationSeconds: seconds(log.duration),
		displayReason: str(log.displayReason),
		privateReason: str(log.privateReason),
		excludeAltAccounts: log.excludeAltAccounts === true,
		by: uid !== null ? { kind: "user", uid } : "gameServerScript" in moderator ? { kind: "script" } : { kind: "unknown" },
	};
}

/** What a viewer (read-only role) gets: no private reasons, no moderator. */
export function forViewer(bans: PlayerBans): PlayerBans {
	const current = bans.current ? { ...bans.current } : null;
	if (current) delete current.privateReason;
	return {
		...bans,
		current,
		history: bans.history.map((h) => {
			const { privateReason: _hidden, ...rest } = h;
			return { ...rest, by: { kind: "hidden" } };
		}),
	};
}

export class PlayerBansReader {
	private readonly cache = new Map<number, { at: number; value: PlayerBans }>();
	private readonly inflight = new Map<number, Promise<PlayerBans>>();
	private readonly limiter: RateLimiter;
	private readonly clock: () => number;
	private readonly ttlMs: number;

	constructor(private readonly options: PlayerBansOptions) {
		this.clock = options.clock ?? Date.now;
		this.ttlMs = options.ttlMs ?? 60_000;
		this.limiter = new RateLimiter(options.perMinute ?? 30, this.clock);
	}

	get configured(): boolean {
		return Boolean(this.options.apiKey && this.options.universeId);
	}

	/** The player's bans (owner view; pass the answer through `forViewer` for the read-only role). */
	async get(uid: number, fresh = false): Promise<PlayerBans> {
		if (!this.configured) throw new PlayerBansError("Bans are off: set OPENCLOUD_API_KEY (scope universe.user-restriction:read) and TYPETORCH_UNIVERSE_ID", 409);
		const now = this.clock();
		const known = this.cache.get(uid);
		if (known && !fresh && now - known.at < this.ttlMs) return known.value;
		const running = this.inflight.get(uid);
		if (running) return running;
		if (!this.limiter.take("roblox")) {
			if (known) return { ...known.value, stale: true };
			throw new PlayerBansError("Too many ban lookups this minute; try again shortly", 429);
		}
		const job = this.read(uid).finally(() => this.inflight.delete(uid));
		this.inflight.set(uid, job);
		return job;
	}

	private async read(uid: number): Promise<PlayerBans> {
		const base = { apiKey: this.options.apiKey as string, universeId: this.options.universeId as number, userId: uid, timeoutMs: 10_000, ...(this.options.fetch ? { fetch: this.options.fetch } : {}) };
		try {
			const [resource, logs] = await Promise.all([getUserRestriction(base), listUserRestrictionLogs({ ...base, maxPageSize: 100 })]);
			const history = logs.logs.map(readBanLog).sort((a, b) => (b.time ?? "").localeCompare(a.time ?? ""));
			const value: PlayerBans = { uid, current: readBanState(resource), history, more: Boolean(logs.nextPageToken), readAt: new Date(this.clock()).toISOString() };
			this.cache.set(uid, { at: this.clock(), value });
			if (this.cache.size > 2000) this.cache.delete(this.cache.keys().next().value as number);
			return value;
		} catch (error) {
			if (error instanceof OpenCloudError) {
				// The message names the path and status, never the key (opencloud.ts).
				const status = error.status === 429 ? 429 : 502;
				throw new PlayerBansError(status === 429 ? "Roblox is rate limiting ban lookups; try again shortly" : `Roblox didn't answer the ban lookup: ${error.message}`, status);
			}
			throw error;
		}
	}
}
