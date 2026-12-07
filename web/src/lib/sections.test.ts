// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { builtinCommands, rankCommands, type CommandContext } from "./commands";
import { NAV } from "./nav";
import { anchorOf, sectionAnchor, SECTIONS } from "./sections";

/** Every page / component source, to check the registry still matches the code. */
const SOURCES = Object.entries(import.meta.glob(["../pages/**/*.tsx", "../components/**/*.tsx", "!../**/*.test.tsx"], { query: "?raw", import: "default", eager: true }) as Record<string, string>);
const ALL = SOURCES.map(([, text]) => text).join("\n");

function context(patch: Partial<CommandContext> = {}): CommandContext {
	return {
		pathname: "/",
		search: "",
		role: "admin",
		cookieSession: true,
		filtersOn: true,
		navigate: vi.fn(),
		setFilters: vi.fn(),
		resetFilters: vi.fn(),
		refresh: vi.fn(),
		theme: "system",
		resolvedTheme: "light",
		setTheme: vi.fn(),
		href: "https://example.test/",
		copy: vi.fn(),
		signOut: vi.fn(),
		...patch,
	};
}

describe("the page sections registry", () => {
	it("anchors from titles", () => {
		expect(sectionAnchor("Planned, by why")).toBe("planned-by-why");
		expect(sectionAnchor("Servers' schedule")).toBe("servers-schedule");
		expect(sectionAnchor("Playtime (hours)")).toBe("playtime-hours");
	});

	it("every entry is on a nav page, and no two entries are the same jump", () => {
		const paths = new Set(NAV.map((n) => n.path));
		for (const s of SECTIONS) expect(paths.has(s.path), s.path).toBe(true);
		const keys = SECTIONS.map((s) => `${s.path}?${new URLSearchParams(s.params).toString()}#${anchorOf(s)}|${s.title}`);
		expect(new Set(keys).size).toBe(keys.length);
	});

	it("every anchor is still in the code (a plain Section title, or an explicit id)", () => {
		for (const s of SECTIONS) {
			const anchor = anchorOf(s);
			if (!anchor) continue;
			if (s.anchor === undefined) {
				// Found by its title: a <Section title="..."> or a title in a list the page maps to Sections.
				const quoted = ALL.includes(`"${s.title}"`) || ALL.includes(`title: "${s.title}"`) || ALL.includes(`label: "${s.title}"`);
				expect(quoted, `"${s.title}" (${s.path}) is not a title in the code any more`).toBe(true);
			} else {
				const prefix = anchor.match(/^(card|roblox|ours)-/)?.[0];
				const ok = ALL.includes(`id="${anchor}"`) || (prefix !== undefined && ALL.includes(`id={\`${prefix}`)) || ALL.includes(`title="${s.title}"`) || ALL.includes(`"${s.title.replace(/^Compare builds$/, "Compare")}"`);
				expect(ok, `#${anchor} (${s.title}, ${s.path}) is not an id in the code any more`).toBe(true);
			}
		}
	});

	it("tab params name tabs the pages know", () => {
		const recordings = ALL.includes('const TABS = ["layers", "replay", "autopsy", "first"]');
		expect(recordings).toBe(true);
		for (const s of SECTIONS.filter((x) => x.path === "/notifications")) expect(["health", "funnel", "inbox", "subscribers", "kinds", "queue", "settings"]).toContain(s.params?.tab);
	});
});

describe("sections in the command palette", () => {
	const commands = builtinCommands();

	it('"bounce" finds Session time\'s First play bounce rate first, and it opens the page there', () => {
		const ctx = context({ search: "?range=7d&pid=x" });
		const groups = rankCommands(commands, "bounce", ctx);
		const first = groups[0]?.commands[0];
		expect(first?.title).toBe("First play bounce rate");
		expect(first?.hint).toBe("Session time");
		void first?.run(ctx);
		expect(ctx.navigate).toHaveBeenCalledWith("/session-time?range=7d#first-play-bounce");
	});

	it("a section with a tab sets it, keeping the filters", () => {
		const ctx = context({ search: "?range=30d" });
		const hit = rankCommands(commands, "quit autopsy", ctx)[0]?.commands[0];
		expect(hit?.title).toBe("Quit autopsy");
		void hit?.run(ctx);
		expect(ctx.navigate).toHaveBeenCalledWith("/recordings?range=30d&tab=autopsy");
		const queue = rankCommands(commands, "skipped by why", ctx)[0]?.commands[0];
		void queue?.run(ctx);
		expect(ctx.navigate).toHaveBeenLastCalledWith("/notifications?range=30d&tab=queue#skipped-by-why");
	});

	it("an empty query doesn't list the sections (only as a recent one)", () => {
		const ctx = context();
		expect(rankCommands(commands, "", ctx).some((g) => g.group === "Sections")).toBe(false);
		const id = commands.find((c) => c.title === "First play bounce rate")!.id;
		expect(rankCommands(commands, "", ctx, [id])[0]).toMatchObject({ group: "Recent", commands: [{ id }] });
	});

	it("the viewer role doesn't get owner-only sections or pages", () => {
		const titles = (role: "admin" | "web") =>
			rankCommands(commands, "send a test", context({ role }))
				.flatMap((g) => g.commands)
				.map((c) => c.title);
		expect(titles("admin")).toContain("Send a test");
		expect(titles("web")).not.toContain("Send a test");
		expect(rankCommands(commands, "rate limits", context({ role: "web" })).flatMap((g) => g.commands).map((c) => c.title)).not.toContain("Traffic limits");
	});
});
