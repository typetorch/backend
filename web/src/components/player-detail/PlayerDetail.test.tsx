// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { api, ApiError } from "@/lib/api";
import { AuthProvider } from "@/lib/auth";
import type { AuthInfo, FeedbackListResult, FeedbackRow, GraphData, PlayerErrors, PlayerProfile, PlayerStatsResult, PlayersResult, TimelineResult } from "@/lib/types";
import Players from "@/pages/Players";
import { bucketLabel } from "./SeriesView";

beforeAll(() => {
	// recharts measures its container.
	globalThis.ResizeObserver ??= class {
		observe() {}
		unobserve() {}
		disconnect() {}
	} as unknown as typeof ResizeObserver;
});
afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
	localStorage.clear();
});

const ALPHA = "pid-alpha-0001";
const BETA = "pid-beta-00002";
const GAMMA = "pid-gamma-0003";
const DELTA = "pid-delta-0004";

const players: PlayersResult = {
	players: [
		{ pid: ALPHA, firstSeen: "2026-10-03T10:00:00.000Z", lastSeen: "2026-10-08T10:20:00.000Z", sessions: 2, events: 12, playtimeMinutes: 15, newInRange: false, uid: 31337 },
		{ pid: BETA, firstSeen: "2026-10-04T10:00:00.000Z", lastSeen: "2026-10-04T10:05:00.000Z", sessions: 1, events: 3, playtimeMinutes: 5, newInRange: true },
	],
};

const days = ["2026-10-03", "2026-10-04", "2026-10-05", "2026-10-06", "2026-10-07", "2026-10-08", "2026-10-09"];
function statsFor(pid: string, empty = false): PlayerStatsResult {
	return {
		pid,
		window: { from: "2026-10-03T00:00:00.000Z", to: "2026-10-09T12:00:00.000Z", bucket: "day", bucketMs: 86_400_000, days: 7, clamped: false },
		totals: empty
			? { sessions: 0, events: 0, playtimeMinutes: 0, avgSessionMinutes: 0, medianSessionMinutes: 0, playtimePerDayMinutes: 0, activeDays: 0, robux: 0, purchases: 0, firstSeen: null, lastSeen: null }
			: {
					sessions: 2,
					events: 12,
					playtimeMinutes: 15,
					avgSessionMinutes: 7.5,
					medianSessionMinutes: 7.5,
					playtimePerDayMinutes: 2.1,
					activeDays: 2,
					robux: 99,
					purchases: 1,
					firstSeen: "2026-10-03T10:00:00.000Z",
					lastSeen: "2026-10-08T10:20:00.000Z",
				},
		series: days.map((d) => ({
			start: `${d}T00:00:00.000Z`,
			sessions: !empty && (d === "2026-10-03" || d === "2026-10-08") ? 1 : 0,
			minutes: empty ? 0 : d === "2026-10-03" ? 10 : d === "2026-10-08" ? 5 : 0,
			robux: !empty && d === "2026-10-08" ? 99 : 0,
			purchases: !empty && d === "2026-10-08" ? 1 : 0,
		})),
		sessions: empty
			? []
			: [
					{ sid: "sid-two", start: "2026-10-08T10:15:00.000Z", end: "2026-10-08T10:20:00.000Z", minutes: 5, events: 4, firstSession: false, dev: "phone", art: "a1b2c3d-000002" },
					{ sid: "sid-one", start: "2026-10-03T10:00:00.000Z", end: "2026-10-03T10:10:00.000Z", minutes: 10, events: 8, firstSession: true, dev: "phone", art: "a1b2c3d-000001", recorded: true },
				],
		sessionsTruncated: false,
		purchases: empty ? [] : [{ time: "2026-10-08T10:16:00.000Z", t: Date.parse("2026-10-08T10:16:00.000Z"), kind: "product", product: "1234", robux: 99, where: "shop", sid: "sid-two" }],
		purchasesTruncated: false,
	};
}

const timeline: TimelineResult = {
	pid: ALPHA,
	uid: 31337,
	sessions: [{ sid: "sid-one", start: "2026-10-03T10:00:00.000Z", end: "2026-10-03T10:10:00.000Z", minutes: 10, events: 1, firstSession: true, art: "a1b2c3d-000001", dev: "phone" }],
	events: [{ time: "2026-10-03T10:00:00.000Z", t: Date.parse("2026-10-03T10:00:00.000Z"), kind: "session", name: "join", sid: "sid-one", state: "zone:Lobby", art: "a1b2c3d-000001", src: "server", props: { from: "direct" } }],
	truncated: false,
};
const graph: GraphData = { kind: "player", facet: "all", pid: ALPHA, nodes: [], edges: [], hiddenEdges: 0 };

const profiles: Record<string, PlayerProfile | Error> = {
	[ALPHA]: { pid: ALPHA, linked: true, uid: 31337, roblox: "ok", cached: false, name: "builder_alpha", displayName: "Builder Alpha", avatar: "https://tr.rbxcdn.com/alpha/150/150/AvatarHeadshot/Png/noFilter" },
	[BETA]: { pid: BETA, linked: false },
	[GAMMA]: new ApiError(500, "internal error", `/v1/identity/${GAMMA}/profile`),
	[DELTA]: { pid: DELTA, linked: true, uid: 4242, roblox: "unavailable", cached: false, name: null, displayName: null, avatar: null },
};

let queried: string[] = [];
beforeEach(() => {
	queried = [];
	vi.spyOn(api, "identitySummary").mockResolvedValue({ count: 1, backfill: false });
	vi.spyOn(api, "identity").mockResolvedValue([]);
	vi.spyOn(api, "robloxProducts").mockImplementation(async (ids) =>
		(ids.product ?? []).map((id) => ({ type: "product" as const, id, status: "ok" as const, name: `Coins pack ${id}`, price: 99, forSale: true, icon: null })),
	);
	vi.spyOn(api, "playerBans").mockImplementation(async (pid: string) => ({ pid, linked: false }));
	vi.spyOn(api, "playerProfile").mockImplementation(async (pid: string) => {
		const p = profiles[pid];
		if (p instanceof Error) throw p;
		return p ?? { pid, linked: false };
	});
	vi.spyOn(api, "query").mockImplementation((async (name: string, _filters: unknown, options: { pid?: string } = {}) => {
		queried.push(name);
		if (name === "players") return players;
		if (name === "player-stats") return statsFor(options.pid ?? "", options.pid === BETA);
		if (name === "timeline") return timeline;
		if (name === "player-graph") return graph;
		if (name === "funnel-progress") return { funnels: [], progress: [] };
		throw new Error(`unexpected query ${name}`);
	}) as typeof api.query);
});

let location = "";
function Where() {
	const l = useLocation();
	location = l.search;
	return null;
}

function mount(search = "", auth: AuthInfo | null = null) {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	return render(
		<QueryClientProvider client={client}>
			<AuthProvider value={auth}>
				<MemoryRouter initialEntries={[`/players${search}`]}>
					<Players />
					<Where />
				</MemoryRouter>
			</AuthProvider>
		</QueryClientProvider>,
	);
}

const detail = () => screen.findByRole("region", { name: "Player detail" });
const viewButton = (region: HTMLElement, name: string) => within(within(region).getByRole("navigation", { name: "Player views" })).getByRole("button", { name });

describe("Players page: the player detail container", () => {
	it("appears under the list when a player is picked, with the Roblox profile and the range's numbers", async () => {
		mount();
		expect(await screen.findByText("Pick a player in the list.")).toBeTruthy();
		fireEvent.click((await screen.findByText(ALPHA)).closest("tr") as HTMLElement);
		const region = await detail();
		expect(location).toContain(`pid=${ALPHA}`);
		expect(await within(region).findByRole("heading", { name: "Builder Alpha" })).toBeTruthy();
		expect(within(region).getByText("@builder_alpha")).toBeTruthy();
		const avatar = within(region).getByRole("img", { name: "Builder Alpha, Roblox avatar" }) as HTMLImageElement;
		expect(avatar.src).toBe("https://tr.rbxcdn.com/alpha/150/150/AvatarHeadshot/Png/noFilter");
		expect(avatar.getAttribute("referrerpolicy")).toBe("no-referrer");
		expect(within(region).getByRole("link", { name: /UserId 31337/ }).getAttribute("href")).toBe("https://www.roblox.com/users/31337/profile");
		expect(within(region).getByText(ALPHA)).toBeTruthy();
		expect(await within(region).findAllByText("99 Robux")).not.toHaveLength(0);
		expect(within(region).getByText("2.1 min")).toBeTruthy();
		expect(within(region).getByText("2026-10-03 10:00:00")).toBeTruthy();
		expect(api.playerProfile).toHaveBeenCalledWith(ALPHA, expect.anything());
	});

	it("links owners to the player's notifications; the read-only role gets no link", async () => {
		mount(`?pid=${ALPHA}`);
		const region = await detail();
		expect(within(region).getByRole("link", { name: "Notifications" }).getAttribute("href")).toBe(`/notifications?player=${ALPHA}&by=pid`);
		cleanup();
		mount(`?pid=${ALPHA}`, { ok: true, role: "web", via: "cookie" });
		expect(within(await detail()).queryByRole("link", { name: "Notifications" })).toBeNull();
	});

	it("owners get a Notifications view with the player's sends; the read-only role gets no button", async () => {
		const spy = vi.spyOn(api, "notifyUser").mockResolvedValue({
			userId: 7,
			known: true,
			pids: [ALPHA],
			name: "alpha",
			displayName: "Alpha",
			state: null,
			sends: [{ nid: "nid0000001", kind: "streak", status: "sent", test: false, plannedAt: Date.now() - 60_000, sentAt: Date.now() - 50_000, http: 200, code: null, try: 1, openedAt: null, playedSecs: null, category: "streak" }],
			intents: [],
			events: null,
		});
		mount(`?pid=${ALPHA}`);
		const region = await detail();
		fireEvent.click(viewButton(region, "Notifications"));
		await waitFor(() => expect(location).toContain("view=notifications"));
		expect(await within(region).findByRole("table", { name: "Past notifications" })).toBeTruthy();
		expect(spy).toHaveBeenCalledWith({ pid: ALPHA }, expect.anything());
		cleanup();
		mount(`?pid=${ALPHA}`, { ok: true, role: "web", via: "cookie" });
		expect(within(within(await detail()).getByRole("navigation", { name: "Player views" })).queryByRole("button", { name: "Notifications" })).toBeNull();
	});

	it("switches views with the buttons: Spending, Playtime, Sessions, Timeline (the timeline loads only there)", async () => {
		mount(`?pid=${ALPHA}`);
		const region = await detail();
		// Spending first: the line, and the purchases with product, price and place.
		expect(viewButton(region, "Spending").getAttribute("aria-pressed")).toBe("true");
		expect(await within(region).findByRole("img", { name: "Robux per day, line chart" })).toBeTruthy();
		const purchases = within(region).getByRole("table", { name: "Purchases" });
		expect(within(purchases).getByText("1234")).toBeTruthy();
		// The product id says what it is: its name beside it, and a card on focus.
		expect(await within(purchases).findByText("Coins pack 1234")).toBeTruthy();
		expect(within(purchases).getByRole("button", { name: /^Developer product 1234: Coins pack 1234/ })).toBeTruthy();
		expect(within(purchases).getByText("shop")).toBeTruthy();
		expect(queried).not.toContain("timeline");

		fireEvent.click(viewButton(region, "Playtime"));
		expect(await within(region).findByRole("img", { name: "Minutes played per day, line chart" })).toBeTruthy();
		expect(within(region).getByText("Avg per day")).toBeTruthy();
		expect(within(region).getByText("2 of 7")).toBeTruthy();
		expect(location).toContain("view=playtime");

		fireEvent.click(viewButton(region, "Sessions"));
		expect(await within(region).findByRole("img", { name: "Sessions per day, line chart" })).toBeTruthy();
		expect(within(region).getByText("Median length")).toBeTruthy();
		const sessions = within(region).getByRole("table", { name: "Sessions" });
		expect(within(sessions).getByText("2026-10-08 10:15:00")).toBeTruthy();
		expect(within(sessions).getByText("first session")).toBeTruthy();

		fireEvent.click(viewButton(region, "Timeline"));
		expect(await within(region).findByRole("region", { name: "Session 2026-10-03 10:00:00" })).toBeTruthy();
		expect(queried).toContain("timeline");
		expect(within(region).getByRole("button", { name: /View graph/ })).toBeTruthy();
		expect(viewButton(region, "Timeline").getAttribute("aria-pressed")).toBe("true");
	});

	it("the Timeline shows each join's raw join data (jd), a truncated badge, and nothing without one", async () => {
		const at = (iso: string) => ({ time: iso, t: Date.parse(iso) });
		const withJd: TimelineResult = {
			...timeline,
			sessions: ["sid-one", "sid-two", "sid-three"].map((sid, i) => ({ ...timeline.sessions[0], sid, start: `2026-10-0${3 + i}T10:00:00.000Z`, end: `2026-10-0${3 + i}T10:10:00.000Z`, firstSession: i === 0 })),
			events: [
				{ ...timeline.events[0], ...at("2026-10-03T10:00:00.000Z"), sid: "sid-one", props: { from: "notification", jd: { keys: ["LaunchData"], LaunchData: "tt1n.abc", LaunchDataLen: 8 } } },
				{ ...timeline.events[0], ...at("2026-10-04T10:00:00.000Z"), sid: "sid-two", props: { from: "direct", jd: { keys: ["TeleportData"], TeleportData: { bytes: 9000, type: "table" }, trunc: true } } },
				{ ...timeline.events[0], ...at("2026-10-05T10:00:00.000Z"), sid: "sid-three", props: { from: "direct" } },
			],
		};
		const real = vi.mocked(api.query).getMockImplementation();
		vi.mocked(api.query).mockImplementation((async (name: string, filters: unknown, options: unknown) => (name === "timeline" ? withJd : real?.(name as never, filters as never, options as never))) as typeof api.query);
		mount(`?pid=${ALPHA}&view=timeline`);
		const region = await detail();
		const one = await within(region).findByRole("region", { name: "Session 2026-10-03 10:00:00" });
		const block = within(one).getByText(/^Join data/).closest("details") as HTMLDetailsElement;
		expect(block.querySelector("pre")?.textContent).toContain('"LaunchData": "tt1n.abc"');
		expect(within(one).queryByText("truncated")).toBeNull();
		const two = within(region).getByRole("region", { name: "Session 2026-10-04 10:00:00" });
		expect(within(two).getByText("truncated")).toBeTruthy();
		const three = within(region).getByRole("region", { name: "Session 2026-10-05 10:00:00" });
		expect(within(three).queryByText(/^Join data/)).toBeNull();
	});

	it("a session row opens the Timeline view on that session", async () => {
		mount(`?pid=${ALPHA}&view=sessions`);
		const region = await detail();
		const sessions = await within(region).findByRole("table", { name: "Sessions" });
		fireEvent.click(within(sessions).getByText("2026-10-03 10:00:00").closest("tr") as HTMLElement);
		await waitFor(() => expect(location).toContain("view=timeline"));
		expect(location).toContain("sid=sid-one");
	});

	it("a recorded session gets a Replay link to the Recordings page over its own days (other filters kept); the rest none", async () => {
		mount(`?pid=${ALPHA}&view=sessions&range=7d&branch=dev`);
		const region = await detail();
		const sessions = await within(region).findByRole("table", { name: "Sessions" });
		const links = within(sessions).getAllByRole("link", { name: /^Replay session/ });
		expect(links).toHaveLength(1);
		const href = new URL(links[0].getAttribute("href") ?? "", "http://x");
		expect(href.pathname).toBe("/recordings");
		expect(Object.fromEntries(href.searchParams)).toEqual({ branch: "dev", range: "custom", from: "2026-10-03", to: "2026-10-03", tab: "replay", sid: "sid-one" });
		// The link, not the row: the Timeline doesn't open.
		fireEvent.click(links[0]);
		expect(location).not.toContain("view=timeline");
	});

	it("Table shows the same numbers in the shared table, per day; Chart goes back", async () => {
		mount(`?pid=${ALPHA}`);
		const region = await detail();
		await within(region).findByRole("img", { name: "Robux per day, line chart" });
		fireEvent.click(within(region).getByRole("radio", { name: "Table" }));
		const table = await within(region).findByRole("table", { name: "Robux per day" });
		expect(within(region).queryByRole("img", { name: "Robux per day, line chart" })).toBeNull();
		expect(location).toContain("show=table");
		const row = within(table).getByText("2026-10-08").closest("tr") as HTMLElement;
		expect(within(row).getByText("99 Robux")).toBeTruthy();
		expect(within(row).getByText("1")).toBeTruthy();
		// The choice holds across views.
		fireEvent.click(viewButton(region, "Playtime"));
		expect(await within(region).findByRole("table", { name: "Minutes played per day" })).toBeTruthy();
		fireEvent.click(within(region).getByRole("radio", { name: "Chart" }));
		expect(await within(region).findByRole("img", { name: "Minutes played per day, line chart" })).toBeTruthy();
	});

	it("a pid without a UserId says not linked, without an avatar; empty numbers say so", async () => {
		mount(`?pid=${BETA}`);
		const region = await detail();
		expect(await within(region).findByText("not linked", { selector: "[data-slot=badge]" })).toBeTruthy();
		expect(within(region).queryByRole("img", { name: /Roblox avatar/ })).toBeNull();
		expect(within(region).queryByRole("link", { name: /UserId/ })).toBeNull();
		expect(await within(region).findByText("No Robux spent in this range.")).toBeTruthy();
		expect(within(region).getByText("No purchases in this range.")).toBeTruthy();
	});

	it("when the profile lookup fails the card still shows the pid and the numbers; when Roblox doesn't answer, the UserId", async () => {
		mount(`?pid=${GAMMA}`);
		let region = await detail();
		expect(await within(region).findByText("profile unavailable")).toBeTruthy();
		expect(within(region).getByText(GAMMA)).toBeTruthy();
		expect(await within(region).findAllByText("99 Robux")).not.toHaveLength(0);
		cleanup();
		mount(`?pid=${DELTA}`);
		region = await detail();
		expect(await within(region).findByText("Roblox didn't answer")).toBeTruthy();
		expect(within(region).getByRole("heading", { name: "UserId 4242" })).toBeTruthy();
		expect(within(region).getByRole("link", { name: /UserId 4242/ })).toBeTruthy();
	});
});

describe("short ranges (the hour presets)", () => {
	it("say per 5 minutes in the heading, the table and the chart", async () => {
		vi.spyOn(api, "query").mockImplementation((async (name: string, _filters: unknown, options: { pid?: string } = {}) => {
			if (name === "players") return players;
			if (name === "player-stats") {
				const base = statsFor(options.pid ?? "");
				const from = Date.parse("2026-10-09T06:00:00.000Z");
				return {
					...base,
					window: { ...base.window, from: new Date(from).toISOString(), bucket: "5 minutes", bucketMs: 300_000, days: 1 },
					series: Array.from({ length: 72 }, (_, i) => ({ start: new Date(from + i * 300_000).toISOString(), sessions: i === 3 ? 1 : 0, minutes: i === 3 ? 5 : 0, robux: i === 4 ? 99 : 0, purchases: i === 4 ? 1 : 0 })),
				};
			}
			throw new Error(`unexpected query ${name}`);
		}) as typeof api.query);
		mount(`?pid=${ALPHA}&range=6h&show=table`);
		const region = await detail();
		expect(await within(region).findByRole("heading", { name: "Robux per 5 minutes" })).toBeTruthy();
		const table = within(region).getByRole("table", { name: "Robux per 5 minutes" });
		expect(within(table).getByText("Time (UTC)")).toBeTruthy();
		expect(within(within(table).getByText("2026-10-09 06:20").closest("tr") as HTMLElement).getByText("99 Robux")).toBeTruthy();
	});
});

describe("bucketLabel", () => {
	it("days and hours in UTC", () => {
		expect(bucketLabel("2026-10-08T00:00:00.000Z", "day")).toBe("2026-10-08");
		expect(bucketLabel("2026-10-08T14:00:00.000Z", "hour")).toBe("2026-10-08 14:00");
		expect(bucketLabel("2026-10-08T14:05:00.000Z", "5 minutes")).toBe("2026-10-08 14:05");
	});
});

describe("Players page: the Errors view (player -> errors)", () => {
	const kinds: PlayerErrors = {
		pid: ALPHA,
		window: { from: "2026-10-03T00:00:00.000Z", to: "2026-10-09T12:00:00.000Z" },
		errors: [
			{ fp: "fp-boom", template: "Script <player.name> failed: attempt to index nil", topFrame: "Workspace.Game.Round:42", realms: ["server"], count: 10, days: 1, firstAt: "2026-10-08T10:00:00.000Z", lastAt: "2026-10-08T10:05:00.000Z", total: 120 },
			{ fp: "fp-two", template: "HTTP 429 from <url>", topFrame: null, realms: ["client", "server"], count: 2, days: 1, firstAt: "2026-10-07T10:00:00.000Z", lastAt: "2026-10-07T10:00:00.000Z", total: 6 },
		],
		total: 2,
		more: 0,
	};

	it("lists the player's errors under the shared filters, each linking to the Errors page's side sheet", async () => {
		const spy = vi.spyOn(api, "playerErrors").mockResolvedValue(kinds);
		mount(`?pid=${ALPHA}&branch=prod&art=a1b2c3d-000042&range=7d`);
		const region = await detail();
		fireEvent.click(viewButton(region, "Errors"));
		await waitFor(() => expect(location).toContain("view=errors"));
		expect(viewButton(region, "Errors").getAttribute("aria-pressed")).toBe("true");
		const table = await within(region).findByRole("table", { name: "Errors this player hit" });
		const link = within(table).getByRole("link", { name: "Script <player.name> failed: attempt to index nil" });
		const href = new URL(link.getAttribute("href") as string, "http://x");
		expect(href.pathname).toBe("/errors");
		expect(href.searchParams.get("fp")).toBe("fp-boom");
		expect(href.searchParams.get("window")).toBe("7d");
		expect(href.searchParams.get("branch")).toBe("prod");
		expect(href.searchParams.get("build")).toBe("a1b2c3d-000042");
		expect(href.searchParams.get("art")).toBe("a1b2c3d-000042");
		expect(href.searchParams.get("pid")).toBeNull();
		expect(within(table).getByText("Workspace.Game.Round:42")).toBeTruthy();
		expect(within(table).getByRole("link", { name: "HTTP 429 from <url>" }).getAttribute("href")).toContain("fp=fp-two");
		expect(within(region).getByText(/share that report/)).toBeTruthy();
		// The read: this pid, the range as from (unix ms), branch and artifact.
		const [pid, params] = spy.mock.calls.at(-1) as [string, Record<string, unknown>];
		expect(pid).toBe(ALPHA);
		expect(params).toMatchObject({ branch: "prod", build: "a1b2c3d-000042" });
		expect(typeof params.from).toBe("number");
	});

	it("takes the side from the URL (realm=) for the read and the links", async () => {
		const spy = vi.spyOn(api, "playerErrors").mockResolvedValue(kinds);
		mount(`?pid=${ALPHA}&view=errors&realm=client`);
		const region = await detail();
		const table = await within(region).findByRole("table", { name: "Errors this player hit" });
		expect(spy.mock.calls.at(-1)?.[1]).toMatchObject({ realm: "client" });
		expect(within(table).getByRole("link", { name: "HTTP 429 from <url>" }).getAttribute("href")).toContain("realm=client");
		expect(within(region).getByRole("combobox", { name: "Server or client" }).textContent).toContain("Client");
	});

	it("says so when the player hit no errors", async () => {
		vi.spyOn(api, "playerErrors").mockResolvedValue({ ...kinds, errors: [], total: 0 });
		mount(`?pid=${ALPHA}&view=errors`);
		const region = await detail();
		expect(await within(region).findByText("No errors from this player in this range.")).toBeTruthy();
		expect(within(region).queryByRole("table", { name: "Errors this player hit" })).toBeNull();
	});
});

describe("the player detail's Feedback view (plans/32)", () => {
	const feedbackRow = (o: Partial<FeedbackRow>): FeedbackRow => ({
		t: Date.parse("2026-10-07T10:00:00.000Z"),
		at: "2026-10-07T10:00:00.000Z",
		pid: ALPHA,
		sid: "s1",
		dev: "phone",
		state: null,
		scale: "faces5",
		type: "scale",
		steps: 5,
		r: 5,
		norm: 1,
		label: "GREAT",
		text: "best game",
		len: 9,
		topic: null,
		ctx: null,
		play_s: 30,
		legacy: false,
		...o,
	});
	function withFeedback(result: FeedbackListResult) {
		const asked: Record<string, unknown>[] = [];
		const base = vi.mocked(api.query).getMockImplementation() as (...a: unknown[]) => unknown;
		vi.spyOn(api, "query").mockImplementation((async (name: string, filters: unknown, options: Record<string, unknown> = {}) => {
			if (name === "feedback-list") {
				asked.push(options);
				return result;
			}
			return base(name, filters, options);
		}) as typeof api.query);
		return asked;
	}

	it("lists the player's feedback (feedback-list by pid), each rating in its scale's shape, no player column", async () => {
		const asked = withFeedback({ total: 2, offset: 0, more: false, rows: [feedbackRow({}), feedbackRow({ scale: "thumbs", type: "thumbs", steps: 2, r: 0, norm: 0, label: null, text: null, len: 0 })] });
		mount(`?pid=${ALPHA}`);
		const region = await detail();
		fireEvent.click(viewButton(region, "Feedback"));
		const list = await within(region).findByRole("list", { name: "This player's feedback" });
		expect(asked.at(-1)).toMatchObject({ pid: ALPHA, limit: 100 });
		expect(within(list).getByRole("img", { name: "GREAT (5 of 5)" })).toBeTruthy();
		expect(within(list).getByRole("img", { name: "Thumbs down" })).toBeTruthy();
		expect(within(list).getByText("best game")).toBeTruthy();
		expect(within(list).queryByRole("link")).toBeNull();
		await waitFor(() => expect(location).toContain("view=feedback"));
	});

	it("says so when the player sent none", async () => {
		withFeedback({ total: 0, offset: 0, more: false, rows: [] });
		mount(`?pid=${ALPHA}&view=feedback`);
		const region = await detail();
		expect(await within(region).findByText("No feedback from this player in this range.")).toBeTruthy();
	});
});

describe("the player detail's Bans view", () => {
	const DAY = 86_400_000;
	const banned = (owner: boolean) => ({
		pid: ALPHA,
		linked: true,
		configured: true,
		owner,
		uid: 4242,
		more: false,
		readAt: new Date().toISOString(),
		current: { active: true, start: new Date(Date.now() - DAY).toISOString(), durationSeconds: 3 * 86_400, ends: new Date(Date.now() + 2 * DAY).toISOString(), displayReason: "Cheating", excludeAltAccounts: false, inherited: false, updated: null, ...(owner ? { privateReason: "speed hack" } : {}) },
		history: [
			{ time: new Date(Date.now() - DAY).toISOString(), active: true, placeId: null, start: null, durationSeconds: 3 * 86_400, displayReason: "Cheating", excludeAltAccounts: false, by: owner ? { kind: "script" as const } : { kind: "hidden" as const }, ...(owner ? { privateReason: "speed hack" } : {}) },
			{ time: new Date(Date.now() - 9 * DAY).toISOString(), active: false, placeId: 777, start: null, durationSeconds: null, displayReason: null, excludeAltAccounts: false, by: owner ? { kind: "user" as const, uid: 9191 } : { kind: "hidden" as const } },
		],
	});

	it("shows a Banned badge on the card, the current ban and the history with private reasons for owners", async () => {
		vi.spyOn(api, "playerBans").mockResolvedValue(banned(true));
		mount(`?pid=${ALPHA}`);
		const region = await detail();
		expect(await within(region).findByText(/Banned until/)).toBeTruthy();
		fireEvent.click(viewButton(region, "Bans"));
		const history = await within(region).findByRole("list", { name: "Ban history" });
		expect(within(history).getAllByRole("listitem")).toHaveLength(2);
		expect(within(history).getByText("a game server script")).toBeTruthy();
		expect(within(history).getByText("place 777")).toBeTruthy();
		expect(within(region).getAllByText("speed hack").length).toBeGreaterThan(0);
		await waitFor(() => expect(location).toContain("view=bans"));
	});

	it("viewers: no private reason, no moderator", async () => {
		vi.spyOn(api, "playerBans").mockResolvedValue(banned(false));
		mount(`?pid=${ALPHA}&view=bans`);
		const region = await detail();
		await within(region).findByRole("list", { name: "Ban history" });
		expect(within(region).queryByText("speed hack")).toBeNull();
		expect(within(region).getByText("Private reasons and who banned need a role with sensitive:read.")).toBeTruthy();
	});

	const ADMIN_AUTH: AuthInfo = { ok: true, role: "admin", via: "cookie" };
	const free = { ...banned(true), current: null };

	it("admins ban: the confirmation names the player, the request carries what was chosen and the UserId", async () => {
		const read = vi.spyOn(api, "playerBans").mockResolvedValue(free);
		const ban = vi.spyOn(api, "banPlayer").mockResolvedValue({ ok: true, pid: ALPHA, uid: 4242, current: null });
		mount(`?pid=${ALPHA}&view=bans`, ADMIN_AUTH);
		const region = await detail();
		await within(region).findByRole("heading", { name: "Builder Alpha" });
		fireEvent.click(await within(region).findByRole("button", { name: "Ban player" }));
		const dialog = within(region).getByRole("alertdialog", { name: "Ban Builder Alpha (@builder_alpha), UserId 4242?" });
		expect(within(dialog).getByText("They are kicked and can't join any place of this experience for 1 day. Their alt accounts are banned too.")).toBeTruthy();
		// Nothing goes out without a reason for the player.
		expect((within(dialog).getByRole("button", { name: "Ban for 1 day" }) as HTMLButtonElement).disabled).toBe(true);
		fireEvent.change(within(dialog).getByLabelText("Reason shown to the player"), { target: { value: " Cheating " } });
		fireEvent.change(within(dialog).getByLabelText("Private reason (optional)"), { target: { value: "fly" } });
		fireEvent.click(within(dialog).getByLabelText("Ban their alt accounts too"));
		fireEvent.click(within(dialog).getByRole("button", { name: "Custom" }));
		fireEvent.change(within(dialog).getByLabelText("Days"), { target: { value: "0" } });
		expect((within(dialog).getByRole("button", { name: "Ban" }) as HTMLButtonElement).disabled).toBe(true);
		fireEvent.change(within(dialog).getByLabelText("Days"), { target: { value: "2" } });
		expect(within(dialog).getByText(/for 2 days\. Their alt accounts can still join\./)).toBeTruthy();
		expect(ban).not.toHaveBeenCalled();
		fireEvent.click(within(dialog).getByRole("button", { name: "Ban for 2 days" }));
		expect(await within(region).findByText("Banned.")).toBeTruthy();
		expect(ban).toHaveBeenCalledTimes(1);
		expect(ban).toHaveBeenCalledWith(ALPHA, { durationSeconds: 172_800, displayReason: "Cheating", privateReason: "fly", excludeAltAccounts: true, uid: 4242 });
		await waitFor(() => expect(read.mock.calls.length).toBeGreaterThan(1));
	});

	it("a permanent ban says so; Cancel sends nothing; a failure shows the backend's words and keeps the form", async () => {
		vi.spyOn(api, "playerBans").mockResolvedValue(free);
		const ban = vi.spyOn(api, "banPlayer").mockRejectedValue(new ApiError(502, "OPENCLOUD_API_KEY needs the scope universe.user-restriction:write", "/x"));
		mount(`?pid=${ALPHA}&view=bans`, ADMIN_AUTH);
		const region = await detail();
		fireEvent.click(await within(region).findByRole("button", { name: "Ban player" }));
		fireEvent.click(within(region).getByRole("button", { name: "Cancel" }));
		expect(within(region).queryByRole("alertdialog")).toBeNull();
		expect(ban).not.toHaveBeenCalled();
		fireEvent.click(within(region).getByRole("button", { name: "Ban player" }));
		fireEvent.change(within(region).getByLabelText("Reason shown to the player"), { target: { value: "Cheating" } });
		fireEvent.click(within(region).getByRole("button", { name: "Permanent" }));
		expect(within(region).getByText(/again until you unban them/)).toBeTruthy();
		fireEvent.click(within(region).getByRole("button", { name: "Ban permanently" }));
		expect((await within(region).findByRole("alert")).textContent).toContain("universe.user-restriction:write");
		expect(ban).toHaveBeenCalledWith(ALPHA, { durationSeconds: null, displayReason: "Cheating", excludeAltAccounts: false, uid: 4242 });
		expect(within(region).getByRole("alertdialog")).toBeTruthy();
	});

	it("reading again shows why it failed", async () => {
		const read = vi.spyOn(api, "playerBans").mockResolvedValue(free);
		mount(`?pid=${ALPHA}&view=bans`);
		const region = await detail();
		const button = await within(region).findByRole("button", { name: "Read again from Roblox" });
		read.mockRejectedValueOnce(new ApiError(502, "Roblox didn't answer", "/x"));
		fireEvent.click(button);
		expect((await within(region).findByRole("alert")).textContent).toContain("Roblox didn't answer");
		fireEvent.click(button);
		await waitFor(() => expect(within(region).queryByRole("alert")).toBeNull());
	});

	it("admins unban after a confirmation", async () => {
		vi.spyOn(api, "playerBans").mockResolvedValue(banned(true));
		const unban = vi.spyOn(api, "unbanPlayer").mockResolvedValue({ ok: true, pid: ALPHA, uid: 4242, current: null });
		mount(`?pid=${ALPHA}&view=bans`, ADMIN_AUTH);
		const region = await detail();
		fireEvent.click(await within(region).findByRole("button", { name: "Unban" }));
		expect(within(region).queryByRole("button", { name: "Ban player" })).toBeNull();
		const dialog = within(region).getByRole("alertdialog");
		expect(within(dialog).getByText(/^Unban .*UserId 4242\?$/)).toBeTruthy();
		expect(unban).not.toHaveBeenCalled();
		fireEvent.click(within(dialog).getByRole("button", { name: "Unban" }));
		expect(await within(region).findByText("Unbanned.")).toBeTruthy();
		expect(unban).toHaveBeenCalledWith(ALPHA, 4242);
	});

	it("the read-only role gets no ban or unban button", async () => {
		for (const answer of [banned(false), { ...banned(false), current: null }]) {
			vi.spyOn(api, "playerBans").mockResolvedValue(answer);
			mount(`?pid=${ALPHA}&view=bans`, { ok: true, role: "web", via: "cookie" });
			const region = await detail();
			await within(region).findByRole("list", { name: "Ban history" });
			expect(within(region).queryByRole("button", { name: /^(Ban player|Unban)$/ })).toBeNull();
			cleanup();
		}
	});

	it("unlinked and unconfigured players say why", async () => {
		mount(`?pid=${ALPHA}&view=bans`);
		const region = await detail();
		expect(await within(region).findByText(/no known UserId/)).toBeTruthy();
	});
});
