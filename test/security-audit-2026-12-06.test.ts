/**
 * Fixes for the backend security audit of 2026-12-06 (.audits/backend-2026-12-06*.md): SSRF on operator URLs (S3), the
 * fleet key's notify revs (S4), identity links (S8.1), ingest limits (A2.1, A2.3) and erasure by UserId (S13). Fake
 * hosts, fake DNS (test/harness.ts fakeResolve), no network.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { openSqlite } from "../src/fleet/db.ts";
import { IdentityStore } from "../src/fleet/identity.ts";
import { FleetService } from "../src/fleet/service.ts";
import { NotifyStore, REV_AHEAD_MS } from "../src/notify/store.ts";
import { RateLimiter } from "../src/server/http.ts";
import { RobloxProfiles } from "../src/server/roblox-profiles.ts";
import { checkPublicUrl, isPrivateAddress, safeFetch, staticUrlProblem, UnsafeUrl } from "../src/server/safe-fetch.ts";
import { ADMIN, API, T0, asJson, bearer, fakeResolve, harness, post, type Harness } from "./harness.ts";

const JSON_TYPE = { "content-type": "application/json" };

describe("SSRF guard: addresses", () => {
	test("private, loopback, link-local, metadata, CGNAT, ULA, mapped and NAT64 forms are private", () => {
		for (const ip of ["127.0.0.1", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "224.0.0.1", "255.255.255.255", "198.18.0.1", "::1", "::", "fc00::1", "fd12:3456::1", "fe80::1", "::ffff:127.0.0.1", "::ffff:169.254.169.254", "::ffff:7f00:1", "64:ff9b::a9fe:a9fe", "2002:7f00:1::", "2001:db8::1", "[::1]", "ff02::1", "not-an-ip"]) expect([ip, isPrivateAddress(ip)]).toEqual([ip, true]);
		for (const ip of ["93.184.215.14", "8.8.8.8", "172.32.0.1", "2606:4700::1111", "::ffff:8.8.8.8", "64:ff9b::808:808"]) expect([ip, isPrivateAddress(ip)]).toEqual([ip, false]);
	});
	test("checkPublicUrl: https only, no credentials, literal and resolved addresses checked (decimal IPv4 too)", async () => {
		const o = { resolve: fakeResolve };
		const refused = async (url: string) => {
			try {
				await checkPublicUrl(url, o);
				return "";
			} catch (error) {
				expect(error).toBeInstanceOf(UnsafeUrl);
				return (error as Error).message;
			}
		};
		expect(await refused("http://hooks.example.test/x")).toContain("https");
		expect(await refused("https://user:pw@hooks.example.test/x")).toContain("user");
		expect(await refused("https://127.0.0.1/x")).toContain("private");
		expect(await refused("https://2130706433/x")).toContain("private");
		expect(await refused("https://0x7f.1/x")).toContain("private");
		expect(await refused("https://[::ffff:169.254.169.254]/x")).toContain("private");
		expect(await refused("https://localhost/x")).toContain("local");
		expect(await refused("https://metadata.google.internal/x")).toContain("local");
		expect(await refused("https://private.example.test/x")).toContain("resolves");
		expect(await refused("https://hooks.example.test/x")).toBe("");
		// the message never holds the URL
		expect(await refused("https://private-secret-path.example.test/abc")).not.toContain("secret");
	});
	test("staticUrlProblem (the settings form): literal private addresses and local names, no DNS", () => {
		expect(staticUrlProblem("https://10.0.0.5/hook")).toContain("private");
		expect(staticUrlProblem("https://[fd00::1]/hook")).toContain("private");
		expect(staticUrlProblem("https://localhost:8000/hook")).toContain("local");
		expect(staticUrlProblem("https://discord.com/api/webhooks/1/x")).toBeNull();
	});
});

describe("SSRF guard: safeFetch", () => {
	const fakeFetch = (routes: Record<string, () => Response>, calls: { url: string; method: string }[]) =>
		(async (input: string | URL | Request, init?: RequestInit) => {
			const url = String(input);
			calls.push({ url, method: String(init?.method ?? "GET") });
			expect(init?.redirect).toBe("manual");
			const route = routes[url];
			return route ? route() : new Response("not found", { status: 404 });
		}) as unknown as typeof fetch;
	const redirect = (to: string, status = 302) => () => new Response(null, { status, headers: { location: to } });

	test("a redirect to a private address is refused before it is requested", async () => {
		const calls: { url: string; method: string }[] = [];
		const doFetch = fakeFetch({ "https://hooks.example.test/a": redirect("http://169.254.169.254/latest/meta-data/"), "https://hooks.example.test/b": redirect("https://loopback.example.test/admin") }, calls);
		await expect(safeFetch("https://hooks.example.test/a", { method: "POST", body: "{}" }, { fetch: doFetch, resolve: fakeResolve })).rejects.toBeInstanceOf(UnsafeUrl);
		await expect(safeFetch("https://hooks.example.test/b", { method: "POST", body: "{}" }, { fetch: doFetch, resolve: fakeResolve })).rejects.toBeInstanceOf(UnsafeUrl);
		expect(calls.map((c) => c.url)).toEqual(["https://hooks.example.test/a", "https://hooks.example.test/b"]);
	});
	test("public redirects: at most 3, 307 keeps the POST, 302 turns it into a GET; the body is cut", async () => {
		const calls: { url: string; method: string }[] = [];
		const doFetch = fakeFetch(
			{
				"https://hooks.example.test/1": redirect("https://hooks.example.test/2", 307),
				"https://hooks.example.test/2": redirect("/3", 302),
				"https://hooks.example.test/3": () => new Response("x".repeat(10_000), { status: 200 }),
				"https://hooks.example.test/loop": redirect("https://hooks.example.test/loop"),
			},
			calls,
		);
		const r = await safeFetch("https://hooks.example.test/1", { method: "POST", body: "{}" }, { fetch: doFetch, resolve: fakeResolve, maxBytes: 100 });
		expect(r).toMatchObject({ status: 200, ok: true, cut: true });
		expect(r.body.length).toBe(100);
		expect(calls.map((c) => c.method)).toEqual(["POST", "POST", "GET"]);
		await expect(safeFetch("https://hooks.example.test/loop", {}, { fetch: doFetch, resolve: fakeResolve })).rejects.toThrow("redirects");
	});
});

describe("alert webhook and migrate through the app", () => {
	let h: Harness;
	const hits: string[] = [];
	beforeAll(async () => {
		const doFetch = (async (input: string | URL | Request) => {
			const url = String(input);
			hits.push(url);
			if (url === "https://hooks.example.test/bounce") return new Response(null, { status: 302, headers: { location: "http://127.0.0.1:8000/api/v1/servers" } });
			return new Response(null, { status: 204 });
		}) as unknown as typeof fetch;
		h = await harness({ TYPETORCH_MIGRATE_ALLOW_PRIVATE: "0" }, { fetch: doFetch });
	});
	afterAll(() => h.close());
	const patch = (body: unknown) => h.call("/v1/admin/settings", { method: "PATCH", body: JSON.stringify(body), headers: { ...JSON_TYPE, ...bearer(ADMIN) } });
	const testAlert = () => h.call("/v1/admin/settings/test-alert", { method: "POST", headers: bearer(ADMIN) });

	test("a literal private webhook address can't be saved", async () => {
		for (const url of ["https://10.0.0.5/hook", "https://169.254.169.254/hook", "https://[::1]/hook", "https://localhost/hook"]) expect((await patch({ alertWebhookUrl: url })).status).toBe(400);
	});
	test("a name that resolves privately, or a redirect to a private address, is never requested; the test answer is generic", async () => {
		hits.length = 0;
		expect((await patch({ alertWebhookUrl: "https://private.example.test/hook" })).status).toBe(200);
		const a = await testAlert();
		expect(a.status).toBe(502);
		const body = await asJson(a);
		expect(body.error).toBe("the webhook could not be reached (it must be a public https address that answers within 5 s)");
		expect(hits).toEqual([]);
		expect((await patch({ alertWebhookUrl: "https://hooks.example.test/bounce" })).status).toBe(200);
		const b = await testAlert();
		expect((await asJson(b)).error).toBe(body.error);
		expect(hits).toEqual(["https://hooks.example.test/bounce"]);
		expect((await patch({ alertWebhookUrl: "https://hooks.example.test/ok" })).status).toBe(200);
		expect((await testAlert()).status).toBe(200);
		await patch({ alertWebhookUrl: null });
	});
	test("migrate: a loopback or private source is refused when private targets aren't allowed", async () => {
		const call = (url: string) => h.call("/v1/admin/migrate", { method: "POST", body: JSON.stringify({ action: "start", from: { kind: "backend", url, token: ADMIN } }), headers: { ...JSON_TYPE, ...bearer(ADMIN) } });
		for (const url of ["http://127.0.0.1:9", "https://10.0.0.7", "https://private.example.test"]) {
			const r = await call(url);
			expect(r.status).toBe(400);
			const text = JSON.stringify(await asJson(r));
			expect(text).toContain("TYPETORCH_MIGRATE_ALLOW_PRIVATE");
			expect(text).not.toContain(ADMIN);
		}
	});
	test("migrate: a source that resolves privately after the start is never requested", async () => {
		let lookups = 0;
		const asked: string[] = [];
		const doFetch = (async (input: string | URL | Request) => {
			asked.push(String(input));
			return new Response("{}");
		}) as unknown as typeof fetch;
		const m = await harness({ TYPETORCH_MIGRATE_ALLOW_PRIVATE: "0" }, { fetch: doFetch, resolve: async () => [lookups++ === 0 ? "93.184.216.34" : "10.0.0.7"] });
		try {
			const r = await m.call("/v1/admin/migrate", { method: "POST", body: JSON.stringify({ action: "start", from: { kind: "backend", url: "https://old.example.test", token: ADMIN } }), headers: { ...JSON_TYPE, ...bearer(ADMIN) } });
			expect(r.status).toBe(200);
			await Bun.sleep(100);
			expect(lookups).toBeGreaterThan(1);
			expect(asked.filter((u) => u.includes("old.example.test"))).toEqual([]);
		} finally {
			await m.close();
		}
	});
});

describe("notify revs (S4)", () => {
	test("the routes refuse a rev beyond now + 1 h (MAX_SAFE_INTEGER too); an owner can clear a player's revs", async () => {
		const h = await harness();
		try {
			const kinds = { gift: { template: "msg-gift", priority: 10, repeat: "per_key", send: "asap" } };
			expect((await h.call("/v1/notify/config", { method: "PUT", body: JSON.stringify({ dailyCap: 1, kinds }), headers: { ...JSON_TYPE, ...bearer(ADMIN) } })).status).toBe(200);
			const intents = (items: unknown[]) => h.call("/v1/notify/intents", post(API, { v: 1, items }));
			// the notify service runs on the app clock (notify.clock)
			const r = await asJson(
				await intents([
					{ op: "drop", u: 42, k: "gift", rev: Number.MAX_SAFE_INTEGER },
					{ op: "prefs", u: 42, off: ["gift"], rev: h.now() + 2 * REV_AHEAD_MS },
					{ op: "want", u: 42, k: "gift", key: "a", rev: h.now() },
				]),
			);
			expect(r.rejected).toEqual([
				{ i: 0, why: "bad_rev" },
				{ i: 1, why: "bad_rev" },
			]);
			expect(r.accepted).toBe(1);
			// reset: owners only, audited with counts
			expect((await h.call("/v1/notify/user/reset-rev", post(API, { uid: 42 }))).status).toBe(401);
			expect((await h.call("/v1/notify/user/reset-rev", post(ADMIN, { uid: "x" }))).status).toBe(400);
			const reset = await asJson(await h.call("/v1/notify/user/reset-rev", post(ADMIN, { uid: 42 })));
			expect(reset).toEqual({ ok: true, intents: 1, prefs: 0 });
			const audit = JSON.stringify(await asJson(await h.call("/v1/admin/audit?action=notify.user.reset-rev", { headers: bearer(ADMIN) })));
			expect(audit).toContain("notify.user.reset-rev");
		} finally {
			await h.close();
		}
	});
	test("a stored far-future rev (written before the check) can't block later items; prune clears it", async () => {
		const now = Date.UTC(2026, 11, 6);
		const db = await openSqlite(":memory:");
		const store = await NotifyStore.open(db, () => now);
		const o = { quietMs: 0, priority: () => 1 };
		await db.run("INSERT INTO notify_prefs (user_id, off, rev, updated) VALUES (7, '[\"gift\"]', ?, ?)", [Number.MAX_SAFE_INTEGER, now]);
		await db.run("INSERT INTO notify_intents (user_id, kind, key, at, until, rev, status, updated) VALUES (7, 'gift', 'a', ?, ?, ?, 'dropped', ?)", [now, now, Number.MAX_SAFE_INTEGER, now]);
		const r = await store.apply(
			[
				{ op: "prefs", u: 7, off: [], rev: now },
				{ op: "want", u: 7, k: "gift", key: "a", at: now, until: now + 3_600_000, params: null, data: null, template: null, rev: now },
			],
			o,
		);
		expect(r).toMatchObject({ accepted: 2, stale: 0 });
		expect((await store.prefs(7))?.off).toEqual([]);
		await db.run("UPDATE notify_prefs SET rev = ? WHERE user_id = 7", [Number.MAX_SAFE_INTEGER]);
		await store.prune(now);
		expect((await store.prefs(7))?.rev).toBe(0);
		expect(await store.resetRevs(7)).toEqual({ intents: 1, prefs: 0 });
		await db.close();
	});
});

describe("identities (S8.1), limiter maps (A2.3), erasure helpers (S13)", () => {
	test("a pid keeps its first UserId; a conflicting row is refused, counted and logged without ids", async () => {
		const db = await openSqlite(":memory:");
		const logs: string[] = [];
		const ids = await IdentityStore.open(db, { log: (l) => logs.push(l) });
		expect(await ids.upsert([{ pid: "p1", uid: 100, t: 1000 }])).toBe(1);
		expect(await ids.upsert([{ pid: "p1", uid: 999, t: 2000 }])).toBe(0);
		expect(await ids.upsert([{ pid: "p1", uid: 100, t: 3000 }])).toBe(1);
		expect(await ids.byPid("p1")).toMatchObject({ uid: 100, lastSeen: new Date(3000).toISOString() });
		expect(ids.conflicts).toBe(1);
		expect(logs.join("\n")).not.toMatch(/p1|999|100\b/);
		await db.close();
	});
	test("a RateLimiter tracks at most maxKeys keys (the least recently used go)", () => {
		const l = new RateLimiter(1, () => 0, 100);
		for (let i = 0; i < 1000; i++) l.take(`ip${i}`);
		expect(l.size).toBe(100);
		// the newest are still limited
		expect(l.take("ip999")).toBe(false);
	});
	test("erasure: debug bundles naming the UserId go, others stay; the profile cache forgets the player", async () => {
		const service = await FleetService.open({ db: await openSqlite(":memory:"), clock: () => T0 });
		const bundle = (id: string, players: unknown[]) => service.bundle({ v: 1, id, j: "job-a", code: "manual", level: "info", message: "m", t: T0 / 1000, players, playerLogs: {} });
		await bundle("a".repeat(32), [{ userId: 123456789, name: "erased-player" }]);
		await bundle("b".repeat(32), [{ userId: 1234567890, name: "other" }]);
		await bundle("c".repeat(32), []);
		expect(await service.eraseUserBundles(123456789)).toBe(1);
		expect((await service.bundles("job-a")).map((b) => b.id).sort()).toEqual(["b".repeat(32), "c".repeat(32)]);
		await service.close();
		const profiles = new RobloxProfiles({ fetch: (async () => new Response(JSON.stringify({ id: 5, name: "someone", displayName: "S" }), { status: 200 })) as unknown as typeof fetch });
		await profiles.get(5).catch(() => undefined);
		profiles.forget(5);
		expect(profiles.peek(5)).toBeUndefined();
	});
});

describe("ingest limits (A2.1)", () => {
	let h: Harness;
	beforeAll(async () => {
		h = await harness({ TYPETORCH_NEW_JOBS_PER_MINUTE: "100", TYPETORCH_JOB_PER_MINUTE: "1000", TYPETORCH_IP_PER_MINUTE: "100000" });
	});
	afterAll(() => h.close());
	const event = (job: string) => ({ v: 1, t: T0, kind: "custom", name: "sec_test", sid: "s-sec-1", pid: "pSec1", job, art: "art-1", src: "server" });
	test("random JobIds count against the new servers a minute; a known one keeps going", async () => {
		const statuses: number[] = [];
		for (let i = 0; i < 101; i++) statuses.push((await h.call("/v1/ingest", post(API, { events: [event(`rand-job-${i}`)] }))).status);
		expect(statuses.slice(0, 100).every((s) => s === 202)).toBe(true);
		expect(statuses[100]).toBe(429);
		expect((await h.call("/v1/ingest", post(API, { events: [event("rand-job-3")] }))).status).toBe(202);
		h.setNow(h.now() + 61_000);
		expect((await h.call("/v1/ingest", post(API, { events: [event("rand-job-new")] }))).status).toBe(202);
	});
});
