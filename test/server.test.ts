/** The analytics server end to end over HTTP: ingest, loader, nightly Parquet export, queries, erasure. */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { startApp, type App } from "../src/server/app.ts";
import { loadConfig } from "../src/server/config.ts";
import { verifyRobloxSignature } from "../src/server/erasure.ts";
import { RemoteStore } from "../src/store/remote.ts";
import { Graph } from "../src/graph.ts";
import { DAY, NOW, generateFixture } from "./fixtures.ts";

const INGEST = "ingest-token-for-tests-0123456789";
const SECOND = "second-ingest-token-0123456789abcdef";
const ADMIN = "admin-token-for-tests-0123456789ab";
const SECRET = "webhook-secret-for-tests";
const OC_KEY = "open-cloud-key-for-tests-000";

const fx = generateFixture();
// Two days of data: the day before NOW and NOW's day (before NOW).
const dayStart = Math.floor(NOW / DAY) * DAY;
const events = fx.events.filter((e) => e.t >= dayStart - DAY && e.t < NOW);
const recordings = fx.recordings.filter((r) => r.t >= dayStart - DAY && r.t < NOW);
// Two players with rows in the window: one erased through the webhook, one by pid.
const players = [...new Set(events.filter((e) => e.pid).map((e) => e.pid as string))];
const PID_WEBHOOK = players[0];
const PID_ADMIN = players[1];
// Identity rows: one mapped through the batch and erased by UserId, one found only by the DataStore backfill.
const PID_IDENT = players[2];
const PID_BACKFILL = players[3];

let dir: string;
let now = NOW;
let app: App;
let base: string;
const ocCalls: string[] = [];

function config(extra: Record<string, string> = {}) {
	return loadConfig([], {
		TYPETORCH_DATA_DIR: dir,
		PORT: "0",
		TYPETORCH_API_KEY: INGEST,
		TYPETORCH_API_KEY_PREVIOUS: SECOND,
		TYPETORCH_ADMIN_TOKEN: ADMIN,
		ROBLOX_WEBHOOK_SECRET: SECRET,
		OPENCLOUD_API_KEY: OC_KEY,
		TYPETORCH_UNIVERSE_ID: "4242",
		TYPETORCH_JOB_PER_MINUTE: "1000",
		TYPETORCH_MEMORY_LIMIT: "256MB",
		TYPETORCH_PARTS: "analytics",
		...extra,
	});
}

const fakeOpenCloud = (async (input: string | URL | Request) => {
	const url = String(input);
	ocCalls.push(url);
	if (url.endsWith("/entries/p%2F1001")) return new Response(JSON.stringify({ value: { pid: PID_WEBHOOK, first: 1 } }), { status: 200 });
	if (url.endsWith("/entries/p%2F4004")) return new Response(JSON.stringify({ value: { pid: PID_BACKFILL, first: 1_700_000_000, last: 1_700_000_100 } }), { status: 200 });
	if (url.includes("/data-stores/TypeTorchAnalytics/entries?")) {
		return new Response(JSON.stringify({ dataStoreEntries: [{ id: "p/3003" }, { id: "p/4004" }, { id: "other" }] }), { status: 200 });
	}
	return new Response("{}", { status: 404 });
}) as typeof fetch;

async function post(path: string, body: unknown, headers: Record<string, string> = {}, raw?: Uint8Array | string): Promise<Response> {
	return fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: raw ?? JSON.stringify(body) });
}

const ingestHeaders = { authorization: `Bearer ${INGEST}`, "content-encoding": "gzip" };
const admin = { authorization: `Bearer ${ADMIN}` };
const gz = (body: unknown) => gzipSync(Buffer.from(JSON.stringify(body)));

beforeAll(async () => {
	dir = mkdtempSync(join(tmpdir(), "tt-analytics-"));
	app = await startApp(config(), { clock: () => now, manualJobs: true, log: () => {}, fetch: fakeOpenCloud });
	base = `http://127.0.0.1:${app.port}`;
});
afterAll(async () => {
	await app.stop();
	rmSync(dir, { recursive: true, force: true });
});

describe("ingest", () => {
	test("refuses bad tokens, sizes and shapes", async () => {
		expect((await post("/v1/ingest", {}, {})).status).toBe(401);
		expect((await post("/v1/ingest", {}, { authorization: "Bearer wrong-token-0123456789abcdef" })).status).toBe(401);
		expect((await post("/v1/ingest", null, ingestHeaders, new Uint8Array([0x1f, 0x8b, 1, 2, 3]))).status).toBe(400);
		expect((await post("/v1/ingest", null, { authorization: `Bearer ${INGEST}` }, "{nope")).status).toBe(400);
		expect((await post("/v1/ingest", { events: {} }, { authorization: `Bearer ${INGEST}` })).status).toBe(400);
		const huge = new Uint8Array(3 * 1024 * 1024);
		expect((await post("/v1/ingest", null, { authorization: `Bearer ${INGEST}` }, huge)).status).toBe(413);
		// A gzip bomb: small on the wire, over the inflate cap.
		const bomb = gzipSync(Buffer.alloc(20 * 1024 * 1024, 32));
		expect((await post("/v1/ingest", null, ingestHeaders, bomb)).status).toBe(413);
		expect((await fetch(`${base}/v1/ingest`)).status).toBe(405);
	});

	test("accepts a gzip batch (202), counts bad rows, writes raw files first", async () => {
		const half = Math.floor(events.length / 2);
		const r1 = await post("/v1/ingest", null, ingestHeaders, gz({ events: [...events.slice(0, half), { v: 1, t: 5, kind: "x" }], recordings }));
		expect(r1.status).toBe(202);
		expect(await r1.json()).toMatchObject({ accepted: half + recordings.length, rejected: 1 });
		// The second token works too (rotation).
		const r2 = await post("/v1/ingest", null, { ...ingestHeaders, authorization: `Bearer ${SECOND}` }, gz({ events: events.slice(half) }));
		expect(r2.status).toBe(202);
		const raw = readdirSync(join(dir, "raw", "incoming"));
		expect(raw.some((f) => f.startsWith("events-") && f.endsWith(".ndjson.open"))).toBe(true);
		expect(raw.some((f) => f.startsWith("recordings-"))).toBe(true);
	});

	test("the loader moves raw files into DuckDB and archives them", async () => {
		const { rows, files } = await app.load();
		expect(rows).toBe(events.length + recordings.length);
		expect(files).toBe(2); // one open file per table, both batches in it
		expect(readdirSync(join(dir, "raw", "incoming"))).toEqual([]);
		const archived = readdirSync(join(dir, "raw", "archive")).flatMap((d) => readdirSync(join(dir, "raw", "archive", d)));
		expect(archived.length).toBe(2);
		expect(archived.every((f) => f.endsWith(".ndjson.gz"))).toBe(true);
		expect(await app.warehouse?.liveRows()).toEqual({ events: events.length, recordings: recordings.length });
	});
});

describe("queries over HTTP", () => {
	test("admin token required; results; input errors are 400", async () => {
		expect((await post("/v1/query/overview", {})).status).toBe(401);
		expect((await post("/v1/query/overview", {}, { authorization: `Bearer ${INGEST}` })).status).toBe(401);
		const r = await post("/v1/query/overview", { filters: { from: dayStart - DAY } }, admin);
		expect(r.status).toBe(200);
		const { result } = (await r.json()) as { result: { events: number; players: number } };
		expect(result.events).toBe(events.length);
		expect(result.players).toBe(new Set(events.filter((e) => e.pid).map((e) => e.pid)).size);
		expect((await post("/v1/query/nope", {}, admin)).status).toBe(404);
		expect((await post("/v1/query/overview", { filters: { dev: "fridge" } }, admin)).status).toBe(400);
		const list = (await (await fetch(`${base}/v1/queries`, { headers: admin })).json()) as { queries: { name: string }[] };
		expect(list.queries.map((q) => q.name)).toContain("flow");
	});

	test("the remote store talks to it", async () => {
		const store = new RemoteStore({ url: base, token: ADMIN });
		const g = await store.query("flow", { from: dayStart - DAY }, { facet: "zone" });
		expect(g).toBeInstanceOf(Graph);
		expect(g.edges.length).toBeGreaterThan(0);
		const servers = await store.query("servers");
		expect(servers.servers.map((s) => s.job).sort()).toEqual(["job-1", "job-2", "job-4"]);
		await expect(new RemoteStore({ url: base, token: "wrong-token-0123456789abcdef" }).query("overview")).rejects.toThrow("401");
		expect(() => new RemoteStore({ url: "http://example.com", token: "x" })).toThrow("https");
	});
});

type SqlAnswer = { columns: { name: string; type: string }[]; rows: unknown[][]; truncated: boolean; error?: string };
const sql = async (query: string, limit?: number, headers: Record<string, string> = admin) => {
	const r = await post("/v1/sql", { sql: query, ...(limit !== undefined ? { limit } : {}) }, headers);
	return { status: r.status, body: (await r.json()) as SqlAnswer };
};

describe("identities (pid <-> UserId)", () => {
	type Who = { identities: { pid: string; uid: number; firstSeen: string; lastSeen: string }[] };
	const whois = async (query: string) => (await (await fetch(`${base}/v1/identity?${query}`, { headers: admin })).json()) as Who;

	test("from the ingest batch, in their own table (never events); bad rows counted", async () => {
		const before = (await app.warehouse?.liveRows())?.events;
		const r = await post("/v1/ingest", null, ingestHeaders, gz({ events: [], identities: [{ pid: PID_IDENT, uid: 3003, t: now - 5000 }, { pid: "x y", uid: 1 }, { pid: "p1", uid: -4 }] }));
		expect(r.status).toBe(202);
		expect(await r.json()).toMatchObject({ accepted: 0, identities: 1, identitiesRejected: 2 });
		await app.load();
		expect((await app.warehouse?.liveRows())?.events).toBe(before);
		expect((await whois(`pid=${PID_IDENT}`)).identities).toMatchObject([{ pid: PID_IDENT, uid: 3003 }]);
		expect((await whois("uid=3003")).identities.map((i) => i.pid)).toEqual([PID_IDENT]);
		expect((await fetch(`${base}/v1/identity?uid=3003`)).status).toBe(401);
		expect((await fetch(`${base}/v1/identity?uid=3003`, { headers: { authorization: `Bearer ${INGEST}` } })).status).toBe(401);
	});

	test("POST /v1/identity (ingest token, Basin games); a pid keeps its first UserId (another is refused), first_seen stays", async () => {
		expect((await post("/v1/identity", { identities: [{ pid: "tmp-pid-1", uid: 77 }] })).status).toBe(401);
		const r = await post("/v1/identity", { identities: [{ pid: "tmp-pid-1", uid: 77, t: now - 60_000 }] }, { authorization: `Bearer ${INGEST}` });
		expect(await r.json()).toEqual({ accepted: 1, rejected: 0 });
		// another UserId for the same pid (a forged or buggy sender) changes nothing (security audit 2026-12-06 S8.1)
		await post("/v1/identity", { pid: "tmp-pid-1", uid: "78", t: now }, { authorization: `Bearer ${INGEST}` });
		expect((await whois("pid=tmp-pid-1")).identities[0]).toMatchObject({ uid: 77, lastSeen: new Date(now - 60_000).toISOString() });
		// the same UserId again refreshes last_seen
		await post("/v1/identity", { pid: "tmp-pid-1", uid: 77, t: now }, { authorization: `Bearer ${INGEST}` });
		const [row] = (await whois("pid=tmp-pid-1")).identities;
		expect(row).toMatchObject({ uid: 77, firstSeen: new Date(now - 60_000).toISOString(), lastSeen: new Date(now).toISOString() });
		const summary = (await (await fetch(`${base}/v1/identity`, { headers: admin })).json()) as { count: number; backfill: boolean };
		expect(summary).toEqual({ count: 2, backfill: true });
	});

	test("queries take a UserId: players search, timeline and player-graph by uid; results carry the uid", async () => {
		const p = (await (await post("/v1/query/players", { filters: { from: dayStart - DAY }, options: { search: "3003" } }, admin)).json()) as { result: { players: { pid: string; uid?: number }[] } };
		expect(p.result.players.map((x) => x.pid)).toContain(PID_IDENT);
		expect(p.result.players.find((x) => x.pid === PID_IDENT)?.uid).toBe(3003);
		const t = (await (await post("/v1/query/timeline", { filters: { from: dayStart - DAY }, options: { uid: 3003 } }, admin)).json()) as { result: { pid: string; uid: number; events: unknown[] } };
		expect(t.result).toMatchObject({ pid: PID_IDENT, uid: 3003 });
		expect(t.result.events.length).toBeGreaterThan(0);
		const g = (await (await post("/v1/query/player-graph", { filters: { from: dayStart - DAY }, options: { uid: "3003", facet: "zone" } }, admin)).json()) as { result: { pid: string; uid: number } };
		expect(g.result).toMatchObject({ pid: PID_IDENT, uid: 3003 });
		expect((await post("/v1/query/timeline", { options: { uid: 999 } }, admin)).status).toBe(404);
		expect((await post("/v1/query/timeline", { options: { uid: "abc" } }, admin)).status).toBe(400);
	});

	test("backfill from the DataStore links (Open Cloud), skipping UserIds already known", async () => {
		const r = (await (await post("/v1/identity/backfill", {}, admin)).json()) as { scanned: number; added: number; known: number };
		expect(r).toEqual({ scanned: 2, added: 1, known: 1 });
		expect((await whois("uid=4004")).identities).toMatchObject([{ pid: PID_BACKFILL, uid: 4004, lastSeen: new Date(1_700_000_100_000).toISOString() }]);
		expect(ocCalls.some((u) => u.includes("filter=id.startsWith"))).toBe(true);
		expect((await post("/v1/identity/backfill", {}, {})).status).toBe(401);
	});
});

describe("ad-hoc SQL (POST /v1/sql)", () => {
	test("admin only; today's live rows through a snapshot; columns, types, row cap", async () => {
		expect((await sql("SELECT 1", undefined, {})).status).toBe(401);
		expect((await sql("SELECT 1", undefined, { authorization: `Bearer ${INGEST}` })).status).toBe(401);
		const count = await sql("SELECT COUNT(*) AS n, COUNT(DISTINCT pid) AS players FROM events");
		expect(count.status).toBe(200);
		expect(count.body.columns).toEqual([
			{ name: "n", type: "BIGINT" },
			{ name: "players", type: "BIGINT" },
		]);
		expect(count.body.rows[0][0]).toBe(events.length);
		const recs = await sql("WITH r AS (SELECT * FROM recordings) SELECT COUNT(*) FROM r");
		expect(recs.body.rows[0][0]).toBe(recordings.length);
		const capped = await sql("SELECT t, kind, name FROM events ORDER BY t", 7);
		expect(capped.body.rows.length).toBe(7);
		expect(capped.body.truncated).toBe(true);
		const all = await sql("SELECT kind, COUNT(*) AS n FROM events GROUP BY kind ORDER BY n DESC");
		expect(all.body.truncated).toBe(false);
		expect(all.body.rows.reduce((sum, r) => sum + Number(r[1]), 0)).toBe(events.length);
	});

	test("fleet rows show no props (a heartbeat can hold a private server's access code)", async () => {
		const r = await sql("SELECT kind, props FROM events WHERE kind = 'fleet'");
		expect(r.body.rows.length).toBeGreaterThan(0);
		expect(r.body.rows.every((row) => row[1] === null)).toBe(true);
		expect(JSON.stringify(await sql("SELECT * FROM events"))).not.toContain("SECRET-ACCESS-CODE");
	});

	test("refuses anything but one read-only SELECT over events, recordings and its own CTEs", async () => {
		const refused = [
			"ATTACH 'x.duckdb' AS x",
			"COPY (SELECT 1) TO 'out.csv'",
			"PRAGMA version",
			"INSTALL httpfs",
			"LOAD httpfs",
			"SET enable_external_access = true",
			"CREATE TABLE x AS SELECT 1",
			"DELETE FROM events",
			"SELECT 1; SELECT 2",
			"SELECT 1; DROP TABLE events",
			"SELECT * FROM read_parquet('data/events/*.parquet')",
			"SELECT * FROM read_text('C:/Windows/win.ini')",
			"SELECT * FROM glob('*')",
			"SELECT * FROM query('SELECT 1')",
			"SELECT * FROM 'data/events/2026-10-04.parquet'",
			"SELECT * FROM live.events",
			"SELECT * FROM main.events",
			"SELECT * FROM duckdb_settings()",
			"SELECT * FROM (WITH x AS (SELECT 1) SELECT 1), \"x.parquet\"",
			"EXPLAIN SELECT 1",
			"",
			"SELECT 'unterminated",
		];
		for (const query of refused) {
			const r = await sql(query);
			if (r.status !== 400) throw new Error(`not refused: ${query} -> ${r.status} ${JSON.stringify(r.body).slice(0, 200)}`);
			expect(typeof r.body.error).toBe("string");
		}
		// Words inside strings, quoted names and comments are fine.
		const ok = await sql("SELECT 'set' AS \"load\", name FROM events WHERE name <> 'copy' -- attach\n LIMIT 1;");
		expect(ok.status).toBe(200);
		expect(ok.body.columns.map((c) => c.name)).toEqual(["load", "name"]);
		expect((await sql("SELECT * FROM range(3)")).body.rows.length).toBe(3);
		expect((await fetch(`${base}/v1/sql`, { headers: admin })).status).toBe(405);
	});
});

describe("nightly export", () => {
	let before: unknown;
	test("finished days go to Parquet, queries read them the same", async () => {
		before = ((await (await post("/v1/query/overview", { filters: { from: dayStart - DAY } }, admin)).json()) as { result: unknown }).result;
		now = NOW + DAY; // the next day
		const result = await app.nightly();
		const yesterday = new Date(dayStart - DAY).toISOString().slice(0, 10);
		const today = new Date(dayStart).toISOString().slice(0, 10);
		expect(result.days).toEqual([yesterday, today]);
		expect(existsSync(join(dir, "events", `${yesterday}.parquet`))).toBe(true);
		const recordingDays = [...new Set(recordings.map((r) => new Date(Math.floor(r.t / DAY) * DAY).toISOString().slice(0, 10)))];
		expect(recordingDays.length).toBeGreaterThan(0);
		for (const d of recordingDays) expect(existsSync(join(dir, "recordings", `${d}.parquet`))).toBe(true);
		expect(await app.warehouse?.liveRows()).toEqual({ events: 0, recordings: 0 });
		const after = ((await (await post("/v1/query/overview", { filters: { from: dayStart - DAY, to: NOW } }, admin)).json()) as { result: unknown }).result;
		expect({ ...(after as object), to: null }).toEqual({ ...(before as object), to: null });
	});

	test("rollups: daily numbers, players, edges", async () => {
		const daily = (await (await fetch(`${base}/v1/rollups/daily`, { headers: admin })).json()) as { rows: { players: number; sessions: number }[] };
		expect(daily.rows.length).toBeGreaterThan(0);
		const sessions = new Set(events.filter((e) => e.pid && e.sid).map((e) => e.sid)).size;
		expect(daily.rows.reduce((s, r) => s + Number(r.sessions), 0)).toBe(sessions);
		const one = (await (await fetch(`${base}/v1/rollups/players?pid=${PID_WEBHOOK}`, { headers: admin })).json()) as { rows: { pid: string }[] };
		expect(one.rows.map((r) => r.pid)).toEqual([PID_WEBHOOK]);
		const edges = (await (await fetch(`${base}/v1/rollups/edges?limit=5`, { headers: admin })).json()) as { rows: unknown[] };
		expect(edges.rows.length).toBe(5);
		// from / to: dates (inclusive) or exact instants, widened to the days they touch; nonsense is a 400.
		const days = [...new Set((daily.rows as unknown as { day: string }[]).map((r) => r.day))].sort();
		const day = days[0] as string;
		const read = async (q: string) => ((await (await fetch(`${base}/v1/rollups/daily?${q}`, { headers: admin })).json()) as { rows: { day: string }[] }).rows;
		const byDate = await read(`from=${day}&to=${day}`);
		expect(new Set(byDate.map((r) => r.day))).toEqual(new Set([day]));
		const start = Date.parse(`${day}T00:00:00Z`);
		const hour = await read(`from=${new Date(start + 10 * 3_600_000).toISOString()}&to=${start + 11 * 3_600_000}`);
		expect(hour).toEqual(byDate);
		expect((await fetch(`${base}/v1/rollups/daily?from=yesterday`, { headers: admin })).status).toBe(400);
	});

	test("late rows for an exported day are merged into its file; resent rows are kept once", async () => {
		const late = events.filter((e) => e.t < dayStart).slice(0, 10).map((e) => ({ ...e, name: "late", t: e.t + 1 }));
		expect((await post("/v1/ingest", null, ingestHeaders, gz({ events: late }))).status).toBe(202);
		// The same batch again (delivery is at least once).
		expect((await post("/v1/ingest", null, ingestHeaders, gz({ events: late }))).status).toBe(202);
		await app.load();
		now = NOW + DAY + 7 * 3_600_000;
		await app.nightly();
		const r = (await (await post("/v1/query/top-events", { filters: { from: dayStart - DAY, to: dayStart } }, admin)).json()) as { result: { events: { name: string; count: number }[] } };
		expect(r.result.events.filter((e) => e.name === "late").reduce((sum, e) => sum + e.count, 0)).toBe(10);
		const total = (await (await post("/v1/query/overview", { filters: { from: dayStart - DAY, to: NOW } }, admin)).json()) as { result: { events: number } };
		expect(total.result.events).toBe(events.length + 10);
		// Ad-hoc SQL reads the day files now (and no stale snapshot of the live rows).
		const viaSql = await sql("SELECT COUNT(*) FROM events");
		expect(viaSql.body.rows[0][0]).toBe(events.length + 10);
	});

	test("storage: bytes and files per part, rows, raw growth per day; admin only, cached 30 s", async () => {
		expect((await fetch(`${base}/v1/storage`)).status).toBe(401);
		type Report = {
			totalBytes: number;
			parts: { key: string; bytes: number; files: number; days?: number; oldest?: string; newest?: string }[];
			rows: { liveEvents: number; parquetEvents: number; parquetRecordings: number };
			growth: { todayBytes: number; avgPerDayBytes: number | null; days: { date: string; bytes: number }[] };
			at: string;
		};
		const r = (await (await fetch(`${base}/v1/storage`, { headers: admin })).json()) as Report;
		const part = (key: string) => r.parts.find((p) => p.key === key);
		const eventFiles = readdirSync(join(dir, "events")).filter((f) => f.endsWith(".parquet"));
		expect(part("events")).toMatchObject({ files: eventFiles.length, days: eventFiles.length, oldest: eventFiles.sort()[0].slice(0, 10) });
		expect(part("events")?.bytes).toBe(eventFiles.reduce((s, f) => s + statSync(join(dir, "events", f)).size, 0));
		expect(part("live")?.bytes).toBeGreaterThan(0);
		expect(part("rawArchive")?.files).toBeGreaterThan(0);
		expect(r.totalBytes).toBe(r.parts.reduce((s, p) => s + p.bytes, 0));
		expect(r.rows.parquetEvents).toBe(events.length + 10);
		expect(r.rows.parquetRecordings).toBe(recordings.length);
		expect(r.rows.liveEvents).toBe(0);
		expect(r.growth.days.length).toBeGreaterThan(0);
		const again = (await (await fetch(`${base}/v1/storage`, { headers: admin })).json()) as Report;
		expect(again.at).toBe(r.at); // cached
	});
});

describe("Right to Erasure", () => {
	test("signature checks", () => {
		const body = '{"a":1}';
		const t = Math.floor(NOW / 1000);
		const sig = createHmac("sha256", SECRET).update(`${t}.${body}`).digest("base64");
		expect(verifyRobloxSignature(`t=${t},v1=${sig}`, body, SECRET, NOW)).toEqual({ ok: true, t });
		expect(verifyRobloxSignature(`t=${t},v1=${sig}`, '{"a":2}', SECRET, NOW).ok).toBe(false);
		expect(verifyRobloxSignature(`t=${t - 3600},v1=${sig}`, body, SECRET, NOW)).toMatchObject({ ok: false, reason: expect.stringContaining("window") });
		expect(verifyRobloxSignature(`t=${t}`, body, SECRET, NOW)).toMatchObject({ ok: false, reason: expect.stringContaining("v1") });
		expect(verifyRobloxSignature(null, body, SECRET, NOW).ok).toBe(false);
	});

	function signed(body: unknown) {
		const text = JSON.stringify(body);
		const t = Math.floor(now / 1000);
		return { text, headers: { "roblox-signature": `t=${t},v1=${createHmac("sha256", SECRET).update(`${t}.${text}`).digest("base64")}` } };
	}

	test("webhook: sample notification, bad signature, another game, unknown user", async () => {
		const sample = signed({ NotificationId: "n0", EventType: "SampleNotification", EventPayload: {} });
		expect(await (await post("/v1/erasure", null, sample.headers, sample.text)).json()).toMatchObject({ sample: true });
		expect((await post("/v1/erasure", null, { "roblox-signature": "t=1,v1=AAAA" }, sample.text)).status).toBe(401);
		const other = signed({ NotificationId: "n1", EventType: "RightToErasureRequest", EventPayload: { UserId: 1001, GameIds: [999] } });
		expect(await (await post("/v1/erasure", null, other.headers, other.text)).json()).toMatchObject({ ignored: "another game" });
		const unknown = signed({ NotificationId: "n2", EventType: "RightToErasureRequest", EventPayload: { UserId: 5, GameIds: [4242] } });
		expect(await (await post("/v1/erasure", null, unknown.headers, unknown.text)).json()).toMatchObject({ erased: 0 });
	});

	test("webhook: a UserId with no pid still loses its notification rows (security audit 2026-12-06 S13.1)", async () => {
		const at = now;
		expect((await post("/v1/notify/intents", { v: 1, items: [{ op: "presence", u: 5005, online: true, at }] }, { authorization: `Bearer ${INGEST}` })).status).toBe(200);
		const view = async () => (await (await fetch(`${base}/v1/notify/user?uid=5005`, { headers: admin })).json()) as Record<string, unknown>;
		expect(await view()).toMatchObject({ known: true });
		const req = signed({ NotificationId: "n2b", EventType: "RightToErasureRequest", EventPayload: { UserId: 5005, GameIds: [4242] } });
		expect(await (await post("/v1/erasure", null, req.headers, req.text)).json()).toMatchObject({ erased: 0 });
		expect(await view()).toMatchObject({ known: false, state: null });
	});

	test("webhook: UserId -> pid through the DataStore, then every copy of the rows goes", async () => {
		const pid = PID_WEBHOOK;
		const has = async () => {
			const r = (await (await post("/v1/query/timeline", { filters: { from: dayStart - 30 * DAY, to: now }, options: { pid } }, admin)).json()) as { result: { events: unknown[] } };
			return r.result.events.length;
		};
		expect(await has()).toBeGreaterThan(0);
		const req = signed({ NotificationId: "n3", EventType: "RightToErasureRequest", EventTime: new Date(now).toISOString(), EventPayload: { UserId: 1001, GameIds: [4242] } });
		const r = await post("/v1/erasure", null, req.headers, req.text);
		expect(await r.json()).toMatchObject({ ok: true, erased: 1 });
		expect(ocCalls.at(-1)).toBe("https://apis.roblox.com/cloud/v2/universes/4242/data-stores/TypeTorchAnalytics/entries/p%2F1001");
		await app.warehouse?.rewriteErased();
		expect(await has()).toBe(0);
		// Raw archives and rollups are rewritten too.
		const archives = readdirSync(join(dir, "raw", "archive")).flatMap((d) => readdirSync(join(dir, "raw", "archive", d)).map((f) => join(dir, "raw", "archive", d, f)));
		for (const file of archives) expect(gunzipSync(readFileSync(file)).toString("utf8")).not.toContain(`"pid":"${pid}"`);
		const players = (await (await fetch(`${base}/v1/rollups/players?pid=${pid}`, { headers: admin })).json()) as { rows: unknown[] };
		expect(players.rows).toEqual([]);
		// Rows arriving later for that pid are dropped at load.
		await post("/v1/ingest", null, ingestHeaders, gz({ events: [{ ...events.find((e) => e.pid === pid), t: now - 1000 }] }));
		await app.load();
		expect(await has()).toBe(0);
		const log = readFileSync(join(dir, "erasure", "log.jsonl"), "utf8");
		expect(log).not.toContain("1001");
	});

	test("webhook: UserId -> pids through the identity table (no DataStore link), then the identity row goes", async () => {
		const has = async () => {
			const r = (await (await post("/v1/query/timeline", { filters: { from: dayStart - 30 * DAY, to: now }, options: { pid: PID_IDENT } }, admin)).json()) as { result: { events: unknown[] } };
			return r.result.events.length;
		};
		expect(await has()).toBeGreaterThan(0);
		const req = signed({ NotificationId: "n4", EventType: "RightToErasureRequest", EventTime: new Date(now).toISOString(), EventPayload: { UserId: 3003, GameIds: [4242] } });
		const r = await post("/v1/erasure", null, req.headers, req.text);
		expect(await r.json()).toMatchObject({ ok: true, erased: 1 });
		await app.warehouse?.rewriteErased();
		expect(await has()).toBe(0);
		const who = (await (await fetch(`${base}/v1/identity?uid=3003`, { headers: admin })).json()) as { identities: unknown[] };
		expect(who.identities).toEqual([]);
		// An identity row for an erased pid is not taken again.
		await post("/v1/identity", { pid: PID_IDENT, uid: 3003 }, { authorization: `Bearer ${INGEST}` });
		expect(((await (await fetch(`${base}/v1/identity?pid=${PID_IDENT}`, { headers: admin })).json()) as { identities: unknown[] }).identities).toEqual([]);
		expect(readFileSync(join(dir, "erasure", "log.jsonl"), "utf8")).not.toContain("3003");
	});

	test("by pid with the admin token", async () => {
		const pid = PID_ADMIN;
		const r = await post("/v1/erasure", { pid }, admin);
		expect(r.status).toBe(200);
		await app.warehouse?.rewriteErased();
		const t = (await (await post("/v1/query/timeline", { filters: { from: dayStart - 30 * DAY, to: now }, options: { pid } }, admin)).json()) as { result: { events: unknown[] } };
		expect(t.result.events).toEqual([]);
		const viaSql = await sql(`SELECT COUNT(*) FROM events WHERE pid = '${pid}'`);
		expect(viaSql.body.rows[0][0]).toBe(0);
		expect((await post("/v1/erasure", { pid: "x'; DROP" }, admin)).status).toBe(400);
	});
});

describe("settings and health", () => {
	test("live dials from data/settings.json", async () => {
		writeFileSync(join(dir, "settings.json"), JSON.stringify({ recordShare: 0.25, techEvery: 60, token: "never-served-0123456789", events: "x" }));
		expect((await fetch(`${base}/v1/settings`)).status).toBe(401);
		// Reading is the admin's: the API key writes, it reads nothing.
		expect((await fetch(`${base}/v1/settings`, { headers: { authorization: `Bearer ${INGEST}` } })).status).toBe(401);
		const r = await fetch(`${base}/v1/settings`, { headers: admin });
		expect(await r.json()).toEqual({ recordShare: 0.25, techEvery: 60 });
	});

	test("auth/check also says which parts the server runs (the CLI refuses a token for a part that is off)", async () => {
		const check = (token: string) => fetch(`${base}/v1/auth/check`, { headers: { authorization: `Bearer ${token}` } });
		expect(await (await check(INGEST)).json()).toMatchObject({ ok: true, role: "game", parts: { analytics: true, fleet: false } });
		expect(await (await check(ADMIN)).json()).toMatchObject({ ok: true, role: "admin", parts: { analytics: true, fleet: false } });
	});

	test("healthz: public ok, details with the admin token", async () => {
		expect(await (await fetch(`${base}/healthz`)).json()).toEqual({ ok: true });
		const h = (await (await fetch(`${base}/healthz`, { headers: admin })).json()) as { analytics: { loaderLagSeconds: number; loadedRows: number }; rssMb: number };
		expect(h.analytics.loaderLagSeconds).toBe(0);
		expect(h.analytics.loadedRows).toBeGreaterThan(0);
		expect(h.rssMb).toBeGreaterThan(0);
	});
});

test("a restart loads raw files the last run left open", async () => {
	const other = mkdtempSync(join(tmpdir(), "tt-analytics-restart-"));
	try {
		const incoming = join(other, "raw", "incoming");
		mkdirSync(incoming, { recursive: true });
		writeFileSync(join(incoming, `events-${NOW}-1.ndjson.open`), events.slice(0, 5).map((e) => `${JSON.stringify(e)}\n`).join(""));
		const cfg = { ...config(), dataDir: other };
		const second = await startApp(cfg, { clock: () => NOW, manualJobs: true, log: () => {} });
		expect((await second.load()).rows).toBe(5);
		await second.stop();
	} finally {
		rmSync(other, { recursive: true, force: true });
	}
});
