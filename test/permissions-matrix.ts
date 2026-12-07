/**
 * The permissions matrix (plans/38 "Tests that make it safe"): every route in the OpenAPI spec, called by every kind of
 * credential the backend knew before groups and permissions, with a dummy body. Only whether the gate let the call
 * through matters, so each cell keeps the status and the error text; `classOf` turns that into allow / deny.
 *
 * The same driver recorded test/fixtures/permissions-matrix.json from the code before the permissions refactor and
 * replays it against the code now (test/permissions-equivalence.test.ts). It touches only HTTP and
 * `h.app.sessions.create`, so it runs unchanged on both. Every token, key and id is made up.
 */
import { createHash, randomBytes } from "node:crypto";
import { openApiSpec } from "../src/server/openapi.ts";
import { CLIENT_ID, CLIENT_SECRET, FakeRoblox, OWNER, PUBLIC, makeKey } from "./fake-roblox.ts";
import { ADMIN, API, PREVIOUS, asJson, bearer, harness, json, setOwners, type Harness } from "./harness.ts";

export const LOOKUP = "lookup-token-for-tests-0123456789abcdef0";
export const VIEWER = 4004;

/** The legacy principals, in the order they are called. */
export const PRINCIPALS = [
	"none",
	"env-admin",
	"env-api",
	"env-api-previous",
	"env-lookup",
	"key-game",
	"key-lookup",
	"key-support",
	"key-analyst",
	"key-admin",
	"session-owner",
	"session-owner-web",
	"session-viewer",
	"session-token",
	"mobile-owner",
	"mobile-viewer",
	"mobile-token",
] as const;
export type PrincipalName = (typeof PRINCIPALS)[number];

export interface Cell {
	status: number;
	error?: string;
}
export type Matrix = Record<string, Partial<Record<PrincipalName, Cell>>>;

/** Status -1: the call was still streaming after the wait (a stream or a long poll that the gate let through). */
export function classOf(cell: Cell): "allow" | "deny" {
	return cell.status === 401 || cell.status === 403 ? "deny" : "allow";
}

/** Every operation of the spec as "METHOD /path/{param}". */
export function specRoutes(): { method: string; path: string; key: string }[] {
	const spec = openApiSpec() as { paths: Record<string, Record<string, unknown>> };
	const out: { method: string; path: string; key: string }[] = [];
	for (const [path, methods] of Object.entries(spec.paths)) for (const method of Object.keys(methods)) out.push({ method: method.toUpperCase(), path, key: `${method.toUpperCase()} ${path}` });
	return out;
}

/** A concrete path for a spec path: plausible values for its parameters. */
function concrete(path: string): string {
	return path.replace(/\{([^}]+)\}/g, (_, name: string) => {
		if (name === "id") return path.startsWith("/v1/admin/devices") ? "0123456789abcdef" : path.startsWith("/v1/fleet/alerts") || path.startsWith("/v1/fleet/bundles") ? "1" : "abcdefghij";
		if (name === "jobId") return "matrix-job-1";
		if (name === "sid") return "s_matrix1";
		if (name === "kind") return "daily";
		if (name === "name") return path.startsWith("/v1/query/") ? "overview" : "map1";
		if (name === "key") return "exp1";
		if (name === "uid") return "123456";
		if (name === "pid") return "p_matrix1";
		if (name === "fp") return "abc123";
		if (name === "seq") return "1";
		if (name === "token") return "abc";
		return "1";
	});
}

/** Routes that end the credential that calls them: every call gets fresh sessions and mobile tokens. */
const ENDS_CREDENTIAL = new Set(["POST /v1/auth/logout", "POST /v1/auth/mobile/logout", "POST /v1/auth/mobile/refresh", "POST /v1/auth/mobile/tokens/revoke-all", "DELETE /v1/auth/mobile/tokens/{id}"]);

const b64 = (b: Buffer) => b.toString("base64url");

export interface MatrixRun {
	matrix: Matrix;
	h: Harness;
	close(): Promise<void>;
}

/** Starts an app with every legacy credential and calls every route with each. */
export async function runMatrix(o: { env?: Record<string, string> } = {}): Promise<MatrixRun> {
	const roblox = new FakeRoblox();
	roblox.keys = [await makeKey("matrix-key")];
	const h = await harness(
		{
			ROBLOX_OAUTH_CLIENT_ID: CLIENT_ID,
			ROBLOX_OAUTH_CLIENT_SECRET: CLIENT_SECRET,
			TYPETORCH_PUBLIC_URL: PUBLIC,
			TYPETORCH_WEB_VIEWERS: String(VIEWER),
			TYPETORCH_API_KEY_PREVIOUS: PREVIOUS,
			TYPETORCH_LOOKUP_TOKEN: LOOKUP,
			TYPETORCH_KEYS_RATE_PER_MINUTE: "100000",
			TYPETORCH_UNIVERSE_ID: "123456789",
			...o.env,
		},
		{ fetch: roblox.fetch, ssePingSeconds: 0.05 },
	);
	roblox.now = () => h.now();
	let n = 0;
	const freshIp = () => {
		n++;
		return `10.${Math.floor(n / 62500) % 250}.${Math.floor(n / 250) % 250}.${(n % 250) + 1}`;
	};
	const ok = async (res: Response, what: string) => {
		if (res.status >= 300 && res.status !== 302 && res.status !== 303) throw new Error(`${what}: ${res.status} ${await res.text()}`);
		return res;
	};
	if ((await setOwners(h, [OWNER])) !== 200) throw new Error("owners: the users API refused");

	// Named keys, one per role (made once: no route in the matrix revokes them, the DELETE uses a made-up id).
	const keys: Record<string, string> = {};
	for (const role of ["game", "lookup", "support", "analyst", "admin"]) {
		const res = await ok(await h.call("/v1/admin/keys", { method: "POST", ...json({ name: `matrix-${role}`, role }), headers: { "content-type": "application/json", ...bearer(ADMIN) }, ip: freshIp() }), `key ${role}`);
		keys[role] = (await asJson(res)).key as string;
	}

	const cookieOf = (res: Response, name: string) => res.headers.getSetCookie().find((c) => c.startsWith(`${name}=`))?.split(";")[0] as string;
	/** A mobile app token through the app's browser sign-in (Sign in with Roblox against the fake). */
	async function mobileFor(sub: number): Promise<string> {
		const ip = freshIp();
		const verifier = b64(randomBytes(32));
		const challenge = b64(createHash("sha256").update(verifier).digest());
		const q = new URLSearchParams({ redirect_uri: "typetorch://auth/callback", state: b64(randomBytes(16)), code_challenge: challenge, code_challenge_method: "S256", device: "Matrix phone" });
		const start = await ok(await h.call(`/auth/mobile/start?${q}`, { ip }), "mobile start");
		const mobile = cookieOf(start, "tt_mobile");
		const rs = await ok(await h.call("/v1/auth/roblox/start?mobile=1", { ip, headers: { cookie: mobile } }), "roblox start");
		const oauth = cookieOf(rs, "tt_oauth");
		const authorizeUrl = rs.headers.get("location") as string;
		const code = roblox.approve(authorizeUrl, (c) => ({ ...c, sub: String(sub), preferred_username: `User${sub}` }));
		await ok(await h.call(`/v1/auth/roblox/callback?${new URLSearchParams({ code, state: new URL(authorizeUrl).searchParams.get("state") as string })}`, { ip, headers: { cookie: `${oauth}; ${mobile}` } }), "callback");
		const page = await ok(await h.call("/auth/mobile/consent", { ip, headers: { cookie: mobile } }), "consent page");
		const form = /name="form" value="([^"]+)"/.exec(await page.text())?.[1] as string;
		const consent = await ok(
			await h.call("/auth/mobile/consent", { method: "POST", ip, body: new URLSearchParams({ form, decision: "allow" }).toString(), headers: { "content-type": "application/x-www-form-urlencoded", cookie: mobile, origin: "http://backend.test" } }),
			"consent",
		);
		const back = new URL(consent.headers.get("location") as string);
		const res = await ok(await h.call("/v1/auth/mobile/token", { method: "POST", ...json({ code: back.searchParams.get("code"), code_verifier: verifier, device: "x" }), headers: { "content-type": "application/json" }, ip: freshIp() }), "mobile token");
		return (await asJson(res)).token as string;
	}
	async function mobileTokenLogin(): Promise<string> {
		const res = await ok(await h.call("/v1/auth/mobile/token", { method: "POST", ...json({ device: "Matrix phone" }), headers: { "content-type": "application/json", ...bearer(ADMIN) }, ip: freshIp() }), "mobile token login");
		return (await asJson(res)).token as string;
	}

	async function tokenLoginCookie(): Promise<string> {
		const res = await ok(await h.call("/v1/auth/login", { method: "POST", ...json({ token: ADMIN }), headers: { "content-type": "application/json", "x-typetorch": "1" }, ip: freshIp() }), "API key login");
		return (res.headers.getSetCookie().find((c) => c.startsWith("tt_session=")) as string).split(";")[0]?.slice("tt_session=".length) as string;
	}

	type Creds = Record<PrincipalName, Record<string, string>>;
	async function credentials(): Promise<Creds> {
		const cookie = (value: string) => ({ cookie: `tt_session=${value}`, "x-typetorch": "1" });
		const s = h.app.sessions;
		return {
			none: {},
			"env-admin": bearer(ADMIN),
			"env-api": bearer(API),
			"env-api-previous": bearer(PREVIOUS),
			"env-lookup": bearer(LOOKUP),
			"key-game": bearer(keys.game as string),
			"key-lookup": bearer(keys.lookup as string),
			"key-support": bearer(keys.support as string),
			"key-analyst": bearer(keys.analyst as string),
			"key-admin": bearer(keys.admin as string),
			"session-owner": cookie(s.create({ kind: "roblox", userId: OWNER, name: "OwnerName" }, "admin")),
			// A read-only capped session from before blessing was removed (it stays read-only until it ends).
			"session-owner-web": cookie(s.create({ kind: "roblox", userId: OWNER, name: "OwnerName", login: "typetorch.dev" }, "web")),
			"session-viewer": cookie(s.create({ kind: "roblox", userId: VIEWER, name: "ViewerName" }, "web")),
			// The admin token's explorer login: now an API key login with the env admin key ("admin (from env)").
			"session-token": cookie(await tokenLoginCookie()),
			"mobile-owner": bearer(await mobileFor(OWNER)),
			"mobile-viewer": bearer(await mobileFor(VIEWER)),
			"mobile-token": bearer(await mobileTokenLogin()),
		};
	}

	async function call(method: string, path: string, headers: Record<string, string>): Promise<Cell> {
		const init: RequestInit & { ip: string } = { method, headers: { ...headers }, ip: freshIp() };
		if (method !== "GET" && method !== "HEAD" && method !== "DELETE") {
			init.body = "{}";
			(init.headers as Record<string, string>)["content-type"] = "application/json";
		}
		const timer = (ms: number) => new Promise<"timeout">((done) => setTimeout(() => done("timeout"), ms));
		const res = await Promise.race([h.call(path, init), timer(3000)]);
		if (res === "timeout") return { status: -1 };
		const body = await Promise.race([res.text(), timer(300)]);
		if (body === "timeout") {
			await res.body?.cancel().catch(() => undefined);
			return { status: res.status };
		}
		let error: string | undefined;
		if ((res.headers.get("content-type") ?? "").startsWith("application/json")) {
			try {
				const parsed = JSON.parse(body) as { error?: unknown };
				if (typeof parsed.error === "string") error = parsed.error.slice(0, 160);
			} catch {}
		}
		return { status: res.status, ...(error ? { error } : {}) };
	}

	const matrix: Matrix = {};
	for (const route of specRoutes()) {
		const path = concrete(route.path);
		const row: Partial<Record<PrincipalName, Cell>> = {};
		let creds = await credentials();
		for (const p of PRINCIPALS) {
			if (ENDS_CREDENTIAL.has(route.key) && p !== PRINCIPALS[0]) creds = await credentials();
			row[p] = await call(route.method, path, creds[p]);
		}
		matrix[route.key] = row;
	}
	return { matrix, h, close: () => h.close() };
}
