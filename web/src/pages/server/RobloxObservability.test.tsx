// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { api } from "@/lib/api";
import { AuthProvider } from "@/lib/auth";
import type { AuthInfo, PlayerStatsResult, RobloxSession } from "@/lib/types";
import { SessionsView } from "@/components/player-detail/StatViews";
import { RecentlyGone } from "../Fleet";
import { RobloxSessionsSection, RobloxStatus } from "./RobloxObservability";

beforeAll(() => {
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

const JOB = "0b5c7d9e-1111-4a2b-9c3d-123456789abc";
const ADMIN: AuthInfo = { ok: true, role: "admin", via: "cookie" };
const VIEWER: AuthInfo = { ok: true, role: "web", via: "cookie" };

function wrap(node: React.ReactNode, auth: AuthInfo = ADMIN) {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	return render(
		<QueryClientProvider client={client}>
			<AuthProvider value={auth}>
				<MemoryRouter>{node}</MemoryRouter>
			</AuthProvider>
		</QueryClientProvider>,
	);
}

const session = (over: Partial<RobloxSession>): RobloxSession => ({
	id: "aaaaaaaa-0000-4000-8000-000000000001",
	sid: "s1",
	job: JOB,
	placeId: 1,
	confidence: "sure",
	startedAt: "2026-10-09T12:00:00.000Z",
	stoppedAt: "2026-10-09T12:20:00.000Z",
	durationMs: 1_200_000,
	exitReason: "Ended",
	platform: "Computer",
	os: "Windows",
	minFps: 41,
	memoryMb: 1500,
	memoryPct: 30,
	deviceRamMb: 16384,
	...over,
});

const SESSIONS = [session({}), session({ id: "aaaaaaaa-0000-4000-8000-000000000002", sid: null, confidence: null, platform: "Phone", exitReason: "Crashed", minFps: 9, memoryMb: 2600 })];

describe("RobloxSessionsSection", () => {
	it("lists Roblox's sessions with their FPS, memory and exit, and opens a session's client log", async () => {
		vi.spyOn(api, "robloxServerSessions").mockResolvedValue({ configured: true, jobId: JOB, sessions: SESSIONS });
		vi.spyOn(api, "robloxServerStatus").mockResolvedValue({ configured: true, servers: { [JOB]: { job: JOB, status: "out_of_memory", terminatedAt: "2026-10-09T12:30:00.000Z", memoryMb: 6000, frameRate: 30, region: "Frankfurt", sessions: 2, crashed: 1 } } });
		const logs = vi.spyOn(api, "robloxClientLogs").mockResolvedValue({ sessionId: SESSIONS[1]!.id, jobId: JOB, placeId: 1, logs: [{ time: "2026-10-09T12:05:00.000Z", severity: "Error", message: "<i>Tutorial:58</i> attempt to index nil", count: null, stack: null, placeVersion: 412, fields: {} }], nextPageToken: null, cached: false });
		wrap(<RobloxSessionsSection job={JOB} />);
		const table = await screen.findByRole("table", { name: "Roblox sessions" });
		expect(within(table).getByText("crashed")).toBeTruthy();
		expect(within(table).getByText("not matched")).toBeTruthy();
		expect(within(table).getByText("2.5 GB")).toBeTruthy();
		expect(screen.getByText(/out of memory · 1 client crash$/)).toBeTruthy();
		expect(screen.getByText("2 sessions, 1 matched to ours, 1 crashed.")).toBeTruthy();
		fireEvent.click(within(table).getAllByRole("button", { name: /Roblox client log of session/ })[1]!);
		// The text arrives as text, never as HTML.
		expect(await screen.findByText("<i>Tutorial:58</i> attempt to index nil")).toBeTruthy();
		expect(logs).toHaveBeenCalled();
	});

	it("a viewer without sensitive:read gets no client log buttons", async () => {
		vi.spyOn(api, "robloxServerSessions").mockResolvedValue({ configured: true, jobId: JOB, sessions: SESSIONS });
		vi.spyOn(api, "robloxServerStatus").mockResolvedValue({ configured: true, servers: {} });
		wrap(<RobloxSessionsSection job={JOB} />, VIEWER);
		const table = await screen.findByRole("table", { name: "Roblox sessions" });
		expect(within(table).queryAllByText("Log")).toHaveLength(0);
	});

	it("stays hidden when the backend has nothing for the server (no key, or not synced yet)", async () => {
		const spy = vi.spyOn(api, "robloxServerSessions").mockResolvedValue({ configured: false, jobId: JOB, sessions: [] });
		vi.spyOn(api, "robloxServerStatus").mockResolvedValue({ configured: false, servers: {} });
		const { container } = wrap(<RobloxSessionsSection job={JOB} />);
		await vi.waitFor(() => expect(spy).toHaveBeenCalled());
		await new Promise((r) => setTimeout(r, 20));
		expect(container.textContent).toBe("");
	});
});

describe("RobloxStatus", () => {
	it("a dash without a status; the status words without underscores", () => {
		const { container, rerender } = render(<RobloxStatus status={undefined} />);
		expect(container.textContent).toBe("–");
		rerender(<RobloxStatus status={{ job: JOB, status: "developer_restarted", terminatedAt: null, memoryMb: null, frameRate: null, region: null, sessions: 0, crashed: 0 }} />);
		expect(container.textContent).toBe("developer restarted");
	});
});

describe("Fleet > Recently gone", () => {
	const gone = (job: string) => ({ job, serverType: "public", branch: "prod", artifact: "a1", players: 0, maxPlayers: 60, startedAt: "2026-10-09T08:00:00Z", lastSeen: "2026-10-09T11:59:00Z", appliedSeq: 5, generation: 1, health: "ok", lastError: null, kernel: "0.5.7", experiment: false, closedAt: "2026-10-09T12:00:00Z", lostAt: null, state: "closed" as const });
	it("gets a Roblox column once the backend has a status", async () => {
		const spy = vi.spyOn(api, "robloxServerStatus").mockResolvedValue({ configured: true, servers: { [JOB]: { job: JOB, status: "crashed", terminatedAt: null, memoryMb: null, frameRate: null, region: null, sessions: 3, crashed: 2 } } });
		wrap(<RecentlyGone servers={[gone(JOB), gone("job-other")]} />);
		expect(await screen.findByText(/crashed · 2 client crashes/)).toBeTruthy();
		expect(screen.getByRole("columnheader", { name: /Roblox/ })).toBeTruthy();
		expect(spy).toHaveBeenCalledWith([JOB, "job-other"], expect.anything());
	});
	it("no column without one", async () => {
		const spy = vi.spyOn(api, "robloxServerStatus").mockResolvedValue({ configured: false, servers: {} });
		wrap(<RecentlyGone servers={[gone(JOB)]} />);
		await vi.waitFor(() => expect(spy).toHaveBeenCalled());
		expect(screen.queryByRole("columnheader", { name: /Roblox/ })).toBeNull();
	});
});

describe("player Sessions table", () => {
	const stats: PlayerStatsResult = {
		pid: "p1",
		window: { from: "2026-10-03T00:00:00.000Z", to: "2026-10-09T12:00:00.000Z", bucket: "day", bucketMs: 86_400_000, days: 7, clamped: false },
		totals: { sessions: 2, events: 12, playtimeMinutes: 15, avgSessionMinutes: 7.5, medianSessionMinutes: 7.5, playtimePerDayMinutes: 2.1, activeDays: 2, robux: 0, purchases: 0, firstSeen: null, lastSeen: null },
		series: [],
		sessions: [
			{ sid: "s1", start: "2026-10-08T10:15:00.000Z", end: "2026-10-08T10:20:00.000Z", minutes: 5, events: 4, firstSession: false, dev: "phone", art: "a2", job: JOB },
			{ sid: "s2", start: "2026-10-03T10:00:00.000Z", end: "2026-10-03T10:10:00.000Z", minutes: 10, events: 8, firstSession: true, dev: "phone", art: "a1", job: JOB },
		],
		sessionsTruncated: false,
		purchases: [],
		purchasesTruncated: false,
	};
	it("gets Roblox's FPS, memory, exit and match per session, and the client log button for an owner", async () => {
		const spy = vi.spyOn(api, "robloxSessions").mockResolvedValue({ configured: true, sessions: { s1: [session({ sid: "s1", exitReason: "Crashed", minFps: 7, confidence: "unsure" })] } });
		vi.spyOn(api, "robloxClientLogs").mockResolvedValue({ sessionId: "x", jobId: JOB, placeId: 1, logs: [], nextPageToken: null, cached: false });
		wrap(<SessionsView stats={stats} show="chart" onShow={() => {}} onSession={() => {}} />);
		const table = await screen.findByRole("table", { name: "Sessions" });
		expect(await within(table).findByText("crashed")).toBeTruthy();
		expect(within(table).getByText("unsure")).toBeTruthy();
		expect(within(table).getByText("7")).toBeTruthy();
		expect(spy).toHaveBeenCalledWith(["s1", "s2"], expect.anything());
		fireEvent.click(within(table).getByRole("button", { name: /Roblox client log of session/ }));
		expect(await screen.findByText("Roblox has no client log lines for this session.")).toBeTruthy();
	});
	it("unchanged without Roblox data", async () => {
		const spy = vi.spyOn(api, "robloxSessions").mockResolvedValue({ configured: false, sessions: {} });
		wrap(<SessionsView stats={stats} show="chart" onShow={() => {}} onSession={() => {}} />, VIEWER);
		await vi.waitFor(() => expect(spy).toHaveBeenCalled());
		expect(screen.queryByRole("columnheader", { name: /Min FPS/ })).toBeNull();
	});
});
