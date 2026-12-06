/**
 * Banning and unbanning: POST /v1/players/<pid>/ban and /unban through a fake Roblox (never the real one): who may, what
 * is sent, the audit log, the limits, timeouts and refusals. All tokens and ids are made up.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { BanInputError, parseBan, parseUnban, PlayerBansReader } from "../src/server/player-bans.ts";
import { ADMIN, API, T0, asJson, bearer, harness, json, post, type Harness } from "./harness.ts";

const UNIVERSE = 5_550_003;
const OPEN_CLOUD = "fake-open-cloud-key-for-ban-change-tests";
const LOOKUP = "lookup-token-for-ban-tests-0123456789abc";
const UID = 4242;
const UID2 = 4343;
const OWNER = 7007;
const VIEWER = 8008;
const SECRET = "zz-private-note-zz";
const XT = { "x-typetorch": "1" };
const BAN = { durationSeconds: 86_400, displayReason: "Cheating", privateReason: SECRET, excludeAltAccounts: true };

type Write = { url: URL; method: string; headers: Record<string, string>; body: any };

/** Roblox's restrictions in memory. `fail`: what the next writes answer ("timeout" = no answer). */
class FakeRestrictions {
	writes: Write[] = [];
	reads = 0;
	fail: number | "timeout" | undefined;
	state = new Map<string, Record<string, unknown>>();
	hold: Promise<void> | undefined;
	fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
		const url = new URL(String(input));
		if (url.host !== "apis.roblox.com") return new Response("{}", { status: 404 });
		const one = new RegExp(`^/cloud/v2/universes/${UNIVERSE}/user-restrictions/(\\d+)$`).exec(url.pathname);
		if (init.method === "PATCH" && one) {
			const body = JSON.parse(String(init.body));
			this.writes.push({ url, method: init.method, headers: init.headers as Record<string, string>, body });
			if (this.hold) await this.hold;
			if (this.fail === "timeout") throw new DOMException("The operation timed out.", "TimeoutError");
			// Roblox may quote the request back.
			if (this.fail) return new Response(JSON.stringify({ message: `no: ${SECRET} ${OPEN_CLOUD}` }), { status: this.fail });
			const resource = { user: `users/${one[1]}`, updateTime: "2026-12-01T10:00:00Z", gameJoinRestriction: { startTime: "2026-12-01T10:00:00Z", ...body.gameJoinRestriction } };
			this.state.set(one[1] as string, resource);
			return Response.json(resource);
		}
		this.reads++;
		if (one) return this.state.has(one[1] as string) ? Response.json(this.state.get(one[1] as string)) : new Response("{}", { status: 404 });
		return Response.json({ logs: [] });
	}) as typeof fetch;
}

describe("ban changes", () => {
	let h: Harness;
	let roblox: FakeRestrictions;
	let owner: Record<string, string>;
	let viewer: Record<string, string>;
	beforeEach(async () => {
		roblox = new FakeRestrictions();
		h = await harness({ TYPETORCH_UNIVERSE_ID: String(UNIVERSE), OPENCLOUD_API_KEY: OPEN_CLOUD, TYPETORCH_LOOKUP_TOKEN: LOOKUP, TYPETORCH_WEB_VIEWERS: String(VIEWER) }, { fetch: roblox.fetch });
		const rows = [
			{ pid: "pOne", uid: UID, t: T0 },
			{ pid: "pTwo", uid: UID2, t: T0 },
		];
		expect((await h.call("/v1/identity", post(API, { identities: rows }))).status).toBe(202);
		expect((await h.call("/v1/access", { method: "PUT", ...json({ seq: 1, owners: [OWNER] }), headers: { ...bearer(ADMIN), "content-type": "application/json" } })).status).toBe(200);
		owner = { cookie: `tt_session=${h.app.sessions.create({ kind: "roblox", userId: OWNER, name: "Owner" }, "admin")}`, "content-type": "application/json" };
		viewer = { cookie: `tt_session=${h.app.sessions.create({ kind: "roblox", userId: VIEWER, name: "Viewer" }, "web")}`, "content-type": "application/json" };
	});
	afterEach(() => h.close());

	const send = (path: string, body: unknown, headers: Record<string, string> = bearer(ADMIN), ip?: string) =>
		h.call(path, { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json", ...headers }, ...(ip ? { ip } : {}) });
	const audit = async (action: string) => (await asJson(await h.call(`/v1/admin/audit?action=${action}`, { headers: bearer(ADMIN) }))).entries as Record<string, any>[];
	/** The private reason and the key are nowhere: the audit log (all of it) and the server's log lines. */
	const clean = async () => {
		const all = JSON.stringify(await asJson(await h.call("/v1/admin/audit?limit=500", { headers: bearer(ADMIN) }))) + h.logs.join("\n");
		expect(all).not.toContain(SECRET);
		expect(all).not.toContain(OPEN_CLOUD);
	};

	test("a timed ban: one PATCH with Roblox's fields, the answer and the audit log without the private reason", async () => {
		const res = await send("/v1/players/pOne/ban", { ...BAN, uid: UID });
		const text = await res.text();
		expect(res.status).toBe(200);
		expect(JSON.parse(text)).toMatchObject({ ok: true, pid: "pOne", uid: UID, current: { active: true, durationSeconds: 86_400, ends: "2026-12-02T10:00:00.000Z", displayReason: "Cheating", excludeAltAccounts: true } });
		expect(text).not.toContain(SECRET);
		expect(roblox.writes).toHaveLength(1);
		const w = roblox.writes[0] as Write;
		expect(w.url.href).toBe(`https://apis.roblox.com/cloud/v2/universes/${UNIVERSE}/user-restrictions/${UID}?updateMask=gameJoinRestriction`);
		expect(w.headers["x-api-key"]).toBe(OPEN_CLOUD);
		expect(w.body).toEqual({ gameJoinRestriction: { active: true, duration: "86400s", displayReason: "Cheating", privateReason: SECRET, excludeAltAccounts: true } });
		const [entry] = await audit("player.ban");
		expect(entry).toMatchObject({ actor: "admin token", role: "admin", outcome: "ok", status: 200, details: { pid: "pOne", uid: UID, duration: "86400s", alts: false } });
		await clean();
	});

	test("a permanent ban has no duration; alts covered by default; unban sends active: false only", async () => {
		expect((await send("/v1/players/pOne/ban", { durationSeconds: null, displayReason: "Bye" })).status).toBe(200);
		expect(roblox.writes[0]?.body).toEqual({ gameJoinRestriction: { active: true, displayReason: "Bye", excludeAltAccounts: false } });
		const res = await asJson(await send("/v1/players/pOne/unban", {}));
		expect(res).toMatchObject({ ok: true, uid: UID, current: { active: false } });
		expect(roblox.writes[1]?.body).toEqual({ gameJoinRestriction: { active: false } });
		expect((await audit("player.ban"))[0]?.details).toEqual({ pid: "pOne", uid: UID, duration: "permanent", alts: true });
		expect((await audit("player.unban"))[0]).toMatchObject({ outcome: "ok", details: { pid: "pOne", uid: UID } });
	});

	test("a write drops the player's cached answer (and only theirs)", async () => {
		const read = async (pid: string) => asJson(await h.call(`/v1/players/${pid}/bans`, { headers: bearer(ADMIN) }));
		expect((await read("pOne")).current).toBeNull();
		await read("pTwo");
		const n = roblox.reads;
		expect((await send("/v1/players/pOne/ban", BAN)).status).toBe(200);
		expect((await read("pOne")).current).toMatchObject({ active: true });
		expect(roblox.reads).toBe(n + 2);
		await read("pTwo");
		expect(roblox.reads).toBe(n + 2);
		expect((await send("/v1/players/pOne/unban", {})).status).toBe(200);
		expect((await read("pOne")).current).toMatchObject({ active: false });
	});

	test("admins only: nobody, viewers, the fleet key, the lookup token, other keys; each known caller's refusal is audited", async () => {
		const keys: Record<string, string> = {};
		for (const role of ["game", "lookup", "support", "analyst", "admin"]) keys[role] = (await asJson(await h.call("/v1/admin/keys", post(ADMIN, { name: `${role}-key`, role })))).key;
		for (const kind of ["ban", "unban"]) {
			const path = `/v1/players/pOne/${kind}`;
			expect((await send(path, BAN, {})).status).toBe(401);
			expect((await send(path, BAN, bearer(API))).status).toBe(401);
			expect((await send(path, BAN, bearer(LOOKUP))).status).toBe(403);
			expect((await send(path, BAN, { ...viewer, ...XT })).status).toBe(403);
			for (const role of ["game", "lookup", "support", "analyst"]) expect((await send(path, BAN, bearer(keys[role] as string))).status).toBe(403);
			const entries = await audit(`player.${kind}`);
			expect(entries).toHaveLength(7);
			expect(entries.every((e) => e.outcome === "refused" && e.details.pid === "pOne")).toBe(true);
			expect(new Set(entries.map((e) => e.actor.replace(/ \([0-9a-z]{10}\)$/, "")))).toEqual(new Set(["api key", "lookup token", `roblox user ${VIEWER} (Viewer)`, "key game-key", "key lookup-key", "key support-key", "key analyst-key"]));
		}
		expect(roblox.writes).toHaveLength(0);
		// An admin key is an admin, as on the other admin routes.
		expect((await send("/v1/players/pOne/ban", BAN, bearer(keys.admin as string))).status).toBe(200);
		expect((await audit("player.ban"))[0]?.actor).toContain("key admin-key");
		await clean();
	});

	test("the explorer's cookie needs the CSRF header and this origin", async () => {
		expect((await send("/v1/players/pOne/ban", BAN, owner)).status).toBe(403);
		expect((await send("/v1/players/pOne/ban", BAN, { ...owner, ...XT, origin: "https://evil.example" })).status).toBe(403);
		expect(roblox.writes).toHaveLength(0);
		expect((await audit("player.ban")).map((e) => e.outcome)).toEqual(["refused", "refused"]);
		expect((await send("/v1/players/pOne/ban", BAN, { ...owner, ...XT })).status).toBe(200);
		expect((await audit("player.ban"))[0]).toMatchObject({ outcome: "ok", userId: OWNER, via: "cookie" });
	});

	test("bad requests never reach Roblox", async () => {
		const admin = bearer(ADMIN);
		let i = 0;
		const status = async (path: string, body: unknown) => (await send(path, body, admin, `10.0.0.${++i}`)).status;
		expect(await status("/v1/players/bad%20pid/ban", BAN)).toBe(400);
		expect(await status("/v1/players/pNobody/ban", BAN)).toBe(404);
		expect(await status("/v1/players/pOne/ban", { ...BAN, uid: UID2 })).toBe(409);
		expect(await status("/v1/players/pOne/unban", { uid: UID2 })).toBe(409);
		expect(await status("/v1/players/pOne/ban", { displayReason: "no length" })).toBe(400);
		expect(await status("/v1/players/pOne/ban", { ...BAN, privateReason: "x".repeat(17_000) })).toBe(413);
		expect((await h.call("/v1/players/pOne/ban", { method: "POST", body: "{", headers: { ...admin, "content-type": "application/json" } })).status).toBe(400);
		expect((await h.call("/v1/players/pOne/ban", { method: "POST", body: JSON.stringify(BAN), headers: { ...admin, "content-type": "text/plain" } })).status).toBe(415);
		for (const method of ["GET", "PUT", "DELETE"]) expect((await h.call("/v1/players/pOne/ban", { method, headers: admin })).status).toBe(405);
		expect(roblox.writes).toHaveLength(0);
		await clean();
	});

	test("an erased pid answers 404 like the read", async () => {
		expect((await h.call("/v1/erasure", post(ADMIN, { pid: "pOne" }))).status).toBeLessThan(300);
		expect((await h.call("/v1/players/pOne/bans", { headers: bearer(ADMIN) })).status).toBe(404);
		for (const kind of ["ban", "unban"]) {
			const res = await send(`/v1/players/pOne/${kind}`, kind === "ban" ? BAN : {});
			expect(res.status).toBe(404);
			expect(await asJson(res)).toEqual({ error: "no such player" });
		}
		expect(roblox.writes).toHaveLength(0);
	});

	test("Roblox refusing: clear words, the scope named, never Roblox's text; audited as not done", async () => {
		const want: [number, number, string][] = [
			[403, 502, "universe.user-restriction:write"],
			[401, 502, "universe.user-restriction:write"],
			[400, 422, "nothing changed"],
			[404, 502, "nothing changed"],
			[429, 429, "nothing changed"],
		];
		for (const [from, status, words] of want) {
			h.setNow(h.now() + 120_000);
			roblox.fail = from;
			const res = await send("/v1/players/pOne/ban", BAN);
			const text = await res.text();
			expect(res.status).toBe(status);
			expect(text).toContain(words);
			expect(text).not.toContain(SECRET);
			expect(text).not.toContain(OPEN_CLOUD);
			expect((await audit("player.ban"))[0]).toMatchObject({ outcome: status === 429 ? "refused" : "failed", status, details: { pid: "pOne", uid: UID, duration: "86400s" } });
		}
		expect(roblox.writes).toHaveLength(want.length);
		await clean();
	});

	test("no answer or a 5xx: sent once, said to be unknown, the cached answer dropped", async () => {
		for (const fail of ["timeout", 500, 503] as const) {
			h.setNow(h.now() + 120_000);
			await h.call("/v1/players/pOne/bans", { headers: bearer(ADMIN) });
			const writes = roblox.writes.length;
			const reads = roblox.reads;
			roblox.fail = fail;
			const res = await send("/v1/players/pOne/ban", BAN);
			expect(res.status).toBe(502);
			expect(await asJson(res)).toMatchObject({ unknown: true, error: expect.stringContaining("may or may not have gone through") });
			expect(roblox.writes.length).toBe(writes + 1);
			expect((await audit("player.ban"))[0]).toMatchObject({ outcome: "failed", details: { result: "unknown", uid: UID } });
			await h.call("/v1/players/pOne/bans", { headers: bearer(ADMIN) });
			expect(roblox.reads).toBe(reads + 2);
		}
		await clean();
	});

	test("rate limits: two changes a minute per player, 10 a minute per address", async () => {
		expect((await send("/v1/players/pOne/ban", BAN)).status).toBe(200);
		expect((await send("/v1/players/pOne/unban", {})).status).toBe(200);
		const third = await send("/v1/players/pOne/ban", BAN);
		expect(third.status).toBe(429);
		expect((await audit("player.ban"))[0]).toMatchObject({ outcome: "refused", status: 429, details: { pid: "pOne", uid: UID } });
		for (let i = 0; i < 7; i++) expect((await send("/v1/players/pNobody/ban", BAN)).status).toBe(404);
		const over = await send("/v1/players/pTwo/ban", BAN);
		expect(over.status).toBe(429);
		expect(Number(over.headers.get("retry-after"))).toBeGreaterThan(0);
		expect(roblox.writes).toHaveLength(2);
		h.setNow(h.now() + 60_000);
		expect((await send("/v1/players/pOne/ban", BAN)).status).toBe(200);
	});

	test("two changes for one player at once: the second is refused", async () => {
		let release = () => {};
		roblox.hold = new Promise<void>((done) => (release = done));
		const first = send("/v1/players/pOne/ban", BAN);
		while (roblox.writes.length === 0) await Bun.sleep(1);
		expect((await send("/v1/players/pOne/unban", {})).status).toBe(409);
		release();
		expect((await first).status).toBe(200);
		expect(roblox.writes).toHaveLength(1);
	});

	test("unconfigured: 409, Roblox never asked", async () => {
		const off = await harness({}, { fetch: roblox.fetch });
		try {
			await off.call("/v1/identity", post(API, { identities: [{ pid: "pOne", uid: UID, t: T0 }] }));
			const res = await off.call("/v1/players/pOne/ban", post(ADMIN, BAN));
			expect(res.status).toBe(409);
			expect((await asJson(res)).error).toContain("OPENCLOUD_API_KEY");
			expect(roblox.writes).toHaveLength(0);
		} finally {
			await off.close();
		}
	});
});

describe("ban input", () => {
	test("parseBan: Roblox's limits, a length always given, unknown fields refused, control characters dropped", () => {
		expect(parseBan({ durationSeconds: null, displayReason: " a\u0000\r\nb ", privateReason: "p", uid: 5 })).toEqual({ durationSeconds: null, displayReason: "a\nb", privateReason: "p", excludeAltAccounts: false, uid: 5 });
		expect(parseBan({ durationSeconds: 315_576_000_000, displayReason: "x".repeat(400), privateReason: "x".repeat(1000) }).durationSeconds).toBe(315_576_000_000);
		const ok = { durationSeconds: 60, displayReason: "x" };
		const bad: unknown[] = [null, [], "x", { displayReason: "x" }, { durationSeconds: 60 }, { ...ok, displayReason: "  " }, { ...ok, displayReason: "x".repeat(401) }, { ...ok, privateReason: "x".repeat(1001) }, { ...ok, privateReason: 5 }, { ...ok, excludeAltAccounts: "no" }, { ...ok, placeId: 1 }, { ...ok, uid: "5" }, { ...ok, uid: 0 }, ...[0, -1, 1.5, "60", 315_576_000_001, Number.NaN].map((durationSeconds) => ({ ...ok, durationSeconds }))];
		for (const b of bad) expect(() => parseBan(b)).toThrow(BanInputError);
		expect(parseUnban({})).toEqual({});
		expect(parseUnban({ uid: 5 })).toEqual({ uid: 5 });
		for (const b of [null, [], { reason: "x" }, { uid: -1 }]) expect(() => parseUnban(b)).toThrow(BanInputError);
	});

	test("a lookup that began before a write isn't kept", async () => {
		let release = () => {};
		const held = new Promise<void>((done) => (release = done));
		let reads = 0;
		const reader = new PlayerBansReader({
			apiKey: "fake",
			universeId: UNIVERSE,
			fetch: (async (input: string | URL | Request, init: RequestInit = {}) => {
				if (init.method === "PATCH") return Response.json({ gameJoinRestriction: { active: true } });
				if (++reads <= 2) await held;
				return String(input).includes(":listLogs") ? Response.json({ logs: [] }) : Response.json({ gameJoinRestriction: { active: reads > 2 } });
			}) as typeof fetch,
		});
		const old = reader.get(UID);
		await reader.ban(UID, { durationSeconds: null, displayReason: "x", privateReason: "", excludeAltAccounts: false });
		release();
		await old;
		expect((await reader.get(UID)).current?.active).toBe(true);
		expect(reads).toBe(4);
	});
});
