/** Replays for agents: PNG, the frame renderer, the UI lint, the routes and the MCP server (src/server/agent-replays.ts). */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Canvas, measureText, wrapText } from "../src/render/canvas.ts";
import { decodePng, encodePng } from "../src/render/png.ts";
import { renderUiFrame } from "../src/render/ui-frame.ts";
import type { ExtTimeline, ExtUiNode } from "../src/recording-ext.ts";
import { lintUi } from "../src/recording-ui-lint.ts";
import { uiAt } from "../src/recording-ui.ts";
import type { ReplayResult } from "../src/queries/recordings.ts";
import { createAgentReplays, parseMoment } from "../src/server/agent-replays.ts";
import { ADMIN, asJson, harness, post, type Harness } from "./harness.ts";
import { checkUiRegression, type UiRegressionInput } from "../src/alerts/checks.ts";

/**
 * A phone session (844 x 390, no inset): a HUD with a crosshair at the centre and a score label, and from 2 s to 6 s a
 * tutorial bubble (another ScreenGui) drawn right over the centre: the case that slipped through (2026-12).
 */
function phoneSession(): Pick<ExtTimeline, "ui" | "view"> & ExtTimeline {
	const ui: ExtUiNode[] = [
		{ i: 0, cls: 0, from: 0, to: null, parent: null, f: { order: 0, rect: [0, 0, 844, 390] } },
		// the crosshair: 24 x 24, centred
		{ i: 1, cls: 5, from: 0, to: null, parent: 0, f: { rect: [410, 183, 24, 24], image: "rbxassetid://123456", imageStyle: { color: "#ffffff", transparency: 0, scaleType: 0 } } },
		{ i: 2, cls: 2, from: 0, to: null, parent: 0, f: { rect: [10, 10, 200, 30], text: "Score 120", textStyle: ts(20) } },
		// the tutorial ScreenGui, above the HUD
		{ i: 3, cls: 0, from: 0, to: null, parent: null, f: { order: 5, rect: [0, 0, 844, 390] } },
		{ i: 4, cls: 1, from: 2000, to: 6000, parent: 3, f: { rect: [300, 150, 260, 90], background: { color: "#ffffff", transparency: 0 }, corner: 12 } },
		{ i: 5, cls: 2, from: 2000, to: 6000, parent: 4, f: { rect: [310, 160, 240, 70], text: "Shoot the gnome!", textStyle: { ...ts(22), color: "#202020" } } },
		// a tiny button, and text off the right edge
		{ i: 6, cls: 3, from: 0, to: null, parent: 0, f: { rect: [780, 300, 20, 20], text: "X", textStyle: ts(14), background: { color: "#aa0000", transparency: 0 } } },
		{ i: 7, cls: 2, from: 0, to: 1500, parent: 0, f: { rect: [760, 40, 200, 30], text: "Daily reward ready", textStyle: { ...ts(18), xAlign: 0 } } },
	];
	return { chunks: 1, gaps: 0, skipped: 0, view: [[0, 844, 390, 0, 70, 60]], afk: [], rigs: [], poses: [], entities: [], anims: [], ui };
}

function ts(size: number) {
	return { color: "#ffffff", transparency: 0, size, family: "rbxasset://fonts/families/GothamSSm.json", weight: 700, xAlign: 1, yAlign: 1, scaled: false, wrapped: false, rich: false, strokeTransparency: 1, strokeColor: "#000000" };
}

const pixel = (c: { width: number; data: Uint8Array }, x: number, y: number) => {
	const i = (y * c.width + x) * 4;
	return [c.data[i], c.data[i + 1], c.data[i + 2]];
};

describe("png and canvas", () => {
	test("encode then decode gives the same pixels", () => {
		const c = new Canvas(17, 9, [10, 20, 30]);
		c.fillRect(2, 2, 6, 4, [250, 0, 0], 1);
		const back = decodePng(encodePng(c));
		expect(back?.width).toBe(17);
		expect(back?.height).toBe(9);
		expect([...(back?.data ?? [])]).toEqual([...c.data]);
	});
	test("not a PNG -> null", () => {
		expect(decodePng(new Uint8Array([1, 2, 3]))).toBeNull();
	});
	test("text draws ink and wraps", () => {
		const c = new Canvas(120, 30, [0, 0, 0]);
		c.text("Hi ğş", 2, 2, 20, [255, 255, 255], 1);
		expect(c.data.some((v, i) => i % 4 === 0 && v > 128)).toBe(true);
		expect(measureText("WWW", 20)).toBeGreaterThan(measureText("iii", 20));
		expect(wrapText("one two three four", 20, 80).length).toBeGreaterThan(1);
		expect(wrapText("a\nb", 20, null)).toEqual(["a", "b"]);
		// a long word without spaces (a forged recording) is broken in linear time
		const started = performance.now();
		expect(wrapText("W".repeat(60_000), 1, 20_000).join("")).toBe("W".repeat(60_000));
		expect(performance.now() - started).toBeLessThan(1000);
	});
});

describe("the recorded UI at a moment", () => {
	test("alive nodes in draw order, the inset added to y", () => {
		const s = phoneSession();
		expect(uiAt(s, 1000).nodes.map((n) => n.i)).toEqual([0, 1, 2, 6, 7, 3]);
		expect(uiAt(s, 3000).nodes.map((n) => n.i)).toEqual([0, 1, 2, 6, 3, 4, 5]);
		const inset = { ...s, view: [[0, 844, 390, 36, 70, 60]] as ExtTimeline["view"] };
		expect(uiAt(inset, 0).nodes.find((n) => n.i === 2)?.box).toEqual([10, 46, 200, 30]);
	});
	test("the frame shows the bubble over the centre only while it is up", () => {
		const s = phoneSession();
		const before = renderUiFrame(s, 1000, { center: false }).image;
		const during = renderUiFrame(s, 3000, { center: false }).image;
		// the bubble is white; the frame's background is dark
		expect(pixel(during, 330, 160)).toEqual([255, 255, 255]);
		expect(pixel(before, 330, 160)[0]).toBeLessThan(100);
		expect(during.width).toBe(844);
		expect(renderUiFrame(s, 3000, { maxWidth: 422 }).image.width).toBe(422);
	});
});

describe("ui lint", () => {
	const s = phoneSession();
	const r = lintUi(s, { device: "phone", duration: 8000 });
	const rules = (rule: string) => r.issues.filter((i) => i.rule === rule);
	test("the bubble over the crosshair: high, its spans, a moment to render; the crosshair itself is not an issue", () => {
		const hits = rules("center-occluded");
		expect(hits.map((i) => i.node).sort()).toEqual([4, 5]);
		expect(hits[0]).toMatchObject({ severity: "high", ms: 4000, spans: [[2000, 6000]], at: 4000 });
		expect(r.issues[0]?.rule).toBe("center-occluded");
		expect(hits.find((i) => i.node === 5)?.text).toBe("Shoot the gnome!");
	});
	test("a tiny button on a phone, text past the edge", () => {
		expect(rules("small-touch-target").map((i) => i.node)).toEqual([6]);
		expect(rules("offscreen").map((i) => i.node)).toEqual([7]);
		expect(rules("offscreen")[0]?.ms).toBe(1500);
	});
	test("desktop: no touch-target rule", () => {
		expect(lintUi(s, { device: "desktop", duration: 8000 }).issues.some((i) => i.rule === "small-touch-target")).toBe(false);
	});
	test("a full-screen menu over the centre is not an issue", () => {
		const menu = phoneSession();
		menu.ui.push({ i: 8, cls: 1, from: 0, to: null, parent: 3, f: { rect: [0, 0, 844, 390], background: { color: "#000000", transparency: 0.2 } } });
		expect(lintUi(menu, { device: "phone", duration: 8000 }).issues.some((i) => i.rule === "center-occluded")).toBe(false);
	});
	test("a crosshair off the centre (this game's sits lower) and its spread pieces: the zone follows the crosshair", () => {
		const off = phoneSession();
		// the crosshair container: a 2 x 2 dot 6 px right of the centre (centred, so learned), and spread pieces around it
		off.ui[1] = { i: 1, cls: 1, from: 0, to: null, parent: 0, f: { rect: [427, 194, 2, 2], background: { color: "#ffffff", transparency: 0 } } };
		off.ui.push({ i: 8, cls: 5, from: 0, to: null, parent: 1, f: { rect: [412, 210, 30, 30], image: "rbxassetid://9", imageStyle: { color: "#ffffff", transparency: 0, scaleType: 0 } } });
		// later the dot drifts 25 px down (recoil) and a bubble sits over it but clear of the true centre
		off.ui[1].ch = [[3000, { rect: [427, 219, 2, 2] }]];
		off.ui.push({ i: 9, cls: 1, from: 3000, to: 5000, parent: 3, f: { rect: [400, 212, 80, 30], background: { color: "#ffffff", transparency: 0 } } });
		off.ui[4] = { ...off.ui[4], to: 2001 } as ExtUiNode;
		off.ui[5] = { ...off.ui[5], to: 2001 } as ExtUiNode;
		const hits = lintUi(off, { device: "phone", duration: 8000 }).issues.filter((i) => i.rule === "center-occluded");
		expect(hits.map((i) => i.node)).toEqual([9]);
		expect(hits[0]?.detail).toContain("the crosshair");
	});
	test("paths use recorded names (framework 0.7.6), else Class[k]", () => {
		const named = phoneSession();
		named.ui[3] = { ...named.ui[3], f: { ...named.ui[3]?.f, name: "TutorialGuide" } } as ExtUiNode;
		named.ui[4] = { ...named.ui[4], f: { ...named.ui[4]?.f, name: "Bubble" } } as ExtUiNode;
		const hit = lintUi(named, { device: "phone", duration: 8000 }).issues.find((i) => i.rule === "center-occluded" && i.node === 5);
		expect(hit?.path).toBe("TutorialGuide/Bubble/TextLabel[1]");
	});
	test("parseMoment", () => {
		expect(parseMoment("12.5s")).toBe(12_500);
		expect(parseMoment("1:05")).toBe(65_000);
		expect(parseMoment(300)).toBe(300);
		expect(parseMoment("300ms")).toBe(300);
		expect(() => parseMoment("soon")).toThrow();
	});
});

describe("agent replays over a fake query", () => {
	const ext = phoneSession();
	const replay: ReplayResult = { found: true, sid: "s1", dev: "phone", why: "left", start: Date.UTC(2026, 11, 1), duration: 8000, extended: ext, inputs: [{ t: 2500, type: "tap", x: 0.5, y: 0.5 }], events: [{ t: 100, kind: "custom", name: "tutorial_step" }], maps: [{ t: 0, map: "Forest" }] };
	const calls: string[] = [];
	const ar = createAgentReplays({
		async query(name, _filters, options) {
			calls.push(name);
			if (name === "recording-replay") return options.sid === "s1" ? { ok: true, result: replay } : { ok: true, result: { found: false, sid: String(options.sid) } };
			if (name === "recording-sessions") return { ok: true, result: { total: 2, sessions: [{ sid: "s1", dev: "phone", start: 2, extended: true }, { sid: "s2", dev: "phone", start: 1 }], sampling: {} } };
			return { ok: false, status: 404, error: `unknown query ${name}` };
		},
		queries: () => [{ name: "recording-replay", summary: "one session", defaultDays: 30 }],
		imageBytes: () => null,
		now: () => Date.UTC(2026, 11, 4),
	});
	const url = (path: string) => new URL(`http://x${path}`);
	test("frame.png and sheet.png are PNGs; the replay is cached", async () => {
		const before = calls.length;
		const res = await ar.handle(new Request("http://x"), "/v1/recordings/s1/frame.png", url("/v1/recordings/s1/frame.png?t=3s&labels=1&highlight=4"));
		expect(res.headers.get("content-type")).toBe("image/png");
		const img = decodePng(new Uint8Array(await res.arrayBuffer()));
		expect(img?.width).toBe(844);
		const sheet = await ar.handle(new Request("http://x"), "/v1/recordings/s1/sheet.png", url("/v1/recordings/s1/sheet.png?frames=8&cols=4&w=200"));
		expect(decodePng(new Uint8Array(await sheet.arrayBuffer()))?.width).toBe(4 * 204 + 4);
		expect(calls.length - before).toBe(1);
	});
	test("summary, ui, ui-lint; an unknown session 404", async () => {
		const sum = await asJson(await ar.handle(new Request("http://x"), "/v1/recordings/s1/summary", url("/v1/recordings/s1/summary")));
		expect(sum.timeline).toContain("2.5s tap @0.50,0.50");
		expect(sum.lint.byRule["center-occluded"]).toBe(2);
		const tree = await asJson(await ar.handle(new Request("http://x"), "/v1/recordings/s1/ui", url("/v1/recordings/s1/ui?t=3000")));
		expect(tree.nodes.find((n: { i: number }) => n.i === 5)).toMatchObject({ cls: "TextLabel", text: "Shoot the gnome!", box: [310, 160, 240, 70] });
		const missing = await ar.handle(new Request("http://x"), "/v1/recordings/nope/ui-lint", url("/v1/recordings/nope/ui-lint"));
		expect(missing.status).toBe(404);
		const bad = await ar.handle(new Request("http://x"), "/v1/recordings/s1/frame.png", url("/v1/recordings/s1/frame.png?t=soon"));
		expect(bad.status).toBe(400);
	});
	test("ui-lint over recent sessions groups issues with an example", async () => {
		const r = await asJson(await ar.handle(new Request("http://x"), "/v1/recordings/ui-lint", url("/v1/recordings/ui-lint?dev=phone")));
		expect(r.sessions).toBe(1);
		expect(r.issues[0]).toMatchObject({ rule: "center-occluded", sessions: 1, devices: { phone: 1 }, example: { sid: "s1", at: 4000 } });
	});
	test("MCP: render_frame answers an image and the nodes; a failing tool is a result with isError", async () => {
		const call = async (body: unknown) => asJson(await ar.mcp(new Request("http://x/v1/mcp", { method: "POST", body: JSON.stringify(body) })));
		const frame = await call({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "render_frame", arguments: { sid: "s1", t: "3s", highlight: "4" } } });
		expect(frame.result.content[0]).toMatchObject({ type: "image", mimeType: "image/png" });
		expect(decodePng(Buffer.from(frame.result.content[0].data, "base64"))?.width).toBe(844);
		expect(JSON.parse(frame.result.content[1].text).nodes.length).toBeGreaterThan(3);
		const err = await call({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "ui_lint", arguments: { sid: "nope" } } });
		expect(err.result.isError).toBe(true);
		const sheet = await call({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "contact_sheet", arguments: { sid: "s1" } } });
		expect(sheet.result.content[0].type).toBe("image");
		const list = await call({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "list_recordings", arguments: {} } });
		expect(JSON.parse(list.result.content[0].text).sessions.map((s: { sid: string }) => s.sid)).toEqual(["s1"]);
	});
});

describe("MCP over the app", () => {
	let h: Harness;
	beforeAll(async () => {
		h = await harness();
	});
	afterAll(() => h.close());
	const rpc = (body: unknown, token: string | undefined = ADMIN) => h.call("/v1/mcp", post(token, body));
	test("initialize, tools/list, a notification, an unknown method; the explorer's /api prefix", async () => {
		const init = await asJson(await rpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } }));
		expect(init.result).toMatchObject({ protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "typetorch-backend" } });
		expect((await rpc({ jsonrpc: "2.0", method: "notifications/initialized" })).status).toBe(202);
		const tools = await asJson(await h.call("/api/v1/mcp", post(ADMIN, { jsonrpc: "2.0", id: 2, method: "tools/list" })));
		expect(tools.result.tools.map((t: { name: string }) => t.name)).toEqual(expect.arrayContaining(["render_frame", "contact_sheet", "ui_lint", "ui_lint_recent", "replay_summary", "list_recordings", "run_query"]));
		expect((await asJson(await rpc({ jsonrpc: "2.0", id: 3, method: "nope" }))).error.code).toBe(-32601);
		expect((await h.call("/v1/mcp", { method: "GET", headers: { authorization: `Bearer ${ADMIN}` } })).status).toBe(405);
	});
	test("passthrough tools run as the caller: live_servers, error_logs, deploys answer; a path outside the list can't be reached", async () => {
		for (const name of ["live_servers", "error_logs", "deploys", "alerts", "experiments"]) {
			const r = await asJson(await rpc({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name, arguments: {} } }));
			expect(r.result.isError).toBeUndefined();
			expect(() => JSON.parse(r.result.content[0].text)).not.toThrow();
		}
		// error_detail's fp can't climb out of /v1/errors/
		const sneaky = await asJson(await rpc({ jsonrpc: "2.0", id: 10, method: "tools/call", params: { name: "error_detail", arguments: { fp: "../settings" } } }));
		expect(sneaky.result.isError).toBe(true);
		expect(sneaky.result.content[0].text).not.toContain("backendAlerts");
	});
	test("needs a reader: no token 401", async () => {
		expect((await h.call("/v1/mcp", post(undefined, { jsonrpc: "2.0", id: 1, method: "tools/list" }))).status).toBe(401);
	});
	test("run_query through the app; an unknown session's frame is a tool error", async () => {
		const q = await asJson(await rpc({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "run_query", arguments: { name: "recording-sessions", options: { limit: 5 } } } }));
		expect(q.result.isError).toBeUndefined();
		expect(JSON.parse(q.result.content[0].text)).toHaveProperty("sessions");
		const f = await asJson(await rpc({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "render_frame", arguments: { sid: "nope", t: 0 } } }));
		expect(f.result.isError).toBe(true);
		expect(f.result.content[0].text).toContain("no recording");
		const route = await h.call("/v1/recordings/nope/frame.png?t=0", { headers: { authorization: `Bearer ${ADMIN}` } });
		expect(route.status).toBe(404);
	});
});

describe("uiRegression rule", () => {
	const deploy = { seq: 12, branch: "prod", artifact: "new-1", at: 1_000_000 };
	const q = { minSessions: 3, sharePercent: 30, hours: 24, lowToo: 0 };
	const issue = (rule: string, severity: string, sessions: number) => ({ key: `${rule}|HUD/Bubble|`, rule, severity, path: "TutorialGuide/Bubble", text: "Hi WolfToast_23", sessions, devices: { phone: sessions }, example: { sid: "s1", at: 4000 } });
	const input = (sessions: number, issues: UiRegressionInput["issues"]): UiRegressionInput => ({ deploy, base: "old-1", sessions, issues, at: 1_100_000 });
	test("waits for a deploy, a lint of this deploy and enough sessions; quiet after the window", () => {
		expect(checkUiRegression(null, null, 1_100_000, q).state).toBe("waiting");
		expect(checkUiRegression(null, deploy, 1_100_000, q).state).toBe("waiting");
		expect(checkUiRegression({ ...input(5, []), deploy: { ...deploy, seq: 11 } }, deploy, 1_100_000, q).state).toBe("waiting");
		expect(checkUiRegression(input(2, [issue("center-occluded", "high", 2)]), deploy, 1_100_000, q).state).toBe("waiting");
		expect(checkUiRegression(input(5, [issue("center-occluded", "high", 5)]), deploy, deploy.at + 25 * 3_600_000, q).state).toBe("ok");
	});
	test("fires per new problem in enough of the sessions; low severity only with lowToo", () => {
		const v = checkUiRegression(input(10, [issue("center-occluded", "high", 4), issue("small-text", "medium", 2), issue("text-overflow", "low", 9)]), deploy, 1_100_000, q);
		expect(v.state).toBe("firing");
		if (v.state !== "firing") return;
		expect(v.findings).toHaveLength(1);
		expect(v.findings[0]).toMatchObject({ key: "12:center-occluded|HUD/Bubble|", seq: 12, artifact: "new-1", details: { lint: "center-occluded", sid: "s1", at: 4000, frame: "/v1/recordings/s1/frame.png?t=4000" } });
		expect(v.findings[0]?.message).toContain("in 4 of 10 sessions (4 phone)");
		expect(JSON.stringify(v.findings[0])).not.toContain("WolfToast");
		const low = checkUiRegression(input(10, [issue("text-overflow", "low", 9)]), deploy, 1_100_000, { ...q, lowToo: 1 });
		expect(low.state).toBe("firing");
	});
});

describe("build diff and report over a fake query", () => {
	const mk = (bubble: boolean): ReplayResult => {
		const ext = phoneSession();
		if (!bubble) {
			ext.ui[4] = { ...ext.ui[4], to: 2001 } as ExtUiNode;
			ext.ui[5] = { ...ext.ui[5], to: 2001 } as ExtUiNode;
			ext.ui[4] = { ...ext.ui[4], f: { ...ext.ui[4]?.f, rect: [0, 300, 100, 40] } } as ExtUiNode;
			ext.ui[5] = { ...ext.ui[5], f: { ...ext.ui[5]?.f, rect: [0, 300, 100, 40] } } as ExtUiNode;
		}
		return { found: true, sid: bubble ? "new" : "old", dev: "phone", why: "left", start: 0, duration: 8000, extended: ext, inputs: [{ t: 7500, type: "button", target: "Shop/Buy" }] };
	};
	const reads: string[] = [];
	const ar = createAgentReplays({
		async query(name, filters, options) {
			if (name === "recording-replay") return { ok: true, result: mk(options.sid === "new") };
			if (name === "recording-sessions") {
				const art = filters.art;
				const sid = art === "new-1" ? "new" : "old";
				return { ok: true, result: { total: 1, sessions: [{ sid, dev: "phone", start: 1, seconds: 8, why: "left", extended: true }], sampling: {} } };
			}
			return { ok: false, status: 404, error: "x" };
		},
		queries: () => [],
		imageBytes: () => null,
		now: () => 2_000_000,
		async deploys() {
			return [
				{ seq: 12, branch: "prod", artifact: "new-1", at: 1_000_000 },
				{ seq: 11, branch: "dev", artifact: "dev-9", at: 900_000 },
				{ seq: 10, branch: "prod", artifact: "old-1", at: 500_000 },
			];
		},
		async read(_caller, path) {
			reads.push(path);
			return { status: 200, body: { path } };
		},
	});
	test("the diff: the bubble is new on new-1 against the previous prod build (dev skipped)", async () => {
		const d = await ar.buildDiff("new-1", "old-1", {});
		expect(d.newIssues.some((g) => g.rule === "center-occluded")).toBe(true);
		expect(d.fixed.some((g) => g.rule === "center-occluded")).toBe(false);
		const r = await ar.uiRegression();
		expect(r?.base).toBe("old-1");
		expect(r?.deploy.seq).toBe(12);
	});
	test("build_report as the caller: errors and alerts read through the router", async () => {
		const r = await ar.buildReport({}, { req: new Request("http://x"), ip: "1.2.3.4" });
		expect(r.deploy).toMatchObject({ seq: 12, artifact: "new-1" });
		expect(r.previous).toMatchObject({ artifact: "old-1", seq: 10 });
		expect((r.verdict as string[])[0]).toContain("new high UI issue");
		expect(reads).toEqual(["/v1/errors", "/v1/fleet/alerts"]);
	});
	test("last screens: one frame per quitter, their last inputs", async () => {
		const r = await ar.lastScreens({});
		expect(decodePng(r.png)?.width).toBeGreaterThan(300);
		expect(r.sessions[0]).toMatchObject({ sid: "old", at: 7000, last: ["7.5s button Shop/Buy"] });
	});
});
