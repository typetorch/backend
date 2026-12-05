/**
 * A player's Roblox bans: GET /v1/players/<pid>/bans (Open Cloud user restrictions, through a fake fetch here): the
 * current ban and the history, owners vs viewers, the cache, the unconfigured and unlinked answers, Roblox refusing. All
 * tokens and ids are made up.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { forViewer, readBanLog, readBanState } from "../src/server/player-bans.ts";
import { ADMIN, API, T0, asJson, bearer, harness, post, type Harness } from "./harness.ts";

const UNIVERSE = 5_550_002;
const OPEN_CLOUD = "fake-open-cloud-key-for-ban-tests";
const BANNED = 4242;
const CLEAN = 4343;
const VIEWER = 8008;
const MOD = 9191;
const XT = { "x-typetorch": "1" };

type Call = { url: string; init?: RequestInit };

function fakeRoblox(calls: Call[], state: { status: number }) {
	return (async (input: string | URL | Request, init?: RequestInit) => {
		const url = new URL(String(input));
		calls.push({ url: String(input), ...(init ? { init } : {}) });
		if (state.status !== 200) return new Response(JSON.stringify({ message: "nope" }), { status: state.status });
		if (url.pathname === `/cloud/v2/universes/${UNIVERSE}/user-restrictions/${BANNED}`) {
			return Response.json({
				path: `universes/${UNIVERSE}/user-restrictions/${BANNED}`,
				updateTime: "2026-12-01T10:00:00Z",
				user: `users/${BANNED}`,
				gameJoinRestriction: { active: true, startTime: "2026-12-01T10:00:00Z", duration: "86400s", privateReason: "speed hack x3", displayReason: "Cheating", excludeAltAccounts: false, inherited: false },
			});
		}
		if (url.pathname === `/cloud/v2/universes/${UNIVERSE}/user-restrictions/${CLEAN}`) return new Response(JSON.stringify({ message: "not found" }), { status: 404 });
		if (url.pathname === `/cloud/v2/universes/${UNIVERSE}/user-restrictions:listLogs`) {
			if (url.searchParams.get("filter") !== `user == 'users/${BANNED}'`) return Response.json({ logs: [] });
			return Response.json({
				logs: [
					{ user: `users/${BANNED}`, moderator: { gameServerScript: {} }, createTime: "2026-11-20T08:00:00Z", active: true, startTime: "2026-11-20T08:00:00Z", duration: "3600s", privateReason: "anti-cheat: fly", displayReason: "Exploiting", restrictionType: { gameJoinRestriction: {} }, excludeAltAccounts: false },
					{ user: `users/${BANNED}`, place: "places/777", moderator: { robloxUser: `users/${MOD}` }, createTime: "2026-11-21T08:00:00Z", active: false, privateReason: "appeal ok", restrictionType: { gameJoinRestriction: {} } },
					{ user: `users/${BANNED}`, moderator: { robloxUser: `users/${MOD}` }, createTime: "2026-12-01T10:00:00Z", active: true, startTime: "2026-12-01T10:00:00Z", duration: "86400s", privateReason: "speed hack x3", displayReason: "Cheating", restrictionType: { gameJoinRestriction: {} }, excludeAltAccounts: true },
				],
				nextPageToken: "more",
			});
		}
		return new Response("{}", { status: 404 });
	}) as typeof fetch;
}

describe("player bans", () => {
	let h: Harness;
	let off: Harness;
	let viewer: Record<string, string>;
	const calls: Call[] = [];
	const state = { status: 200 };
	beforeAll(async () => {
		h = await harness({ TYPETORCH_UNIVERSE_ID: String(UNIVERSE), OPENCLOUD_API_KEY: OPEN_CLOUD, TYPETORCH_WEB_VIEWERS: String(VIEWER) }, { fetch: fakeRoblox(calls, state) });
		off = await harness({}, { fetch: fakeRoblox(calls, state) });
		const rows = [
			{ pid: "pBanned1", uid: BANNED, t: T0 },
			{ pid: "pClean1", uid: CLEAN, t: T0 },
		];
		expect((await h.call("/v1/identity", post(API, { identities: rows }))).status).toBe(202);
		expect((await off.call("/v1/identity", post(API, { identities: rows }))).status).toBe(202);
		viewer = { cookie: `tt_session=${h.app.sessions.create({ kind: "roblox", userId: VIEWER, name: "Viewer" }, "web")}`, ...XT };
	});
	afterAll(async () => {
		await h.close();
		await off.close();
	});
	const get = (path: string, init: RequestInit = { headers: bearer(ADMIN) }) => h.call(path, init);

	test("readers: duration, end, moderator kinds", () => {
		const s = readBanState({ updateTime: "2026-12-01T10:00:00Z", gameJoinRestriction: { active: true, startTime: "2026-12-01T10:00:00Z", duration: "86400s", displayReason: "x" } });
		expect(s).toMatchObject({ active: true, durationSeconds: 86400, ends: "2026-12-02T10:00:00.000Z", displayReason: "x", privateReason: null });
		expect(readBanState({ gameJoinRestriction: { active: true, startTime: "2026-12-01T10:00:00Z" } })?.ends).toBeNull();
		expect(readBanLog({ moderator: { gameServerScript: {} }, active: true }).by).toEqual({ kind: "script" });
		expect(readBanLog({ moderator: { robloxUser: "users/12" } }).by).toEqual({ kind: "user", uid: 12 });
		expect(readBanLog({ moderator: {}, place: "places/abc" })).toMatchObject({ by: { kind: "unknown" }, placeId: null });
	});

	test("gates and checks before Roblox is asked", async () => {
		const before = calls.length;
		expect((await get("/v1/players/pBanned1/bans", {})).status).toBe(401);
		expect((await get("/v1/players/pBanned1/bans", { headers: bearer(API) })).status).toBe(401);
		expect((await get("/v1/players/pBanned1/bans", { method: "POST", headers: bearer(ADMIN) })).status).toBe(405);
		expect((await get("/v1/players/bad%20pid/bans")).status).toBe(400);
		expect(await asJson(await get("/v1/players/pNobody1/bans"))).toMatchObject({ linked: false });
		expect(calls.length).toBe(before);
	});

	test("owner: current ban and history, newest first, with private reasons and who; cached", async () => {
		const r = await asJson(await get("/v1/players/pBanned1/bans"));
		expect(r).toMatchObject({ pid: "pBanned1", linked: true, configured: true, owner: true, uid: BANNED, more: true });
		expect(r.current).toEqual({ active: true, start: "2026-12-01T10:00:00.000Z", durationSeconds: 86400, ends: "2026-12-02T10:00:00.000Z", displayReason: "Cheating", privateReason: "speed hack x3", excludeAltAccounts: false, inherited: false, updated: "2026-12-01T10:00:00.000Z" });
		expect(r.history.map((x: { time: string }) => x.time)).toEqual(["2026-12-01T10:00:00.000Z", "2026-11-21T08:00:00.000Z", "2026-11-20T08:00:00.000Z"]);
		expect(r.history[0]).toMatchObject({ active: true, by: { kind: "user", uid: MOD }, privateReason: "speed hack x3", excludeAltAccounts: true, placeId: null });
		expect(r.history[1]).toMatchObject({ active: false, placeId: 777 });
		expect(r.history[2]).toMatchObject({ by: { kind: "script" }, durationSeconds: 3600 });
		const asked = calls.slice(-2).map((c) => new URL(c.url));
		expect(asked.every((u) => u.host === "apis.roblox.com")).toBe(true);
		expect((calls.at(-1)!.init?.headers as Record<string, string>)["x-api-key"]).toBe(OPEN_CLOUD);
		const n = calls.length;
		await get("/v1/players/pBanned1/bans");
		expect(calls.length).toBe(n);
		await get("/v1/players/pBanned1/bans?fresh=1");
		expect(calls.length).toBe(n + 2);
	});

	test("viewer: no private reasons, no moderator", async () => {
		const r = await asJson(await get("/v1/players/pBanned1/bans", { headers: viewer }));
		expect(r.owner).toBe(false);
		expect(r.current.displayReason).toBe("Cheating");
		expect("privateReason" in r.current).toBe(false);
		expect(JSON.stringify(r)).not.toContain("speed hack");
		expect(JSON.stringify(r)).not.toContain(String(MOD));
		expect(r.history.every((x: { by: { kind: string } }) => x.by.kind === "hidden")).toBe(true);
	});

	test("a player Roblox has no ban for", async () => {
		const r = await asJson(await get("/v1/players/pClean1/bans"));
		expect(r).toMatchObject({ linked: true, configured: true, current: null, history: [], more: false });
	});

	test("unconfigured: says so, never asks Roblox", async () => {
		const before = calls.length;
		expect(await asJson(await off.call("/v1/players/pBanned1/bans", { headers: bearer(ADMIN) }))).toMatchObject({ linked: true, uid: BANNED, configured: false });
		expect(calls.length).toBe(before);
	});

	test("Roblox refusing: a 502 that never carries the key", async () => {
		h.setNow(h.now() + 120_000);
		state.status = 403;
		const r = await get("/v1/players/pClean1/bans?fresh=1");
		expect(r.status).toBe(502);
		const body = await r.text();
		expect(body).toContain("universe.user-restriction:read");
		expect(body).not.toContain(OPEN_CLOUD);
		state.status = 200;
	});

	test("forViewer keeps the shape", () => {
		const v = forViewer({ uid: 1, current: null, history: [], more: false, readAt: "x" });
		expect(v).toEqual({ uid: 1, current: null, history: [], more: false, readAt: "x" });
	});
});
