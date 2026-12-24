/**
 * Roblox crash dumps (server/crash-dumps.ts): reading Roblox's Experimental answers loosely, tying a dump to the fleet's
 * server and build, the sync through a fake Open Cloud (dedupe, full dumps, the alert, 403 / 404), and the routes. All
 * keys and ids are made up.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { openSqlite } from "../src/fleet/db.ts";
import { chooseServer, CrashDumps, DETAIL_MAX_BYTES, jobIdIn, readListedDump, storableDetail, type FleetServer } from "../src/server/crash-dumps.ts";
import { ADMIN, API, asJson, bearer, harness, post, T0, type Harness } from "./harness.ts";

const UNIVERSE = 5_550_003;
const PLACE = 7_770_003;
const KEY = "fake-open-cloud-key-for-tests-crash";
const VIEWER = 434_343;
const XT = { "x-typetorch": "1" };
const S = 1000;
const job = (n: number) => `dddddddd-0000-4000-8000-00000000000${n}`;

describe("readers", () => {
	test("a listed dump: the documented names, a few others, epoch times, bad ids dropped, unknown fields kept", () => {
		expect(readListedDump({ dump_id: "d-1", engine_version: "0.700.0.1", place_id: PLACE, place_version: 12, server_uptime: 3600, timestamp: "2026-10-09T12:00:00Z" })).toEqual({
			dumpId: "d-1",
			placeId: PLACE,
			placeVersion: 12,
			engineVersion: "0.700.0.1",
			uptimeS: 3600,
			crashedAt: T0,
			extra: {},
		});
		expect(readListedDump({ dumpId: "d-2", placeId: String(PLACE), timestamp: T0 / 1000, reason: "OutOfMemory", nested: { a: 1 } })).toMatchObject({ dumpId: "d-2", placeId: PLACE, crashedAt: T0, extra: { reason: "OutOfMemory" } });
		expect(readListedDump({ dump_id: "bad id!" })).toBeNull();
		expect(readListedDump({ engine_version: "x" })).toBeNull();
	});

	test("the JobId inside a full dump, a few levels deep; none when nothing looks like one", () => {
		expect(jobIdIn({ server: { DataModel: { JobId: job(1) } } })).toBe(job(1));
		expect(jobIdIn({ job_id: job(2) })).toBe(job(2));
		expect(jobIdIn({ jobId: "short" })).toBeUndefined();
		expect(jobIdIn([{ a: { b: { c: { d: { e: { jobId: job(3) } } } } } }])).toBeUndefined();
	});

	test("a full dump over the cap is stored as a summary of its top level", () => {
		const big = { reason: "crash", count: 3, tree: Array.from({ length: 50_000 }, (_, i) => ({ name: `Part${i}` })), meta: { a: 1 } };
		const raw = JSON.stringify(big);
		expect(raw.length).toBeGreaterThan(DETAIL_MAX_BYTES);
		expect(JSON.parse(storableDetail(big, raw.length))).toEqual({ _truncated: true, _bytes: raw.length, reason: "crash", count: 3, tree: "[50000 items]", meta: "{1 fields}" });
		expect(storableDetail({ a: 1 }, 7)).toBe('{"a":1}');
	});
});

describe("chooseServer", () => {
	const server = (n: number, lastSeen: number, extra: Partial<FleetServer> = {}): FleetServer => ({
		job: job(n),
		place_id: PLACE,
		place_version: 12,
		started_at: T0 - 3600 * S,
		first_seen: T0 - 3600 * S,
		last_seen: lastSeen,
		closed_at: null,
		artifact: "b1",
		branch: "main",
		channel: "prod",
		generation: 3,
		kernel: "0.9.0",
		server_type: "public",
		...extra,
	});
	const dump = { crashedAt: T0, uptimeS: null, placeVersion: 12 };

	test("the server whose heartbeats stopped at the crash; alone it is likely", () => {
		expect(chooseServer(dump, [server(1, T0 - 20 * S), server(2, T0 - 10 * 60 * S)], new Set())).toMatchObject({ server: { job: job(1) }, match: "likely" });
	});

	test("two servers stopping together: the closer one, unsure; the uptime decides when it agrees", () => {
		expect(chooseServer(dump, [server(1, T0 - 20 * S), server(2, T0 - 25 * S)], new Set())).toMatchObject({ server: { job: job(1) }, match: "unsure" });
		const withUptime = { ...dump, uptimeS: 600 };
		const pick = chooseServer(withUptime, [server(1, T0 - 20 * S), server(2, T0 - 25 * S, { started_at: T0 - 600 * S })], new Set());
		expect(pick).toMatchObject({ server: { job: job(2) }, match: "likely" });
	});

	test("another place version, a clean close before the crash, a server already taken: ruled out", () => {
		expect(chooseServer(dump, [server(1, T0, { place_version: 13 })], new Set())).toBeNull();
		expect(chooseServer(dump, [server(1, T0 - 10 * 60 * S, { closed_at: T0 - 10 * 60 * S })], new Set())).toBeNull();
		expect(chooseServer(dump, [server(1, T0)], new Set([job(1)]))).toBeNull();
		// The fleet doesn't know the place version: any version fits.
		expect(chooseServer(dump, [server(1, T0, { place_version: null })], new Set())).not.toBeNull();
	});
});

type Call = { url: URL; key: string };

function fakeRoblox(calls: Call[], state: { status: number; listStatus?: number; dumps: Record<string, unknown>[]; details: Record<string, unknown> }) {
	return (async (input: string | URL | Request, init?: RequestInit) => {
		const url = new URL(String(input));
		calls.push({ url, key: new Headers(init?.headers).get("x-api-key") ?? "" });
		if (state.status !== 200) return new Response(JSON.stringify({ errors: [{ code: 0, message: state.status === 403 ? "Scope not authorized." : "Not found" }] }), { status: state.status });
		if (url.pathname === "/gameserver-datamodel-dumps/v1/crash-dumps") {
			const offset = Number(url.searchParams.get("offset") ?? 0);
			const limit = Number(url.searchParams.get("limit"));
			return Response.json({ data: state.dumps.slice(offset, offset + limit), total: state.dumps.length });
		}
		const one = /^\/gameserver-datamodel-dumps\/v1\/crash-dumps\/([^/]+)$/.exec(url.pathname);
		if (one) {
			const detail = state.details[decodeURIComponent(one[1] as string)];
			return detail ? Response.json(detail) : new Response("{}", { status: 404 });
		}
		return new Response("{}", { status: 404 });
	}) as typeof fetch;
}

const listed = (id: string, at: number, extra: Record<string, unknown> = {}) => ({ dump_id: id, engine_version: "0.700.0.1", place_id: PLACE, place_version: 12, server_uptime: 1200, timestamp: new Date(at).toISOString(), ...extra });

describe("the sync and its routes", () => {
	let h: Harness;
	let viewer: Record<string, string>;
	const calls: Call[] = [];
	const state = {
		status: 200,
		// Four crashes of build b42 (three servers by time, one named by its dump), one on b41, one nothing fits.
		dumps: [
			// Servers 1, 2 and 4 stop together: the uptime tells them apart.
			listed("dump-1", T0 + 30 * S, { server_uptime: 1000 + 30 }),
			listed("dump-2", T0 + 35 * S, { server_uptime: 2000 + 35 }),
			listed("dump-3", T0 + 90 * S, { server_uptime: 1000 + 90 }),
			listed("dump-named", T0 + 100 * 60 * S),
			listed("dump-old-build", T0 + 40 * S, { server_uptime: 3000 + 40 }),
			listed("dump-nobody", T0 + 150 * 60 * S),
		],
		details: {
			"dump-1": { reason: "Crash", stack: ["Script.Main:10"] },
			"dump-named": { DataModel: { JobId: job(5), PlaceVersion: 12 }, reason: "OutOfMemory" },
		} as Record<string, unknown>,
	};
	const started = { 1: 1000, 2: 2000, 3: 1000, 4: 3000, 5: 500 } as Record<number, number>;
	const heartbeat = (n: number, artifact: string, extra: Record<string, unknown> = {}) => post(API, { j: job(n), p: PLACE, pv: 12, b: "main", c: "prod", a: artifact, g: 7, v: "0.9.1", n: 3, s: Math.floor((T0 - (started[n] as number) * S) / 1000), ...extra });

	beforeAll(async () => {
		h = await harness({ TYPETORCH_UNIVERSE_ID: String(UNIVERSE), OPENCLOUD_API_KEY: "group-key-for-tests-crash-0001", OPENCLOUD_OBSERVABILITY_KEY: KEY, TYPETORCH_WEB_VIEWERS: String(VIEWER) }, { fetch: fakeRoblox(calls, state) });
		viewer = { cookie: `tt_session=${h.app.sessions.create({ kind: "roblox", userId: VIEWER, name: "Viewer" }, "web")}`, ...XT };
		// Servers 1 and 2 (b42) and 4 (b41) stop at T0; server 3 (b42) a minute later; server 5 (b42) runs on.
		h.setNow(T0);
		for (const [n, a] of [
			[1, "b42"],
			[2, "b42"],
			[4, "b41"],
		] as const)
			expect((await h.call("/v1/fleet/heartbeat", heartbeat(n, a))).status).toBe(202);
		h.setNow(T0 + 60 * S);
		expect((await h.call("/v1/fleet/heartbeat", heartbeat(3, "b42"))).status).toBe(202);
		h.setNow(T0 + 99 * 60 * S);
		expect((await h.call("/v1/fleet/heartbeat", heartbeat(5, "b42", { g: 9 }))).status).toBe(202);
		h.setNow(T0 + 170 * 60 * S);
		// The fleet marks them lost (no heartbeat for 90 s, no closing message): only lost servers can have crashed.
		await h.app.fleet!.sweep();
	});
	afterAll(() => h.close());
	const get = (path: string, init: RequestInit = { headers: bearer(ADMIN) }) => h.call(path, init);
	const sync = () => h.call("/v1/roblox/crash-dumps/sync", { method: "POST", headers: bearer(ADMIN) });

	test("the sync lists, reads the full dumps, ties each to its server and build, and raises one alert", async () => {
		const done = await asJson(await sync());
		expect(done).toMatchObject({ listed: 6, added: 6, details: 2, matched: 5, alerts: 1, state: { configured: true, error: null, dumps: 6, matched: 5 } });
		const list = calls.find((c) => c.url.pathname === "/gameserver-datamodel-dumps/v1/crash-dumps")!;
		expect(list.url.searchParams.get("universe_id")).toBe(String(UNIVERSE));
		expect(list.url.searchParams.get("limit")).toBe("100");
		expect(list.url.searchParams.get("start_time")).toBe(new Date(T0 + 170 * 60 * S - 2 * 86_400_000).toISOString());
		// The personal key, never the group key.
		expect(new Set(calls.map((c) => c.key))).toEqual(new Set([KEY]));

		const dumps = (await asJson(await get("/v1/roblox/crash-dumps?hours=24"))).dumps as Record<string, unknown>[];
		const byId = Object.fromEntries(dumps.map((d) => [d.dumpId, d]));
		// Servers 1 and 3 started together and stopped 60 s apart: the closer one, unsure.
		expect(byId["dump-1"]).toMatchObject({ jobId: job(1), match: "unsure", artifact: "b42", branch: "main", channel: "prod", generation: 7, kernel: "0.9.1", hasDetail: true });
		expect(byId["dump-2"]).toMatchObject({ jobId: job(2), artifact: "b42" });
		expect(byId["dump-3"]).toMatchObject({ jobId: job(3), match: "likely", artifact: "b42" });
		// Named by its own JSON: the server that ran on, generation 9.
		expect(byId["dump-named"]).toMatchObject({ jobId: job(5), match: "job", artifact: "b42", generation: 9 });
		expect(byId["dump-old-build"]).toMatchObject({ jobId: job(4), artifact: "b41" });
		expect(byId["dump-nobody"]).toMatchObject({ jobId: null, match: null, artifact: null });
		expect(new Set(dumps.filter((d) => d.jobId).map((d) => d.jobId)).size).toBe(5);

		const alerts = (await asJson(await get("/v1/fleet/alerts"))).alerts as Record<string, unknown>[];
		const crash = alerts.filter((a) => a.code === "crash_dumps");
		expect(crash).toHaveLength(1);
		expect(crash[0]).toMatchObject({ level: "critical", artifact: "b42", branch: "main" });
		expect(String(crash[0]!.message)).toContain("build b42 (main) crashed 4 game servers in the last 3 hours");
	});

	test("a second sync stores nothing twice, re-reads no dump and repeats no alert", async () => {
		const before = calls.filter((c) => c.url.pathname !== "/gameserver-datamodel-dumps/v1/crash-dumps").length;
		const done = await asJson(await sync());
		expect(done).toMatchObject({ listed: 6, added: 0, details: 0, alerts: 0, state: { dumps: 6 } });
		// dump-nobody had no detail: it is tried again (three times at most); the rest are not.
		const reads = calls.filter((c) => c.url.pathname !== "/gameserver-datamodel-dumps/v1/crash-dumps").slice(before);
		expect(reads.every((c) => /dump-(2|3|old-build|nobody)$/.test(c.url.pathname))).toBe(true);
		expect((await asJson(await get("/v1/fleet/alerts"))).alerts.filter((a: { code: string }) => a.code === "crash_dumps")).toHaveLength(1);
	});

	test("per build: build b42 crashed 4 servers; per server; one build's dumps (the hotfix draft's read)", async () => {
		const builds = await asJson(await get("/v1/roblox/crash-dumps/builds?hours=24"));
		expect(builds.builds[0]).toMatchObject({ artifact: "b42", branch: "main", crashes: 4, servers: 4, kernels: ["0.9.1"], generations: [7, 9] });
		expect(builds.builds[1]).toMatchObject({ artifact: "b41", servers: 1 });
		expect(builds).toMatchObject({ unmatched: 1, total: 6, hours: 24 });
		const one = await asJson(await get(`/v1/roblox/crash-dumps?job=${job(5)}`));
		expect(one.dumps.map((d: { dumpId: string }) => d.dumpId)).toEqual(["dump-named"]);
		const art = await asJson(await get("/v1/roblox/crash-dumps?artifact=b41", { headers: viewer }));
		expect(art.dumps.map((d: { dumpId: string }) => d.dumpId)).toEqual(["dump-old-build"]);
		const latest = await h.app.crashDumps.latestForArtifact("b42", 2);
		expect(latest.map((d) => d.dumpId)).toEqual(["dump-named", "dump-3"]);
		expect(latest[0]!.detail).toMatchObject({ reason: "OutOfMemory" });
	});

	test("one dump with its JSON: sensitive:read; bad input is a 400", async () => {
		expect(await asJson(await get("/v1/roblox/crash-dumps/dump-1"))).toMatchObject({ dumpId: "dump-1", detail: { reason: "Crash", stack: ["Script.Main:10"] } });
		expect((await get("/v1/roblox/crash-dumps/dump-1", { headers: viewer })).status).toBe(403);
		expect((await get("/v1/roblox/crash-dumps/missing")).status).toBe(404);
		for (const bad of ["/v1/roblox/crash-dumps?hours=0", "/v1/roblox/crash-dumps?job=a%20b", "/v1/roblox/crash-dumps?nope=1", "/v1/roblox/crash-dumps/builds?hours=x"]) expect((await get(bad)).status).toBe(400);
		expect((await h.call("/v1/roblox/crash-dumps/sync", { method: "POST", headers: viewer })).status).toBe(403);
		expect((await get("/v1/roblox/crash-dumps", {})).status).toBe(401);
	});
});

describe("refusals and the Experimental API moving", () => {
	async function store(fetchFn: typeof fetch, clock: () => number) {
		const db = await openSqlite(":memory:");
		await db.exec(
			"CREATE TABLE servers (job TEXT PRIMARY KEY, server_type TEXT, branch TEXT, channel TEXT, artifact TEXT, place_id INTEGER, place_version INTEGER, generation INTEGER, kernel TEXT, started_at INTEGER, first_seen INTEGER NOT NULL, last_seen INTEGER NOT NULL, closed_at INTEGER, lost_at INTEGER)",
		);
		return { db, dumps: await CrashDumps.open(db, { apiKey: KEY, universeId: UNIVERSE, fetch: fetchFn, clock }) };
	}

	test("a 403 names the scope and waits an hour; a forced sync tries at once", async () => {
		const calls: Call[] = [];
		let now = T0;
		const { dumps } = await store(fakeRoblox(calls, { status: 403, dumps: [], details: {} }), () => now);
		expect(await dumps.sync()).toEqual({ listed: 0, added: 0, details: 0, matched: 0, alerts: 0 });
		const s = await dumps.state();
		expect(s.error).toContain("universe.crash-dump:read");
		expect(s.error).toContain("403");
		expect(s.pausedUntil).toBe(new Date(T0 + 3_600_000).toISOString());
		const n = calls.length;
		now += 30 * 60_000;
		await dumps.sync();
		expect(calls.length).toBe(n);
		await dumps.sync(true);
		expect(calls.length).toBeGreaterThan(n);
	});

	test("a 404 (the endpoint moved or was withdrawn) is noted, not thrown, and waits an hour", async () => {
		const calls: Call[] = [];
		const { dumps } = await store(fakeRoblox(calls, { status: 404, dumps: [], details: {} }), () => T0);
		expect(await dumps.sync()).toMatchObject({ listed: 0 });
		expect((await dumps.state()).error).toContain("404");
		expect((await dumps.state()).pausedUntil).not.toBeNull();
	});

	test("a changed answer shape still reads; a detail that fails is retried, not fatal", async () => {
		let fail = true;
		const fetchFn = (async (input: string | URL | Request) => {
			const url = new URL(String(input));
			if (url.pathname.endsWith("/crash-dumps")) return Response.json({ crashDumps: [{ dumpId: "x-1", placeId: PLACE, time: T0 - 60_000 }] });
			if (fail) return new Response("oops", { status: 500 });
			return Response.json({ ok: true });
		}) as typeof fetch;
		const { db, dumps } = await store(fetchFn, () => T0);
		expect(await dumps.sync()).toMatchObject({ listed: 1, added: 1, details: 0 });
		expect((await db.first<{ detail_tries: number }>("SELECT detail_tries FROM crash_dumps"))?.detail_tries).toBe(1);
		fail = false;
		expect(await dumps.sync()).toMatchObject({ added: 0, details: 1 });
		expect((await dumps.get("x-1"))?.detail).toEqual({ ok: true });
	});

	test("the alert: at the threshold once, again when the count doubles, per build", async () => {
		let listing: Record<string, unknown>[] = [];
		const fetchFn = (async (input: string | URL | Request) => (new URL(String(input)).pathname.endsWith("/crash-dumps") ? Response.json({ data: listing, total: listing.length }) : Response.json({}))) as typeof fetch;
		const raised: { message: string; artifact: string | null }[] = [];
		const db = await openSqlite(":memory:");
		await db.exec(
			"CREATE TABLE servers (job TEXT PRIMARY KEY, server_type TEXT, branch TEXT, channel TEXT, artifact TEXT, place_id INTEGER, place_version INTEGER, generation INTEGER, kernel TEXT, started_at INTEGER, first_seen INTEGER NOT NULL, last_seen INTEGER NOT NULL, closed_at INTEGER, lost_at INTEGER)",
		);
		const dumps = await CrashDumps.open(db, { apiKey: KEY, universeId: UNIVERSE, fetch: fetchFn, clock: () => T0, alert: async (a) => void raised.push(a) });
		const crash = async (n: number) => {
			const at = T0 - 60 * 60 * S + n * 10 * 60 * S;
			await db.run("INSERT INTO servers (job, artifact, branch, place_id, place_version, started_at, first_seen, last_seen, lost_at) VALUES (?, 'b7', 'main', ?, 12, ?, ?, ?, ?)", [`eeeeeeee-0000-4000-8000-00000000000${n}`, PLACE, at - 600 * S, at - 600 * S, at - 10 * S, at + 80 * S]);
			listing = [...listing, listed(`a-${n}`, at, { server_uptime: 600 })];
		};
		for (const n of [0, 1]) await crash(n);
		await dumps.sync();
		expect(raised).toHaveLength(0);
		await crash(2);
		await dumps.sync();
		expect(raised.map((a) => a.message)).toEqual(["build b7 (main) crashed 3 game servers in the last 3 hours (Roblox crash dumps)"]);
		for (const n of [3, 4]) await crash(n);
		await dumps.sync();
		expect(raised).toHaveLength(1);
		await crash(5);
		await dumps.sync();
		expect(raised.map((a) => a.message)).toEqual(["build b7 (main) crashed 3 game servers in the last 3 hours (Roblox crash dumps)", "build b7 (main) crashed 6 game servers in the last 3 hours (Roblox crash dumps)"]);
	});

	test("a live server or one that closed cleanly at the crash never takes it; the lost one does", async () => {
		const db = await openSqlite(":memory:");
		await db.exec(
			"CREATE TABLE servers (job TEXT PRIMARY KEY, server_type TEXT, branch TEXT, channel TEXT, artifact TEXT, place_id INTEGER, place_version INTEGER, generation INTEGER, kernel TEXT, started_at INTEGER, first_seen INTEGER NOT NULL, last_seen INTEGER NOT NULL, closed_at INTEGER, lost_at INTEGER)",
		);
		const at = T0 - 30 * 60 * S;
		const listing = [listed("x-1", at, { server_uptime: 600 })];
		const fetchFn = (async () => new Response(JSON.stringify({ data: listing, total: 1 }))) as unknown as typeof fetch;
		const dumps = await CrashDumps.open(db, { apiKey: KEY, universeId: UNIVERSE, fetch: fetchFn, clock: () => T0 });
		const add = (n: number, artifact: string, closed: number | null, lost: number | null) =>
			db.run("INSERT INTO servers (job, artifact, branch, place_id, place_version, started_at, first_seen, last_seen, closed_at, lost_at) VALUES (?, ?, 'main', ?, 12, ?, ?, ?, ?, ?)", [`ffffffff-0000-4000-8000-00000000000${n}`, artifact, PLACE, at - 600 * S, at - 600 * S, at - 5 * S, closed, lost]);
		await add(1, "live", null, null);
		await add(2, "closed", at + 5 * S, null);
		await dumps.sync();
		expect((await dumps.get("x-1"))?.artifact).toBeNull();
		await add(3, "lost", null, at + 85 * S);
		await dumps.sync();
		expect(await dumps.get("x-1")).toMatchObject({ artifact: "lost", jobId: "ffffffff-0000-4000-8000-000000000003" });
	});

	test("a 429 on the full dumps stops the reads until the next sync and costs no try", async () => {
		const db = await openSqlite(":memory:");
		await db.exec(
			"CREATE TABLE servers (job TEXT PRIMARY KEY, server_type TEXT, branch TEXT, channel TEXT, artifact TEXT, place_id INTEGER, place_version INTEGER, generation INTEGER, kernel TEXT, started_at INTEGER, first_seen INTEGER NOT NULL, last_seen INTEGER NOT NULL, closed_at INTEGER, lost_at INTEGER)",
		);
		let busy = true;
		const reads: string[] = [];
		const fetchFn = (async (input: string | URL) => {
			const url = new URL(String(input));
			if (!url.pathname.endsWith("/crash-dumps")) {
				reads.push(url.pathname);
				return busy ? new Response('{"errors":[{"message":"Too many requests"}]}', { status: 429 }) : new Response('{"reason":"Crash"}');
			}
			return new Response(JSON.stringify({ data: [listed("r-1", T0 - 60 * S), listed("r-2", T0 - 30 * S)], total: 2 }));
		}) as unknown as typeof fetch;
		const dumps = await CrashDumps.open(db, { apiKey: KEY, universeId: UNIVERSE, fetch: fetchFn, clock: () => T0 });
		for (let i = 0; i < 4; i++) await dumps.sync(true);
		// one dump per sync, read twice (the one retry), then the sync stops
		expect(reads).toHaveLength(8);
		busy = false;
		expect(await dumps.sync(true)).toMatchObject({ details: 2 });
	});

	test("off without the key: no call", async () => {
		const db = await openSqlite(":memory:");
		let called = false;
		const off = await CrashDumps.open(db, { universeId: UNIVERSE, fetch: (async () => ((called = true), new Response("{}"))) as unknown as typeof fetch });
		expect(off.configured).toBe(false);
		await off.sync();
		expect(called).toBe(false);
	});
});
