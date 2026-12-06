/**
 * What the session may do (plans/38): `GET /v1/auth/check` names the permissions; pages hide what the session can't use.
 * Only a convenience: the backend checks every request. A backend from before permissions sends only the role.
 */
import type { AuthInfo, Permission } from "./types";

/** What a read-only ("web") session holds on a backend from before permissions (plans/38): the viewer role. */
const WEB_PERMISSIONS: readonly Permission[] = ["explorer:read", "analytics:sql"];

/**
 * Whether the session holds a permission (plans/38). The backend says which in `permissions`; an older backend has none,
 * so the role decides: admin holds everything, web what the viewer role holds.
 */
export function can(auth: Pick<AuthInfo, "role" | "permissions"> | null | undefined, permission: Permission): boolean {
	if (!auth) return false;
	if (auth.permissions) return auth.permissions.includes(permission);
	if (auth.role === "admin") return true;
	return auth.role === "web" && WEB_PERMISSIONS.includes(permission);
}

/**
 * The session only reads: it holds nothing beyond what the viewer role holds (the pages that change something hide their
 * controls). Pages that need one permission ask `can` instead.
 */
export function isReadOnly(auth: Pick<AuthInfo, "role" | "permissions"> | null | undefined): boolean {
	if (!auth) return false;
	if (auth.permissions) return auth.permissions.every((p) => WEB_PERMISSIONS.includes(p) || p === "identity:resolve" || p === "players:read");
	return auth.role === "web";
}

/**
 * A page's control: shown when the session holds the permission. Without a session in context (a component rendered
 * alone, as in tests) everything shows, as it did before permissions: the explorer always runs behind AuthGate, and the
 * backend checks every request anyway.
 */
export function allows(auth: Pick<AuthInfo, "role" | "permissions"> | null | undefined, permission: Permission): boolean {
	return auth === null || auth === undefined || can(auth, permission);
}
