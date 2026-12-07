/**
 * Roblox Observability: matching Roblox's play sessions to ours, the sync (Open Cloud through a fake fetch), the routes,
 * the scope error, the 500-session split and erasure. All tokens and ids are made up.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { openSqlite } from "../src/fleet/db.ts";
import { matchSessions, readGameServer, readPlaySession, RobloxObservability, type OurSession, type RobloxSession } from "../src/server/roblox-observability.ts";
import { ADMIN, API, asJson, bearer, harness, post, T0, type Harness } from "./harness.ts";

const UNIVERSE = 5_550_002;
const PLACE = 7_770_002;
const OPEN_CLOUD = "fake-open-cloud-key-for-tests";
const VIEWER = 424_242;
const XT = { "x-typetorch": "1" };
const JOB = "1b5e6c1a-1111-4222-8333-444455556666";
const S = 1000;

const theirs = (id: string, startedAt: number, platform: string | null, extra: Partial<RobloxSession> = {}): RobloxSession => ({
	id,
	jobId: JOB,
	placeId: PLACE,
	placeVersion: 412,
	platform,
	os: null,
	startedAt,
	stoppedAt: null,
	durationMs: null,
	exitReason: "Ended",
	minFps: null,
	minFpsAt: null,
	memoryMb: null,
	memoryPct: null,
	deviceRamMb: null,
	clientVersion: null,
	...extra,
});
const ours = (sid: string, t0: number, dev: string | null, t1 = t0 + 600 * S): OurSession => ({ pid: `p-${sid}`, sid, job: JOB, t0, t1, dev });

describe("matchSessions", () => {
	test("one candidate each side: sure; device and time windows rule pairs out", () => {
		const m = matchSessions(
			[theirs("r-desk", T0, "Computer"), theirs("r-phone", T0 + 5 * S, "Phone"), theirs("r-late", T0 + 30 * 60 * S, "Phone"), theirs("r-other-job", T0, "Phone", { jobId: "other" })],
			[ours("s-desk", T0 + 20 * S, "desktop"), ours("s-phone", T0 + 40 * S, "phone")],
		);
		expect(m.map((x) => [x.session.id, x.ours?.sid ?? null, x.confidence])).toEqual([
			["r-desk", "s-desk", "sure"],
			["r-phone", "s-phone", "sure"],
			["r-late", null, null],
			["r-other-job", null, null],
		]);
	});

	test("ours may start up to 3 minutes after Roblox's start or a minute before; unknown devices fit any", () => {
		expect(matchSessions([theirs("r", T0, "Phone")], [ours("s", T0 + 179 * S, "unknown")])[0]?.confidence).toBe("sure");
		expect(matchSessions([theirs("r", T0, "Phone")], [ours("s", T0 + 181 * S, null)])[0]?.ours).toBeNull();
		expect(matchSessions([theirs("r", T0, "Phone")], [ours("s", T0 - 59 * S, "phone")])[0]?.ours?.sid).toBe("s");
		expect(matchSessions([theirs("r", T0, "Phone")], [ours("s", T0 - 61 * S, "phone")])[0]?.ours).toBeNull();
		expect(matchSessions([theirs("r", T0, "Phone")], [ours("s", T0, "desktop")])[0]?.ours).toBeNull();
	});

	test("two phones joining seconds apart: matched one to one but unsure; a clear gap is likely", () => {
		const close = matchSessions([theirs("r1", T0, "Phone"), theirs("r2", T0 + 4 * S, "Phone")], [ours("s1", T0 + 10 * S, "phone"), ours("s2", T0 + 12 * S, "phone")]);
		expect(close.map((x) => x.confidence)).toEqual(["unsure", "unsure"]);
		expect(new Set(close.map((x) => x.ours?.sid))).toEqual(new Set(["s1", "s2"]));
		const apart = matchSessions([theirs("r1", T0, "Phone"), theirs("r2", T0 + 90 * S, "Phone")], [ours("s1", T0 + 5 * S, "phone"), ours("s2", T0 + 95 * S, "phone")]);
		expect(apart.map((x) => [x.ours?.sid, x.confidence])).toEqual([
			["s1", "likely"],
			["s2", "likely"],
		]);
	});
});

describe("readers", () => {
	test("play sessions: enums as words or numbers, times parsed, bad ids dropped", () => {
		const s = readPlaySession({ playSessionId: "a1b2c3d4-0000-4000-8000-000000000001", jobId: JOB, placeId: String(PLACE), placeVersion: 412, platform: 1, exitReason: "Crashed", startedTime: "2026-10-09T12:00:00Z", stoppedTime: "2026-10-09T12:05:00Z", durationMilliseconds: "300000", minFps: 12.5, clientUsedMemoryMegabytes: 1800, clientDeviceRamMegabytes: 4096 });
		expect(s).toMatchObject({ platform: "Phone", exitReason: "Crashed", startedAt: T0, stoppedAt: T0 + 300 * S, durationMs: 300_000, minFps: 12.5, memoryMb: 1800, deviceRamMb: 4096, placeId: PLACE });
		expect(readPlaySession({ playSessionId: "bad id!", jobId: JOB, startedTime: "2026-10-09T12:00:00Z" })).toBeNull();
		expect(readPlaySession({ playSessionId: "a1", jobId: JOB })).toBeNull();
		expect(readGameServer({ jobId: JOB, status: 5, memoryUsageBytes: 104857600, frameRate: 59.9, serverRegion: "EU" })).toMatchObject({ status: "crashed", memoryMb: 100, frameRate: 59.9, region: "EU" });
	});
});

type Call = { url: string; body?: unknown };

function fakeRoblox(calls: Call[], state: { status: number; sessions: Record<string, unknown>[] }) {
	return (async (input: string | URL | Request, init?: RequestInit) => {
		const url = new URL(String(input));
		const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
		calls.push({ url: String(input), ...(body ? { body } : {}) });
		if (state.status !== 200) return new Response(JSON.stringify({ errors: [{ code: 0, message: "Scope not authorized." }] }), { status: state.status });
		if (/\/game-servers$/.test(url.pathname)) {
			return Response.json({ gameServers: [{ jobId: JOB, placeVersion: "412", status: "crashed", terminationTime: "2026-10-09T12:30:00Z", memoryUsageBytes: 2147483648, frameRate: 31, serverRegion: "Frankfurt" }], totalCount: 1 });
		}
		if (/\/play-sessions\/query$/.test(url.pathname)) return Response.json({ playSessions: state.sessions, totalCount: state.sessions.length });
		if (/\/client-sessions\/[^/]+\/logs$/.test(url.pathname)) {
			return Response.json({ clientLogs: [{ messageTimestampMs: String(T0 + 60 * S), sessionId: "x", severity: "Error", message: "PlayerScripts.Tutorial:58: attempt to index nil", stackTrace: "PlayerScripts.Tutorial:58" }] });
		}
		return new Response("{}", { status: 404 });
	}) as typeof fetch;
}

const session = (id: string, at: number, platform: string, extra: Record<string, unknown> = {}) => ({
	playSessionId: id,
	jobId: JOB,
	placeId: String(PLACE),
	placeVersion: 412,
	platform,
	os: platform === "Phone" ? "Android" : "Windows",
	startedTime: new Date(at).toISOString(),
	stoppedTime: new Date(at + 20 * 60 * S).toISOString(),
	durationMilliseconds: 20 * 60 * S,
	exitReason: "Ended",
	minFps: 24,
	clientUsedMemoryMegabytes: 1500,
	clientUsedMemoryPercentage: 37.5,
	clientDeviceRamMegabytes: 4000,
	...extra,
});
const R_DESK = "aaaaaaaa-0000-4000-8000-000000000001";
const R_PHONE = "aaaaaaaa-0000-4000-8000-000000000002";
const R_NOBODY = "aaaaaaaa-0000-4000-8000-000000000003";

describe("the sync and its routes", () => {
	let h: Harness;
	let viewer: Record<string, string>;
	const calls: Call[] = [];
	const state = { status: 200, sessions: [session(R_DESK, T0 + 10 * S, "Computer"), session(R_PHONE, T0 + 15 * S, "Phone", { exitReason: "Crashed", minFps: 9 }), session(R_NOBODY, T0 + 25 * 60 * S, "Tablet")] };
	beforeAll(async () => {
		h = await harness({ TYPETORCH_UNIVERSE_ID: String(UNIVERSE), OPENCLOUD_API_KEY: OPEN_CLOUD, TYPETORCH_WEB_VIEWERS: String(VIEWER) }, { fetch: fakeRoblox(calls, state) });
		h.setNow(T0);
		viewer = { cookie: `tt_session=${h.app.sessions.create({ kind: "roblox", userId: VIEWER, name: "Viewer" }, "web")}`, ...XT };
		expect((await h.call("/v1/fleet/heartbeat", post(API, { j: JOB, p: PLACE, pv: 412, n: 2 }))).status).toBe(202);
		const row = (pid: string, sid: string, t: number, dev: string, name = "join") => ({ v: 1, t, kind: "session", name, pid, sid, job: JOB, art: "a1", place: PLACE, dev });
		const events = [row("pDesk", "sDesk", T0 + 40 * S, "desktop"), row("pDesk", "sDesk", T0 + 15 * 60 * S, "desktop", "leave"), row("pPhone", "sPhone", T0 + 50 * S, "phone"), row("pPhone", "sPhone", T0 + 10 * 60 * S, "phone", "leave")];
		expect((await h.call("/v1/ingest", post(API, { events }))).status).toBe(202);
		await h.app.load();
		h.setNow(T0 + 30 * 60 * S);
		expect((await h.call("/v1/fleet/closing", post(API, { j: JOB }))).status).toBe(202);
		for (let i = 0; i < 50 && !(await asJson(await h.call("/v1/fleet/servers?gone=1", { headers: bearer(ADMIN) }))).servers.length; i++) await new Promise((r) => setTimeout(r, 10));
	});
	afterAll(() => h.close());
	const get = (path: string, init: RequestInit = { headers: bearer(ADMIN) }) => h.call(path, init);

	test("nothing before the server settled; the sync stores the status and matches the sessions", async () => {
		const early = await asJson(await h.call("/v1/roblox/observability/sync", { method: "POST", headers: bearer(ADMIN) }));
		expect(early).toMatchObject({ servers: 0, sessions: 0 });
		expect(calls.length).toBe(0);
		h.setNow(T0 + 40 * 60 * S);
		const done = await asJson(await h.call("/v1/roblox/observability/sync", { method: "POST", headers: bearer(ADMIN) }));
		expect(done).toMatchObject({ servers: 1, sessions: 3, matched: 2, state: { configured: true, error: null, servers: 1, sessions: 3, matched: 2 } });
		const list = new URL(calls.find((c) => c.url.includes("/game-servers"))!.url);
		expect(list.pathname).toBe(`/server-management/v1/universes/${UNIVERSE}/places/${PLACE}/versions/412/game-servers`);
		expect(list.searchParams.get("filter")).toBe(`jobId in ["${JOB}"]`);
		const query = calls.find((c) => c.url.includes("/play-sessions/query"))!;
		expect(query.body).toMatchObject({ jobIds: [JOB] });
		// A second sync leaves synced servers alone.
		const before = calls.length;
		expect(await asJson(await h.call("/v1/roblox/observability/sync", { method: "POST", headers: bearer(ADMIN) }))).toMatchObject({ servers: 0, sessions: 0 });
		expect(calls.length).toBe(before);
	});

	test("routes: server status, sessions by sid, sessions on a server; the web role reads them", async () => {
		const status = await asJson(await get(`/v1/roblox/servers/status?jobs=${JOB},unknown-job`));
		expect(status.servers[JOB]).toMatchObject({ status: "crashed", terminatedAt: "2026-10-09T12:30:00.000Z", memoryMb: 2048, frameRate: 31, region: "Frankfurt", sessions: 3, crashed: 1 });
		expect(status.servers["unknown-job"]).toBeUndefined();
		const mine = await asJson(await get("/v1/roblox/sessions?sids=sDesk,sPhone,sNone", { headers: viewer }));
		expect(mine.sessions.sDesk).toEqual([expect.objectContaining({ id: R_DESK, confidence: "sure", platform: "Computer", minFps: 24, memoryMb: 1500, deviceRamMb: 4000, exitReason: "Ended" })]);
		expect(mine.sessions.sPhone).toEqual([expect.objectContaining({ id: R_PHONE, exitReason: "Crashed", minFps: 9 })]);
		expect(mine.sessions.sNone).toBeUndefined();
		const onServer = await asJson(await get(`/v1/roblox/servers/${JOB}/sessions`));
		expect(onServer.sessions.map((s: { id: string; sid: string | null }) => [s.id, s.sid])).toEqual([
			[R_DESK, "sDesk"],
			[R_PHONE, "sPhone"],
			[R_NOBODY, null],
		]);
		for (const bad of ["/v1/roblox/sessions", "/v1/roblox/sessions?sids=a%20b", "/v1/roblox/servers/status?jobs="]) expect((await get(bad)).status).toBe(400);
		expect((await get("/v1/roblox/sessions?sids=sDesk", {})).status).toBe(401);
		expect((await h.call("/v1/roblox/observability/sync", { method: "POST", headers: viewer })).status).toBe(403);
	});

	test("client logs: read from Roblox for a stored session; sensitive:read only", async () => {
		const r = await asJson(await get(`/v1/roblox/sessions/${R_PHONE}/logs?severity=Error`));
		expect(r).toMatchObject({ sessionId: R_PHONE, jobId: JOB, placeId: PLACE, nextPageToken: null });
		expect(r.logs[0]).toMatchObject({ severity: "Error", message: "PlayerScripts.Tutorial:58: attempt to index nil", stack: "PlayerScripts.Tutorial:58" });
		const asked = new URL(calls.at(-1)!.url);
		expect(asked.pathname).toBe(`/server-management/v1/universes/${UNIVERSE}/places/${PLACE}/game-servers/${JOB}/client-sessions/${R_PHONE}/logs`);
		expect(asked.searchParams.get("filter")).toBe('severity == "Error"');
		expect((await get(`/v1/roblox/sessions/${R_PHONE}/logs`, { headers: viewer })).status).toBe(403);
		expect((await get("/v1/roblox/sessions/aaaaaaaa-0000-4000-8000-00000000ffff/logs")).status).toBe(404);
	});

	test("erasure takes the player off the matched sessions", async () => {
		expect((await h.call("/v1/erasure", post(ADMIN, { pids: ["pPhone"] }))).status).toBe(200);
		const mine = await asJson(await get("/v1/roblox/sessions?sids=sPhone,sDesk"));
		expect(mine.sessions.sPhone).toBeUndefined();
		expect(mine.sessions.sDesk).toHaveLength(1);
		const onServer = await asJson(await get(`/v1/roblox/servers/${JOB}/sessions`));
		expect(onServer.sessions.find((s: { id: string }) => s.id === R_PHONE)).toMatchObject({ sid: null, confidence: null, exitReason: "Crashed" });
	});
});

describe("OPENCLOUD_OBSERVABILITY_KEY", () => {
	test("a personal key for Roblox's servers and sessions; the group key keeps the rest", async () => {
		const keys: string[] = [];
		const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
			keys.push(new Headers(init?.headers).get("x-api-key") ?? "");
			return /\/game-servers$/.test(new URL(String(input)).pathname) ? Response.json({ gameServers: [] }) : Response.json({ playSessions: [], totalCount: 0 });
		}) as typeof fetch;
		const h = await harness({ TYPETORCH_UNIVERSE_ID: String(UNIVERSE), OPENCLOUD_API_KEY: "group-key-for-tests-0001", OPENCLOUD_OBSERVABILITY_KEY: "personal-key-for-tests-0001" }, { fetch: fetchFn });
		try {
			h.setNow(T0);
			expect((await h.call("/v1/fleet/heartbeat", post(API, { j: JOB, p: PLACE, pv: 412, n: 0 }))).status).toBe(202);
			h.setNow(T0 + 60_000);
			expect((await h.call("/v1/fleet/closing", post(API, { j: JOB }))).status).toBe(202);
			for (let i = 0; i < 50 && !(await asJson(await h.call("/v1/fleet/servers?gone=1", { headers: bearer(ADMIN) }))).servers.length; i++) await new Promise((r) => setTimeout(r, 10));
			h.setNow(T0 + 20 * 60_000);
			expect((await h.call("/v1/roblox/observability/sync", { method: "POST", headers: bearer(ADMIN) })).status).toBe(200);
			expect(keys.length).toBeGreaterThan(0);
			expect(new Set(keys)).toEqual(new Set(["personal-key-for-tests-0001"]));
		} finally {
			await h.close();
		}
	});
});

describe("the sync without the scope, and over 500 sessions", () => {
	async function store(fetchFn: typeof fetch, clock: () => number) {
		const db = await openSqlite(":memory:");
		await db.exec(
			"CREATE TABLE servers (job TEXT PRIMARY KEY, server_type TEXT, place_id INTEGER, place_version INTEGER, started_at INTEGER, first_seen INTEGER NOT NULL, closed_at INTEGER, lost_at INTEGER)",
		);
		const obs = await RobloxObservability.open(db, { apiKey: OPEN_CLOUD, universeId: UNIVERSE, fetch: fetchFn, clock });
		return { db, obs };
	}

	test("a 403 notes the missing scope, marks nothing tried, and waits an hour", async () => {
		const calls: Call[] = [];
		let now = T0;
		const { db, obs } = await store(fakeRoblox(calls, { status: 403, sessions: [] }), () => now);
		await db.run("INSERT INTO servers (job, place_id, place_version, started_at, first_seen, closed_at) VALUES (?, ?, 412, ?, ?, ?)", [JOB, PLACE, T0 - 3_600_000, T0 - 3_600_000, T0 - 600_000]);
		expect(await obs.sync()).toEqual({ servers: 0, sessions: 0, matched: 0 });
		expect((await obs.state()).error).toContain("universe:read");
		expect(await db.all("SELECT * FROM roblox_sync")).toEqual([]);
		const n = calls.length;
		now += 30 * 60_000;
		await obs.sync();
		expect(calls.length).toBe(n);
		now += 31 * 60_000;
		await obs.sync();
		expect(calls.length).toBeGreaterThan(n);
	});

	test("a batch over 500 sessions is split until each server's sessions fit", async () => {
		const calls: Call[] = [];
		const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
			const url = new URL(String(input));
			const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
			calls.push({ url: String(input), ...(body ? { body } : {}) });
			if (/\/game-servers$/.test(url.pathname)) return Response.json({ gameServers: [] });
			const jobs = body.jobIds as string[];
			return Response.json({ playSessions: jobs.length === 1 ? [{ ...session(`bbbbbbbb-0000-4000-8000-${jobs[0]!.slice(-12)}`, T0 - 3_000_000, "Phone"), jobId: jobs[0] }] : [], totalCount: jobs.length > 1 ? 600 : 1 });
		}) as typeof fetch;
		const { db, obs } = await store(fetchFn, () => T0);
		const jobs = Array.from({ length: 4 }, (_, i) => `cccccccc-0000-4000-8000-00000000000${i}`);
		for (const job of jobs) await db.run("INSERT INTO servers (job, place_id, place_version, started_at, first_seen, closed_at) VALUES (?, ?, 412, ?, ?, ?)", [job, PLACE, T0 - 3_600_000, T0 - 3_600_000, T0 - 600_000]);
		expect(await obs.sync()).toEqual({ servers: 0, sessions: 4, matched: 0 });
		const sizes = calls.filter((c) => c.body).map((c) => (c.body as { jobIds: string[] }).jobIds.length);
		expect(sizes).toEqual([4, 2, 1, 1, 2, 1, 1]);
		expect(Number((await db.first<{ n: number }>("SELECT COUNT(*) AS n FROM roblox_sync WHERE done = 1"))?.n)).toBe(4);
	});
});
