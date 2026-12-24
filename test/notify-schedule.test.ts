/**
 * Roblox's opt-in check, scheduled sends (payload.scheduleTime) and the rollback cancel (plans/29, 2026-12-24), through
 * the notify service on in-memory SQLite with a fake Roblox that answers by endpoint and a pinned clock:
 *
 *   GET  /cloud/v2/notification-opt-in        the opt-in check (before a send, and the sweep that fills the opt-in list)
 *   POST /cloud/v2/users/{id}/notifications   the send, with payload.scheduleTime for a `schedule: true` kind
 *   POST /cloud/v2/notifications/{id}:cancel  a rollback's cancel
 *   GET  /cloud/v2/notifications?filter=...   a player's scheduled list
 */
import { afterEach, describe, expect, test } from "bun:test";
import { listFilter, NotifyCloud } from "../src/notify/cloud.ts";
import { ConfigError, validateConfig } from "../src/notify/config.ts";
import { NotifyService } from "../src/notify/routes.ts";
import { CANCEL_TRIES, MUTE_MS, OPTIN_RECHECK_MS } from "../src/notify/sender.ts";
import { DUE_SET } from "../src/notify/store.ts";

const T0 = Date.UTC(2026, 11, 24, 12, 0, 0);
const HOUR = 3_600_000;
const DAY = 86_400_000;
const KEY = "k".repeat(43);
const OPEN_CLOUD = "fake-open-cloud-key-for-tests-000";
const UNIVERSE = 4242;

const CONFIG = {
	dailyCap: 3,
	kinds: {
		gift: { template: "msg-gift", priority: 10, repeat: "per_key", send: "asap" },
		later: { template: "msg-later", priority: 20, repeat: "per_key", send: "preferred_hour", schedule: true },
		update: { template: "msg-update", priority: 30, repeat: "per_key", send: "preferred_hour", schedule: true, release: { branch: "prod", on: ["deploy", "promote"], delayMinutes: 10 } },
	},
};

type Answer = { status: number; body?: unknown };
interface Call {
	method: string;
	url: string;
	body: Record<string, any> | null;
}

/** A fake Roblox: each endpoint has its own answer queue (default: a 200 that fits the endpoint). */
function fakeRoblox() {
	const calls: Call[] = [];
	const q = { send: [] as Answer[], optin: [] as Answer[], cancel: [] as Answer[], list: [] as Answer[] };
	/** Per-user opt-in when the optin queue is empty (default opted in). */
	const optedIn = new Map<number, boolean>();
	/** Cancel answers for one Roblox id (before the shared queue). */
	const cancelFor = new Map<string, Answer[]>();
	let ids = 0;
	const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
		const url = String(input);
		const method = init?.method ?? "GET";
		calls.push({ method, url, body: init?.body ? (JSON.parse(String(init.body)) as Record<string, any>) : null });
		let a: Answer | undefined;
		if (url.includes("/notification-opt-in?")) {
			const uid = Number(/user=users\/(\d+)/.exec(url)?.[1]);
			a = q.optin.shift() ?? { status: 200, body: { isOptedIn: optedIn.get(uid) ?? true } };
		} else if (url.endsWith(":cancel")) a = cancelFor.get(/notifications\/([^:]+):cancel$/.exec(url)?.[1] ?? "")?.shift() ?? q.cancel.shift() ?? { status: 200, body: {} };
		else if (method === "GET") a = q.list.shift() ?? { status: 200, body: { notifications: [] } };
		else a = q.send.shift() ?? { status: 200, body: { path: "users/1/notifications/x", id: `0000-${++ids}` } };
		return new Response(JSON.stringify(a.body ?? {}), { status: a.status });
	}) as typeof fetch;
	const of = (kind: "send" | "optin" | "cancel" | "list") =>
		calls.filter((c) => (kind === "optin" ? c.url.includes("/notification-opt-in?") : kind === "cancel" ? c.url.endsWith(":cancel") : kind === "list" ? c.method === "GET" && !c.url.includes("opt-in") : c.method === "POST" && !c.url.endsWith(":cancel")));
	return { calls, q, optedIn, cancelFor, of, fetch: fetchImpl };
}

const open: NotifyService[] = [];
afterEach(async () => {
	for (const s of open.splice(0)) await s.close();
});

async function setup(o: { optinCheck?: boolean; dryRun?: boolean; hoursOf?: (uids: number[]) => Promise<Map<number, number[]>> } = {}) {
	const t = { now: T0 };
	const sw = { enabled: true, dryRun: o.dryRun ?? false };
	const rows: Record<string, any>[] = [];
	const logs: string[] = [];
	const roblox = fakeRoblox();
	const svc = await NotifyService.open({
		fleetDb: ":memory:",
		dataDir: "/nonexistent-tt-notify-test",
		envKey: KEY,
		apiKey: OPEN_CLOUD,
		universeId: UNIVERSE,
		optinCheck: o.optinCheck ?? true,
		...(o.hoursOf ? { hoursOf: o.hoursOf } : {}),
		switches: { enabled: () => sw.enabled, dryRun: () => sw.dryRun, rate: () => 50, clock: () => "rolling24", kindEnabled: () => true, presenceStaleHours: () => 6 },
		stopKind: () => {},
		stopAll: () => {
			sw.enabled = false;
		},
		pidOf: async (u) => `pid-${u}`,
		publish: async (r) => {
			rows.push(...r);
			return "published";
		},
		clock: () => t.now,
		random: () => 0.5,
		fetch: roblox.fetch,
		sleep: async (ms) => void (t.now += ms),
		log: (line) => void logs.push(line),
	});
	open.push(svc);
	expect((await svc.putConfig(CONFIG, "test")).status).toBe(200);
	let rev = 1;
	const want = (u: number, k: string, key = "a") => svc.intents({ v: 1, items: [{ op: "want", u, k, key, rev: rev++ }] });
	/** A player who left a day ago (seen, offline, quiet over), starting sessions at `hour` UTC. */
	const seen = async (u: number, hour?: number) => {
		const items: Record<string, unknown>[] = [];
		if (hour !== undefined) items.push({ op: "presence", u, online: true, at: Date.UTC(2026, 11, 23, hour, 0, 0) });
		items.push({ op: "presence", u, online: false, at: T0 - 2 * HOUR });
		expect((await svc.intents({ v: 1, items })).body).toMatchObject({ rejected: [] });
	};
	const named = (name: string) => rows.filter((r) => r.name === name).map((r) => ({ pid: r.pid, ...JSON.parse(r.props) }));
	return { svc, t, sw, rows, logs, roblox, want, seen, named };
}

describe("the opt-in check", () => {
	test("not opted in: no send, cancelled not_opted_in, asked again in a day (no 7-day guess), optin_checked once", async () => {
		const s = await setup();
		s.roblox.optedIn.set(9, false);
		await s.want(9, "gift");
		await s.svc.planTick();
		await s.svc.sendTick();
		expect(s.roblox.of("optin")).toHaveLength(1);
		expect(s.roblox.of("optin")[0]?.url).toBe(`https://apis.roblox.com/cloud/v2/notification-opt-in?user=users/9&universe=universes/${UNIVERSE}`);
		expect(s.roblox.of("send")).toHaveLength(0);
		const nid = s.named("planned")[0].nid;
		expect(await s.svc.store.send(nid)).toMatchObject({ status: "cancelled", code: "not_opted_in" });
		const u = await s.svc.store.user(9);
		expect([u?.optin, u?.optin_via, Number(u?.mute_until)]).toEqual(["not_subscribed", "check", s.t.now + OPTIN_RECHECK_MS]);
		expect(s.named("optin_checked")).toEqual([{ pid: "pid-9", state: "not_subscribed" }]);
		expect(s.named("skipped")).toContainEqual({ pid: "pid-9", k: "gift", why: "not_opted_in" });
		expect((await s.svc.store.intent(9, "gift", "a"))?.status).toBe("pending");
		// A day later they opted in: asked again, then sent; the mute is gone.
		s.roblox.optedIn.set(9, true);
		s.t.now += OPTIN_RECHECK_MS + 1000;
		await s.svc.planTick();
		await s.svc.sendTick();
		expect(s.roblox.of("optin")).toHaveLength(2);
		expect(s.roblox.of("send")).toHaveLength(1);
		expect((await s.svc.store.user(9))?.optin).toBe("subscribed");
		expect(s.named("optin_checked").map((r) => r.state)).toEqual(["not_subscribed", "subscribed"]);
		// Already learned from the check: no optin_inferred row for the send.
		expect(s.named("optin_inferred")).toEqual([]);
		expect((await s.svc.status()).body.optinCheck).toMatchObject({ on: true, scope: "ok" });
	});

	test("a fresh check is trusted for a day: the next send doesn't ask again", async () => {
		const s = await setup();
		await s.want(5, "gift", "a");
		await s.svc.planTick();
		await s.svc.sendTick();
		s.t.now += 2 * HOUR;
		await s.want(5, "gift", "b");
		await s.svc.planTick();
		await s.svc.sendTick();
		expect(s.roblox.of("send")).toHaveLength(2);
		expect(s.roblox.of("optin")).toHaveLength(1);
	});

	test("the key lacks the scope: one warning, the send's answer decides (the old 7-day mute), status shows it", async () => {
		const s = await setup();
		s.roblox.q.optin.push({ status: 403, body: { code: "PERMISSION_DENIED", message: "Insufficient scope" } });
		s.roblox.q.send.push({ status: 400, body: { code: "FAILED_PRECONDITION", message: "User 9 is not opted in to receive notifications for your experience 4242." } });
		await s.want(9, "gift");
		await s.svc.planTick();
		await s.svc.sendTick();
		expect(s.roblox.of("send")).toHaveLength(1);
		const u = await s.svc.store.user(9);
		expect([u?.optin, u?.optin_via, Number(u?.mute_until)]).toEqual(["not_subscribed", "inferred", s.t.now + MUTE_MS]);
		expect(s.logs.filter((l) => l.startsWith("warning: notify opt-in check refused"))).toHaveLength(1);
		const status = (await s.svc.status()).body as Record<string, any>;
		expect(status.optinCheck).toMatchObject({ on: true, scope: "missing", error: "HTTP 403: Insufficient scope" });
		// Skipped for an hour: another send doesn't ask (and doesn't warn) again.
		await s.want(10, "gift");
		await s.svc.planTick();
		await s.svc.sendTick();
		expect(s.roblox.of("optin")).toHaveLength(1);
		expect(s.roblox.of("send")).toHaveLength(2);
		expect(s.logs.filter((l) => l.startsWith("warning:"))).toHaveLength(1);
	});

	test("off (optinCheck false): never asked", async () => {
		const s = await setup({ optinCheck: false });
		await s.seen(3);
		await s.want(3, "gift");
		await s.svc.planTick();
		await s.svc.sendTick();
		expect(s.roblox.of("optin")).toHaveLength(0);
		expect(s.roblox.of("send")).toHaveLength(1);
		expect(s.named("optin_inferred")).toEqual([{ pid: "pid-3", state: "subscribed" }]);
	});

	test("the sweep fills the opt-in list from Roblox (players seen in 30 days, a few a tick), optinVia check", async () => {
		const s = await setup();
		for (const u of [21, 22, 23]) await s.seen(u);
		s.roblox.optedIn.set(22, false);
		await s.svc.planTick();
		expect(s.roblox.of("optin").map((c) => /users\/(\d+)/.exec(c.url)?.[1]).sort()).toEqual(["21", "22", "23"]);
		const view = await s.svc.usersView("subscribed", { limit: 10 });
		expect(view.users.map((u) => [u.userId, u.optinVia]).sort()).toEqual([
			[21, "check"],
			[23, "check"],
		]);
		expect(view.counts).toMatchObject({ subscribed: 2, notSubscribed: 1 });
		// Checked a moment ago: the next tick asks nobody.
		await s.svc.planTick();
		expect(s.roblox.of("optin")).toHaveLength(3);
		// A week later, again.
		s.t.now += 7 * DAY + 1000;
		await s.svc.planTick();
		expect(s.roblox.of("optin")).toHaveLength(6);
	});
});

describe("scheduled sends", () => {
	test("a schedule kind goes to Roblox now with scheduleTime = the player's hour; `scheduled`, then `sent` once it passes", async () => {
		const s = await setup();
		await s.seen(7, 18);
		await s.want(7, "later");
		await s.svc.planTick();
		await s.svc.sendTick();
		const [send] = s.roblox.of("send");
		const at = Date.UTC(2026, 11, 24, 18, 0, 0);
		expect(send?.body?.payload).toMatchObject({ message_id: "msg-later", scheduleTime: new Date(at).toISOString() });
		const nid = s.named("planned")[0].nid;
		expect(await s.svc.store.send(nid)).toMatchObject({ status: "scheduled", handoff: 1, roblox_id: "0000-1", sent_at: at });
		expect(s.named("sent")).toEqual([{ pid: "pid-7", nid, k: "later", try: 1, roblox_id: "0000-1", category: "later", scheduled: at / 1000 }]);
		expect((await s.svc.store.intent(7, "later", "a"))?.status).toBe("sent");
		expect(((await s.svc.status()).body as Record<string, any>).scheduled).toMatchObject({ pending: 1, cancelQueue: 0, off: null });
		// The time passes: reconciled to `sent`.
		s.t.now = at + 1000;
		await s.svc.planTick();
		expect((await s.svc.store.send(nid))?.status).toBe("sent");
	});

	test("an asap kind or a time under 2 minutes away is a plain send (no scheduleTime)", async () => {
		const s = await setup();
		await s.seen(8, 12);
		await s.want(8, "later");
		await s.svc.planTick();
		await s.svc.sendTick();
		expect(s.roblox.of("send")[0]?.body?.payload.scheduleTime).toBeUndefined();
	});

	test("Roblox's cap: a 4th pending one for the player waits for its time instead", async () => {
		const s = await setup();
		await s.seen(7, 18);
		for (const key of ["a", "b", "c", "d"]) {
			await s.want(7, "later", key);
			await s.svc.planTick();
			await s.svc.sendTick();
			// The caps would hold the 2nd: lift them (this test is about Roblox's pending cap).
			await s.svc.db.run("UPDATE notify_sends SET sent_at = 0 WHERE status = 'scheduled'");
		}
		expect(s.roblox.of("send").map((c) => Boolean(c.body?.payload.scheduleTime))).toEqual([true, true, true]);
		const planned = s.named("planned").map((r) => r.nid);
		const fourth = await s.svc.store.send(planned[3]);
		expect(fourth).toMatchObject({ status: "planned", handoff: 0 });
		expect(await s.svc.durable.zcount(DUE_SET, Number(fourth?.planned_at), Number(fourth?.planned_at))).toBe(1);
	});

	test("Roblox refuses scheduling: handoffs stop for 6 h (status says why), this one waits for its time", async () => {
		const s = await setup();
		s.roblox.q.send.push({ status: 400, body: { code: "FAILED_PRECONDITION", message: "Notification scheduling is not enabled." } });
		await s.seen(7, 18);
		await s.want(7, "later");
		await s.svc.planTick();
		await s.svc.sendTick();
		const nid = s.named("planned")[0].nid;
		expect(await s.svc.store.send(nid)).toMatchObject({ status: "planned", handoff: 0 });
		expect(((await s.svc.status()).body as Record<string, any>).scheduled.off).toMatchObject({ why: "Notification scheduling is not enabled." });
		// At its time it goes the old way.
		s.t.now = Date.UTC(2026, 11, 24, 18, 0, 0) + 1000;
		await s.svc.sendTick();
		expect(s.roblox.of("send")).toHaveLength(2);
		expect(s.roblox.of("send")[1]?.body?.payload.scheduleTime).toBeUndefined();
		expect((await s.svc.store.send(nid))?.status).toBe("sent");
	});

	test("one player's pending cap refused by Roblox: only that send waits, handoffs stay on", async () => {
		const s = await setup();
		s.roblox.q.send.push({ status: 400, body: { code: "FAILED_PRECONDITION", message: "User has too many pending notifications." } });
		await s.seen(7, 18);
		await s.want(7, "later");
		await s.svc.planTick();
		await s.svc.sendTick();
		expect(await s.svc.store.send(s.named("planned")[0].nid)).toMatchObject({ status: "planned", handoff: 0 });
		expect(((await s.svc.status()).body as Record<string, any>).scheduled.off).toBeNull();
	});

	test("dry run: a handoff isn't rehearsed early; it waits for its time", async () => {
		const s = await setup({ dryRun: true });
		await s.seen(7, 18);
		await s.want(7, "later");
		await s.svc.planTick();
		await s.svc.sendTick();
		expect(s.roblox.calls).toHaveLength(0);
		expect(await s.svc.store.send(s.named("planned")[0].nid)).toMatchObject({ status: "planned", handoff: 0 });
	});

	test("GET /v1/notify/scheduled: ours, and Roblox's list (the filter has no spaces)", async () => {
		const s = await setup();
		await s.seen(7, 18);
		await s.want(7, "later");
		await s.svc.planTick();
		await s.svc.sendTick();
		s.roblox.q.list.push({ status: 200, body: { notifications: [{ path: "notifications/0000-1", id: "0000-1", user: "users/7", universe: "universes/4242", payload: { messageId: "msg-later" }, scheduleTime: "2026-12-24T18:00:00Z", state: "Scheduled" }], nextPageToken: "" } });
		const view = await s.svc.scheduledView(7);
		expect((view.ours as Record<string, unknown>[]).map((x) => [x.kind, x.status, x.robloxId, x.scheduled])).toEqual([["later", "scheduled", "0000-1", true]]);
		expect(view.roblox).toEqual({ items: [{ id: "0000-1", scheduleTime: "2026-12-24T18:00:00Z", state: "Scheduled", messageId: "msg-later" }] });
		const list = s.roblox.of("list")[0];
		expect(decodeURIComponent(new URL(list?.url as string).searchParams.get("filter") as string)).toBe(listFilter(UNIVERSE, 7));
		expect(listFilter(UNIVERSE, 7)).toBe('universe=="universes/4242"&&user=="users/7"&&state==Scheduled');
	});
});

describe("releases and the rollback cancel", () => {
	async function released(hoursOf?: (uids: number[]) => Promise<Map<number, number[]>>) {
		const s = await setup(hoursOf ? { hoursOf } : {});
		await s.seen(31, 18);
		await s.seen(32, 20);
		await s.seen(33, 19);
		s.roblox.optedIn.set(33, false);
		await s.svc.planTick();
		const out = await s.svc.onDeploy({ seq: 51, branch: "prod", artifact: "build-a", kind: "deploy", from: "build-0" });
		return { s, out };
	}

	test("a deploy fans out the release kind (opted-out players left out), once per release", async () => {
		const { s, out } = await released();
		expect(out.fanned).toEqual([{ kind: "update", intents: 2 }]);
		expect((await s.svc.store.intent(31, "update", "rel:51"))?.status).toBe("pending");
		expect(await s.svc.store.intent(33, "update", "rel:51")).toBeUndefined();
		// The same release mark again (a retry): nothing new.
		expect((await s.svc.onDeploy({ seq: 51, branch: "prod", artifact: "build-a", kind: "deploy", from: "build-0" })).fanned).toEqual([]);
		// Another branch, a resign: nothing.
		expect((await s.svc.onDeploy({ seq: 52, branch: "staging", artifact: "build-b", kind: "deploy", from: null })).fanned).toEqual([]);
		expect((await s.svc.onDeploy({ seq: 53, branch: "prod", artifact: "build-a", kind: "resign", from: "build-a" })).fanned).toEqual([]);
		// The window opens after delayMinutes: then each player is handed to Roblox at their hour.
		await s.svc.planTick();
		expect(s.named("planned").filter((r) => r.k === "update")).toHaveLength(0);
		s.t.now += 11 * 60_000;
		await s.svc.planTick();
		await s.svc.sendTick();
		const times = s.roblox.of("send").map((c) => c.body?.payload.scheduleTime).sort();
		expect(times).toEqual(["2026-12-24T18:00:00.000Z", "2026-12-24T20:00:00.000Z"]);
	});

	test("a rollback cancels on Roblox what the release scheduled, drops what's pending, counts it in status", async () => {
		const { s } = await released();
		s.t.now += 11 * 60_000;
		// 31 is handed off (scheduled with Roblox); 32 comes online, so their intent stays pending.
		await s.svc.intents({ v: 1, items: [{ op: "presence", u: 32, online: true, at: s.t.now }] });
		await s.svc.planTick();
		await s.svc.sendTick();
		expect(s.roblox.of("send")).toHaveLength(1);
		const nid = s.named("planned").find((r) => r.k === "update" && r.pid === "pid-31")?.nid;
		expect((await s.svc.store.send(nid))?.status).toBe("scheduled");
		// A rollback away from another build cancels nothing.
		expect((await s.svc.onDeploy({ seq: 54, branch: "prod", artifact: "build-0", kind: "rollback", from: "build-z" })).cancelled).toEqual([]);
		// The auto-rollback away from build-a.
		const out = await s.svc.onDeploy({ seq: 55, branch: "prod", artifact: "build-0", kind: "rollback", from: "build-a" });
		expect(out.cancelled).toEqual([{ seq: 51, kind: "update", intents: 1, sends: 0, queued: 1 }]);
		await s.svc.sendTick();
		const cancel = s.roblox.of("cancel");
		expect(cancel.map((c) => [c.method, c.url])).toEqual([["POST", "https://apis.roblox.com/cloud/v2/notifications/0000-1:cancel"]]);
		expect(await s.svc.store.send(nid)).toMatchObject({ status: "cancelled", code: "rollback" });
		expect((await s.svc.store.intent(32, "update", "rel:51"))?.status).toBe("dropped");
		expect(s.named("cancelled")).toEqual([{ pid: "pid-31", nid, k: "update", why: "rollback" }]);
		const status = (await s.svc.status()).body as Record<string, any>;
		expect(status.releases[0]).toMatchObject({ seq: 51, kind: "update", branch: "prod", artifact: "build-a", intents: 2, cancelWhy: "rollback", cancelledIntents: 1, cancelledSends: 1, cancelQueued: 0, cancelFailed: 0 });
		expect(status.scheduled).toMatchObject({ pending: 0, cancelQueue: 0 });
		// Nothing goes for the rolled-back release later.
		s.t.now += 2 * DAY;
		await s.svc.planTick();
		await s.svc.sendTick();
		expect(s.roblox.of("send")).toHaveLength(1);
	});

	test("a release still waiting here (not handed off) is cancelled locally, no Roblox call", async () => {
		const { s } = await released();
		s.t.now += 11 * 60_000;
		// Both refused (the sender's workers post in parallel, so both were in flight before the first answer).
		for (let i = 0; i < 2; i++) s.roblox.q.send.push({ status: 400, body: { code: "FAILED_PRECONDITION", message: "Notification scheduling is not enabled." } });
		await s.svc.planTick();
		await s.svc.sendTick();
		const out = await s.svc.onDeploy({ seq: 56, branch: "prod", artifact: "build-0", kind: "rollback", from: "build-a" });
		expect(out.cancelled[0]).toMatchObject({ sends: 2, queued: 0 });
		await s.svc.sendTick();
		expect(s.roblox.of("cancel")).toHaveLength(0);
		expect(s.named("cancelled").map((r) => r.why)).toEqual(["rollback", "rollback"]);
	});

	test("cancel retries: a 503 is tried again; a refusal CANCEL_TRIES times is an alert and counted", async () => {
		const { s } = await released();
		s.t.now += 11 * 60_000;
		await s.svc.planTick();
		await s.svc.sendTick();
		expect(s.roblox.of("send")).toHaveLength(2);
		const second = [{ status: 503 }, ...Array.from({ length: CANCEL_TRIES - 1 }, () => ({ status: 403, body: { code: "PERMISSION_DENIED", message: "no write scope" } }))];
		s.roblox.cancelFor.set("0000-2", second);
		await s.svc.onDeploy({ seq: 57, branch: "prod", artifact: "build-0", kind: "rollback", from: "build-a" });
		for (let i = 0; i < 12; i++) {
			await s.svc.sendTick();
			s.t.now += 5 * 60_000;
		}
		const sends = await s.svc.db.all<{ status: string; code: string | null }>("SELECT status, code FROM notify_sends WHERE kind = 'update' ORDER BY nid");
		expect(sends.map((x) => `${x.status}/${x.code}`).sort()).toEqual(["cancelled/rollback", "scheduled/cancel_failed"]);
		expect(s.logs.some((l) => l.startsWith("alert: notify could not cancel a scheduled notification"))).toBe(true);
		const status = (await s.svc.status()).body as Record<string, any>;
		expect(status.releases[0]).toMatchObject({ cancelledSends: 1, cancelFailed: 1, cancelQueued: 0 });
	});

	test("paused after a bad deploy: the rollback's cancels still go to Roblox", async () => {
		const { s } = await released();
		s.t.now += 11 * 60_000;
		await s.svc.planTick();
		await s.svc.sendTick();
		expect(s.roblox.of("send")).toHaveLength(2);
		s.sw.enabled = false;
		await s.svc.onDeploy({ seq: 59, branch: "prod", artifact: "build-0", kind: "rollback", from: "build-a" });
		await s.svc.sendTick();
		expect(s.roblox.of("cancel")).toHaveLength(2);
		expect(((await s.svc.status()).body as Record<string, any>).releases[0]).toMatchObject({ cancelledSends: 2, cancelQueued: 0 });
	});

	test("a cancel whose time already passed: not cancelled (delivered), no longer waiting", async () => {
		const { s } = await released();
		s.t.now += 11 * 60_000;
		await s.svc.planTick();
		await s.svc.sendTick();
		s.roblox.q.cancel.push({ status: 503 }, { status: 503 });
		await s.svc.onDeploy({ seq: 61, branch: "prod", artifact: "build-0", kind: "rollback", from: "build-a" });
		await s.svc.sendTick();
		s.t.now += 2 * DAY;
		await s.svc.sendTick();
		expect(((await s.svc.status()).body as Record<string, any>).releases[0]).toMatchObject({ cancelledSends: 0, cancelFailed: 2, cancelQueued: 0 });
	});

	test("Roblox no longer has it (404): recorded as gone, not counted as cancelled", async () => {
		const { s } = await released();
		s.t.now += 11 * 60_000;
		await s.svc.planTick();
		await s.svc.sendTick();
		s.roblox.q.cancel.push({ status: 404, body: { code: "NOT_FOUND", message: "Notification not found" } });
		await s.svc.onDeploy({ seq: 58, branch: "prod", artifact: "build-0", kind: "rollback", from: "build-a" });
		await s.svc.sendTick();
		const sends = await s.svc.db.all<{ status: string; code: string | null }>("SELECT status, code FROM notify_sends WHERE kind = 'update'");
		expect(sends.map((x) => `${x.status}/${x.code}`).sort()).toEqual(["cancelled/cancel_gone", "cancelled/rollback"]);
		expect(((await s.svc.status()).body as Record<string, any>).releases[0]).toMatchObject({ cancelledSends: 1 });
	});

	test("players with few presence hours get theirs from the analytics", async () => {
		const asked: number[][] = [];
		const s = await setup({
			hoursOf: async (uids) => {
				asked.push(uids);
				return new Map([[41, [21, 21, 3]]]);
			},
		});
		// One session seen by presence (18 h): too few, the analytics' three win.
		await s.seen(41, 18);
		await s.svc.onDeploy({ seq: 60, branch: "prod", artifact: "build-a", kind: "promote", from: "build-0" });
		expect(asked).toEqual([[41]]);
		expect(JSON.parse((await s.svc.store.user(41))?.hours ?? "[]")).toEqual([21, 21, 3]);
		s.t.now += 11 * 60_000;
		await s.svc.planTick();
		await s.svc.sendTick();
		expect(s.roblox.of("send")[0]?.body?.payload.scheduleTime).toBe("2026-12-24T21:00:00.000Z");
	});
});

describe("config", () => {
	const kinds = (k: Record<string, unknown>) => ({ kinds: { update: { template: "m", repeat: "per_key", ...k } } });
	test("schedule and release: defaults and refusals", () => {
		expect(validateConfig(kinds({ schedule: true, release: { branch: "prod" } })).kinds.update).toMatchObject({ schedule: true, release: { branch: "prod", on: ["promote"], seenWithinDays: 30, delayMinutes: 10, windowHours: 48 } });
		expect(() => validateConfig(kinds({ schedule: "yes" }))).toThrow(ConfigError);
		expect(() => validateConfig(kinds({ release: { branch: "prod", on: ["rollback"] } }))).toThrow("release.on");
		expect(() => validateConfig(kinds({ release: { branch: "bad branch" } }))).toThrow("branch");
		expect(() => validateConfig(kinds({ release: { branch: "prod", extra: 1 } }))).toThrow("unknown field");
		expect(() => validateConfig({ kinds: { update: { template: "m", repeat: "once_ever", release: { branch: "prod" } } } })).toThrow("per_key");
		expect(() => validateConfig(kinds({ text: "hi {name}", release: { branch: "prod" } }))).toThrow("placeholders");
	});
});

describe("NotifyCloud", () => {
	test("cancel: an id that isn't Roblox's never reaches the network; list reads every page", async () => {
		const calls: string[] = [];
		const pages = [
			{ notifications: [{ id: "a-1", scheduleTime: "2026-12-25T10:00:00Z", state: "Scheduled", payload: { messageId: "m" } }], nextPageToken: "p2" },
			{ notifications: [{ id: "a-2", state: "Scheduled" }, { bad: true }], nextPageToken: "" },
		];
		const cloud = new NotifyCloud({
			apiKey: () => OPEN_CLOUD,
			universeId: () => UNIVERSE,
			clock: () => T0,
			fetch: (async (url: string | URL | Request) => {
				calls.push(String(url));
				return new Response(JSON.stringify(pages.shift() ?? {}), { status: 200 });
			}) as typeof fetch,
		});
		expect(await cloud.cancel("../users/1")).toMatchObject({ gone: true, http: 0 });
		expect(calls).toHaveLength(0);
		const r = await cloud.list(7);
		expect(r).toEqual({ items: [{ id: "a-1", scheduleTime: "2026-12-25T10:00:00Z", state: "Scheduled", messageId: "m" }, { id: "a-2", scheduleTime: null, state: "Scheduled", messageId: null }] });
		expect(calls[1]).toContain("pageToken=p2");
	});
});
