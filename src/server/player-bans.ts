/**
 * One player's Roblox bans (Open Cloud user restrictions) for the player pages (explorer and mobile app): the current
 * experience-wide ban and the ban history (every ban and unban, experience-wide or per place, by a moderator or by a game
 * server script such as an anti-cheat `Players:BanAsync`). Read with OPENCLOUD_API_KEY (scope
 * universe.user-restriction:read) on TYPETORCH_UNIVERSE_ID. Admins also ban and unban here
 * (experience-wide, scope universe.user-restriction:write): one call to Roblox per request, never retried, at most
 * two a minute per player (Roblox's limit).
 *
 * Owners see everything. Viewers (the read-only role) get the state, times, durations, places and the reason the player
 * was shown, but not the private reason or who banned them (moderator notes and staff UserIds are owner business).
 *
 * Roblox allows a limited number of calls a minute per key owner, shared with every other use of the key: answers are
 * kept `ttlMs` (60 s) per UserId, one lookup per UserId at a time, at most `perMinute` (default 30) leave the server;
 * over that an older answer is served when there is one, else 429.
 */
import { getUserRestriction, listUserRestrictionLogs, OpenCloudError, RESTRICTION_WRITE_SCOPE, updateUserRestriction, type GameJoinRestriction } from "../opencloud.ts";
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
		/** 409 (not configured, or a change is running), 422 (Roblox refused the values), 429, 502 (Roblox failed or refused the key). */
		readonly status: number,
		/** A change Roblox never confirmed: it may have been applied. */
		readonly unknown = false,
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

/** POST /v1/players/<pid>/ban and /unban: the body cap (the two reasons in JSON escapes fit). */
export const BAN_BODY_MAX = 16 * 1024;
/** Roblox's limits on a ban. */
export const BAN_SECONDS_MAX = 315_576_000_000;
export const DISPLAY_REASON_MAX = 400;
export const PRIVATE_REASON_MAX = 1000;

export class BanInputError extends Error {
	override name = "BanInputError";
}

export interface BanRequest {
	/** Seconds; null = permanent. */
	durationSeconds: number | null;
	displayReason: string;
	privateReason: string;
	excludeAltAccounts: boolean;
	/** The UserId the admin was shown; refused when the pid belongs to another by now. */
	uid?: number;
}

function fieldsOf(body: unknown, allowed: readonly string[]): Record<string, unknown> {
	if (!body || typeof body !== "object" || Array.isArray(body)) throw new BanInputError(`send a JSON object with ${allowed.join(", ")}`);
	const extra = Object.keys(body).find((k) => !allowed.includes(k));
	if (extra !== undefined) throw new BanInputError(`unknown field: the fields are ${allowed.join(", ")}`);
	return body as Record<string, unknown>;
}

function uidField(v: unknown): { uid?: number } {
	if (v === undefined) return {};
	if (typeof v !== "number" || !Number.isSafeInteger(v) || v <= 0) throw new BanInputError("uid: a Roblox UserId");
	return { uid: v };
}

function reasonField(name: string, v: unknown, max: number): string {
	if (v === undefined || v === null) return "";
	if (typeof v !== "string") throw new BanInputError(`${name}: text`);
	const text = v.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "").trim();
	if (text.length > max) throw new BanInputError(`${name}: at most ${max} characters`);
	return text;
}

/** Checks a ban's body. `durationSeconds` must be given: null for a permanent ban, so that one is never an accident. */
export function parseBan(body: unknown): BanRequest {
	const b = fieldsOf(body, ["durationSeconds", "displayReason", "privateReason", "excludeAltAccounts", "uid"]);
	const d = b.durationSeconds;
	if (d !== null && (typeof d !== "number" || !Number.isSafeInteger(d) || d < 1 || d > BAN_SECONDS_MAX)) throw new BanInputError(`durationSeconds: whole seconds from 1 to ${BAN_SECONDS_MAX}, or null for a permanent ban`);
	if (b.excludeAltAccounts !== undefined && typeof b.excludeAltAccounts !== "boolean") throw new BanInputError("excludeAltAccounts: true or false");
	const displayReason = reasonField("displayReason", b.displayReason, DISPLAY_REASON_MAX);
	if (!displayReason) throw new BanInputError("displayReason: the reason shown to the player is required");
	return { durationSeconds: d, displayReason, privateReason: reasonField("privateReason", b.privateReason, PRIVATE_REASON_MAX), excludeAltAccounts: b.excludeAltAccounts === true, ...uidField(b.uid) };
}

export function parseUnban(body: unknown): { uid?: number } {
	return uidField(fieldsOf(body, ["uid"]).uid);
}

/** Why a ban or unban failed, in our own words: Roblox's text is never passed on. */
function writeError(status: number): PlayerBansError {
	if (status === 401 || status === 403) return new PlayerBansError(`Roblox refused the change: OPENCLOUD_API_KEY needs the scope ${RESTRICTION_WRITE_SCOPE} on this experience (and must not be expired or limited to other IP addresses)`, 502);
	if (status === 429) return new PlayerBansError("Roblox is rate limiting ban changes; nothing changed. Try again in a minute", 429);
	if (status === 400) return new PlayerBansError("Roblox refused this ban's values; nothing changed", 422);
	if (status === 404) return new PlayerBansError("Roblox doesn't know this player or experience; nothing changed", 502);
	if (status === 0 || status === 408 || status >= 500) return new PlayerBansError("Roblox didn't confirm the change, so it may or may not have gone through. Read the bans again before you retry", 502, true);
	return new PlayerBansError(`Roblox refused the change (status ${status})`, 502);
}

export class PlayerBansReader {
	private readonly writing = new Set<number>();
	private readonly writeLimiter: RateLimiter;
	/** Goes up when an answer is dropped: a lookup that began before then isn't kept. */
	private generation = 0;
	private readonly cache = new Map<number, { at: number; value: PlayerBans }>();
	private readonly inflight = new Map<number, Promise<PlayerBans>>();
	private readonly limiter: RateLimiter;
	private readonly clock: () => number;
	private readonly ttlMs: number;

	constructor(private readonly options: PlayerBansOptions) {
		this.clock = options.clock ?? Date.now;
		this.ttlMs = options.ttlMs ?? 60_000;
		this.limiter = new RateLimiter(options.perMinute ?? 30, this.clock);
		this.writeLimiter = new RateLimiter(2, this.clock);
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
		const job: Promise<PlayerBans> = this.read(uid).finally(() => {
			if (this.inflight.get(uid) === job) this.inflight.delete(uid);
		});
		this.inflight.set(uid, job);
		return job;
	}

	/** Bans the player in the whole experience (replaces a ban they have). Answers the new state, without the private reason. */
	ban(uid: number, ban: BanRequest): Promise<BanState | null> {
		return this.write(uid, {
			active: true,
			...(ban.durationSeconds === null ? {} : { duration: `${ban.durationSeconds}s` }),
			displayReason: ban.displayReason,
			...(ban.privateReason ? { privateReason: ban.privateReason } : {}),
			excludeAltAccounts: ban.excludeAltAccounts,
		});
	}

	/** Ends the player's experience-wide ban (bans on one place stay). */
	unban(uid: number): Promise<BanState | null> {
		return this.write(uid, { active: false });
	}

	private async write(uid: number, restriction: GameJoinRestriction): Promise<BanState | null> {
		if (!this.configured) throw new PlayerBansError(`Bans are off: set OPENCLOUD_API_KEY (scope ${RESTRICTION_WRITE_SCOPE}) and TYPETORCH_UNIVERSE_ID`, 409);
		if (this.writing.has(uid)) throw new PlayerBansError("This player's ban is being changed right now; wait for that to finish", 409);
		if (!this.writeLimiter.take(String(uid))) throw new PlayerBansError("Roblox allows two ban changes a minute per player; try again in a minute", 429);
		this.writing.add(uid);
		try {
			const resource = await updateUserRestriction({ apiKey: this.options.apiKey as string, universeId: this.options.universeId as number, userId: uid, restriction, timeoutMs: 10_000, ...(this.options.fetch ? { fetch: this.options.fetch } : {}) });
			const state = readBanState(resource);
			if (state) delete state.privateReason;
			return state;
		} catch (error) {
			if (error instanceof OpenCloudError) throw writeError(error.status);
			throw error;
		} finally {
			this.writing.delete(uid);
			// Whatever the outcome: what was read before (or during) the change may be wrong now.
			this.generation++;
			this.cache.delete(uid);
			this.inflight.delete(uid);
		}
	}

	private async read(uid: number): Promise<PlayerBans> {
		const generation = this.generation;
		const base = { apiKey: this.options.apiKey as string, universeId: this.options.universeId as number, userId: uid, timeoutMs: 10_000, ...(this.options.fetch ? { fetch: this.options.fetch } : {}) };
		try {
			const [resource, logs] = await Promise.all([getUserRestriction(base), listUserRestrictionLogs({ ...base, maxPageSize: 100 })]);
			const history = logs.logs.map(readBanLog).sort((a, b) => (b.time ?? "").localeCompare(a.time ?? ""));
			const value: PlayerBans = { uid, current: readBanState(resource), history, more: Boolean(logs.nextPageToken), readAt: new Date(this.clock()).toISOString() };
			if (generation === this.generation) this.cache.set(uid, { at: this.clock(), value });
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
