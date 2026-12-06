/**
 * Bounds on the replay work (security audit 2026-12-06 A1): forged viewports, inflate bombs, the UI lint on the event
 * loop, the work gate, and MCP bodies and batches. Fake data only.
 */
import { describe, expect, test } from "bun:test";
import { deflateSync } from "node:zlib";
import { Canvas, CANVAS_MAX_PIXELS } from "../src/render/canvas.ts";
import { decodePng, encodePng } from "../src/render/png.ts";
import { contactSheet, FRAME_MAX_PIXELS, FRAME_MAX_SIDE, renderUiFrame, SHEET_MAX_PIXELS, sheetFrameCaps } from "../src/render/ui-frame.ts";
import type { ExtTimeline, ExtUiNode } from "../src/recording-ext.ts";
import { lintUi, lintUiAsync } from "../src/recording-ui-lint.ts";
import type { ReplayResult } from "../src/queries/recordings.ts";
import { createAgentReplays } from "../src/server/agent-replays.ts";
import { WorkGate, WorkRefused } from "../src/server/work-gate.ts";

function ts(size: number) {
	return { color: "#ffffff", transparency: 0, size, family: "rbxasset://fonts/families/GothamSSm.json", weight: 700, xAlign: 1, yAlign: 1, scaled: false, wrapped: false, rich: false, strokeTransparency: 1, strokeColor: "#000000" };
}
const session = (ui: ExtUiNode[], w: number, h: number) => ({ chunks: 1, gaps: 0, skipped: 0, view: [[0, w, h, 0, 70, 60]], afk: [], rigs: [], poses: [], entities: [], anims: [], ui }) as unknown as ExtTimeline;

/** The audit's lint.ts repro: N texts stacked on one spot across two ScreenGuis, one node changing K times. */
function overlapping(N: number, K: number): ExtTimeline {
	const ui: ExtUiNode[] = [
		{ i: 0, cls: 0, from: 0, to: null, parent: null, f: { order: 0, rect: [0, 0, 844, 390] } },
		{ i: 1, cls: 0, from: 0, to: null, parent: null, f: { order: 1, rect: [0, 0, 844, 390] } },
	];
	for (let k = 0; k < N; k++) ui.push({ i: ui.length, cls: 2, from: 0, to: null, parent: k % 2, f: { rect: [100, 100, 200, 30], text: `Overlap text ${k}`, textStyle: ts(20) } });
	(ui[2] as ExtUiNode).ch = Array.from({ length: K }, (_, t) => [(t + 1) * 10, { rect: [100 + ((t + 1) % 7), 100, 200, 30] }]);
	return session(ui, 844, 390);
}

/** The audit's lint2.ts repro: N texts on a grid (no overlaps), one node changing K times. */
function grid(N: number, K: number): ExtTimeline {
	const ui: ExtUiNode[] = [
		{ i: 0, cls: 0, from: 0, to: null, parent: null, f: { order: 0, rect: [0, 0, 1920, 1080] } },
		{ i: 1, cls: 0, from: 0, to: null, parent: null, f: { order: 1, rect: [0, 0, 1920, 1080] } },
	];
	for (let k = 0; k < N; k++) ui.push({ i: ui.length, cls: 2, from: 0, to: null, parent: k % 2, f: { rect: [(k % 40) * 48, Math.floor(k / 40) * 20, 40, 16], text: `t${k}`, textStyle: ts(14) } });
	(ui[2] as ExtUiNode).ch = Array.from({ length: K }, (_, t) => [(t + 1) * 10, { rect: [(t + 1) % 7, 0, 40, 16] }]);
	return session(ui, 1920, 1080);
}

/** Runs `work` while a 1 ms timer watches the event loop; the longest gap between ticks (ms) and how many ticks ran. */
async function loopProbe<T>(work: () => Promise<T>): Promise<{ value: T; maxGap: number; ticks: number }> {
	let maxGap = 0;
	let ticks = 0;
	let last = performance.now();
	const timer = setInterval(() => {
		const now = performance.now();
		maxGap = Math.max(maxGap, now - last);
		last = now;
		ticks++;
	}, 1);
	try {
		const value = await work();
		return { value, maxGap: Math.max(maxGap, performance.now() - last), ticks };
	} finally {
		clearInterval(timer);
	}
}

describe("frames: a forged viewport can't make a huge canvas", () => {
	test("1920 x 65535 renders within the side and pixel caps", () => {
		const ui: ExtUiNode[] = [
			{ i: 0, cls: 0, from: 0, to: null, parent: null, f: { order: 0, rect: [0, 0, 1920, 65535] } },
			{ i: 1, cls: 1, from: 0, to: null, parent: 0, f: { rect: [0, 0, 1920, 65535], background: { color: "#ffffff", transparency: 0 } } },
		];
		const t0 = performance.now();
		const { image } = renderUiFrame(session(ui, 1920, 65535), 0, { maxWidth: 1920 });
		expect(image.height).toBeLessThanOrEqual(FRAME_MAX_SIDE);
		expect(image.width * image.height).toBeLessThanOrEqual(FRAME_MAX_PIXELS);
		expect(performance.now() - t0).toBeLessThan(2000);
	});
	test("1 x 65535 and 65535 x 65535 too", () => {
		for (const [w, h] of [
			[1, 65535],
			[65535, 65535],
		] as const) {
			const { image } = renderUiFrame(session([{ i: 0, cls: 0, from: 0, to: null, parent: null, f: { order: 0, rect: [0, 0, w, h] } }], w, h), 0, { maxWidth: 1920 });
			expect(image.height).toBeLessThanOrEqual(FRAME_MAX_SIDE);
			expect(image.width).toBeLessThanOrEqual(1920);
			expect(image.width * image.height).toBeLessThanOrEqual(FRAME_MAX_PIXELS);
		}
	});
	test("thousands of full-screen nodes stop at the frame's draw budget", () => {
		const ui: ExtUiNode[] = [{ i: 0, cls: 0, from: 0, to: null, parent: null, f: { order: 0, rect: [0, 0, 1920, 1080] } }];
		for (let k = 0; k < 5000; k++) ui.push({ i: ui.length, cls: 1, from: 0, to: null, parent: 0, f: { rect: [0, 0, 1920, 1080], background: { color: "#102030", transparency: 0.5 } } });
		const t0 = performance.now();
		const out = renderUiFrame(session(ui, 1920, 1080), 0, { maxWidth: 480 });
		expect(out.truncated).toBe(true);
		expect(out.drawn.length).toBeLessThan(100);
		expect(performance.now() - t0).toBeLessThan(3000);
	});
	test("a contact sheet stays in its budget; one over it throws instead of allocating", () => {
		const caps = sheetFrameCaps(48, 640);
		expect(caps.maxWidth * caps.maxHeight * 48).toBeLessThanOrEqual(SHEET_MAX_PIXELS);
		const tall = { width: 640, height: 4096, data: new Uint8Array(640 * 4096 * 4) };
		expect(() => contactSheet(Array.from({ length: 48 }, () => ({ image: tall, label: "x" })), 4)).toThrow(RangeError);
		expect(() => new Canvas(100_000, 100_000)).toThrow(RangeError);
		expect(CANVAS_MAX_PIXELS).toBeLessThan(100_000 * 100_000);
	});
});

describe("decodePng: the inflate is bounded by the header", () => {
	test("a 10 x 10 header over an IDAT that inflates to 50 MB answers null", () => {
		const real = encodePng({ width: 10, height: 10, data: new Uint8Array(400) });
		// rebuild: the real IHDR, then a bomb IDAT
		const chunk = (name: string, body: Uint8Array) => {
			const out = new Uint8Array(12 + body.length);
			const v = new DataView(out.buffer);
			v.setUint32(0, body.length);
			out.set(new TextEncoder().encode(name), 4);
			out.set(body, 8);
			return out;
		};
		const ihdr = real.subarray(8, 8 + 25);
		const bomb = deflateSync(new Uint8Array(50_000_000));
		const parts = [real.subarray(0, 8), ihdr, chunk("IDAT", bomb), chunk("IEND", new Uint8Array(0))];
		const png = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
		let o = 0;
		for (const p of parts) {
			png.set(p, o);
			o += p.length;
		}
		expect(decodePng(png)).toBeNull();
		// the real one still decodes
		expect(decodePng(real)?.width).toBe(10);
	});
});

describe("lintUi: bounded work", () => {
	test("the overlap repro (200 texts x 50 moments): capped hits, flagged, quick", () => {
		const t0 = performance.now();
		const r = lintUi(overlapping(200, 50), { device: "phone", duration: 1500 });
		expect(r.truncated).toContain("hits");
		expect(r.issues.length).toBeGreaterThan(0);
		expect(performance.now() - t0).toBeLessThan(3000);
	});
	test("the time budget stops a long lint (truncated: time) with what it found", () => {
		const r = lintUi(grid(1000, 2000), { device: "desktop", duration: 21_000, budgetMs: 150 });
		expect(r.truncated).toContain("time");
		expect(r.samples).toBeGreaterThan(0);
		expect(r.samples).toBeLessThan(400);
	});
	test("a session over the size budget is not linted (truncated: size)", () => {
		const r = lintUi(grid(2000, 10), { device: "desktop", duration: 1000, maxUiNodes: 1000 });
		expect(r).toMatchObject({ samples: 0, issues: [], truncated: ["size"] });
	});
	test("moments are sampled past maxMoments; screen time stays whole", () => {
		const r = lintUi(overlapping(4, 1000), { device: "phone", duration: 11_000, maxMoments: 100 });
		expect(r.truncated).toContain("moments");
		expect(r.samples).toBeLessThanOrEqual(100);
		const overlap = r.issues.find((i) => i.rule === "text-overlap");
		expect(overlap?.ms).toBeGreaterThan(10_000);
	});
	test("lintUiAsync keeps the event loop turning on the audit's repros", async () => {
		for (const s of [overlapping(200, 50), grid(1000, 200)]) {
			const { value, maxGap, ticks } = await loopProbe(() => lintUiAsync(s, { device: "phone", duration: 3000, budgetMs: 1500 }));
			expect(value.samples).toBeGreaterThan(0);
			// slices of ~15 ms; 100 ms leaves room for a loaded box. Timers ran while it worked.
			expect({ maxGapUnder100: maxGap < 100, maxGap: Math.round(maxGap) }).toMatchObject({ maxGapUnder100: true });
			expect(ticks).toBeGreaterThan(1);
		}
	});
});

describe("WorkGate", () => {
	test("tokens per caller; a cost over the bucket is refused outright", () => {
		const gate = new WorkGate({ perMinute: 5, clock: () => 0 });
		gate.take("a", 3);
		expect(() => gate.take("a", 3)).toThrow(WorkRefused);
		gate.take("b", 5);
		expect(() => gate.take("c", 6)).toThrow(WorkRefused);
	});
	test("two at once, a bounded line, the rest 429", async () => {
		const gate = new WorkGate({ concurrency: 2, queue: 1, waitMs: 5000 });
		let release!: () => void;
		const hold = new Promise<void>((r) => {
			release = r;
		});
		const a = gate.run(() => hold);
		const b = gate.run(() => hold);
		const c = gate.run(() => "c");
		expect(gate.load).toEqual({ running: 2, waiting: 1 });
		await expect(gate.run(() => "d")).rejects.toBeInstanceOf(WorkRefused);
		release();
		await Promise.all([a, b]);
		expect(await c).toBe("c");
		expect(gate.load).toEqual({ running: 0, waiting: 0 });
	});
	test("a wait that runs out is refused and leaves the line", async () => {
		const gate = new WorkGate({ concurrency: 1, queue: 4, waitMs: 20 });
		let release!: () => void;
		const a = gate.run(() => new Promise<void>((r) => (release = r)));
		await expect(gate.run(() => "late")).rejects.toBeInstanceOf(WorkRefused);
		expect(gate.load.waiting).toBe(0);
		release();
		await a;
	});
});

describe("routes and MCP: limits, bodies, audit", () => {
	const ui: ExtUiNode[] = [
		{ i: 0, cls: 0, from: 0, to: null, parent: null, f: { order: 0, rect: [0, 0, 844, 390] } },
		{ i: 1, cls: 5, from: 0, to: null, parent: 0, f: { rect: [410, 183, 24, 24], image: "rbxassetid://123456", imageStyle: { color: "#ffffff", transparency: 0, scaleType: 0 } } },
	];
	const replay: ReplayResult = { found: true, sid: "s1", dev: "phone", why: "left", start: 1, duration: 4000, extended: session(ui, 844, 390) };
	const make = (perMinute: number) => {
		const audits: { tool: string; ok: boolean; ms: number; status?: number }[] = [];
		let imageReads = 0;
		const png = encodePng({ width: 4, height: 4, data: new Uint8Array(64).fill(255) });
		const ar = createAgentReplays({
			async query(name, _f, options) {
				if (name === "recording-replay") return options.sid === "s1" ? { ok: true, result: replay } : { ok: true, result: { found: false, sid: String(options.sid) } };
				return { ok: true, result: { total: 0, sessions: [] } };
			},
			queries: () => [],
			imageBytes: () => {
				imageReads++;
				return png;
			},
			now: () => 0,
			gate: new WorkGate({ perMinute, clock: () => 0 }),
			audit: (_c, e) => audits.push(e),
		});
		return { ar, audits, imageReads: () => imageReads };
	};
	const post = (body: string, headers: Record<string, string> = {}) => new Request("http://x/v1/mcp", { method: "POST", body, headers });
	const call = (id: number, name: string, args: Record<string, unknown>) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });

	test("a batch of 20 render_frame calls costs 20 tokens: refused whole when short, audited as refused", async () => {
		const { ar, audits } = make(10);
		const res = await ar.mcp(post(JSON.stringify(Array.from({ length: 20 }, (_, i) => call(i, "render_frame", { sid: "s1", t: 0 })))), "1.2.3.4", "key:k1");
		expect(res.status).toBe(429);
		expect(res.headers.get("retry-after")).toBeTruthy();
		expect(audits.length).toBe(20);
		expect(audits.every((a) => !a.ok && a.status === 429)).toBe(true);
	});
	test("a batch within budget runs in order; each call audited with its tool and time, never its arguments", async () => {
		const { ar, audits, imageReads } = make(60);
		const res = await ar.mcp(post(JSON.stringify([call(1, "render_frame", { sid: "s1", t: 0 }), call(2, "ui_lint", { sid: "nope" }), call(3, "render_frame", { sid: "s1", t: 100 })])), "1.2.3.4", "key:k1");
		const out = (await res.json()) as { id: number; result: { isError?: boolean } }[];
		expect(out.map((a) => a.id)).toEqual([1, 2, 3]);
		expect(out[1]?.result.isError).toBe(true);
		expect(audits.map((a) => [a.tool, a.ok])).toEqual(expect.arrayContaining([["render_frame", true], ["ui_lint", false], ["render_frame", true]]));
		expect(audits.every((a) => typeof a.ms === "number" && Object.keys(a).every((k) => ["tool", "ok", "ms", "status"].includes(k)))).toBe(true);
		// the decoded image is cached between frames
		expect(imageReads()).toBe(1);
	});
	test("bodies: over 256 KB in bytes (multi-byte text) 413, declared too large 413, null and [null] are invalid requests not 500", async () => {
		const { ar } = make(60);
		const wide = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping", params: { pad: "é".repeat(140_000) } });
		expect(wide.length).toBeLessThan(256 * 1024);
		expect((await ar.mcp(post(wide))).status).toBe(413);
		expect((await ar.mcp(post("{}", { "content-length": String(10 * 1024 * 1024) }))).status).toBe(413);
		const one = await ar.mcp(post("null"));
		expect(one.status).toBe(200);
		expect(((await one.json()) as { error: { code: number } }).error.code).toBe(-32600);
		const many = await ar.mcp(post("[null, 3, \"x\"]"));
		expect(many.status).toBe(200);
		expect(((await many.json()) as { error: { code: number } }[]).map((a) => a.error.code)).toEqual([-32600, -32600, -32600]);
		expect((await ar.mcp(post("[]"))).status).toBe(400);
	});
	test("a malformed %-escape in a sid is a 400, not a 500; routes pay tokens per caller", async () => {
		const { ar } = make(3);
		const u = (p: string) => new URL(`http://x${p}`);
		const bad = await ar.handle(new Request("http://x"), "/v1/recordings/%E0%A4%A/ui", u("/v1/recordings/%E0%A4%A/ui"), "1.2.3.4", "key:a");
		expect(bad.status).toBe(400);
		// sheet.png costs 3: the next one from the same caller is refused, another caller still gets in
		expect((await ar.handle(new Request("http://x"), "/v1/recordings/s1/sheet.png", u("/v1/recordings/s1/sheet.png"), "1.2.3.4", "key:b")).status).toBe(200);
		const again = await ar.handle(new Request("http://x"), "/v1/recordings/s1/frame.png", u("/v1/recordings/s1/frame.png"), "1.2.3.4", "key:b");
		expect(again.status).toBe(429);
		expect((await ar.handle(new Request("http://x"), "/v1/recordings/s1/frame.png", u("/v1/recordings/s1/frame.png"), "1.2.3.4", "key:c")).status).toBe(200);
	});
});
