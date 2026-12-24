/**
 * Experience notifications, wired (plans/29, the contract plans/29-contract.md "HTTP (backend)"): the service that owns
 * notify.db, the planner, the sender and the keys, and the request handlers app.ts routes to after its own gates.
 *
 *   game key   POST /v1/notify/intents  { v: 1, items }  -> { ok, accepted, rejected: [{ i, why }], stale }
 *                                            items: want | drop | presence | prefs (the player's switched-off kinds)
 *              POST /v1/notify/opened   { nid, u }       -> { state: first | repeat | unknown }
 *              POST /v1/notify/played   { nid, u, secs } -> { ok }
 *   admin      GET|PUT /v1/notify/config, GET /v1/notify/status, PUT /v1/notify/keys, POST /v1/notify/test, POST /v1/notify/send,
 *              GET /v1/notify/user, GET /v1/notify/recent, GET /v1/notify/users (the opt-in list),
 *              GET /v1/notify/scheduled?uid= (a player's sends Roblox holds for later: ours and Roblox's list)
 *   bus        `deploy` (the CLI's release marks): a deploy / promote fans out `release` kinds; a rollback cancels them
 */
import { dirname, join } from "node:path";
import { openSqlite, type FleetDb } from "../fleet/db.ts";
import { Durable } from "../store/durable.ts";
import { CUSTOM_KIND, ConfigError, PARAM_NAME, TEMPLATE, placeholders, validateConfig, type KindConfig, type NotifyConfig } from "./config.ts";
import { DAY_MS, HOUR_MS, Planner, dayFreeAt, type DayClock } from "./planner.ts";
import { MUTE_MS, SCHEDULE_OFF_MS, requestBody, Sender } from "./sender.ts";
import { NotifyCloud } from "./cloud.ts";
import { CANCEL_SET, DUE_SET, NotifyStore, PENDING_MAX, PREFS_OFF_MAX, REV_AHEAD_MS, SECONDS_BELOW, isOnline, type IntentOp, type OptinCounts, type OptinCursor, type OptinState, type OutRow, type SendRow } from "./store.ts";
import { DATA_MAX_BYTES, KIND_PATTERN, NID_PATTERN, NotifyKeyStore, newNid, parseKeys, tokenLength, type NotifyKeys } from "./token.ts";

export const INTENTS_BODY_MAX = 256 * 1024;
export const ITEMS_MAX = 200;
export const SMALL_BODY_MAX = 4 * 1024;
export const KEY_MAX = 64;
export const PARAMS_MAX = 8;
export const PARAM_VALUE_MAX = 64;
/** An intent's window: `until` defaults to `at` + 7 days, and may reach a year out at most. */
export const DEFAULT_WINDOW_MS = 7 * DAY_MS;
export const MAX_AHEAD_MS = 365 * DAY_MS;
export const NOTIFY_KEYS_FILE = "notify-keys.json";
/** Rows buffered for the events table before the oldest are dropped (counted). */
export const ROWS_MAX = 10_000;

export type Reply = { status: number; body: Record<string, unknown> };
const reply = (status: number, body: Record<string, unknown>): Reply => ({ status, body });
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const uidOk = (u: unknown): u is number => typeof u === "number" && Number.isSafeInteger(u) && u > 0;
/** A rev: a positive integer no further ahead of the clock than REV_AHEAD_MS (store.ts). */
const revOk = (rev: unknown, now: number): rev is number => typeof rev === "number" && Number.isSafeInteger(rev) && rev > 0 && rev <= now + REV_AHEAD_MS;
const secondsOk = (t: unknown): t is number => typeof t === "number" && Number.isSafeInteger(t) && t > 0 && t < 1e11;

/** The switches app.ts reads from the runtime settings (`notify.*`). */
export interface NotifySwitches {
	enabled(): boolean;
	dryRun(): boolean;
	rate(): number;
	clock(): DayClock;
	kindEnabled(kind: string): boolean;
	/** `notify.presenceStaleHours`: an `online` presence older than this no longer counts. */
	presenceStaleHours(): number;
}

export interface NotifyOptions {
	/** The fleet SQLite file's path: notify.db goes next to it (":memory:" stays in memory). */
	fleetDb: string;
	dataDir: string;
	/** TYPETORCH_NOTIFY_KEY (current only; beats the keys file). */
	envKey?: string;
	/** OPENCLOUD_NOTIFY_KEY ?? OPENCLOUD_API_KEY. */
	apiKey?: string;
	universeId?: number;
	switches: NotifySwitches;
	/** S1b: turn a kind off for good (app.ts: the runtime setting, audited as the system) and alert. */
	stopKind(kind: string, why: "bad_template"): void;
	/** A 401 (or 3 403s in a row) from Roblox: turn notifications off (app.ts: `notify.enabled = false` as the system, audited). */
	stopAll(why: "auth"): void;
	/** UserId -> the pid for backend rows ("" when unknown); erased players are never named. */
	pidOf(userId: number): Promise<string>;
	/**
	 * Hands rows to the events pipeline (the bus): "published", "unavailable" (analytics not open yet: kept in the
	 * outbox, tried again) or "off" (no analytics part: dropped). Absent = "off".
	 */
	publish?(rows: Record<string, unknown>[]): Promise<"published" | "unavailable" | "off">;
	/**
	 * Ask Roblox's opt-in endpoint before real sends and to fill the opt-in list (needs user.user-notification:read;
	 * without it, opt-in is learned from the sends' answers). Off unless set (app.ts turns it on).
	 */
	optinCheck?: boolean;
	/**
	 * Session-start UTC hours per player from the analytics (the last 30 days), for players the game never sent a
	 * presence for: a release's sends then go at each player's usual hour. Absent = the default hour.
	 */
	hoursOf?(userIds: number[]): Promise<Map<number, number[]>>;
	clock?: () => number;
	random?: () => number;
	fetch?: typeof fetch;
	sleep?: (ms: number) => Promise<void>;
	log?: (line: string) => void;
}

/** A release mark from the CLI (the bus' `deploy` topic, kind "start"). */
export interface DeployEvent {
	seq: number;
	branch: string;
	artifact: string | null;
	/** deploy | rollback | promote | resign (null from older CLIs: a deploy). */
	kind: string | null;
	/** The build the branch ran before. */
	from: string | null;
}

/** A release fans out to at most this many players; the analytics fill the hours of at most this many. */
export const RELEASE_MAX = 100_000;
export const RELEASE_HOURS_MAX = 2000;
/** A rollback cancels the releases of the last this long. */
export const ROLLBACK_LOOKBACK_MS = 14 * DAY_MS;
/** The opt-in sweep: players checked per planner tick (every 30 s; Roblox allows 1000 a minute), re-checked after this. */
export const OPTIN_SWEEP_PER_TICK = 20;
export const OPTIN_SWEEP_STALE_MS = 7 * DAY_MS;
export const OPTIN_SWEEP_SEEN_MS = 30 * DAY_MS;

/** notify.db's path for a fleet DB path. */
export const notifyDbPath = (fleetDb: string) => (fleetDb === ":memory:" ? ":memory:" : join(dirname(fleetDb), "notify.db"));

interface Halt {
	why: "bad_template";
	at: number;
}
const HALTED_KEY = "notify:halted";
const HALTED_TEMPLATES_KEY = "notify:halted_templates";
const HALTED_ALL_KEY = "notify:halted_all";
const HALTED_TEMPLATES_MAX = 200;

export class NotifyService {
	readonly planner: Planner;
	readonly sender: Sender;
	readonly cloud: NotifyCloud;
	private halted = new Map<string, Halt>();
	/** Game-supplied templates (allowTemplate) Roblox said don't exist. */
	private haltedTemplates = new Map<string, number>();
	/** Every send stopped: the key was refused (401, or 3 403s in a row). */
	private haltedAll: { why: "auth"; at: number } | undefined;
	private flushing: Promise<number> | undefined;
	private readonly clock: () => number;
	private readonly log: (line: string) => void;
	/** notify.db's path (":memory:" in tests): the nightly backup copies it. */
	readonly dbPath: string;

	private constructor(
		private readonly o: NotifyOptions,
		readonly db: FleetDb,
		readonly store: NotifyStore,
		readonly durable: Durable,
		readonly keys: NotifyKeyStore,
	) {
		this.clock = o.clock ?? Date.now;
		this.log = o.log ?? (() => {});
		this.dbPath = notifyDbPath(o.fleetDb);
		const kindOn = (kind: string) => this.kindOn(kind);
		const presenceStaleMs = () => this.presenceStaleMs();
		this.cloud = new NotifyCloud({ apiKey: () => o.apiKey, universeId: () => o.universeId, clock: this.clock, ...(o.fetch ? { fetch: o.fetch } : {}), log: this.log });
		this.planner = new Planner({
			store,
			clock: this.clock,
			...(o.random ? { random: o.random } : {}),
			enabled: () => o.switches.enabled() && !this.haltedAll,
			kindOn,
			dayClock: () => o.switches.clock(),
			presenceStaleMs,
			templateOn: (t) => !this.haltedTemplates.has(t),
		});
		this.sender = new Sender({
			store,
			durable,
			clock: this.clock,
			...(o.fetch ? { fetch: o.fetch } : {}),
			...(o.sleep ? { sleep: o.sleep } : {}),
			enabled: () => o.switches.enabled(),
			dryRun: () => o.switches.dryRun(),
			rate: () => o.switches.rate(),
			dayClock: () => o.switches.clock(),
			kindOn,
			halt: (kind, why) => void this.halt(kind, why),
			haltTemplate: (template) => void this.haltTemplate(template),
			haltAll: (why) => void this.haltAll(why),
			allHalted: () => Boolean(this.haltedAll),
			presenceStaleMs,
			keys: () => keys.keys(),
			apiKey: () => o.apiKey,
			universeId: () => o.universeId,
			cloud: this.cloud,
			optinCheck: () => Boolean(o.optinCheck),
			log: this.log,
		});
	}

	static async open(o: NotifyOptions): Promise<NotifyService> {
		const clock = o.clock ?? Date.now;
		const db = await openSqlite(notifyDbPath(o.fleetDb));
		const durable = await Durable.open(db, clock);
		const store = await NotifyStore.open(db, clock);
		const keys = new NotifyKeyStore(join(o.dataDir, NOTIFY_KEYS_FILE), o.envKey, o.log);
		const service = new NotifyService(o, db, store, durable, keys);
		const saved = await durable.getJson<Record<string, Halt>>(HALTED_KEY);
		if (isRecord(saved)) for (const [kind, h] of Object.entries(saved)) if (KIND_PATTERN.test(kind) && isRecord(h)) service.halted.set(kind, { why: "bad_template", at: Number(h.at) || 0 });
		const templates = await durable.getJson<Record<string, number>>(HALTED_TEMPLATES_KEY);
		if (isRecord(templates)) for (const [t, at] of Object.entries(templates).slice(0, HALTED_TEMPLATES_MAX)) service.haltedTemplates.set(t, Number(at) || 0);
		const all = await durable.getJson<{ why?: unknown; at?: unknown }>(HALTED_ALL_KEY);
		if (isRecord(all) && all.why === "auth") service.haltedAll = { why: "auth", at: Number(all.at) || 0 };
		return service;
	}

	presenceStaleMs(): number {
		return Math.max(1, this.o.switches.presenceStaleHours()) * HOUR_MS;
	}

	kindOn(kind: string): boolean {
		return kind === CUSTOM_KIND || (this.o.switches.kindEnabled(kind) && !this.halted.has(kind));
	}

	private async saveHalts(): Promise<void> {
		await this.durable.setJson(HALTED_KEY, Object.fromEntries(this.halted));
	}

	/** S1b: the kind's message id doesn't exist on Roblox. Stops the kind (switch + halt flag) and alerts. */
	async halt(kind: string, why: "bad_template"): Promise<void> {
		if (this.halted.has(kind)) return;
		this.halted.set(kind, { why, at: this.clock() });
		await this.saveHalts();
		this.log(`alert: notify kind ${kind} stopped: its template (message id) does not exist on Roblox; fix it, push the config, then turn the kind back on`);
		try {
			this.o.stopKind(kind, why);
		} catch (error) {
			this.log(`notify: could not switch kind ${kind} off (${((error as Error).message ?? String(error)).slice(0, 120)}); the halt holds it`);
		}
	}

	/** S1b for a game-supplied template (allowTemplate): only intents with that template wait (until a config push). */
	async haltTemplate(template: string): Promise<void> {
		if (this.haltedTemplates.has(template)) return;
		this.haltedTemplates.set(template, this.clock());
		while (this.haltedTemplates.size > HALTED_TEMPLATES_MAX) this.haltedTemplates.delete(this.haltedTemplates.keys().next().value as string);
		await this.durable.setJson(HALTED_TEMPLATES_KEY, Object.fromEntries(this.haltedTemplates));
		this.log("alert: a game-supplied notification template (message id) does not exist on Roblox: intents using it wait (a config push clears it)");
	}

	/** 401, or 3 403s in a row: the API key is refused. Every send stops until an owner turns notifications back on (or pushes a config). */
	async haltAll(why: "auth"): Promise<void> {
		if (this.haltedAll) return;
		this.haltedAll = { why, at: this.clock() };
		await this.durable.setJson(HALTED_ALL_KEY, this.haltedAll);
		this.log("alert: notifications stopped: Roblox refused the Open Cloud key (401, or 3 403s in a row): check OPENCLOUD_NOTIFY_KEY's scope (user-notifications) and universe, then turn notifications back on");
		try {
			this.o.stopAll(why);
		} catch (error) {
			this.log(`notify: could not switch notifications off (${((error as Error).message ?? String(error)).slice(0, 120)}); the halt holds them`);
		}
	}

	/** Ends the auth halt (an owner turned `notify.enabled` back on, or pushed a config). */
	async resume(): Promise<boolean> {
		if (!this.haltedAll) return false;
		this.haltedAll = undefined;
		await this.durable.del(HALTED_ALL_KEY);
		await this.db.run("UPDATE notify_users SET next_check = 0 WHERE next_check > ?", [this.clock()]);
		return true;
	}

	/** Clears halts for kinds that were turned back on (the Settings change) or got a new template (a config push). */
	async clearHalts(kinds: string[]): Promise<void> {
		let changed = false;
		for (const kind of kinds) changed = this.halted.delete(kind) || changed;
		if (changed) {
			await this.saveHalts();
			// Their users are looked at again on the next tick.
			await this.db.run("UPDATE notify_users SET next_check = 0 WHERE next_check > ?", [this.clock()]);
		}
	}

	haltedKinds(): string[] {
		return [...this.halted.keys()];
	}

	/**
	 * Publishes the outbox (oldest first, 1000 at a time): rows are deleted only once the events pipeline took them, so
	 * a crash or an analytics handover never loses one. Returns rows published.
	 */
	flushRows(): Promise<number> {
		this.flushing ??= this.flushOnce().finally(() => (this.flushing = undefined));
		return this.flushing;
	}

	private async flushOnce(): Promise<number> {
		await this.store.outboxTrim();
		let published = 0;
		for (let round = 0; round < 50; round++) {
			const batch = await this.store.outboxTake(1000);
			if (!batch.length) break;
			const pids = new Map<number, string>();
			const out: Record<string, unknown>[] = [];
			for (const r of batch) {
				if (!pids.has(r.uid)) pids.set(r.uid, await this.o.pidOf(r.uid));
				out.push({ v: 1, t: r.t, kind: "notify", name: r.name, pid: pids.get(r.uid) ?? "", sid: "", job: "backend", art: "backend", src: "backend", props: r.props });
			}
			const result = this.o.publish ? await this.o.publish(out) : "off";
			if (result === "unavailable") break;
			await this.store.outboxDelete((batch[batch.length - 1] as { id: number }).id);
			if (result === "published") published += batch.length;
			if (batch.length < 1000) break;
		}
		return published;
	}

	/** The planner's tick (every 30 s): scheduled sends whose time passed, the plan, the opt-in sweep, then the rows. */
	async planTick(): Promise<void> {
		try {
			await this.store.reconcileScheduled(this.clock());
			await this.planner.tick();
			await this.optinSweep();
		} finally {
			await this.flushRows();
		}
	}

	private sweeping = false;

	/**
	 * Fills the opt-in list from Roblox's opt-in endpoint: a few recently seen players a tick whose answer is unknown,
	 * inferred, or older than a week. Stops at the first refusal (the scope; one warning) or rate limit.
	 */
	async optinSweep(): Promise<number> {
		if (!this.o.optinCheck || this.sweeping || !this.o.apiKey || !this.o.universeId || this.cloud.optinSkipped() || !this.o.switches.enabled()) return 0;
		this.sweeping = true;
		let n = 0;
		try {
			const now = this.clock();
			const uids = await this.store.optinCheckDue({ seenSince: now - OPTIN_SWEEP_SEEN_MS, staleBefore: now - OPTIN_SWEEP_STALE_MS, limit: OPTIN_SWEEP_PER_TICK });
			for (const uid of uids) {
				const answer = await this.cloud.optin(uid);
				if ("error" in answer) break;
				const u = await this.store.user(uid);
				const changed = u?.optin !== answer.state || u?.optin_via !== "check";
				await this.store.setOptin(uid, { state: answer.state, at: this.clock(), rows: changed ? [{ uid, name: "optin_checked", props: { state: answer.state } }] : [] });
				n++;
			}
		} finally {
			this.sweeping = false;
		}
		return n;
	}

	/**
	 * A release mark (the bus' `deploy` topic). A deploy / promote on a branch a `release` kind names fans that kind's
	 * intents out (once per (seq, kind)); a rollback cancels every release of the build it rolled back from: pending
	 * intents dropped, waiting sends cancelled, sends Roblox holds for later cancelled there (the sender's cancel queue).
	 */
	async onDeploy(d: DeployEvent): Promise<{ fanned: { kind: string; intents: number }[]; cancelled: { seq: number; kind: string; intents: number; sends: number; queued: number }[] }> {
		const out = { fanned: [] as { kind: string; intents: number }[], cancelled: [] as { seq: number; kind: string; intents: number; sends: number; queued: number }[] };
		const now = this.clock();
		const kind = d.kind ?? "deploy";
		if (kind === "rollback") {
			out.cancelled = await this.store.rollback({ branch: d.branch, from: d.from, to: d.artifact, why: "rollback", since: now - ROLLBACK_LOOKBACK_MS });
			for (const c of out.cancelled) this.log(`notify: rollback on ${d.branch}: release ${c.seq} (${c.kind}) cancelled: ${c.intents} intents dropped, ${c.sends} waiting sends cancelled, ${c.queued} scheduled sends to cancel on Roblox`);
			if (out.cancelled.some((c) => c.queued)) void this.sender.cancels().catch(() => 0);
			return out;
		}
		if (kind !== "deploy" && kind !== "promote") return out;
		const cfg = await this.store.config();
		if (!cfg || !this.o.switches.enabled()) return out;
		for (const [name, k] of Object.entries(cfg.config.kinds)) {
			const r = k.release;
			if (!r || r.branch !== d.branch || !r.on.includes(kind as "deploy" | "promote") || !this.kindOn(name)) continue;
			const at = now + r.delayMinutes * 60_000;
			const room = Math.max(0, PENDING_MAX - (await this.store.pendingCount()));
			const n = await this.store.fanOut({ seq: d.seq, kind: name, branch: d.branch, artifact: d.artifact, deployKind: kind, at, until: at + r.windowHours * HOUR_MS, seenSince: now - r.seenWithinDays * DAY_MS, max: Math.min(RELEASE_MAX, room) });
			if (n === null) continue;
			out.fanned.push({ kind: name, intents: n });
			this.log(`notify: ${kind} ${d.seq} on ${d.branch}: release kind ${name} queued for ${n} players`);
			if (this.o.hoursOf) await this.fillHours(now - r.seenWithinDays * DAY_MS);
		}
		return out;
	}

	/** Players without session-start hours get theirs from the analytics (at most RELEASE_HOURS_MAX). */
	private async fillHours(seenSince: number): Promise<number> {
		try {
			const uids = await this.store.withoutHours(RELEASE_HOURS_MAX, seenSince);
			if (!uids.length || !this.o.hoursOf) return 0;
			return await this.store.fillHours(await this.o.hoursOf(uids));
		} catch (error) {
			this.log(`notify: hours from the analytics failed (${((error as Error).message ?? String(error)).slice(0, 120)}); the default hour stands`);
			return 0;
		}
	}

	/** GET /v1/notify/scheduled?uid=: a player's sends Roblox holds for later (ours), and Roblox's own list when it answers. */
	async scheduledView(userId: number): Promise<Record<string, unknown>> {
		const now = this.clock();
		const ours = await this.store.scheduledOf(userId, now);
		const remote = this.o.apiKey && this.o.universeId ? await this.cloud.list(userId) : { error: "no Open Cloud key or universe", http: 0 };
		return {
			userId,
			ours: ours.map((x) => ({ ...sendView(x), robloxId: x.roblox_id })),
			roblox: "items" in remote ? { items: remote.items } : { error: remote.error, http: remote.http },
		};
	}

	/** The sender's tick (every second), then the rows. */
	async sendTick(): Promise<void> {
		try {
			await this.sender.tick();
		} finally {
			await this.flushRows();
		}
	}

	/** Every minute: expired kv; every 10 minutes (the app's prune timer): old sends, intents and users. */
	async sweep(): Promise<void> {
		await this.durable.sweep();
	}

	async prune(): Promise<{ sends: number; intents: number; users: number }> {
		return this.store.prune(this.clock());
	}

	async eraseUser(userId: number): Promise<number> {
		return this.store.eraseUser(userId);
	}

	/** An owner clears a player's revs (store.resetRevs). */
	async resetRevs(body: unknown): Promise<Reply> {
		if (!isRecord(body) || !uidOk(body.uid)) return reply(400, { error: "send { uid }" });
		const r = await this.store.resetRevs(body.uid);
		return reply(200, { ok: true, ...r });
	}

	async close(): Promise<void> {
		await this.sender.idle(2000);
		await this.flushRows().catch(() => 0);
		await this.db.close();
	}

	// Game routes ------------------------------------------------------------------------------------------------------

	async intents(body: unknown): Promise<Reply> {
		if (!isRecord(body) || body.v !== 1 || !Array.isArray(body.items)) return reply(400, { error: "send { v: 1, items: [...] }" });
		if (body.items.length > ITEMS_MAX) return reply(400, { error: `at most ${ITEMS_MAX} items per request` });
		const cfg = await this.store.config();
		const now = this.clock();
		const ops: IntentOp[] = [];
		const rejected: { i: number; why: string }[] = [];
		const index: number[] = [];
		const full = (await this.store.pendingCount()) >= PENDING_MAX;
		body.items.forEach((raw, i) => {
			const why = parseItem(raw, cfg?.config, now, ops, full, this.presenceStaleMs());
			if (why) rejected.push({ i, why });
			else index.push(i);
		});
		const kinds = cfg?.config.kinds ?? {};
		const result = ops.length
			? await this.store.apply(ops, { quietMs: (cfg?.config.quietAfterLeaveMinutes ?? 120) * 60_000, priority: (k) => kinds[k]?.priority })
			: { accepted: 0, stale: 0, cancelled: [] };
		await this.flushRows();
		return reply(200, { ok: true, accepted: result.accepted + result.stale, rejected, stale: result.stale });
	}

	async opened(body: unknown): Promise<Reply> {
		if (!isRecord(body) || typeof body.nid !== "string" || !NID_PATTERN.test(body.nid) || !uidOk(body.u)) return reply(400, { error: "send { nid, u }" });
		const r = await this.store.opened(body.nid, body.u);
		return reply(200, { state: r.state });
	}

	async played(body: unknown): Promise<Reply> {
		if (!isRecord(body) || typeof body.nid !== "string" || !NID_PATTERN.test(body.nid) || !uidOk(body.u)) return reply(400, { error: "send { nid, u, secs }" });
		const secs = body.secs;
		if (typeof secs !== "number" || !Number.isFinite(secs) || secs < 0 || secs > 7 * 86_400) return reply(400, { error: "secs is 0 to 604800" });
		await this.store.played(body.nid, body.u, Math.round(secs));
		return reply(200, { ok: true });
	}

	// Admin routes -----------------------------------------------------------------------------------------------------

	async getConfig(): Promise<Reply> {
		const c = await this.store.config();
		return reply(200, { config: c?.config ?? null, updatedAt: c?.updatedAt ?? null, by: c?.by ?? null });
	}

	/** PUT /v1/notify/config: validated and stored; kinds whose template changed lose their halt. */
	async putConfig(body: unknown, by: string): Promise<Reply & { kinds?: string[] }> {
		let config: NotifyConfig;
		try {
			config = validateConfig(body);
		} catch (error) {
			if (error instanceof ConfigError) return reply(400, { error: error.message });
			throw error;
		}
		const before = (await this.store.config())?.config;
		await this.store.setConfig(config, by);
		const fixed = this.haltedKinds().filter((k) => config.kinds[k] && config.kinds[k]?.template !== before?.kinds[k]?.template);
		await this.clearHalts(fixed);
		// A config push also ends the auth halt (the owner fixed the key) and the game-supplied template halts.
		await this.resume();
		if (this.haltedTemplates.size) {
			this.haltedTemplates.clear();
			await this.durable.del(HALTED_TEMPLATES_KEY);
		}
		return { ...reply(200, { ok: true, kinds: Object.keys(config.kinds).length, updatedAt: (await this.store.config())?.updatedAt ?? this.clock() }), kinds: Object.keys(config.kinds) };
	}

	async putKeys(body: unknown): Promise<Reply> {
		let keys: NotifyKeys;
		try {
			keys = parseKeys(body, Math.floor(this.clock() / 1000));
		} catch (error) {
			return reply(400, { error: (error as Error).message });
		}
		this.keys.save(keys);
		return reply(200, { ok: true, keys: this.keys.summary() });
	}

	async status(): Promise<Reply> {
		const now = this.clock();
		const cfg = await this.store.config();
		const pending = await this.store.pendingByKind();
		const s = this.o.switches;
		const kinds = Object.entries(cfg?.config.kinds ?? {}).map(([kind, k]) => ({
			kind,
			enabled: this.kindOn(kind),
			template: Boolean(k.template),
			...(k.text ? { text: k.text } : {}),
			pending: pending.get(kind) ?? 0,
			...(this.halted.has(kind) ? { halted: "bad_template" } : {}),
		}));
		const bucket = this.sender.bucket.view();
		return reply(200, {
			enabled: s.enabled(),
			dryRun: s.dryRun(),
			rate: s.rate(),
			clock: s.clock(),
			configured: this.sender.configured(),
			config: Boolean(cfg),
			keys: this.keys.summary(),
			kinds,
			// Per kind ({kind, why: "bad_template", at}), plus a kind-less {why: "auth", at} while every send is stopped.
			halted: [...[...this.halted].map(([kind, h]) => ({ kind, why: h.why, at: h.at })), ...(this.haltedAll ? [{ why: this.haltedAll.why, at: this.haltedAll.at }] : [])],
			// Every send stopped: Roblox refused the key (401, or 3 403s in a row). Ends when an owner turns notify.enabled back on.
			haltedAll: this.haltedAll ? { why: this.haltedAll.why, at: this.haltedAll.at } : null,
			haltedTemplates: [...this.haltedTemplates].map(([template, at]) => ({ template, at })),
			presenceStaleHours: s.presenceStaleHours(),
			queue: { pending: [...pending.values()].reduce((a, b) => a + b, 0), due1h: await this.durable.zcount(DUE_SET, 0, now + HOUR_MS), sending: await this.durable.zleased(DUE_SET, now) },
			bucket: { rate: bucket.rate, tokens: bucket.tokens, last429At: bucket.last429At },
			sends24h: await this.store.sendCounts(now - DAY_MS),
			mutes: await this.store.mutes(now),
			outbox: await this.store.outboxCount(),
			rowsDropped: this.store.outboxDropped,
			// Roblox's opt-in endpoint: on (asked before sends, fills the opt-in list), its scope (ok | missing | unknown).
			// Missing: opt-in is learned from the sends' answers (the 7-day mute), the old way.
			optinCheck: { on: Boolean(this.o.optinCheck), scope: this.cloud.scope, at: this.cloud.scopeAt, error: this.cloud.scopeError },
			scheduled: await this.scheduledStatus(now),
			releases: (await this.store.releases(10)).map((r) => ({
				seq: Number(r.seq),
				kind: r.kind,
				branch: r.branch,
				artifact: r.artifact,
				deployKind: r.deploy_kind,
				at: Number(r.at),
				intents: Number(r.intents),
				cancelledAt: r.cancelled_at === null ? null : Number(r.cancelled_at),
				cancelWhy: r.cancel_why,
				cancelledIntents: Number(r.cancelled_intents),
				cancelledSends: Number(r.cancelled_sends),
				cancelQueued: Number(r.cancel_queued),
				cancelFailed: Number(r.cancel_failed),
			})),
		});
	}

	private async scheduledStatus(now: number): Promise<Record<string, unknown>> {
		const off = await this.sender.scheduleOff();
		return {
			// Sends Roblox holds for later (status scheduled, their time ahead).
			pending: await this.store.scheduledCount(now),
			// Rolled-back sends waiting for their cancel on Roblox.
			cancelQueue: await this.durable.zcount(CANCEL_SET, 0, Number.MAX_SAFE_INTEGER),
			// Roblox refused scheduling lately: sends wait for their time instead, until `until`.
			off: off && now - off.at < SCHEDULE_OFF_MS ? { why: off.why, at: off.at, until: off.at + SCHEDULE_OFF_MS } : null,
		};
	}

	/** POST /v1/notify/test: one send of a configured kind now, bypassing every cap (marked test). */
	async test(body: unknown): Promise<Reply> {
		if (!isRecord(body) || !uidOk(body.userId) || typeof body.kind !== "string" || !KIND_PATTERN.test(body.kind)) return reply(400, { error: "send { userId, kind, params?, data? }" });
		const cfg = await this.store.config();
		const kind = cfg?.config.kinds[body.kind];
		if (!kind) return reply(400, { error: "unknown kind: push the config first (typetorch notify push)" });
		const extra = parseExtras(body, body.kind, body.userId, this.clock());
		if (typeof extra === "string") return reply(400, { error: extra });
		const mismatch = paramsMismatch(kind, extra.params ? (JSON.parse(extra.params) as Record<string, string>) : null);
		if (mismatch) return reply(400, { error: `${mismatch}: params must be exactly the placeholders of the kind's text` });
		const nid = newNid();
		await this.store.plan(
			{ nid, userId: body.userId, kind: body.kind, key: `test:${nid}`, rev: 0, template: kind.template ?? null, category: kind.category ?? body.kind, params: extra.params, data: extra.data, plannedAt: this.clock(), test: true },
			{ rows: [{ uid: body.userId, name: "planned", props: { nid, k: body.kind, for: Math.floor(this.clock() / 1000), why: "asap", test: true } }] },
		);
		void this.sendTick().catch(() => undefined);
		return reply(200, { nid, status: "planned" });
	}

	/** POST /v1/notify/send: a one-off (kind custom, category = template) that respects the mute and the day cap. */
	async send(body: unknown): Promise<Reply> {
		if (!isRecord(body) || !uidOk(body.userId) || typeof body.template !== "string" || !TEMPLATE.test(body.template)) return reply(400, { error: "send { userId, template, params?, data? }" });
		const extra = parseExtras(body, CUSTOM_KIND, body.userId, this.clock());
		if (typeof extra === "string") return reply(400, { error: extra });
		const now = this.clock();
		const user = await this.store.user(body.userId);
		if (user?.mute_until && Number(user.mute_until) > now) return reply(200, { skipped: "muted" });
		if (user?.busy) return reply(200, { skipped: "busy" });
		if (user?.capped_until && Number(user.capped_until) > now) return reply(200, { skipped: "capped_day" });
		const cap = (await this.store.config())?.config.dailyCap ?? 1;
		const recent = await this.store.recentSends(body.userId, now - 2 * DAY_MS);
		if (dayFreeAt(recent.map((r) => r.at), cap, this.o.switches.clock(), now) > now) return reply(200, { skipped: "capped_day" });
		const nid = newNid();
		await this.store.plan(
			{ nid, userId: body.userId, kind: CUSTOM_KIND, key: `send:${nid}`, rev: 0, template: body.template, category: body.template.slice(0, 64), params: extra.params, data: extra.data, plannedAt: now, test: false },
			{ rows: [{ uid: body.userId, name: "planned", props: { nid, k: CUSTOM_KIND, for: Math.floor(now / 1000), why: "asap" } }] },
		);
		void this.sendTick().catch(() => undefined);
		return reply(200, { nid, status: "planned" });
	}

	/**
	 * GET /v1/notify/user (owners): one player's notification state from notify.db: consent as the backend learned it
	 * (optin + when, mute), every send (planned / sent time, status, error, opened, played), the intents. app.ts adds the
	 * identity and the consent rows from the events.
	 */
	async userView(userId: number): Promise<Record<string, unknown>> {
		const now = this.clock();
		const u = await this.store.user(userId);
		const n = (v: unknown) => (v === null || v === undefined ? null : Number(v));
		const sends = await this.store.userSends(userId, 200);
		const intents = await this.store.userIntents(userId, 200);
		const prefs = await this.store.prefs(userId);
		return {
			userId,
			known: Boolean(u || prefs),
			// The kinds the player switched off in the game (the planner skips them: `pref_off`); null = never set.
			prefs: prefs ? { off: prefs.off, rev: prefs.rev, updated: prefs.updated } : null,
			state: u
				? {
						optin: u.optin,
						optinAt: n(u.optin_at),
						optinVia: u.optin_via ?? null,
						muteUntil: n(u.mute_until),
						muted: Boolean(u.mute_until && Number(u.mute_until) > now),
						online: isOnline(u, now, this.presenceStaleMs()),
						presenceAt: n(u.presence_at) || null,
						lastSeen: n(u.last_seen),
						leftAt: n(u.left_at),
						unopened: Number(u.unopened),
						backoffAt: n(u.backoff_at),
						cappedUntil: n(u.capped_until),
						nextCheck: n(u.next_check) || null,
						busy: u.busy,
					}
				: null,
			sends: sends.map((x) => ({ ...sendView(x), ...sendDetail(x, this.o.universeId) })),
			intents: intents.map((x) => ({ kind: x.kind, key: x.key, status: x.status, at: n(x.at), until: n(x.until), updated: n(x.updated), planned: x.nid !== null, params: x.params ? (JSON.parse(x.params) as unknown) : null })),
		};
	}

	/**
	 * GET /v1/notify/recent (owners): the newest sends of everyone, newest first, with the player's opt-in state and the
	 * send's params (the Inbox renders the text from them); app.ts adds the names.
	 */
	async recentView(limit: number, kind?: string): Promise<{ sends: (ReturnType<typeof sendView> & { userId: number; optin: string | null; params: unknown })[] }> {
		const rows = await this.store.latestSends(limit, kind);
		const optin = await this.store.optinOf(rows.map((x) => Number(x.user_id)));
		return { sends: rows.map((x) => ({ ...sendView(x), userId: Number(x.user_id), optin: optin.get(Number(x.user_id)) ?? null, params: parseParams(x.params) })) };
	}

	private countsCache: { at: number; counts: OptinCounts } | undefined;

	/**
	 * GET /v1/notify/users (owners): the players the backend learned an opt-in answer for (Roblox's opt-in endpoint,
	 * swept a few a tick and asked before each send; without its scope, a send's answer), one keyset page of a state, newest first, plus the counts of every state (cached
	 * 15 s). app.ts adds the names and the CSV.
	 */
	async usersView(state: OptinState, o: { limit: number; after?: OptinCursor; uids?: number[] }): Promise<{ counts: OptinCounts; users: OptinUser[]; next: string | null }> {
		const now = this.clock();
		if (!this.countsCache || now - this.countsCache.at > 15_000 || now < this.countsCache.at) this.countsCache = { at: now, counts: await this.store.optinCounts(now) };
		const rows = await this.store.optinPage(state, { now, limit: o.limit + 1, ...(o.after ? { after: o.after } : {}), ...(o.uids ? { uids: o.uids } : {}) });
		const page = rows.slice(0, o.limit);
		const totals = await this.store.sendTotals(page.map((u) => Number(u.user_id)));
		const n = (v: unknown) => (v === null || v === undefined ? null : Number(v));
		const users = page.map((u): OptinUser => {
			const userId = Number(u.user_id);
			const t = totals.get(userId);
			return {
				userId,
				optin: u.optin === "subscribed" || u.optin === "not_subscribed" ? u.optin : null,
				optinAt: n(u.optin_at),
				optinVia: u.optin_via === "check" || u.optin_via === "inferred" ? u.optin_via : null,
				lastSeen: n(u.last_seen),
				online: isOnline(u, now, this.presenceStaleMs()),
				muteUntil: u.mute_until && Number(u.mute_until) > now ? Number(u.mute_until) : null,
				sends: t?.sends ?? 0,
				opened: t?.opened ?? 0,
			};
		});
		const last = page[page.length - 1];
		const at = (u: NonNullable<typeof last>) => (state === "muted" ? Number(u.mute_until) : state === "unknown" ? 0 : Number(u.optin_at ?? 0));
		return { counts: this.countsCache.counts, users, next: rows.length > o.limit && last ? `${at(last)}.${Number(last.user_id)}` : null };
	}

	/** For tests and the status line: the mute that S1 sets. */
	static readonly MUTE_MS = MUTE_MS;
}

/** One row of the opt-in list. Times unix ms. */
export interface OptinUser {
	userId: number;
	optin: "subscribed" | "not_subscribed" | null;
	optinAt: number | null;
	/** check = Roblox's opt-in endpoint said so; inferred = a send's answer; null = never learned (or before 2026-12-24). */
	optinVia: "check" | "inferred" | null;
	lastSeen: number | null;
	online: boolean;
	/** Set while muted (a refused send mutes the player for 7 days). */
	muteUntil: number | null;
	/** Real sends (not tests) and opens in notify.db (kept 120 days). */
	sends: number;
	opened: number;
}

/** A cursor from GET /v1/notify/users (`<at>.<uid>`), or undefined when malformed. */
export function parseOptinCursor(text: string): OptinCursor | undefined {
	const m = /^(\d{1,16})\.(\d{1,19})$/.exec(text);
	if (!m) return undefined;
	const at = Number(m[1]);
	const uid = Number(m[2]);
	return Number.isSafeInteger(at) && Number.isSafeInteger(uid) ? { at, uid } : undefined;
}

function parseParams(text: string | null): unknown {
	if (!text) return null;
	try {
		return JSON.parse(text) as unknown;
	} catch {
		return null;
	}
}

/**
 * A send's debugging detail (the per-player view only): the template, params and data it was planned with, Roblox's id or
 * refusal text, and the request body it posts (`request`; the signed launch data is made per send and left out).
 */
function sendDetail(x: SendRow, universeId: number | undefined) {
	let params: unknown = null;
	try {
		params = x.params ? JSON.parse(x.params) : null;
	} catch {
		params = x.params;
	}
	return {
		template: x.template,
		params,
		data: x.data,
		robloxId: x.roblox_id,
		error: x.error ?? null,
		request: requestBody(x, universeId ?? "?"),
	};
}

/** One notify_sends row as the explorer reads it (the per-player view and the recent table). */
function sendView(x: SendRow) {
	const n = (v: unknown) => (v === null || v === undefined ? null : Number(v));
	return {
		nid: x.nid,
		kind: x.kind,
		status: x.status,
		test: Boolean(Number(x.test)),
		plannedAt: n(x.planned_at),
		sentAt: n(x.sent_at),
		http: n(x.http),
		code: x.code,
		try: Number(x.try),
		openedAt: n(x.opened_at),
		playedSecs: n(x.played_secs),
		category: x.category,
		// Handed to Roblox ahead (payload.scheduleTime = plannedAt).
		scheduled: Boolean(Number(x.handoff ?? 0)),
	};
}

/** params / data of the admin sends, checked like an intent's. */
function parseExtras(body: Record<string, unknown>, kind: string, userId: number, now: number): { params: string | null; data: string | null } | string {
	const params = checkParams(body.params);
	if (params === false) return `params: at most ${PARAMS_MAX} entries, names ${PARAM_NAME.source}, string values of at most ${PARAM_VALUE_MAX} characters`;
	if (body.data !== undefined && (typeof body.data !== "string" || Buffer.byteLength(body.data, "utf8") > DATA_MAX_BYTES)) return `data is a string of at most ${DATA_MAX_BYTES} bytes`;
	const data = typeof body.data === "string" && body.data ? body.data : null;
	if (tokenLength({ nid: "0000000000", kind, userId, t: Math.floor(now / 1000) + 30 * 86_400, data: data ?? "" }) > 200) return "the launch data would be over 200 bytes";
	return { params: params ? JSON.stringify(params) : null, data };
}

/** A kind with `text`: the params must name exactly its placeholders. */
function paramsMismatch(kind: KindConfig, params: Record<string, string> | null): "missing_param" | "unknown_param" | undefined {
	if (!kind.text) return undefined;
	const wanted = placeholders(kind.text);
	const given = Object.keys(params ?? {});
	if (wanted.some((p) => !given.includes(p))) return "missing_param";
	if (given.some((p) => !wanted.includes(p))) return "unknown_param";
	return undefined;
}

/** false = bad; null = none. */
function checkParams(raw: unknown): Record<string, string> | null | false {
	if (raw === undefined || raw === null) return null;
	if (!isRecord(raw)) return false;
	const entries = Object.entries(raw);
	if (entries.length > PARAMS_MAX) return false;
	const out: Record<string, string> = {};
	for (const [k, v] of entries) {
		if (!PARAM_NAME.test(k) || typeof v !== "string" || v.length > PARAM_VALUE_MAX) return false;
		out[k] = v;
	}
	return entries.length ? out : null;
}

/** Checks one intent item; pushes the op, or returns why it is rejected. */
function parseItem(raw: unknown, config: NotifyConfig | undefined, now: number, ops: IntentOp[], full: boolean, staleMs: number): string | undefined {
	if (!isRecord(raw)) return "bad_item";
	if (raw.op === "presence") {
		if (!uidOk(raw.u)) return "bad_user";
		if (typeof raw.online !== "boolean") return "bad_item";
		// Unix ms (the contract); a value under 1e11 is unix seconds (older senders).
		if (typeof raw.at !== "number" || !Number.isSafeInteger(raw.at) || raw.at <= 0) return "bad_time";
		const at = raw.at < SECONDS_BELOW ? raw.at * 1000 : raw.at;
		if (at > now + HOUR_MS) return "bad_time";
		ops.push({ op: "presence", u: raw.u, online: raw.online, at, staleMs });
		return undefined;
	}
	if (raw.op === "prefs") {
		// Replaces the player's off set. Any valid kind name (a kind pushed later is covered too); `custom` sends ignore it.
		if (!uidOk(raw.u)) return "bad_user";
		if (!Array.isArray(raw.off)) return "bad_item";
		if (raw.off.some((k) => typeof k !== "string" || !KIND_PATTERN.test(k))) return "bad_kind";
		const off = [...new Set(raw.off as string[])].sort();
		if (off.length > PREFS_OFF_MAX) return "too_many";
		if (!revOk(raw.rev, now)) return "bad_rev";
		ops.push({ op: "prefs", u: raw.u, off, rev: raw.rev });
		return undefined;
	}
	if (raw.op !== "want" && raw.op !== "drop") return "bad_op";
	if (!uidOk(raw.u)) return "bad_user";
	if (typeof raw.k !== "string" || !KIND_PATTERN.test(raw.k)) return "bad_kind";
	const kind = config?.kinds[raw.k];
	if (!kind) return "unknown_kind";
	if (raw.key !== undefined && (typeof raw.key !== "string" || raw.key.length > KEY_MAX || /[\0-\x1f]/.test(raw.key))) return "bad_key";
	if (!revOk(raw.rev, now)) return "bad_rev";
	if (raw.op === "drop") {
		if (raw.why !== undefined && (typeof raw.why !== "string" || raw.why.length > 64)) return "bad_why";
		ops.push({ op: "drop", u: raw.u, k: raw.k, key: typeof raw.key === "string" ? raw.key : null, why: typeof raw.why === "string" ? raw.why : null, rev: raw.rev });
		return undefined;
	}
	if (full) return "full";
	if (raw.at !== undefined && !secondsOk(raw.at)) return "bad_time";
	if (raw.until !== undefined && !secondsOk(raw.until)) return "bad_time";
	const at = raw.at !== undefined ? (raw.at as number) * 1000 : now;
	const until = raw.until !== undefined ? (raw.until as number) * 1000 : Math.max(at, now) + DEFAULT_WINDOW_MS;
	if (until <= at || at > now + MAX_AHEAD_MS || until > now + MAX_AHEAD_MS) return "bad_time";
	const params = checkParams(raw.params);
	if (params === false) return "bad_params";
	const mismatch = paramsMismatch(kind, params);
	if (mismatch) return mismatch;
	if (raw.data !== undefined && (typeof raw.data !== "string" || Buffer.byteLength(raw.data, "utf8") > DATA_MAX_BYTES)) return "bad_data";
	let template: string | null = null;
	if (raw.template !== undefined) {
		if (!kind.allowTemplate) return "template_not_allowed";
		if (typeof raw.template !== "string" || !TEMPLATE.test(raw.template)) return "bad_template";
		template = raw.template;
	}
	const data = typeof raw.data === "string" && raw.data ? raw.data : null;
	// The signed launch data must fit Roblox's 200 bytes at the latest send time.
	if (tokenLength({ nid: "0000000000", kind: raw.k, userId: raw.u, t: Math.floor(until / 1000), data: data ?? "" }) > 200) return "too_long";
	ops.push({ op: "want", u: raw.u, k: raw.k, key: typeof raw.key === "string" ? raw.key : "", at, until, params, data, template, rev: raw.rev });
	return undefined;
}
