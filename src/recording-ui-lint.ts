/**
 * UI lint over an extended recording (plans/36 tt-ext-1 `extended.ui`): layout problems a person only finds by watching
 * the replay, found by walking the recorded UI over time. Made for agents (the MCP tools, GET /v1/recordings/...), so a
 * UI change that breaks on a phone shows up in the first recordings instead of when someone happens to watch one.
 *
 * Rules (checked at every UI or viewport change, which hold until the next one; an issue needs `minMs` of screen time):
 *   center-occluded     something drawn over the crosshair: the session's crosshair is learned (a top-level container
 *                       that stays small and near the centre), and while it is drawn its box must stay clear; a game
 *                       without one gets the screen centre, while no full-screen menu is open
 *   offscreen           a node's text, or a button, runs past the screen edge (not hidden by a clipping parent)
 *   small-text          text under `minTextPx` (12 on a phone / tablet, 9 elsewhere)
 *   small-touch-target  a button under `minTouchPx` (32) on a side, on a phone / tablet
 *   text-overlap        text of two different ScreenGuis drawn over each other
 *   text-overflow       one-line text wider than its box (estimated with a stand-in font: low severity)
 * Geometry comes from the recorded AbsolutePosition / AbsoluteSize; text ink is estimated (src/render/ui-frame.ts).
 */
import type { ExtTimeline } from "./recording-ext.ts";
import { isButtonClass, isImageClass, isTextClass, plainText, uiAt, uiChangeTimes, uiPath, visibleBox, type UiNodeAt, type Viewport } from "./recording-ui.ts";
import { layoutText } from "./render/ui-frame.ts";

export type LintRule = "center-occluded" | "offscreen" | "small-text" | "small-touch-target" | "text-overlap" | "text-overflow";
export type LintSeverity = "high" | "medium" | "low";

export const LINT_RULES: Record<LintRule, { severity: LintSeverity; what: string }> = {
	"center-occluded": { severity: "high", what: "UI drawn over the screen centre (crosshair / aim point) during play" },
	offscreen: { severity: "medium", what: "text or a button runs past the screen edge" },
	"small-text": { severity: "medium", what: "text too small to read on this device" },
	"small-touch-target": { severity: "medium", what: "a button too small to tap on a phone / tablet" },
	"text-overlap": { severity: "medium", what: "text of two ScreenGuis drawn over each other" },
	"text-overflow": { severity: "low", what: "one-line text wider than its box (estimate)" },
};

export interface LintOptions {
	/** The session's device (phone / tablet tighten the size rules). */
	device?: string;
	minMs?: number;
	minTextPx?: number;
	minTouchPx?: number;
	/** Session length (ms) when the UI's own times don't reach the end. */
	duration?: number;
}

export interface LintIssue {
	rule: LintRule;
	severity: LintSeverity;
	/** The node (its `i` in `extended.ui`), its class path and its text (first 80 characters). */
	node: number;
	path: string;
	cls: string;
	text?: string;
	/** The other node (text-overlap). */
	other?: { node: number; path: string; text?: string };
	/** Screen time with the problem (ms) and the spans [from, to] (ms after the replay's start). */
	ms: number;
	spans: [number, number][];
	/** A good moment to render (the middle of the longest span). */
	at: number;
	/** The node's full-screen box at `at` [x, y, w, h] and the viewport then. */
	box: [number, number, number, number];
	viewport: { w: number; h: number };
	detail: string;
}

export interface LintResult {
	device: string;
	viewports: { w: number; h: number; inset: number }[];
	samples: number;
	issues: LintIssue[];
}

const MOBILE = new Set(["phone", "tablet"]);

interface Hit {
	rule: LintRule;
	node: number;
	other?: number;
	box: [number, number, number, number];
	view: Viewport;
	detail: string;
	text?: string;
}

/** Whether a node draws anything (background, image, text or stroke) at its group alpha. */
function drawsSomething(n: UiNodeAt): boolean {
	if (n.cls === 0 || n.groupAlpha <= 0.05) return false;
	const f = n.fields;
	if (f.background && f.background.transparency < 0.9) return true;
	if (isImageClass(n.cls) && f.image && (f.imageStyle?.transparency ?? 0) < 0.9) return true;
	if (isTextClass(n.cls) && plainText(f).trim() && (f.textStyle?.transparency ?? 0) < 0.9) return true;
	if (f.stroke && f.stroke.transparency < 0.9 && f.stroke.thickness > 0) return true;
	return false;
}

/** The area that actually shows something: the text's ink for a text-only node, else the box; clipped. */
function inkBox(n: UiNodeAt): [number, number, number, number] | null {
	const vis = visibleBox(n);
	if (!vis) return null;
	const f = n.fields;
	const bgShows = (f.background && f.background.transparency < 0.9) || (isImageClass(n.cls) && f.image) || (f.stroke && f.stroke.transparency < 0.9);
	if (!bgShows && isTextClass(n.cls)) {
		const layout = layoutText(n);
		if (!layout) return null;
		const [a, b, c, d] = layout.ink;
		const x0 = Math.max(a, vis[0]);
		const y0 = Math.max(b, vis[1]);
		const x1 = Math.min(c, vis[2]);
		const y1 = Math.min(d, vis[3]);
		return x1 > x0 && y1 > y0 ? [x0, y0, x1, y1] : null;
	}
	return vis;
}

const area = (b: [number, number, number, number]) => Math.max(0, b[2] - b[0]) * Math.max(0, b[3] - b[1]);
const overlap = (a: [number, number, number, number], b: [number, number, number, number]): number =>
	area([Math.max(a[0], b[0]), Math.max(a[1], b[1]), Math.min(a[2], b[2]), Math.min(a[3], b[3])]);

/** What the centre rule needs of one moment, kept until the session's crosshair is known. */
interface CentreSample {
	view: Viewport;
	r: number;
	inMenu: boolean;
	/** Nodes near the centre: i, ScreenGui, box, ink (null: draws nothing), text, and their container's family when that container is near the centre. */
	near: { i: number; screen: number; box: [number, number, number, number]; ink: [number, number, number, number] | null; text?: string; family: string | null; small: boolean }[];
}

/** Crosshair learning: per container family, the moments near / away from the centre, and whether it was ever centred. */
interface FamilyStats {
	near: Map<string, number>;
	far: Map<string, number>;
	centred: Set<string>;
}

/** One moment: the hits of every rule but center-occluded, its centre sample, and the crosshair stats. */
function scan(ext: Pick<ExtTimeline, "ui" | "view">, t: number, o: { minTextPx: number; minTouchPx: number; mobile: boolean; memo: Memo; stats: FamilyStats }): { hits: Hit[]; centre: CentreSample } {
	const { view, nodes } = uiAt(ext, t);
	const hits: Hit[] = [];
	const screen = view.w * view.h;
	const short = Math.min(view.w, view.h);
	const r = Math.max(12, short * 0.04);
	const drawing = nodes.filter(drawsSomething);
	const inks = new Map<number, [number, number, number, number]>();
	for (const n of drawing) {
		const ink = inkBox(n);
		if (ink) inks.set(n.i, ink);
	}
	// A full-screen menu (an opaque node over 60% of the screen) means the player isn't aiming.
	const inMenu = drawing.some((n) => {
		const ink = inks.get(n.i);
		const f = n.fields;
		return ink && area(ink) >= 0.6 * screen && ((f.background && f.background.transparency < 0.5) || isImageClass(n.cls));
	});
	const textOf = (n: UiNodeAt) => (isTextClass(n.cls) ? plainText(n.fields).trim().slice(0, 80) || undefined : undefined);
	const byI = new Map(nodes.map((n) => [n.i, n]));
	// Crosshair stats: each drawing container once.
	const seen = new Set<number>();
	for (const n of drawing) {
		const c = containerOf(n, byI, o.memo);
		if (!c || seen.has(c.i)) continue;
		seen.add(c.i);
		const key = familyOf(ext, c, byI, o.memo);
		const m = nearCentre(c.box, view) ? o.stats.near : o.stats.far;
		m.set(key, (m.get(key) ?? 0) + 1);
		if (isReticle(c.box, view)) o.stats.centred.add(key);
	}
	// The centre sample: anything within the outer square a crosshair zone can reach (12% + 20% of the short side).
	const reach = short * 0.32 + r;
	const outer: [number, number, number, number] = [view.w / 2 - reach, view.h / 2 - reach, view.w / 2 + reach, view.h / 2 + reach];
	const near: CentreSample["near"] = [];
	for (const n of nodes) {
		if (n.cls === 0) continue;
		const ink = inks.get(n.i) ?? null;
		const box: [number, number, number, number] = [n.box[0], n.box[1], n.box[0] + n.box[2], n.box[1] + n.box[3]];
		if (overlap(ink ?? box, outer) <= 0 && !(ink === null && n.box[2] === 0 && nearCentre(n.box, view))) continue;
		const c = containerOf(n, byI, o.memo);
		const family = c && nearCentre(c.box, view) ? familyOf(ext, c, byI, o.memo) : null;
		const text = textOf(n);
		near.push({ i: n.i, screen: n.screen, box: n.box, ink, ...(text ? { text } : {}), family, small: nearCentre(n.box, view) });
	}
	for (const n of drawing) {
		const ink = inks.get(n.i);
		if (!ink) continue;
		const text = textOf(n);
		const box = n.box;
		// offscreen: ink past the screen (text) or a button's box past it
		const pastEdge = (b: [number, number, number, number]) => Math.max(0, -b[0]) + Math.max(0, b[2] - view.w) + Math.max(0, -b[1]) + Math.max(0, b[3] - view.h);
		if (isTextClass(n.cls) && text) {
			const layout = layoutText(n);
			if (layout) {
				const c = n.clip;
				const ink2: [number, number, number, number] = c ? [Math.max(layout.ink[0], c[0]), Math.max(layout.ink[1], c[1]), Math.min(layout.ink[2], c[2]), Math.min(layout.ink[3], c[3])] : layout.ink;
				const past = pastEdge(ink2);
				if (past > 4 && area(ink2) > 0) hits.push({ rule: "offscreen", node: n.i, box, view, text, detail: `text runs ${Math.round(past)} px past the screen edge` });
				// small-text
				const minText = o.mobile ? o.minTextPx : Math.min(9, o.minTextPx);
				if (layout.size < minText) hits.push({ rule: "small-text", node: n.i, box, view, text, detail: `${Math.round(layout.size)} px text (under ${minText} px)` });
				// text-overflow (one line, not scaled, not wrapped)
				const s = n.fields.textStyle;
				if (s && !s.scaled && !s.wrapped && layout.lines.length === 1 && box[2] > 0 && layout.ink[2] - layout.ink[0] > box[2] * 1.3 + 4)
					hits.push({ rule: "text-overflow", node: n.i, box, view, text, detail: `about ${Math.round(layout.ink[2] - layout.ink[0])} px of text in a ${Math.round(box[2])} px box` });
			}
		} else if (isButtonClass(n.cls)) {
			const vis = visibleBox(n);
			if (vis && pastEdge(vis) > 4) hits.push({ rule: "offscreen", node: n.i, box, view, text, detail: `button runs ${Math.round(pastEdge(vis))} px past the screen edge` });
		}
		if (o.mobile && isButtonClass(n.cls) && Math.min(box[2], box[3]) < o.minTouchPx && Math.min(box[2], box[3]) > 0)
			hits.push({ rule: "small-touch-target", node: n.i, box, view, text, detail: `${Math.round(box[2])} x ${Math.round(box[3])} px button (under ${o.minTouchPx} px)` });
	}
	// text-overlap: texts of different ScreenGuis
	const texts = drawing.filter((n) => isTextClass(n.cls) && textOf(n));
	for (let a = 0; a < texts.length; a++)
		for (let b = a + 1; b < texts.length; b++) {
			const na = texts[a] as UiNodeAt;
			const nb = texts[b] as UiNodeAt;
			if (na.screen === nb.screen) continue;
			const ia = inks.get(na.i);
			const ib = inks.get(nb.i);
			if (!ia || !ib) continue;
			const ov = overlap(ia, ib);
			if (ov > 0.3 * Math.min(area(ia), area(ib))) hits.push({ rule: "text-overlap", node: na.i, other: nb.i, box: na.box, view, text: textOf(na), detail: `overlaps another ScreenGui's text by ${Math.round((ov / Math.min(area(ia), area(ib))) * 100)}%` });
		}
	return { hits, centre: { view, r, inMenu, near } };
}

/**
 * center-occluded at one moment, once the session's crosshair families are known: the crosshair is the nodes of those
 * containers (and its ScreenGui's other small things near the centre: hit markers, combo text); while it is drawn, the
 * zone to keep clear is what it draws (at least the centre square), else, in a game without one, the centre square.
 */
function centreHits(c: CentreSample, crosshairs: Set<string>): Hit[] {
	const { view, r } = c;
	if (c.inMenu) return [];
	const cx = view.w / 2;
	const cy = view.h / 2;
	const centre: [number, number, number, number] = [cx - r, cy - r, cx + r, cy + r];
	let target = centre;
	const parts = new Set<number>();
	if (crosshairs.size) {
		const screens = new Set<number>();
		for (const n of c.near)
			if (n.family !== null && crosshairs.has(n.family)) {
				parts.add(n.i);
				screens.add(n.screen);
			}
		for (const n of c.near) if (screens.has(n.screen) && n.small) parts.add(n.i);
		let zone: [number, number, number, number] | null = null;
		for (const n of c.near) if (parts.has(n.i) && n.ink) zone = zone ? [Math.min(zone[0], n.ink[0]), Math.min(zone[1], n.ink[1]), Math.max(zone[2], n.ink[2]), Math.max(zone[3], n.ink[3])] : n.ink;
		if (!zone) return []; // the crosshair is hidden: not aiming
		const zx = (zone[0] + zone[2]) / 2;
		const zy = (zone[1] + zone[3]) / 2;
		target = [Math.min(zone[0], zx - r), Math.min(zone[1], zy - r), Math.max(zone[2], zx + r), Math.max(zone[3], zy + r)];
	}
	const name = target === centre ? `the centre zone (${Math.round(2 * r)} px square)` : `the crosshair (${Math.round(target[2] - target[0])} x ${Math.round(target[3] - target[1])} px)`;
	const hits: Hit[] = [];
	for (const n of c.near) {
		if (!n.ink || parts.has(n.i)) continue;
		const ov = overlap(n.ink, target);
		if (ov > 0 && area(n.ink) < 0.6 * view.w * view.h) hits.push({ rule: "center-occluded", node: n.i, box: n.box, view, ...(n.text ? { text: n.text } : {}), detail: `covers ${Math.round((ov / area(target)) * 100)}% of ${name}` });
	}
	return hits;
}

/**
 * Whether a node looks like a crosshair: small (under 20% of the short side) and centred on the screen centre within
 * `near` (default 3% of the short side, at least 8 px: crosshairs sway and kick with recoil).
 */
function isReticle(box: [number, number, number, number], view: Viewport, near = Math.max(8, Math.min(view.w, view.h) * 0.03)): boolean {
	const [x, y, w, h] = box;
	const small = Math.min(view.w, view.h) * 0.2;
	return w > 0 && h > 0 && w <= small && h <= small && Math.abs(x + w / 2 - view.w / 2) <= near && Math.abs(y + h / 2 - view.h / 2) <= near;
}

/** Near the screen centre: the box's centre within 12% of the short side (crosshairs sit a little off it, and sway). */
function nearCentre(box: [number, number, number, number], view: Viewport): boolean {
	return isReticle(box, view, Math.min(view.w, view.h) * 0.12);
}

/** Per lint run: a node's container `i` (while its parent chain stays the same) and a container's family. */
interface Memo {
	container: Map<number, number | null>;
	family: Map<number, string>;
}
const newMemo = (): Memo => ({ container: new Map(), family: new Map() });

/** The node's top-level container: its ancestor directly under the ScreenGui (itself when it is one). */
function containerOf(n: UiNodeAt, byI: Map<number, UiNodeAt>, memo?: Memo): UiNodeAt | null {
	const key = n.i * 1_048_576 + (n.parent ?? -1) + 1;
	const known = memo?.container.get(key);
	if (known !== undefined) return known === null ? null : (byI.get(known) ?? null);
	const out = containerNow(n, byI);
	memo?.container.set(key, out ? out.i : null);
	return out;
}

function containerNow(n: UiNodeAt, byI: Map<number, UiNodeAt>): UiNodeAt | null {
	let at: UiNodeAt | undefined = n;
	const seen = new Set<number>();
	while (at && !seen.has(at.i)) {
		seen.add(at.i);
		const parent: UiNodeAt | undefined = at.parent === null ? undefined : byI.get(at.parent);
		if (!parent) return null;
		if (parent.cls === 0) return at;
		at = parent;
	}
	return null;
}

/** A container's identity across re-created ScreenGuis: the ScreenGui's DisplayOrder and the container's path under it. */
function familyOf(ext: Pick<ExtTimeline, "ui">, c: UiNodeAt, byI: Map<number, UiNodeAt>, memo?: Memo): string {
	const order = byI.get(c.screen)?.fields.order ?? 0;
	const key = c.i * 65_536 + order;
	const known = memo?.family.get(key);
	if (known !== undefined) return known;
	const out = `${order}|${uiPath(ext.ui, c.i).replace(/^ScreenGui\[\d+\]/, "")}`;
	memo?.family.set(key, out);
	return out;
}

/**
 * The session's crosshair containers: top-level containers that draw near the screen centre at 80%+ of the moments
 * they are on screen (3 at least), and were centred on it (8 px / 3%) at least once.
 */
function crosshairFamilies(stats: FamilyStats): Set<string> {
	const out = new Set<string>();
	for (const [key, n] of stats.near) if (n >= 3 && n / (n + (stats.far.get(key) ?? 0)) >= 0.8 && stats.centred.has(key)) out.add(key);
	return out;
}

/** The same problem on a ScreenGui the game re-created: the path without the ScreenGui's index, digits in text as #. */
const sameKey = (i: LintIssue) => `${i.rule}|${i.path.replace(/^ScreenGui\[\d+\]/, "ScreenGui")}|${(i.text ?? "").replace(/\d+/g, "#")}|${i.other ? i.other.path.replace(/^ScreenGui\[\d+\]/, "ScreenGui") : ""}`;

/** Lints a session's recorded UI; issues sorted by severity, then screen time. */
export function lintUi(ext: Pick<ExtTimeline, "ui" | "view">, opts: LintOptions = {}): LintResult {
	const device = opts.device ?? "unknown";
	const mobile = MOBILE.has(device);
	// The crosshair, learned over the session: then its box is what must stay clear, and only while it is drawn.
	const stats: FamilyStats = { near: new Map(), far: new Map(), centred: new Set() };
	const o = { memo: newMemo(), stats, minMs: opts.minMs ?? 500, minTextPx: opts.minTextPx ?? 12, minTouchPx: opts.minTouchPx ?? 32, mobile };
	const changes = uiChangeTimes(ext.ui);
	const end = Math.max(opts.duration ?? 0, changes.at(-1) ?? 0, ext.view.at(-1)?.[0] ?? 0);
	// The UI only changes at these moments, so each one stands for the time until the next.
	const times = new Set<number>([0, ...changes, ...ext.view.map((v) => v[0])]);
	const sorted = [...times].filter((t) => t >= 0).sort((a, b) => a - b);
	const open = new Map<string, { hit: Hit; spans: [number, number][]; best: { len: number; at: number; hit: Hit } }>();
	const add = (hit: Hit, t: number, next: number) => {
		{
			const key = `${hit.rule}:${hit.node}:${hit.other ?? ""}`;
			let entry = open.get(key);
			if (!entry) {
				entry = { hit, spans: [], best: { len: 0, at: t, hit } };
				open.set(key, entry);
			}
			const last = entry.spans.at(-1);
			if (last && last[1] >= t) last[1] = next;
			else entry.spans.push([t, next]);
			const span = entry.spans.at(-1) as [number, number];
			if (span[1] - span[0] > entry.best.len) entry.best = { len: span[1] - span[0], at: Math.round((span[0] + span[1]) / 2), hit };
		}
	};
	// One pass over the moments; the centre rule waits for the crosshair, learned over the same pass.
	const centres: { t: number; next: number; c: CentreSample }[] = [];
	for (let k = 0; k < sorted.length; k++) {
		const t = sorted[k] as number;
		const next = sorted[k + 1] ?? Math.max(end, t);
		if (next <= t) continue;
		const { hits, centre } = scan(ext, t, o);
		for (const hit of hits) add(hit, t, next);
		centres.push({ t, next, c: centre });
	}
	const crosshairs = crosshairFamilies(stats);
	for (const { t, next, c } of centres) for (const hit of centreHits(c, crosshairs)) add(hit, t, next);
	const issues: LintIssue[] = [];
	for (const { spans, best } of open.values()) {
		const ms = spans.reduce((s, [a, b]) => s + (b - a), 0);
		if (ms < o.minMs) continue;
		const h = best.hit;
		const issue: LintIssue = {
			rule: h.rule,
			severity: LINT_RULES[h.rule].severity,
			node: h.node,
			path: uiPath(ext.ui, h.node),
			cls: uiPath(ext.ui, h.node).split("/").at(-1)?.replace(/\[\d+\]$/, "") ?? "",
			ms: Math.round(ms),
			spans: spans.slice(0, 20).map(([a, b]) => [Math.round(a), Math.round(b)]),
			at: best.at,
			box: h.box.map(Math.round) as [number, number, number, number],
			viewport: { w: h.view.w, h: h.view.h },
			detail: h.detail,
		};
		if (h.text) issue.text = h.text;
		if (h.other !== undefined) {
			const other = uiAt(ext, best.at).nodes.find((n) => n.i === h.other);
			issue.other = { node: h.other, path: uiPath(ext.ui, h.other), ...(other && isTextClass(other.cls) ? { text: plainText(other.fields).trim().slice(0, 80) } : {}) };
		}
		issues.push(issue);
	}
	// One issue per problem: the same node path and text on a re-created ScreenGui adds its time to the first.
	const merged = new Map<string, LintIssue>();
	for (const i of issues) {
		const key = sameKey(i);
		const known = merged.get(key);
		if (!known) merged.set(key, i);
		else {
			known.ms += i.ms;
			known.spans = [...known.spans, ...i.spans].sort((a, b) => a[0] - b[0]).slice(0, 20);
		}
	}
	issues.length = 0;
	issues.push(...merged.values());
	const rank = { high: 0, medium: 1, low: 2 } as const;
	issues.sort((a, b) => rank[a.severity] - rank[b.severity] || b.ms - a.ms);
	const viewports: LintResult["viewports"] = [];
	for (const v of ext.view) if (!viewports.some((x) => x.w === v[1] && x.h === v[2] && x.inset === v[3])) viewports.push({ w: v[1], h: v[2], inset: v[3] });
	return { device, viewports, samples: sorted.length, issues };
}
