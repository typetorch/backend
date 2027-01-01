/**
 * Keys only (2026-12-06): each env token set at start is saved once as an API key record found by its SHA-256
 * (TYPETORCH_ADMIN_TOKEN -> admin, TYPETORCH_API_KEY / _PREVIOUS -> fleet, TYPETORCH_LOOKUP_TOKEN -> lookup). A value
 * whose record exists (active or revoked) is never saved again, so revoking that key locks the value out even while it
 * stays in env; a variable holding a new value revokes its earlier value's key; unsetting one revokes nothing. Nothing
 * is required to start: with no way in, the server says how to get one. Logs carry key ids only. Every value is fake.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startApp, type App } from "../src/server/app.ts";
import { loadConfig } from "../src/server/config.ts";
import { ADMIN, API, PREVIOUS, T0 } from "./harness.ts";

const LOOKUP = "lookup-token-for-env-keys-0123456789abcd";
const NEW_ADMIN = "another-admin-token-for-tests-0123456789";
const dirs: string[] = [];
afterAll(() => {
	for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function dataDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "tt-env-keys-"));
	dirs.push(dir);
	return dir;
}

/** One start on `dir` with exactly these env tokens; returns the app, its logs and a caller. */
async function start(dir: string, env: Record<string, string>) {
	const logs: string[] = [];
	const config = loadConfig([], { TYPETORCH_DATA_DIR: dir, PORT: "0", TYPETORCH_MEMORY_LIMIT: "256MB", TYPETORCH_EXPLORER: "off", TYPETORCH_CENTRAL_LOGIN: "off", TYPETORCH_PARTS: "fleet", ...env });
	const app: App = await startApp(config, { clock: () => T0, manualJobs: true, log: (l) => logs.push(l) });
	const call = (path: string, init: RequestInit = {}, ip = "127.0.0.1") => app.handle(new Request(`http://backend.test${path}`, init), ip);
	const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
	const keys = async (token: string) => ((await (await call("/v1/admin/keys?all=1", { headers: bearer(token) })).json()) as { keys: { id: string; name: string; roles: string[]; origin?: string; revokedAt?: string | null; createdBy?: string }[] }).keys;
	const ingest = async (token: string) => (await call("/v1/fleet/alert", { method: "POST", headers: { "content-type": "application/json", ...bearer(token) }, body: JSON.stringify({ level: "info", code: "env_keys", message: "m", j: "job-env" }) })).status;
	const admin = async (token: string) => (await call("/v1/admin/settings", { headers: bearer(token) })).status;
	return { app, logs, call, bearer, keys, ingest, admin, stop: () => app.stop() };
}

describe("env tokens become API key records", () => {
	test("first start saves each one (key ids in the log, never a value); each works for its role only", async () => {
		const dir = dataDir();
		const s = await start(dir, { TYPETORCH_ADMIN_TOKEN: ADMIN, TYPETORCH_API_KEY: API, TYPETORCH_API_KEY_PREVIOUS: PREVIOUS, TYPETORCH_LOOKUP_TOKEN: LOOKUP });
		try {
			const saved = s.logs.filter((l) => / saved as API key /.test(l));
			expect(saved.map((l) => l.replace(/API key [a-z0-9]+/, "API key <id>"))).toEqual([
				"access: TYPETORCH_ADMIN_TOKEN saved as API key <id> (admin (from env))",
				"access: TYPETORCH_API_KEY saved as API key <id> (fleet (from env))",
				"access: TYPETORCH_API_KEY_PREVIOUS saved as API key <id> (fleet previous (from env))",
				"access: TYPETORCH_LOOKUP_TOKEN saved as API key <id> (lookup (from env))",
			]);
			const all = s.logs.join("\n");
			for (const value of [ADMIN, API, PREVIOUS, LOOKUP]) expect(all).not.toContain(value);
			expect(all).not.toContain("no admin user and no admin API key");
			const list = await s.keys(ADMIN);
			expect(list.filter((k) => k.origin).map((k) => [k.origin, k.name, k.roles, k.createdBy])).toEqual([
				["env:admin", "admin (from env)", ["admin"], "environment (TYPETORCH_ADMIN_TOKEN)"],
				["env:fleet", "fleet (from env)", ["fleet"], "environment (TYPETORCH_API_KEY)"],
				["env:fleet-previous", "fleet previous (from env)", ["fleet"], "environment (TYPETORCH_API_KEY_PREVIOUS)"],
				["env:lookup", "lookup (from env)", ["lookup"], "environment (TYPETORCH_LOOKUP_TOKEN)"],
			]);
			expect(JSON.stringify(list)).not.toContain(ADMIN);
			expect(await s.ingest(API)).toBe(202);
			expect(await s.ingest(PREVIOUS)).toBe(202);
			expect(await s.admin(ADMIN)).toBe(200);
			expect(await s.admin(API)).toBe(401);
			expect(await s.admin(LOOKUP)).toBe(403);
			expect((await s.call("/v1/identity/resolve?uid=1", { headers: s.bearer(LOOKUP) })).status).not.toBe(403);
			// The env admin key is not a game key (ingest stays fleet only, as before).
			expect(await s.ingest(ADMIN)).toBe(401);
		} finally {
			await s.stop();
		}
		// A restart with the same env saves nothing again: the same records, the same ids.
		const again = await start(dir, { TYPETORCH_ADMIN_TOKEN: ADMIN, TYPETORCH_API_KEY: API, TYPETORCH_API_KEY_PREVIOUS: PREVIOUS, TYPETORCH_LOOKUP_TOKEN: LOOKUP });
		try {
			expect(again.logs.filter((l) => / saved as API key /.test(l))).toEqual([]);
			expect((await again.keys(ADMIN)).filter((k) => k.origin)).toHaveLength(4);
		} finally {
			await again.stop();
		}
	});

	test("a revoked env key stays revoked: the value is locked out while still in env, and never saved again", async () => {
		const dir = dataDir();
		const env = { TYPETORCH_ADMIN_TOKEN: ADMIN, TYPETORCH_API_KEY: API };
		const s = await start(dir, env);
		try {
			const fleet = (await s.keys(ADMIN)).find((k) => k.origin === "env:fleet") as { id: string };
			expect(await s.ingest(API)).toBe(202);
			expect((await s.call(`/v1/admin/keys/${fleet.id}`, { method: "DELETE", headers: s.bearer(ADMIN) })).status).toBe(200);
			expect(await s.ingest(API)).toBe(401);
		} finally {
			await s.stop();
		}
		const again = await start(dir, env);
		try {
			expect(again.logs.some((l) => /warning: TYPETORCH_API_KEY is API key [a-z0-9]+, which was revoked/.test(l))).toBe(true);
			expect(again.logs.filter((l) => / saved as API key /.test(l))).toEqual([]);
			expect(await again.ingest(API)).toBe(401);
			expect((await again.keys(ADMIN)).filter((k) => k.origin === "env:fleet" && !k.revokedAt)).toEqual([]);
		} finally {
			await again.stop();
		}
	});

	test("a new value revokes the old value's key (rotation); unsetting the variable revokes nothing", async () => {
		const dir = dataDir();
		const s = await start(dir, { TYPETORCH_ADMIN_TOKEN: ADMIN, TYPETORCH_API_KEY: API });
		const oldId = ((await s.keys(ADMIN)).find((k) => k.origin === "env:admin") as { id: string }).id;
		await s.stop();
		const rotated = await start(dir, { TYPETORCH_ADMIN_TOKEN: NEW_ADMIN, TYPETORCH_API_KEY: API });
		try {
			expect(rotated.logs).toContain(`access: API key ${oldId} (admin (from env)) revoked: TYPETORCH_ADMIN_TOKEN holds another value now`);
			expect(rotated.logs.some((l) => l.startsWith("access: TYPETORCH_ADMIN_TOKEN saved as API key "))).toBe(true);
			expect(await rotated.admin(ADMIN)).toBe(401);
			expect(await rotated.admin(NEW_ADMIN)).toBe(200);
			expect(await rotated.ingest(API)).toBe(202);
		} finally {
			await rotated.stop();
		}
		// Unset: the saved keys keep working (the env is only where a value comes from).
		const unset = await start(dir, {});
		try {
			expect(await unset.admin(NEW_ADMIN)).toBe(200);
			expect(await unset.ingest(API)).toBe(202);
			expect(unset.logs.join("\n")).not.toContain("no admin user and no admin API key");
		} finally {
			await unset.stop();
		}
	});

	test("nothing is required: with no env token the server starts and says how to get in (one line)", async () => {
		const s = await start(dataDir(), {});
		try {
			expect((await s.call("/healthz")).status).toBe(200);
			expect(s.logs.filter((l) => l.includes("no admin user and no admin API key"))).toEqual(["access: no admin user and no admin API key yet: set TYPETORCH_ADMIN_TOKEN to a random value (openssl rand -hex 32) and restart; it is saved as an admin API key"]);
			expect(await s.admin("not-a-key-0123456789abcdef0123456789")).toBe(401);
		} finally {
			await s.stop();
		}
	});

	test("an admin API key keeps a way in: the last key or user with access:manage can't be revoked or removed", async () => {
		const s = await start(dataDir(), { TYPETORCH_ADMIN_TOKEN: ADMIN });
		try {
			const made = (await (await s.call("/v1/admin/keys", { method: "POST", headers: { "content-type": "application/json", ...s.bearer(ADMIN) }, body: JSON.stringify({ name: "ops", roles: ["admin", "exec"] }) })).json()) as { id: string; key: string };
			const envAdmin = ((await s.keys(ADMIN)).find((k) => k.origin === "env:admin") as { id: string }).id;
			// Plans/37 v2: the env key holds fleet:exec, so only a caller holding it may revoke it (an admin-only key: 403).
			const adminOnly = (await (await s.call("/v1/admin/keys", { method: "POST", headers: { "content-type": "application/json", ...s.bearer(ADMIN) }, body: JSON.stringify({ name: "ops-no-exec", roles: ["admin"] }) })).json()) as { key: string };
			expect((await s.call(`/v1/admin/keys/${envAdmin}`, { method: "DELETE", headers: s.bearer(adminOnly.key) })).status).toBe(403);
			// Another admin key exists: the env one can go.
			expect((await s.call(`/v1/admin/keys/${envAdmin}`, { method: "DELETE", headers: s.bearer(made.key) })).status).toBe(200);
			expect(await s.admin(ADMIN)).toBe(401);
			// An analyst key can't take the last admin key away (no access:manage), and the admin key can't revoke itself.
			expect((await s.call(`/v1/admin/keys/${made.id}`, { method: "DELETE", headers: s.bearer(made.key) })).status).not.toBe(200);
			expect(await s.admin(made.key)).toBe(200);
		} finally {
			await s.stop();
		}
	});
});
