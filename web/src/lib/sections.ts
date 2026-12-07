/**
 * The parts of every page the command palette can jump to (Ctrl+K / Cmd+K: "bounce" finds Session time's First play
 * bounce rate): a section, a tab, or a chart's view. Each one opens its page with the shared filters kept, `params` set
 * (a tab, a metric) and scrolls to `#anchor` (components/ScrollToHash.tsx waits for it to render).
 *
 * Adding one = a line under its page. The anchor is `anchor`, else the title's (sectionAnchor): a <Section> with a
 * plain-text title gets that id by itself (components/common.tsx); a rich title passes `id` and the entry names it.
 * sections.test.ts fails when a page path, a title or an anchor is not in the code any more.
 */
import { NAV } from "./nav";
import type { Permission } from "./types";

export interface PageSection {
	/** The page (a nav item's path). */
	path: string;
	/** What the palette shows. */
	title: string;
	/** The element id to scroll to; default: sectionAnchor(title). "" = the top of the page (a tab). */
	anchor?: string;
	/** Search parameters it needs (a tab, a metric). */
	params?: Record<string, string>;
	/** Other words that find it. */
	keywords?: string[];
	/** Only owner / admin sessions see it (a tab the viewer role doesn't get). */
	ownerOnly?: boolean;
	/** Plans/38: only sessions holding this permission see it (wins over `ownerOnly`). */
	permission?: Permission;
}

/** "Planned, by why" -> "planned-by-why". */
export function sectionAnchor(title: string): string {
	return title
		.toLowerCase()
		.replace(/['’]/g, "")
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "");
}

/** The anchor an entry scrolls to ("" = none). */
export function anchorOf(s: PageSection): string {
	return s.anchor ?? sectionAnchor(s.title);
}

const page = (path: string, entries: Omit<PageSection, "path">[]): PageSection[] => entries.map((e) => ({ path, ...e }));
const tab = (title: string, params: Record<string, string>, extra: Partial<PageSection> = {}): Omit<PageSection, "path"> => ({ title, anchor: "", params, ...extra, keywords: ["tab", ...(extra.keywords ?? [])] });

const NOTIFY = (t: string) => ({ tab: t });

export const SECTIONS: PageSection[] = [
	...page("/", [
		{ title: "Players", keywords: ["chart", "daily"] },
		{ title: "New players", keywords: ["chart", "daily", "new users"] },
		{ title: "Sessions", keywords: ["chart", "daily"] },
		{ title: "Playtime (hours)", keywords: ["chart", "daily"] },
		{ title: "Storage", keywords: ["disk", "duckdb", "space"], ownerOnly: true, permission: "sensitive:read" },
	]),
	...page("/players", [{ title: "Churn risk", keywords: ["leaving", "at risk", "churn"] }]),
	...page("/flow", [
		{ title: "Where sessions end", keywords: ["quit", "exit", "leave"] },
		{ title: "Busiest moves", keywords: ["transitions", "edges"] },
	]),
	...page("/retention", [
		tab("Players back", { view: "players" }, { keywords: ["cohort", "d1", "d7", "d30", "retention"] }),
		tab("Revenue (LTV)", { view: "revenue" }, { keywords: ["ltv", "lifetime value", "cohort", "revenue"] }),
	]),
	...page("/demographics", [
		{ title: "Age, from Roblox", anchor: "roblox-age", keywords: ["age group"] },
		{ title: "Gender, from Roblox", anchor: "roblox-gender" },
		{ title: "Language, from Roblox", anchor: "roblox-language", keywords: ["locale"] },
		{ title: "Country, from Roblox", anchor: "roblox-country" },
		{ title: "Platform, from Roblox", anchor: "roblox-platform", keywords: ["device"] },
		{ title: "Operating system, from Roblox", anchor: "roblox-operating-system", keywords: ["os"] },
		{ title: "Country, from our events", anchor: "ours-country" },
		{ title: "Language, from our events", anchor: "ours-language", keywords: ["locale"] },
		{ title: "Device, from our events", anchor: "ours-device", keywords: ["platform", "mobile", "pc", "console"] },
		{ title: "Roblox account age", anchor: "ours-roblox-account-age" },
		{ title: "Premium", anchor: "ours-premium" },
	]),
	...page("/notifications", [
		tab("Notifications: Health", NOTIFY("health")),
		{ title: "Needs attention", params: NOTIFY("health") },
		tab("Notifications: Funnel", NOTIFY("funnel")),
		{ title: "From prompt to back in game", params: NOTIFY("funnel"), keywords: ["funnel", "open rate"] },
		{ title: "Sends and opens", params: NOTIFY("funnel") },
		{ title: "Opt-in prompt by spot", params: NOTIFY("funnel"), keywords: ["optin", "consent"] },
		tab("Notifications: Inbox", NOTIFY("inbox"), { ownerOnly: true, permission: "sensitive:read" }),
		tab("Notifications: Subscribers", NOTIFY("subscribers"), { ownerOnly: true, permission: "sensitive:read" }),
		{ title: "Who can get notifications", params: NOTIFY("subscribers"), ownerOnly: true, permission: "sensitive:read", keywords: ["subscribers", "opted in"] },
		tab("Notifications: Kinds", NOTIFY("kinds")),
		tab("Notifications: Queue & errors", NOTIFY("queue")),
		{ title: "Failures", params: NOTIFY("queue"), keywords: ["notification errors"] },
		{ title: "Planned, by why", params: NOTIFY("queue") },
		{ title: "Skipped, by why", params: NOTIFY("queue") },
		{ title: "Queue history", params: NOTIFY("queue") },
		tab("Notifications: Settings", NOTIFY("settings"), { ownerOnly: true, permission: "notify:manage" }),
		{ title: "Sending", params: NOTIFY("settings"), ownerOnly: true, permission: "notify:manage", keywords: ["pause", "dry run"] },
		{ title: "Send a test", params: NOTIFY("settings"), ownerOnly: true, permission: "notify:manage", keywords: ["test notification"] },
	]),
	...page("/feedback", [{ title: "Trend", keywords: ["feedback trend", "rating"] }]),
	...page("/first-session", [
		{ title: "Early leaves by zone", keywords: ["quit", "ftue", "onboarding"] },
		{ title: "Screen loops", keywords: ["confusion"] },
		{ title: "Back and forth", keywords: ["confusion"] },
		{ title: "From recordings" },
	]),
	...page("/recordings", [
		tab("Map layers", { tab: "layers" }, { keywords: ["heatmap", "path"] }),
		tab("Replay", { tab: "replay" }, { keywords: ["session replay", "watch"] }),
		tab("Quit autopsy", { tab: "autopsy" }, { keywords: ["why they left", "quit"] }),
		{ title: "What the last seconds looked like", params: { tab: "autopsy" }, keywords: ["quit"] },
		{ title: "Screen open when they quit", params: { tab: "autopsy" } },
		{ title: "Tutorial step they stopped at", params: { tab: "autopsy" }, keywords: ["onboarding"] },
		{ title: "Where they stood", params: { tab: "autopsy" } },
		tab("First actions", { tab: "first" }, { keywords: ["first session"] }),
		{ title: "Seconds from spawn", params: { tab: "first" } },
	]),
	...page("/maps", [{ title: "Export" }, { title: "View" }, { title: "Layers" }, { title: "Alignment", keywords: ["calibrate"] }]),
	...page("/economy", [
		{ title: "Earned vs spent", keywords: ["currency", "coins"] },
		{ title: "Running balance" },
		{ title: "Earned per active player" },
		{ title: "Top sources", keywords: ["faucets"] },
		{ title: "Top sinks" },
	]),
	...page("/monetization", [
		{ title: "Revenue", keywords: ["robux", "money"] },
		{ title: "Purchases" },
		{ title: "Payers", keywords: ["buyers"] },
		{ title: "ARPDAU", keywords: ["revenue per user"] },
		{ title: "Revenue by product", keywords: ["products", "game passes", "dev products"] },
		{ title: "Top buyers", keywords: ["whales"] },
		{ title: "Latest purchases" },
		{ title: "First purchase", keywords: ["conversion"] },
	]),
	...page("/live-events", [{ title: "Servers' schedule" }, { title: "Schedule an event", keywords: ["new event"] }]),
	...page("/experiments", [
		{ title: "How sure", keywords: ["significance", "confidence"] },
		{ title: "Run it", keywords: ["start experiment", "weights"] },
	]),
	...page("/session-time", [
		{ title: "Session time chart", anchor: "chart", params: { metric: "session" }, keywords: ["average session"] },
		{ title: "Playtime chart", anchor: "chart", params: { metric: "playtime" } },
		{ title: "Playtime per player chart", anchor: "chart", params: { metric: "perPlayer" } },
		{ title: "Sessions chart", anchor: "chart", params: { metric: "sessions" } },
		{ title: "First play bounce rate", anchor: "first-play-bounce", keywords: ["bounce", "quit in 60 s", "early quit", "first session"] },
		{ title: "Session lengths", keywords: ["distribution", "histogram"] },
		{ title: "Per step", keywords: ["onboarding step"] },
	]),
	...page("/roblox", [
		{ title: "Realtime", keywords: ["ccu", "concurrent", "now"] },
		{ title: "Acquisition, from Roblox", anchor: "acquisition", keywords: ["impressions", "cvr", "conversion", "play-through", "sources"] },
		{ title: "Concurrent players by device", anchor: "concurrent-by-device", keywords: ["ccu"] },
		{ title: "Trends: D1 retention", anchor: "trends", params: { trend: "d1" } },
		{ title: "Trends: New users", anchor: "trends", params: { trend: "newUsers" } },
		{ title: "Trends: Average session time", anchor: "trends", params: { trend: "sessionMinutes" } },
		{ title: "Trends: Average playtime", anchor: "trends", params: { trend: "playtimeMinutes" } },
		{ title: "Trends: Daily active users", anchor: "trends", params: { trend: "dau" }, keywords: ["dau"] },
		{ title: "Trends: Daily revenue", anchor: "trends", params: { trend: "revenue" } },
		{ title: "Daily active users card", anchor: "card-dau", keywords: ["dau", "benchmark"] },
		{ title: "Monthly active users card", anchor: "card-mau", keywords: ["mau", "benchmark"] },
		{ title: "New users card", anchor: "card-newUsers", keywords: ["benchmark"] },
		{ title: "Average session time card", anchor: "card-sessionTime", keywords: ["benchmark"] },
		{ title: "Day 1 retention card", anchor: "card-d1", keywords: ["d1", "benchmark"] },
		{ title: "Day 7 retention card", anchor: "card-d7", keywords: ["d7", "benchmark"] },
		{ title: "Day 30 retention card", anchor: "card-d30", keywords: ["d30", "benchmark"] },
		{ title: "Payer conversion card", anchor: "card-payer", keywords: ["benchmark"] },
		{ title: "ARPPU card", anchor: "card-arppu", keywords: ["benchmark", "revenue per payer"] },
		{ title: "ARPDAU card", anchor: "card-arpdau", keywords: ["benchmark"] },
		{ title: "Average playtime card", anchor: "card-playtime", keywords: ["benchmark"] },
		{ title: "Qualified first sessions card", anchor: "card-qualifiedFirstSessions", keywords: ["benchmark", "bounce"] },
		{ title: "How these are calculated", keywords: ["definitions", "help"] },
	]),
	...page("/fleet", [
		{ title: "Servers", keywords: ["fleet servers"] },
		{ title: "By country", keywords: ["regions", "map"] },
		{ title: "Latest deploy" },
		{ title: "Live events" },
		{ title: "Alerts", keywords: ["fleet alerts"] },
		{ title: "Recently gone", keywords: ["closed", "lost servers"] },
	]),
	...page("/errors", [{ title: "Error kinds" }]),
	...page("/performance", [
		{ title: "Players' devices", keywords: ["fps", "client"] },
		{ title: "Servers", keywords: ["tps", "server performance"] },
		{ title: "Live servers", keywords: ["tps"] },
		{ title: "Compare builds", anchor: "compare", params: { cmode: "builds" } },
		{ title: "Before vs after", anchor: "compare", params: { cmode: "around" }, keywords: ["compare", "deploy impact"] },
	]),
	...page("/query", [tab("Named query", { tab: "named" }), tab("SQL", { tab: "sql" }, { keywords: ["duckdb", "raw"] })]),
	...page("/settings", [
		tab("Users", { tab: "users" }, { permission: "access:manage", keywords: ["access", "add user"] }),
		tab("Roles", { tab: "roles" }, { permission: "access:manage", keywords: ["access", "permissions"] }),
		tab("API keys", { tab: "keys" }, { permission: "access:manage", keywords: ["access", "tokens", "regenerate"] }),
		tab("Sign-in", { tab: "signin" }, { keywords: ["api key login", "token login", "typetorch.dev", "central login"] }),
		{ title: "Where from", params: { tab: "signin" }, permission: "sensitive:read", keywords: ["allow list", "allowed addresses", "ip"] },
		{ title: "App sign-ins", params: { tab: "signin" }, permission: "access:manage", keywords: ["devices", "phones", "mobile app sessions"] },
		tab("Server config", { tab: "server" }, { permission: "sensitive:read" }),
		{ title: "Traffic limits", params: { tab: "server" }, permission: "sensitive:read", keywords: ["rate limits"] },
		{ title: "How long data is kept", params: { tab: "server" }, permission: "sensitive:read", keywords: ["keep days", "retention"] },
		{ title: "Advanced limits", params: { tab: "server" }, permission: "sensitive:read", keywords: ["error budgets", "busy"] },
		{ title: "Environment variables", params: { tab: "server" }, permission: "sensitive:read", keywords: ["env", "coolify"] },
		tab("Alerts", { tab: "alerts" }, { permission: "sensitive:read", keywords: ["webhook", "settings"] }),
		{ title: "Alert me about", params: { tab: "alerts" }, permission: "sensitive:read", keywords: ["backend alerts", "alert rules"] },
		tab("Notification settings", { tab: "notify" }, { permission: "sensitive:read", keywords: ["dry run"] }),
		tab("Backups", { tab: "backups" }, { permission: "data:manage", keywords: ["disk", "download"] }),
		{ title: "Move from another server", params: { tab: "backups" }, permission: "data:manage", keywords: ["migration"] },
		tab("Activity", { tab: "activity" }, { permission: "sensitive:read", keywords: ["recent changes", "settings history"] }),
	]),
	...page("/backend", [
		{ title: "Requests per second", keywords: ["rps"] },
		{ title: "Queries and inserts per second" },
		{ title: "Request latency" },
		{ title: "DuckDB statement latency" },
		{ title: "Memory" },
		{ title: "CPU and event loop lag" },
		{ title: "By route group" },
		{ title: "Since start" },
		{ title: "Ingest nodes' queue" },
	]),
];

/** The nav item of each page path (its label, icon and owner-only flag). */
export const SECTION_PAGES = new Map(NAV.map((item) => [item.path, item]));
