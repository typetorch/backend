/**
 * POST /v1/fleet/audit: a game server's run_luau decisions into the audit log (fleet/audit.ts): the auth (no key, the
 * admin token, a web session, a named game / lookup / admin key, the env game key), strict validation, the 8 KB cap,
 * the per-JobId and per-key limits, and that a record lands in GET /v1/admin/audit whole (fields at their caps too).
 * Every token is made up.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { FLEET_AUDIT_BODY_MAX, FLEET_AUDIT_PER_JOB_MINUTE, FLEET_AUDIT_PER_KEY_MINUTE, FLEET_AUDIT_TEXT, parseFleetAudit } from "../src/fleet/audit.ts";
import { AUDIT_DETAILS_MAX } from "../src/server/audit.ts";
import { ADMIN, API, T0, asJson, bearer, harness, type Harness, setOwners } from "./harness.ts";

const OWNER = 4004;
const VIEWER = 5005;
const SHA = "ab".repeat(32);

/** A record as the framework sends it (the contract). */
const record = (over: Record<string, unknown> = {}) => ({
	v: 1,
	kind: "run_luau",
	at: Math.floor(T0 / 1000),
	user: 1001,
	name: "DevUser",
	place: 123456789,
	job: "audit-job-0000-1111-2222-333333333333",
	branch: "dev",
	artifact: "art-42",
	session: "sess-1",
	request: "req-1",
	conversation: "conv-1",
	description: "counts the parts in Workspace",
	sha256: SHA,
	outcome: "ok",
	ms: 12.5,
	...over,
});

type Entry = { action: string; actor: string; actorKind: string; role: string; via: string; outcome: string; userId: number | null; details: Record<string, unknown> | null };

describe("POST /v1/fleet/audit", () => {
	let h: Harness;
	let web: Record<string, string>;
	let owner: Record<string, string>;
	const keys: Record<string, { id: string; key: string }> = {};
	/** Each call from its own address unless given, a minute later than the last (the limiters refill). */
	const send = (body: unknown, headers: Record<string, string> = bearer(API), tick = true) => {
		if (tick) h.setNow(h.now() + 60_000);
		return h.call("/v1/fleet/audit", { method: "POST", body: typeof body === "string" ? body : JSON.stringify(body), headers: { "content-type": "application/json", ...headers } });
	};
	const entries = async (query = "?action=fleet.run_luau"): Promise<Entry[]> => (await asJson(await h.call(`/v1/admin/audit${query}`, { headers: bearer(ADMIN) }))).entries as Entry[];

	beforeAll(async () => {
		h = await harness({ TYPETORCH_PARTS: "fleet", TYPETORCH_WEB_VIEWERS: String(VIEWER) });
		expect(await setOwners(h, [OWNER])).toBe(200);
		web = { cookie: `tt_session=${h.app.sessions.create({ kind: "roblox", userId: VIEWER, name: "Viewer" }, "web")}` };
		owner = { cookie: `tt_session=${h.app.sessions.create({ kind: "roblox", userId: OWNER, name: "Owner" }, "admin")}` };
		for (const role of ["game", "lookup", "admin"]) {
			const r = await h.call("/v1/admin/keys", { method: "POST", headers: { "content-type": "application/json", ...bearer(ADMIN) }, body: JSON.stringify({ name: `${role}-key`, role }) });
			expect(r.status).toBe(201);
			keys[role] = (await asJson(r)) as { id: string; key: string };
		}
	});
	afterAll(() => h.close());

	test("auth: the game key (env or a named game key) only; admins and the web role get no write here", async () => {
		const before = (await entries()).length;
		expect((await send(record(), {})).status).toBe(401);
		expect((await send(record(), bearer("wrong-game-key-0123456789abcdef"))).status).toBe(401);
		// The admin token and an owner's or viewer's session are not the game key (game routes take the API key only).
		expect((await send(record(), bearer(ADMIN))).status).toBe(401);
		expect((await send(record(), { ...owner, "x-typetorch": "1", origin: "http://localhost" })).status).toBe(401);
		expect((await send(record(), web)).status).toBe(401);
		// A named lookup key lacks ingest:write (keys.ts scopeOf); a named admin key holds every scope, so it may send.
		const lookup = await send(record(), bearer(keys.lookup?.key as string));
		expect(lookup.status).toBe(403);
		expect(await asJson(lookup)).toMatchObject({ error: "forbidden", need: "ingest:write" });
		expect((await send(record(), bearer(keys.admin?.key as string))).status).toBe(200);
		const named = await send(record(), bearer(keys.game?.key as string));
		expect(named.status).toBe(200);
		const ok = await send(record());
		expect(ok.status).toBe(200);
		expect(await asJson(ok)).toEqual({ ok: true });
		const got = await entries();
		expect(got.length).toBe(before + 3);
		// The actor is the key, never the claimed user.
		expect(got[0]).toMatchObject({ actor: expect.stringContaining("key fleet (from env)"), actorKind: "api-key", role: "game", via: "bearer", userId: null });
		expect(got[1]?.actor).toBe(`key game-key (${keys.game?.id})`);
		expect((await h.call("/v1/fleet/audit", { headers: bearer(API) })).status).toBe(405);
	});

	test("an accepted record lands in the audit listing with every field, filterable by action and outcome", async () => {
		expect((await send(record({ outcome: "denied", request: "req-denied", error: "not allowed on prod" }))).status).toBe(200);
		expect((await send(record({ outcome: "timeout", request: "req-timeout" }))).status).toBe(200);
		expect((await send(record({ outcome: "error", request: "req-error", error: "attempt to index nil", session: undefined, conversation: undefined, ms: undefined }))).status).toBe(200);
		const [error, timeout, denied] = await entries();
		expect(denied).toMatchObject({ action: "fleet.run_luau", outcome: "refused" });
		expect(denied?.details).toEqual({ at: Math.floor(T0 / 1000), user: 1001, name: "DevUser", place: 123456789, job: "audit-job-0000-1111-2222-333333333333", branch: "dev", artifact: "art-42", session: "sess-1", request: "req-denied", conversation: "conv-1", description: "counts the parts in Workspace", sha256: SHA, outcome: "denied", error: "not allowed on prod", ms: 12.5 });
		expect(timeout).toMatchObject({ outcome: "failed", details: { outcome: "timeout" } });
		expect(error?.details).not.toHaveProperty("session");
		expect(error?.details).not.toHaveProperty("ms");
		expect(error).toMatchObject({ outcome: "failed", details: { outcome: "error", error: "attempt to index nil" } });
		const refused = await entries("?action=fleet.*&outcome=refused");
		expect(refused.map((e) => e.details?.request)).toEqual(["req-denied"]);
		const facets = await asJson(await h.call("/v1/admin/audit?facets=1&limit=1", { headers: bearer(ADMIN) }));
		expect(facets.facets.actions.map((a: { action: string }) => a.action)).toContain("fleet.run_luau");
		// The audit listing stays owners-only.
		expect((await h.call("/v1/admin/audit?action=fleet.run_luau", { headers: bearer(API) })).status).toBe(401);
		expect((await h.call("/v1/admin/audit?action=fleet.run_luau", { headers: web })).status).toBe(403);
	});

	test("fields at their caps (every character escaped in JSON) come back whole", async () => {
		const full = (n: number) => '"'.repeat(n);
		const big = record({
			name: full(FLEET_AUDIT_TEXT.name),
			job: "j".repeat(FLEET_AUDIT_TEXT.job),
			branch: full(FLEET_AUDIT_TEXT.branch),
			artifact: full(FLEET_AUDIT_TEXT.artifact),
			session: full(FLEET_AUDIT_TEXT.session),
			request: full(FLEET_AUDIT_TEXT.request),
			conversation: full(FLEET_AUDIT_TEXT.conversation),
			description: full(FLEET_AUDIT_TEXT.description),
			error: "\\".repeat(FLEET_AUDIT_TEXT.error),
			user: -Number.MAX_SAFE_INTEGER,
			place: Number.MAX_SAFE_INTEGER,
			ms: 86_399_999.123456,
		});
		expect(JSON.stringify(big).length).toBeLessThan(FLEET_AUDIT_BODY_MAX);
		expect(JSON.stringify(big).length).toBeLessThan(AUDIT_DETAILS_MAX);
		expect((await send(big)).status).toBe(200);
		const [got] = await entries();
		const { v: _v, kind: _kind, ...fields } = big;
		expect(got?.details).toEqual(fields);
		// Unicode stays whole too.
		expect((await send(record({ description: "é".repeat(FLEET_AUDIT_TEXT.description) }))).status).toBe(200);
		expect((await entries())[0]?.details?.description).toBe("é".repeat(500));
	});

	test("validation: every field strict; a refused record writes nothing", async () => {
		const before = (await entries()).length;
		const bad: [string, unknown][] = [
			["not an object", [record()]],
			["null", null],
			["unknown field", record({ code: "print(1)" })],
			["v 2", record({ v: 2 })],
			["unknown kind", record({ kind: "exec" })],
			["no kind", record({ kind: undefined })],
			["at string", record({ at: "1760000000" })],
			["at ms", record({ at: T0 })],
			["at negative", record({ at: -1 })],
			["user float", record({ user: 1.5 })],
			["user string", record({ user: "1001" })],
			["user unsafe", record({ user: 2 ** 60 })],
			["place negative", record({ place: -1 })],
			["no name", record({ name: undefined })],
			["name number", record({ name: 7 })],
			["name long", record({ name: "n".repeat(65) })],
			["job long", record({ job: "j".repeat(65) })],
			["job NUL", record({ job: "a\u0000b" })],
			["branch long", record({ branch: "b".repeat(65) })],
			["artifact long", record({ artifact: "a".repeat(129) })],
			["session null", record({ session: null })],
			["request long", record({ request: "r".repeat(129) })],
			["conversation long", record({ conversation: "c".repeat(129) })],
			["description long", record({ description: "d".repeat(501) })],
			["description lone surrogate", record({ description: "a\ud800b" })],
			["sha short", record({ sha256: "ab".repeat(31) })],
			["sha not hex", record({ sha256: "zz".repeat(32) })],
			["outcome unknown", record({ outcome: "maybe" })],
			["error long", record({ error: "e".repeat(501) })],
			["ms negative", record({ ms: -1 })],
			["ms string", record({ ms: "5" })],
		];
		for (const [name, body] of bad) expect(`${name} ${(await send(body)).status}`).toBe(`${name} 400`);
		// JSON can't say NaN or Infinity, but 1e999 parses to Infinity.
		for (const field of ["at", "ms", "user", "place"]) {
			const text = JSON.stringify(record()).replace(new RegExp(`"${field}":[^,}]+`), `"${field}":1e999`);
			expect(`${field} ${(await send(text)).status}`).toBe(`${field} 400`);
		}
		expect((await send("{not json")).status).toBe(400);
		expect(() => parseFleetAudit({ ...record(), ms: Number.NaN })).toThrow("ms must be");
		expect(() => parseFleetAudit({ ...record(), at: Number.POSITIVE_INFINITY })).toThrow("at must be");
		// The 8 KB cap.
		const huge = JSON.stringify(record()).replace('"v":1', `"v":1${" ".repeat(FLEET_AUDIT_BODY_MAX)}`);
		expect((await send(huge)).status).toBe(413);
		expect((await entries()).length).toBe(before);
		// Gzip like the other game posts (8 KB inflated at most).
		const gz = (text: string) => h.call("/v1/fleet/audit", { method: "POST", body: Bun.gzipSync(new TextEncoder().encode(text)), headers: { "content-type": "application/json", "content-encoding": "gzip", ...bearer(API) } });
		h.setNow(h.now() + 60_000);
		expect((await gz(huge)).status).toBe(413);
		expect((await entries()).length).toBe(before);
		h.setNow(h.now() + 60_000);
		expect((await gz(JSON.stringify(record({ request: "req-gzip" })))).status).toBe(200);
		expect((await entries())[0]?.details?.request).toBe("req-gzip");
		// The sha is kept lower case.
		expect((await send(record({ sha256: SHA.toUpperCase(), request: "req-upper" }))).status).toBe(200);
		expect((await entries())[0]?.details?.sha256).toBe(SHA);
	});

	test("never a secret: a key pasted into a field is redacted", async () => {
		expect((await send(record({ description: `oops ${API}`, error: `and ${ADMIN}` }))).status).toBe(200);
		const [got] = await entries();
		expect(got?.details).toMatchObject({ description: "[redacted]", error: "[redacted]" });
		const raw = JSON.stringify(await entries("?action=fleet.*&limit=500"));
		expect(raw).not.toContain(API);
		expect(raw).not.toContain(ADMIN);
	});

	test("rate limits: per JobId, then per key; a refused record writes nothing", async () => {
		h.setNow(h.now() + 10 * 60_000);
		const before = (await entries("?action=fleet.*&limit=500")).length;
		const one = (job: string, headers = bearer(API)) => send(record({ job }), headers, false);
		for (let i = 0; i < FLEET_AUDIT_PER_JOB_MINUTE; i++) expect((await one("busy-job")).status).toBe(200);
		const over = await one("busy-job");
		expect(over.status).toBe(429);
		expect(Number(over.headers.get("retry-after"))).toBeGreaterThan(0);
		// Another JobId still goes until the key's own limit.
		const left = FLEET_AUDIT_PER_KEY_MINUTE - FLEET_AUDIT_PER_JOB_MINUTE - 1;
		for (let i = 0; i < left; i++) expect((await one(`job-${i % 30}`)).status).toBe(200);
		expect((await one("fresh-job")).status).toBe(429);
		// Another key has its own budget.
		expect((await one("fresh-job", bearer(keys.game?.key as string))).status).toBe(200);
		// Studio's empty JobId is limited per address.
		expect((await one("", bearer(keys.admin?.key as string))).status).toBe(200);
		expect((await entries("?action=fleet.*&limit=500")).length).toBe(before + FLEET_AUDIT_PER_KEY_MINUTE - 1 + 2);
		// A minute later it refills.
		h.setNow(h.now() + 60_000);
		expect((await one("busy-job")).status).toBe(200);
	});
});
