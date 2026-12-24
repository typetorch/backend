/**
 * Roblox's notification endpoints next to the send (Open Cloud v2, Dec 2026; all marked Stable):
 *
 *   GET  /cloud/v2/notification-opt-in?user=users/{id}&universe=universes/{id}   -> { isOptedIn }   user.user-notification:read
 *   GET  /cloud/v2/notifications?filter=universe=="universes/U"&&user=="users/V"&&state==Scheduled&pageSize&pageToken
 *        -> { notifications: [{ path, id, user, universe, payload, scheduleTime, state }], nextPageToken }   :read
 *   POST /cloud/v2/notifications/{id}:cancel   (a scheduled one not yet delivered)                         :write
 *
 * The list filter has no spaces: `universe == "..."` got a WAF 403 (code 9009) in a community report (devforum 5033731).
 * Opt-in: a 401 or 403 means the key lacks `user.user-notification:read` (or is wrong): `scope` turns "missing", one
 * warning is logged, and the sender falls back to learning opt-in from the send's answer (plans/29 S1). It is tried again
 * after SCOPE_RETRY_MS, so a fixed key comes back by itself. Keys are never logged.
 */
export const OPTIN_URL = (userId: number, universeId: number) => `https://apis.roblox.com/cloud/v2/notification-opt-in?user=users/${userId}&universe=universes/${universeId}`;
export const CANCEL_URL = (id: string) => `https://apis.roblox.com/cloud/v2/notifications/${encodeURIComponent(id)}:cancel`;
export const LIST_URL = "https://apis.roblox.com/cloud/v2/notifications";
export const SCOPE_RETRY_MS = 3_600_000;
export const CLOUD_TIMEOUT_MS = 15_000;
/** Roblox's id for a notification (a UUID today): what we accept back and pass to cancel. */
export const ROBLOX_ID = /^[A-Za-z0-9-]{1,128}$/;

export type OptinAnswer = { state: "subscribed" | "not_subscribed" } | { error: "scope" | "rate" | "network" | "other"; http: number; message: string };
export type CancelAnswer = { ok: true } | { gone: true; http: number; message: string } | { error: "scope" | "retry" | "other"; http: number; message: string };

export interface RemoteScheduled {
	id: string;
	scheduleTime: string | null;
	state: string | null;
	messageId: string | null;
}

export interface CloudOptions {
	apiKey(): string | undefined;
	universeId(): number | undefined;
	clock: () => number;
	fetch?: typeof fetch;
	log?: (line: string) => void;
}

const message = (body: unknown, raw: string): string => {
	const b = (typeof body === "object" && body !== null ? body : {}) as { message?: unknown; errors?: unknown };
	if (typeof b.message === "string") return b.message.slice(0, 300);
	if (Array.isArray(b.errors)) return b.errors.map((e) => (typeof e?.message === "string" ? e.message : "")).filter(Boolean).join("; ").slice(0, 300);
	return raw.replace(/\s+/g, " ").trim().slice(0, 300);
};

/** The list filter, exactly as Roblox's reference writes it (no spaces around == and &&). */
export function listFilter(universeId: number, userId: number, state = "Scheduled"): string {
	return `universe=="universes/${universeId}"&&user=="users/${userId}"&&state==${state}`;
}

export class NotifyCloud {
	/** The opt-in check's scope: ok (an answer came), missing (401 / 403), unknown (not tried yet). */
	scope: "ok" | "missing" | "unknown" = "unknown";
	scopeAt: number | null = null;
	scopeError: string | null = null;
	private readonly log: (line: string) => void;

	constructor(private readonly o: CloudOptions) {
		this.log = o.log ?? (() => {});
	}

	/** True while the check should be skipped (scope missing, tried less than SCOPE_RETRY_MS ago). */
	optinSkipped(): boolean {
		return this.scope === "missing" && this.scopeAt !== null && this.o.clock() - this.scopeAt < SCOPE_RETRY_MS;
	}

	private async call(url: string, method: "GET" | "POST"): Promise<{ http: number; body: unknown; raw: string }> {
		const key = this.o.apiKey();
		if (!key) return { http: 0, body: {}, raw: "no Open Cloud key" };
		try {
			const res = await (this.o.fetch ?? fetch)(url, {
				method,
				headers: { "x-api-key": key, ...(method === "POST" ? { "content-type": "application/json" } : {}) },
				...(method === "POST" ? { body: "{}" } : {}),
				signal: AbortSignal.timeout(CLOUD_TIMEOUT_MS),
			});
			const raw = (await res.text()).slice(0, 8192);
			let body: unknown = {};
			try {
				body = JSON.parse(raw);
			} catch {}
			return { http: res.status, body, raw };
		} catch (error) {
			return { http: 0, body: {}, raw: ((error as Error).message ?? "network").slice(0, 200) };
		}
	}

	/** Is the player opted in to this game's notifications? */
	async optin(userId: number): Promise<OptinAnswer> {
		const universe = this.o.universeId();
		if (!universe || !this.o.apiKey()) return { error: "other", http: 0, message: "no Open Cloud key or universe" };
		const { http, body, raw } = await this.call(OPTIN_URL(userId, universe), "GET");
		const now = this.o.clock();
		if (http >= 200 && http < 300) {
			const v = (body as { isOptedIn?: unknown }).isOptedIn;
			if (typeof v !== "boolean") return { error: "other", http, message: "the answer has no isOptedIn" };
			if (this.scope !== "ok") this.log("notify: the opt-in check works (user.user-notification:read)");
			this.scope = "ok";
			this.scopeAt = now;
			this.scopeError = null;
			return { state: v ? "subscribed" : "not_subscribed" };
		}
		const text = message(body, raw);
		if (http === 401 || http === 403) {
			if (this.scope !== "missing") this.log(`warning: notify opt-in check refused (HTTP ${http}: ${text.slice(0, 120)}): add user.user-notification:read for this universe to OPENCLOUD_NOTIFY_KEY; until then opt-in is learned from the sends' answers`);
			this.scope = "missing";
			this.scopeAt = now;
			this.scopeError = `HTTP ${http}: ${text}`.slice(0, 300);
			return { error: "scope", http, message: text };
		}
		if (http === 429) return { error: "rate", http, message: text };
		return { error: http === 0 || http >= 500 ? "network" : "other", http, message: text };
	}

	/** Cancels a scheduled notification (`gone`: Roblox no longer has it pending: delivered, cancelled, unknown). */
	async cancel(id: string): Promise<CancelAnswer> {
		if (!ROBLOX_ID.test(id)) return { gone: true, http: 0, message: "not a Roblox notification id" };
		const { http, body, raw } = await this.call(CANCEL_URL(id), "POST");
		if (http >= 200 && http < 300) return { ok: true };
		const text = message(body, raw);
		if (http === 401 || http === 403) return { error: "scope", http, message: text };
		if (http === 0 || http === 408 || http === 429 || http >= 500) return { error: "retry", http, message: text };
		if (http === 404 || http === 400 || http === 409) return { gone: true, http, message: text };
		return { error: "other", http, message: text };
	}

	/** One player's notifications in a state (Scheduled by default), every page (at most 5). */
	async list(userId: number, state = "Scheduled"): Promise<{ items: RemoteScheduled[] } | { error: string; http: number }> {
		const universe = this.o.universeId();
		if (!universe) return { error: "no universe", http: 0 };
		const items: RemoteScheduled[] = [];
		let token = "";
		for (let page = 0; page < 5; page++) {
			const url = `${LIST_URL}?filter=${encodeURIComponent(listFilter(universe, userId, state))}&pageSize=50${token ? `&pageToken=${encodeURIComponent(token)}` : ""}`;
			const { http, body, raw } = await this.call(url, "GET");
			if (http < 200 || http >= 300) return { error: message(body, raw) || `HTTP ${http}`, http };
			const b = body as { notifications?: unknown; nextPageToken?: unknown };
			for (const n of Array.isArray(b.notifications) ? b.notifications : []) {
				const r = (n ?? {}) as { id?: unknown; scheduleTime?: unknown; state?: unknown; payload?: { messageId?: unknown } };
				if (typeof r.id !== "string") continue;
				items.push({ id: r.id, scheduleTime: typeof r.scheduleTime === "string" ? r.scheduleTime : null, state: typeof r.state === "string" ? r.state : null, messageId: typeof r.payload?.messageId === "string" ? r.payload.messageId : null });
			}
			token = typeof b.nextPageToken === "string" ? b.nextPageToken : "";
			if (!token) break;
		}
		return { items };
	}
}
