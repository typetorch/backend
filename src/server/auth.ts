/**
 * Who is calling (plans/38). There are users, roles, permissions and API keys. Every caller holds permissions
 * (permissions.ts), the union of its roles':
 *   API keys - Bearer keys: the env tokens as built-in keys (TYPETORCH_ADMIN_TOKEN = env:admin with role admin,
 *              TYPETORCH_FLEET_KEY / TYPETORCH_API_KEY = env:fleet with role fleet, its previous value env:fleet-previous,
 *              TYPETORCH_LOOKUP_TOKEN = env:lookup with role lookup) and named keys `ttk_<id>_<secret>` (keys.ts) with
 *              one or more roles.
 *   users    - Roblox users who sign in (explorer, mobile app): their roles are their row in roles.ts (UserStore).
 * A session or a mobile app token carries a cap (`role` in the token, for compatibility): `admin` = no cap, the user's
 * roles decide; `web` = read-only at most (READ_ONLY_PERMISSIONS: a typetorch.dev sign-in on a device that was never
 * blessed, by default). Users, roles, keys and the token login are re-checked on every request, so a removed user or a
 * revoked key loses access at once.
 *
 * The derived `role` on a principal (admin / web / game / lookup) is for code and clients not yet moved; the gate in
 * app.ts checks permissions.
 *
 * Mobile app tokens (`ttm_<id>_<secret>`, server/mobile-tokens.ts) are Bearers with the role of the sign-in that made
 * them, re-checked on every request like an explorer session (the user's roles, the token login for one made with the
 * admin token, the trusted browser for one made through typetorch.dev).
 *
 * Explorer sessions are signed JWTs (HS256, 3 days by default; see Sessions), keyed by a secret in the data dir and a
 * hash of the admin token, so they survive deploys and changing the token ends them all. A session is made by pasting the admin token or a
 * key that reads (plans/38), or by signing in with Roblox as a user. The cookie is HttpOnly, SameSite=Strict (Lax for the short OAuth state cookie only)
 * and Secure over https. A request authenticated by the cookie that changes something also needs the X-TypeTorch header
 * (and a matching Origin when the browser sends one); Bearer requests need neither, a browser can't attach them by itself.
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { bearer, readCookie, tokenIn } from "./http.ts";
import { KeyStore, type CallerKey } from "./keys.ts";
import { legacyRole, READ_ONLY_PERMISSIONS, type Permission } from "./permissions.ts";

export const SESSION_COOKIE = "tt_session";
export const CSRF_HEADER = "x-typetorch";

/** Who a session belongs to. */
export type SessionUser =
	| { kind: "token" }
	| { kind: "roblox"; userId: number; name: string; displayName?: string; avatar?: string; login?: "typetorch.dev" }
	/** A named API key (plans/31): a Bearer, or an explorer session made by pasting it (plans/38). */
	| { kind: "key"; id: string; name: string };

/** What a session (or a Bearer) may do: `admin` reads and manages, `web` only reads. */
export type AccessRole = "admin" | "web";

export interface Session {
	user: SessionUser;
	role: AccessRole;
	created: number;
	seen: number;
	/** The JWT's id (jti). */
	id?: string;
	/** Hash of the admin token this session was made with. */
	tokenHash: string;
	/** The blessed device a typetorch.dev admin session came from: revoking the device ends the session. */
	device?: string;
}

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

export interface SessionsOptions {
	adminToken: string;
	/** Absolute lifetime of a session (the JWT's exp), ms. */
	maxMs: number;
	/**
	 * Where the signing secret and the signed-out list live (`<data dir>/sessions.json`, mode 0600), so sessions survive a
	 * restart or a deploy. Absent (tests): a random secret in memory.
	 */
	file?: string;
	/** Live sessions this process remembers (for counts and ending them by a rule); oldest go first past this many. */
	maxSessions?: number;
	clock?: () => number;
}

/** The only header a session JWT may carry (anything else, `alg: none` included, is refused before the signature). */
const JWT_HEADER = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
/** A JWT is a few hundred bytes; anything far bigger is not ours. */
const JWT_MAX = 4096;
/** Clock skew allowed on `iat` between the two containers of a rolling deploy. */
const SKEW_MS = 60_000;
/** Signed-out ids kept on disk at most (the oldest expire first anyway). */
const REVOKED_MAX = 5000;

interface Claims {
	v: 1;
	jti: string;
	iat: number;
	exp: number;
	role: AccessRole;
	user: SessionUser;
	dev?: string;
}

interface SessionsFile {
	secret: string;
	/** jti -> exp (ms): signed out before their time. */
	revoked: Record<string, number>;
}

function validUser(u: unknown): u is SessionUser {
	if (typeof u !== "object" || u === null) return false;
	const user = u as Record<string, unknown>;
	if (user.kind === "token") return true;
	if (user.kind === "key") return typeof user.id === "string" && /^[0-9a-z]{10}$/.test(user.id) && typeof user.name === "string";
	return user.kind === "roblox" && Number.isSafeInteger(user.userId) && typeof user.name === "string";
}

/**
 * Explorer sessions as signed JWTs (HS256) in the session cookie: nothing per session is kept on the server, so a
 * deploy or a restart signs no one out. The key is HMAC(secret, admin token hash): the secret is made once and kept in
 * the data dir, and changing the admin token makes every session's signature wrong. A session lasts `maxMs` from sign-in
 * (no idle timeout, no sliding renewal). Signing out puts the token's id on a small list on disk until it would have
 * expired anyway, so a copied cookie stops working too.
 */
export class Sessions {
	private readonly tokenHash: string;
	private readonly clock: () => number;
	private secret: Buffer;
	private revoked = new Map<string, number>();
	/** Sessions this process issued or saw since it started (jti -> session, exp): counts and endWhere only. */
	private readonly live = new Map<string, { session: Session; exp: number }>();
	private fileMtime = 0;
	private checkedAt = 0;

	constructor(private readonly options: SessionsOptions) {
		this.tokenHash = Sessions.hashToken(options.adminToken);
		this.clock = options.clock ?? Date.now;
		this.secret = randomBytes(32);
		if (options.file) this.load(true);
	}

	static hashToken(adminToken: string): string {
		return sha256(`tt-session-v1\0${adminToken}`);
	}

	private key(tokenHash: string): Buffer {
		return createHmac("sha256", this.secret).update(`tt-session-jwt-v1\0${tokenHash}`).digest();
	}

	private readFile(): SessionsFile | undefined {
		const file = this.options.file;
		if (!file || !existsSync(file)) return undefined;
		try {
			const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<SessionsFile>;
			if (typeof parsed.secret !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(parsed.secret)) return undefined;
			const revoked: Record<string, number> = {};
			if (parsed.revoked && typeof parsed.revoked === "object") {
				for (const [jti, exp] of Object.entries(parsed.revoked)) if (typeof exp === "number") revoked[jti] = exp;
			}
			return { secret: parsed.secret, revoked };
		} catch {
			return undefined;
		}
	}

	/** Reads the file (the other container of a rolling deploy may have written it); makes the secret on first start. */
	private load(first = false): void {
		const file = this.options.file as string;
		const found = this.readFile();
		if (found) {
			this.secret = Buffer.from(found.secret, "base64url");
			this.revoked = new Map(Object.entries(found.revoked));
		} else if (first) {
			if (existsSync(file)) throw new Error(`${file} is unreadable: fix or delete it (deleting signs everyone out)`);
			this.write();
		}
		try {
			this.fileMtime = statSync(file).mtimeMs;
		} catch {}
	}

	/** Picks up what the other process wrote, at most every 2 s. */
	private refresh(now: number): void {
		if (!this.options.file || now - this.checkedAt < 2000) return;
		this.checkedAt = now;
		try {
			if (statSync(this.options.file).mtimeMs !== this.fileMtime) this.load();
		} catch {}
	}

	private write(): void {
		const file = this.options.file;
		if (!file) return;
		const now = this.clock();
		// Merge what the other process may have added meanwhile.
		const onDisk = this.readFile();
		if (onDisk && onDisk.secret === this.secret.toString("base64url")) for (const [jti, exp] of Object.entries(onDisk.revoked)) if (!this.revoked.has(jti)) this.revoked.set(jti, exp);
		for (const [jti, exp] of this.revoked) if (exp <= now) this.revoked.delete(jti);
		while (this.revoked.size > REVOKED_MAX) this.revoked.delete(this.revoked.keys().next().value as string);
		mkdirSync(dirname(file), { recursive: true });
		const tmp = `${file}.${process.pid}.tmp`;
		writeFileSync(tmp, `${JSON.stringify({ secret: this.secret.toString("base64url"), revoked: Object.fromEntries(this.revoked) })}\n`, { mode: 0o600 });
		try {
			chmodSync(tmp, 0o600);
		} catch {}
		renameSync(tmp, file);
		try {
			this.fileMtime = statSync(file).mtimeMs;
		} catch {}
	}

	/** Re-reads the file now (the handover: the previous container is gone). */
	reload(): void {
		if (this.options.file) this.load();
	}

	/** A new session; returns the cookie value (a JWT). */
	create(user: SessionUser, role: AccessRole = "admin", tokenHash: string = this.tokenHash, device?: string): string {
		const now = this.clock();
		const claims: Claims = {
			v: 1,
			jti: randomBytes(16).toString("base64url"),
			iat: Math.floor(now / 1000),
			exp: Math.floor((now + this.options.maxMs) / 1000),
			role,
			user,
			...(device ? { dev: device } : {}),
		};
		const body = `${JWT_HEADER}.${Buffer.from(JSON.stringify(claims)).toString("base64url")}`;
		const token = `${body}.${createHmac("sha256", this.key(tokenHash)).update(body).digest("base64url")}`;
		if (tokenHash === this.tokenHash) this.remember(claims, now);
		return token;
	}

	private remember(claims: Claims, now: number): Session {
		const session: Session = { user: claims.user, role: claims.role, created: claims.iat * 1000, seen: now, tokenHash: this.tokenHash, id: claims.jti, ...(claims.dev ? { device: claims.dev } : {}) };
		this.live.delete(claims.jti);
		this.live.set(claims.jti, { session, exp: claims.exp * 1000 });
		const max = this.options.maxSessions ?? 1000;
		while (this.live.size > max) this.live.delete(this.live.keys().next().value as string);
		return session;
	}

	/** Checks a cookie value: our signature, not expired, not signed out. */
	private verify(token: string, now: number): Claims | undefined {
		const parts = token.split(".");
		if (parts.length !== 3 || parts[0] !== JWT_HEADER) return undefined;
		const [header, payload, signature] = parts as [string, string, string];
		const expected = createHmac("sha256", this.key(this.tokenHash)).update(`${header}.${payload}`).digest();
		const given = Buffer.from(signature, "base64url");
		if (given.length !== expected.length || !timingSafeEqual(given, expected)) return undefined;
		let claims: Claims;
		try {
			claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as Claims;
		} catch {
			return undefined;
		}
		if (claims?.v !== 1 || typeof claims.jti !== "string" || !Number.isSafeInteger(claims.iat) || !Number.isSafeInteger(claims.exp)) return undefined;
		if (claims.role !== "admin" && claims.role !== "web") return undefined;
		if (!validUser(claims.user) || (claims.dev !== undefined && typeof claims.dev !== "string")) return undefined;
		const iat = claims.iat * 1000;
		// exp, and the lifetime as it is set now (lowering TYPETORCH_SESSION_MAX_DAYS shortens old sessions too).
		if (claims.exp * 1000 <= now || iat > now + SKEW_MS || now - iat > this.options.maxMs) return undefined;
		if (this.revoked.has(claims.jti)) return undefined;
		return claims;
	}

	/** The live session for a cookie value, or undefined. */
	get(token: string | undefined): Session | undefined {
		if (!token || token.length > JWT_MAX) return undefined;
		const now = this.clock();
		this.refresh(now);
		const claims = this.verify(token, now);
		if (!claims) {
			return undefined;
		}
		return this.remember(claims, now);
	}

	/** Signs a cookie value out (it stays refused until it would have expired). */
	destroy(token: string | undefined): boolean {
		if (!token || token.length > JWT_MAX) return false;
		const claims = this.verify(token, this.clock());
		if (!claims) return false;
		this.revoke(claims.jti, claims.exp * 1000);
		this.write();
		return true;
	}

	private revoke(jti: string, exp: number): void {
		this.revoked.set(jti, exp);
		this.live.delete(jti);
	}

	/**
	 * Ends every session this process knows of that the predicate matches; returns how many. Sessions it never saw are
	 * stopped by the checks on every request instead (Auth: the user's roles, the device, the token login).
	 */
	endWhere(match: (session: Session) => boolean): number {
		const now = this.clock();
		let ended = 0;
		for (const [jti, { session, exp }] of [...this.live]) {
			if (exp <= now) {
				this.live.delete(jti);
				continue;
			}
			if (match(session)) {
				this.revoke(jti, exp);
				ended++;
			}
		}
		if (ended) this.write();
		return ended;
	}

	/** Live sessions this process has issued or seen since it started. */
	get size(): number {
		const now = this.clock();
		for (const [jti, { exp }] of this.live) if (exp <= now || this.revoked.has(jti)) this.live.delete(jti);
		return this.live.size;
	}
}

/** A mobile app token behind a Bearer principal (server/mobile-tokens.ts): its id and when it expires (unix ms). */
export interface MobileRef {
	id: string;
	expires: number;
}

/** What a caller holds: the union of its roles' permissions (capped for a read-only session), and the roles. */
export interface Grants {
	permissions: ReadonlySet<Permission>;
	roles: readonly string[];
}

/**
 * A caller. `role` is derived, for code and clients not yet moved to permissions: `admin` holds every permission, `web`
 * is any other signed-in caller that reads the explorer, `game` / `lookup` are keys that don't (a fleet key; a lookup or
 * support key). New code checks `permissions` (permissions.ts `can`).
 */
export type Principal = Grants &
	(
		| { role: "game" | "lookup"; via: "bearer"; key: CallerKey }
		| { role: AccessRole; via: "bearer"; user: SessionUser; mobile?: MobileRef; key?: CallerKey }
		| { role: AccessRole; via: "cookie"; user: SessionUser; cookie: string }
	);

/** A signed-in caller: the admin or the web role (a person, or a key that reads). */
export type SignedIn = Principal & { role: AccessRole };

/** The env tokens as built-in keys (plans/38): their ids, env names, roles and what they are in plain words. */
export const ENV_KEYS = {
	admin: { id: "env:admin", name: "TYPETORCH_ADMIN_TOKEN", roles: ["admin"], about: "Admin key: everything, including who gets in. Your CLI (.env) holds it; it is also the token login of the explorer." },
	fleet: { id: "env:fleet", name: "TYPETORCH_FLEET_KEY / TYPETORCH_API_KEY", roles: ["fleet"], about: "Fleet key: game servers use it to send data (events, heartbeats, errors). It reads nothing. The CLI writes it into the signed settings record (backend.key)." },
	fleetPrevious: { id: "env:fleet-previous", name: "TYPETORCH_FLEET_KEY_PREVIOUS / TYPETORCH_API_KEY_PREVIOUS", roles: ["fleet"], about: "The previous fleet key, still accepted while game servers move to the new one. Remove it once they all have." },
	lookup: { id: "env:lookup", name: "TYPETORCH_LOOKUP_TOKEN", roles: ["lookup"], about: "Lookup key: maps player ids to Roblox UserIds and nothing else, for scripts and LLM agents." },
} as const;

export interface AuthOptions {
	adminToken: string;
	apiKeys: readonly string[];
	/** The lookup token, when one is set. */
	lookupToken?: string;
	sessions: Sessions;
	/** The permissions of a set of roles (built-in and custom). */
	permissionsOf(roles: readonly string[]): Set<Permission>;
	/** A Roblox user's roles (none: not a user). */
	userRoles(userId: number): string[];
	/** Named API keys (plans/31); absent = env tokens only. */
	keys?: KeyStore;
	/** Whether the token login is on; a token session (and a pasted-key session) ends while it is off. */
	tokenLogin?(): boolean;
	/** Whether a blessed device still is; a session a device opened ends with it. */
	deviceActive?(id: string): boolean;
	/** The mobile app tokens (`ttm_...` Bearers), when the server keeps them. */
	mobileTokens?: {
		resolve(token: string, currentAdminTokenHash: string): { id: string; user: SessionUser; role: AccessRole; expires: number; blessedDevice: string | null } | undefined;
		revoke(id: string, reason: string): Promise<boolean>;
		deadReason(token: string): string | undefined;
	};
}

const toKey = (k: { id: string; name: string; roles: readonly string[] }): CallerKey => ({ id: k.id, name: k.name, roles: [...k.roles], builtIn: true });

export class Auth {
	private readonly adminTokenHash: string;

	constructor(private readonly o: AuthOptions) {
		this.adminTokenHash = Sessions.hashToken(o.adminToken);
	}

	get sessions(): Sessions {
		return this.o.sessions;
	}

	/** The request carries the admin token as a Bearer header. */
	hasAdminBearer(req: Request): boolean {
		return tokenIn(bearer(req), [this.o.adminToken]);
	}

	/** The env token behind a Bearer, as a built-in key, or undefined. */
	envKey(token: string | undefined): CallerKey | undefined {
		if (token === undefined) return undefined;
		if (tokenIn(token, [this.o.adminToken])) return toKey(ENV_KEYS.admin);
		if (tokenIn(token, this.o.apiKeys.slice(0, 1))) return toKey(ENV_KEYS.fleet);
		if (tokenIn(token, this.o.apiKeys.slice(1))) return toKey(ENV_KEYS.fleetPrevious);
		if (this.o.lookupToken !== undefined && tokenIn(token, [this.o.lookupToken])) return toKey(ENV_KEYS.lookup);
		return undefined;
	}

	/** The built-in keys this server has (the lookup token and the previous fleet key only when set). */
	builtInKeys(): { id: string; name: string; roles: string[]; about: string }[] {
		const out: { id: string; name: string; roles: string[]; about: string }[] = [ENV_KEYS.admin, ENV_KEYS.fleet].map((k) => ({ ...k, roles: [...k.roles] }));
		if (this.o.apiKeys.length > 1) out.push({ ...ENV_KEYS.fleetPrevious, roles: [...ENV_KEYS.fleetPrevious.roles] });
		if (this.o.lookupToken !== undefined) out.push({ ...ENV_KEYS.lookup, roles: [...ENV_KEYS.lookup.roles] });
		return out;
	}

	/** The key (env or named) behind the Bearer header, or undefined. */
	bearerKey(req: Request): CallerKey | undefined {
		const token = bearer(req);
		return this.envKey(token) ?? this.key(req);
	}

	/**
	 * A Bearer key that may write game data (the fleet key, the previous one, a named key with ingest:write). Never the env
	 * admin token: it must not live in game servers, so it is not a game key even though its role holds every permission.
	 */
	hasGameKey(req: Request): boolean {
		const key = this.bearerKey(req);
		return key !== undefined && key.id !== ENV_KEYS.admin.id && this.o.permissionsOf(key.roles).has("ingest:write");
	}

	/** The active named key behind the Bearer header, or undefined. */
	key(req: Request): CallerKey | undefined {
		const token = bearer(req);
		return this.o.keys && KeyStore.looksLikeKey(token) ? this.o.keys.resolve(token) : undefined;
	}

	/** What a set of roles grants, capped for a read-only (`web`) session. */
	grants(roles: readonly string[], cap: AccessRole = "admin"): Grants {
		const all = this.o.permissionsOf(roles);
		const permissions = cap === "web" ? new Set([...all].filter((p) => READ_ONLY_PERMISSIONS.has(p))) : all;
		return { permissions, roles: [...roles] };
	}

	/** The roles behind a session's user right now; undefined when the user has no access left (a key revoked). */
	private userRoles(user: SessionUser): readonly string[] | undefined {
		if (user.kind === "token") return ENV_KEYS.admin.roles;
		if (user.kind === "roblox") return this.o.userRoles(user.userId);
		return this.o.keys?.byId(user.id)?.roles;
	}

	/** The grants of a session's user under its role (the cap); undefined when nothing is left. */
	userGrants(user: SessionUser, role: AccessRole): Grants | undefined {
		const roles = this.userRoles(user);
		if (!roles) return undefined;
		const grants = this.grants(roles, role);
		return grants.permissions.size ? grants : undefined;
	}

	/**
	 * The cap a Roblox user signs in with: none (undefined) without permissions, else `admin` = no cap (their roles decide
	 * what they can do, request by request, so a role change applies to a live session at once).
	 */
	roleOfRobloxUser(userId: number): AccessRole | undefined {
		return this.o.permissionsOf(this.o.userRoles(userId)).size ? "admin" : undefined;
	}

	/** Whether a Roblox user's roles give more than read-only (so a typetorch.dev sign-in needs a trusted browser for it). */
	robloxHoldsMoreThanReadOnly(userId: number): boolean {
		return [...this.o.permissionsOf(this.o.userRoles(userId))].some((p) => !READ_ONLY_PERMISSIONS.has(p));
	}

	/** Whether a Roblox user still holds something under the cap of their session (a removed user holds nothing). */
	robloxStillHolds(userId: number, role: AccessRole): boolean {
		return this.userGrants({ kind: "roblox", userId, name: "" }, role) !== undefined;
	}

	/** The principal for a user with a role cap, or undefined when nothing is left. */
	private signedIn(user: SessionUser, role: AccessRole): { role: AccessRole; grants: Grants } | undefined {
		const grants = this.userGrants(user, role);
		if (!grants) return undefined;
		return { role: legacyRole(grants.permissions) === "admin" ? "admin" : "web", grants };
	}

	/**
	 * The explorer session behind the request's cookie, if it is live and its user still holds something (a removed
	 * user, a revoked key, the token login turned off or a revoked device end it).
	 */
	cookieSession(req: Request): { session: Session; cookie: string } | undefined {
		const cookie = readCookie(req, SESSION_COOKIE);
		const session = this.o.sessions.get(cookie);
		if (!session || !cookie) return undefined;
		const stale =
			this.userGrants(session.user, session.role) === undefined ||
			((session.user.kind === "token" || session.user.kind === "key") && this.o.tokenLogin !== undefined && !this.o.tokenLogin()) ||
			(session.device !== undefined && this.o.deviceActive !== undefined && !this.o.deviceActive(session.device));
		if (stale) {
			this.o.sessions.destroy(cookie);
			return undefined;
		}
		return { session, cookie };
	}

	/**
	 * The live mobile app token behind the request's Bearer (`ttm_...`), with its user still holding something under its
	 * role (else the token is revoked), or undefined.
	 */
	mobilePrincipal(req: Request): (Principal & { role: AccessRole; via: "bearer"; mobile: MobileRef }) | undefined {
		const given = bearer(req);
		if (!given?.startsWith("ttm_") || !this.o.mobileTokens) return undefined;
		const t = this.o.mobileTokens.resolve(given, this.adminTokenHash);
		if (!t) return undefined;
		// The same checks as an explorer session (cookieSession): access still held, the token login still on for a
		// token made with the admin token, the trusted browser still trusted for a typetorch.dev sign-in.
		const held = this.signedIn(t.user, t.role);
		const stale = !held
			? t.user.kind === "roblox"
				? "no longer a user"
				: "no access left"
			: t.user.kind === "token" && this.o.tokenLogin !== undefined && !this.o.tokenLogin()
				? "token login turned off"
				: t.blessedDevice && this.o.deviceActive !== undefined && !this.o.deviceActive(t.blessedDevice)
					? "trusted browser revoked"
					: undefined;
		if (stale || !held) {
			void this.o.mobileTokens.revoke(t.id, stale ?? "no access left").catch(() => {});
			return undefined;
		}
		return { role: held.role, via: "bearer", user: t.user, mobile: { id: t.id, expires: t.expires }, ...held.grants };
	}

	/**
	 * Why the request's Bearer, a real mobile app token, no longer works (revoked or expired), or undefined. Such a token is
	 * refused without counting as a wrong token (the phone just signs in again).
	 */
	deadMobileToken(req: Request): string | undefined {
		const given = bearer(req);
		if (!given?.startsWith("ttm_") || !this.o.mobileTokens) return undefined;
		return this.o.mobileTokens.deadReason(given);
	}

	/**
	 * The principal of a key (env or named). A key that only writes game data (role game) or only looks players up
	 * (identity:resolve, players:read: role lookup) is not signed in; any other key is, with role admin (every permission)
	 * or web (the rest, e.g. a custom role with settings:write only).
	 */
	keyPrincipal(key: CallerKey): Principal {
		const grants = this.grants(key.roles);
		const held = [...grants.permissions];
		if (held.length && held.every((p) => p === "ingest:write")) return { role: "game", via: "bearer", key, ...grants };
		if (held.every((p) => p === "identity:resolve" || p === "players:read")) return { role: "lookup", via: "bearer", key, ...grants };
		const user: SessionUser = key.id === ENV_KEYS.admin.id ? { kind: "token" } : { kind: "key", id: key.id, name: key.name };
		return { role: legacyRole(grants.permissions) === "admin" ? "admin" : "web", via: "bearer", user, key, ...grants };
	}

	/**
	 * The caller. A Bearer header decides alone (a wrong Bearer is not rescued by a cookie); without one the session cookie
	 * counts. Tokens are never read from the URL. Permissions are resolved now, from the caller's roles.
	 */
	principal(req: Request): Principal | undefined {
		if (bearer(req) !== undefined) {
			const key = this.bearerKey(req);
			if (key) return this.keyPrincipal(key);
			return this.mobilePrincipal(req);
		}
		const found = this.cookieSession(req);
		if (!found) return undefined;
		const held = this.signedIn(found.session.user, found.session.role);
		return held ? { role: held.role, via: "cookie", user: found.session.user, cookie: found.cookie, ...held.grants } : undefined;
	}
}

/** Whether the request came over https (directly, or through a trusted proxy that says so, or the public URL is https). */
export function isHttps(req: Request, o: { trustProxy: number; publicUrl?: string }): boolean {
	if (o.publicUrl?.startsWith("https:")) return true;
	if (new URL(req.url).protocol === "https:") return true;
	if (o.trustProxy > 0) {
		const proto = req.headers.get("x-forwarded-proto")?.split(",")[0]?.trim().toLowerCase();
		if (proto === "https") return true;
	}
	return false;
}

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * The extra checks for a request that changes something and is authenticated by a cookie: the X-TypeTorch header
 * (a cross-site page can't send it without a CORS preflight, which this server never grants) and, when the browser sends
 * an Origin, that it is this site. Returns the reason to refuse, or undefined.
 */
export function cookieMutationProblem(req: Request, o: { trustProxy: number; publicUrl?: string }): string | undefined {
	if (SAFE_METHODS.has(req.method)) return undefined;
	if (req.headers.get(CSRF_HEADER) !== "1") return `requests that change something need the header ${CSRF_HEADER}: 1`;
	return originProblem(req, o);
}

/** When the browser sends an Origin, that it is this site (the host, the public URL's, a trusted proxy's); else the reason. */
export function originProblem(req: Request, o: { trustProxy: number; publicUrl?: string }): string | undefined {
	const origin = req.headers.get("origin");
	if (origin) {
		let host = "";
		try {
			host = new URL(origin).host;
		} catch {
			return "bad Origin";
		}
		const allowed = new Set<string>();
		const own = req.headers.get("host");
		if (own) allowed.add(own);
		allowed.add(new URL(req.url).host);
		if (o.publicUrl) allowed.add(new URL(o.publicUrl).host);
		if (o.trustProxy > 0) {
			const forwarded = req.headers.get("x-forwarded-host")?.split(",")[0]?.trim();
			if (forwarded) allowed.add(forwarded);
		}
		if (!host || !allowed.has(host)) return "cross-origin request refused";
	}
	return undefined;
}
