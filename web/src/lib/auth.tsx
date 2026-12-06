/** Who is signed in, for the header and anything that needs to know. Provided by AuthGate once the backend says yes. */
import type { QueryClient } from "@tanstack/react-query";
import { createContext, useContext } from "react";
import { api } from "./api";
import type { AuthInfo, AuthUser, LoginOptions } from "./types";

const AuthContext = createContext<AuthInfo | null>(null);
export const AuthProvider = AuthContext.Provider;

export function useAuth(): AuthInfo | null {
	return useContext(AuthContext);
}

/** The offers on the login page: the backend's list from the 401 body, else the API key form only. */
export function loginOptionsOf(body: unknown): LoginOptions {
	const login = (body as { login?: Partial<LoginOptions> } | undefined)?.login;
	const dashboard = login?.typetorch ? dashboardUrl(login.dashboard) : undefined;
	return { token: login?.token ?? true, roblox: login?.roblox ?? false, ...(login?.typetorch ? { typetorch: true } : {}), ...(dashboard ? { dashboard } : {}) };
}

/**
 * The TypeTorch Dashboard link: the origin the backend names, only when it is a plain https origin (http on loopback, for a
 * local broker). Anything else (a path, credentials, another scheme) gets no link.
 */
export function dashboardUrl(value: unknown): string | undefined {
	if (typeof value !== "string" || value.length > 256) return undefined;
	try {
		const url = new URL(value);
		const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
		if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) return undefined;
		if (url.username || url.password || url.origin !== value.replace(/\/$/, "")) return undefined;
		return url.origin;
	} catch {
		return undefined;
	}
}

/** The plain sentences for the `login_error` the backend puts in the address after a failed Roblox or typetorch.dev sign-in. */
export const LOGIN_ERRORS: Record<string, string> = {
	not_owner: "That Roblox account is not a user of this game's backend (ask an admin to add it in Settings, Access).",
	denied: "Sign-in was cancelled.",
	state: "That sign-in link expired or was already used. Try again.",
	failed: "Sign-in did not work. Try again in a moment.",
};

export function loginErrorText(code: string | null | undefined): string | null {
	if (!code) return null;
	return LOGIN_ERRORS[code] ?? "Sign-in did not work. Try again.";
}

/** A short label for the header: "OwnerName", an API key's name ("admin (from env)"), "API key (proxy)". */
export function userLabel(user: AuthUser | undefined, via?: string): string {
	if (user?.kind === "roblox") return user.displayName ?? user.name;
	if (user?.kind === "key") return user.name;
	if (via === "bearer") return "API key (proxy)";
	return "API key";
}

export { allows, can, isReadOnly } from "./permissions";

/** Ends the cookie session, forgets every cached answer and reloads at the top (the login page). */
export async function signOut(client: QueryClient): Promise<void> {
	try {
		await api.logout();
	} finally {
		client.clear();
		window.location.assign("/");
	}
}
