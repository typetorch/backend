// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { api } from "@/lib/api";
import { AuthProvider } from "@/lib/auth";
import type { AuthInfo, CrashDump, CrashDumpState } from "@/lib/types";
import { CrashDumpsSection, CrashesByBuildSection } from "./CrashDumps";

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
const STATE: CrashDumpState = { configured: true, error: null, lastSyncAt: "2026-10-09T12:05:00.000Z", pausedUntil: null, dumps: 2, matched: 2 };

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

const dump = (over: Partial<CrashDump> = {}): CrashDump => ({
	dumpId: "dump-1",
	placeId: 1,
	placeVersion: 12,
	engineVersion: "0.700.0.1",
	uptimeS: 1200,
	crashedAt: "2026-10-09T12:00:00.000Z",
	jobId: JOB,
	match: "likely",
	artifact: "b42",
	branch: "main",
	channel: "prod",
	generation: 7,
	kernel: "0.9.1",
	serverType: "public",
	hasDetail: true,
	detailBytes: 2048,
	extra: { reason: "OutOfMemory" },
	...over,
});

describe("CrashDumpsSection", () => {
	it("lists a server's dumps with their build and opens one dump's JSON as text", async () => {
		vi.spyOn(api, "crashDumps").mockResolvedValue({ state: STATE, dumps: [dump()] });
		const one = vi.spyOn(api, "crashDump").mockResolvedValue({ ...dump(), detail: { reason: "<b>OutOfMemory</b>", stack: ["Script.Main:10"] } });
		wrap(<CrashDumpsSection job={JOB} />);
		expect(await screen.findByText("Crash dumps")).toBeTruthy();
		expect(screen.getByText("likely")).toBeTruthy();
		expect(screen.getByText("0.9.1")).toBeTruthy();
		fireEvent.click(screen.getByRole("button", { name: "Crash dump dump-1" }));
		const pre = await screen.findByTestId("crash-dump-json");
		expect(pre.textContent).toContain("<b>OutOfMemory</b>");
		expect(pre.querySelector("b")).toBeNull();
		expect(one).toHaveBeenCalledWith("dump-1", expect.anything());
		expect(screen.getByText("OutOfMemory")).toBeTruthy();
	});

	it("a viewer without sensitive:read sees the list, not the dumps; nothing at all without dumps", async () => {
		vi.spyOn(api, "crashDumps").mockResolvedValue({ state: STATE, dumps: [dump({ artifact: "b42" })] });
		wrap(<CrashDumpsSection artifact="b42" />, VIEWER);
		expect(await screen.findByText(/1 crash on 1 server/)).toBeTruthy();
		expect(screen.queryByRole("button", { name: "Crash dump dump-1" })).toBeNull();
		cleanup();
		vi.spyOn(api, "crashDumps").mockResolvedValue({ state: STATE, dumps: [] });
		const { container } = wrap(<CrashDumpsSection job={JOB} />);
		await new Promise((r) => setTimeout(r, 20));
		expect(container.textContent).toBe("");
	});
});

describe("CrashesByBuildSection", () => {
	it("says how many servers each build crashed and opens a build's dumps", async () => {
		vi.spyOn(api, "crashDumpBuilds").mockResolvedValue({
			state: STATE,
			hours: 24,
			builds: [{ artifact: "b42", branch: "main", channel: "prod", crashes: 4, servers: 3, kernels: ["0.9.1"], generations: [7, 9], firstAt: "2026-10-09T11:00:00.000Z", lastAt: "2026-10-09T12:00:00.000Z" }],
			unmatched: 1,
			total: 5,
		});
		const list = vi.spyOn(api, "crashDumps").mockResolvedValue({ state: STATE, dumps: [dump(), dump({ dumpId: "dump-2", jobId: "1b5c7d9e-1111-4a2b-9c3d-123456789abc" })] });
		wrap(<CrashesByBuildSection />);
		expect(await screen.findByText("Crashes by build")).toBeTruthy();
		expect(screen.getByText("7, 9")).toBeTruthy();
		expect(screen.getByText(/1 more dumps couldn't be tied/)).toBeTruthy();
		fireEvent.click(screen.getByText("b42"));
		expect(await screen.findByText(/2 crashes on 2 servers/)).toBeTruthy();
		expect(list).toHaveBeenCalledWith({ artifact: "b42", limit: 500 }, expect.anything());
	});

	it("hidden while the sync is off and nothing is kept; the sync's problem is shown when it has one", async () => {
		vi.spyOn(api, "crashDumpBuilds").mockResolvedValue({ state: { ...STATE, configured: false, dumps: 0, matched: 0 }, hours: 24, builds: [], unmatched: 0, total: 0 });
		const { container } = wrap(<CrashesByBuildSection />);
		await new Promise((r) => setTimeout(r, 20));
		expect(container.textContent).toBe("");
		cleanup();
		vi.spyOn(api, "crashDumpBuilds").mockResolvedValue({ state: { ...STATE, error: "the Open Cloud key can't read crash dumps" }, hours: 24, builds: [], unmatched: 0, total: 0 });
		wrap(<CrashesByBuildSection />);
		expect(await screen.findByText(/can't read crash dumps/)).toBeTruthy();
		expect(screen.getByText(/No crash dump tied to a build/)).toBeTruthy();
	});
});
