/**
 * Server-side replay frames: the recorded screen of an extended session (plans/36 tt-ext-1) at a moment, as an RGBA
 * image (then PNG), without a browser. What it draws: every visible UI node (backgrounds with corners and gradients,
 * strokes, images from the image store, text in a stand-in font), the screen centre (where a shooter's crosshair sits)
 * and the top bar inset; optionally each node's `i` so an agent can name it, and the click / tap rings near the moment.
 * What it doesn't: the 3D world (the background is flat), rotation, 9-slice, exact fonts. Good enough to see that a
 * bubble covers the crosshair or a button runs off a phone screen; the explorer's Player view stays the faithful one.
 */
import { Canvas, hexRgb, measureText, wrapText, type Clip, type Rgb } from "./canvas.ts";
import type { Rgba } from "./png.ts";
import type { ExtTimeline } from "../recording-ext.ts";
import { isImageClass, isTextClass, plainText, uiAt, type UiNodeAt, type Viewport } from "../recording-ui.ts";

export interface FrameOptions {
	/** Output width cap (px): the frame is scaled down to it, never up. Default 960. */
	maxWidth?: number;
	/** Output height cap (px), default FRAME_MAX_SIDE. A recorded viewport is untrusted (u16 sides): it scales down to fit. */
	maxHeight?: number;
	/** Output pixel cap (W x H), default FRAME_MAX_PIXELS. */
	maxPixels?: number;
	/** Draw each drawn node's `i` on a chip. */
	labels?: boolean;
	/** Mark the screen centre (default true). */
	center?: boolean;
	/** Pointer inputs (x, y 0..1 of the viewport) to ring, with their time; those within 600 ms before `t` are drawn. */
	taps?: { t: number; x: number; y: number }[];
	/** An image store lookup: decoded RGBA for an asset id, or null (a placeholder is drawn). */
	image?: (id: string) => Rgba | null;
	/** Highlight these nodes (an outline), e.g. a lint issue's node. */
	highlight?: number[];
	/** Text at the bottom left (e.g. "t 12.3 s · phone"). */
	caption?: string;
}

export interface TextLayout {
	lines: string[];
	size: number;
	/** Full-screen px of the text's ink box [x0, y0, x1, y1] (estimated with the stand-in font). */
	ink: [number, number, number, number];
	/** Top-left of each line. */
	at: [number, number][];
}

const layouts = new WeakMap<object, Map<string, TextLayout | null>>();

/** How a text node's text lays out in its box (TextScaled shrinks to fit, wrapped wraps, else one line per \n); cached per fields and box. */
export function layoutText(n: UiNodeAt): TextLayout | null {
	let byBox = layouts.get(n.fields);
	if (!byBox) {
		byBox = new Map();
		layouts.set(n.fields, byBox);
	}
	const key = n.box.join(",");
	const known = byBox.get(key);
	if (known !== undefined) return known;
	const out = layoutTextNow(n);
	byBox.set(key, out);
	return out;
}

/** The most characters of a node laid out and drawn. */
const TEXT_MAX = 2000;

function layoutTextNow(n: UiNodeAt): TextLayout | null {
	// a forged recording's text can be 64 KB
	const text = plainText(n.fields).slice(0, TEXT_MAX);
	if (!text.trim()) return null;
	const s = n.fields.textStyle;
	const [x, y, w, h] = n.box;
	let size = Math.max(1, s?.size ?? 14);
	let lines = wrapText(text, size, s?.wrapped ? w : null);
	if (s?.scaled) {
		// the largest size (<= 100, Roblox's cap) whose lines fit the box
		size = Math.min(100, h);
		for (; size > 4; size -= 1) {
			lines = wrapText(text, size, s.wrapped ? w : null);
			if (lines.length * size <= h && Math.max(...lines.map((l) => measureText(l, size))) <= w) break;
		}
	}
	const xAlign = s?.xAlign ?? 1;
	const yAlign = s?.yAlign ?? 1;
	const blockH = lines.length * size;
	const top = yAlign === 0 ? y : yAlign === 2 ? y + h - blockH : y + (h - blockH) / 2;
	const at: [number, number][] = [];
	let x0 = Number.POSITIVE_INFINITY;
	let x1 = Number.NEGATIVE_INFINITY;
	lines.forEach((line, k) => {
		const lw = measureText(line, size);
		const lx = xAlign === 0 ? x : xAlign === 2 ? x + w - lw : x + (w - lw) / 2;
		at.push([lx, top + k * size]);
		if (line.trim()) {
			x0 = Math.min(x0, lx);
			x1 = Math.max(x1, lx + lw);
		}
	});
	if (!Number.isFinite(x0)) return null;
	return { lines, size, ink: [x0, top, x1, top + blockH], at };
}

const lerp = (a: number, b: number, k: number) => a + (b - a) * k;

/** A UIGradient's colour at k (0..1 along its axis). */
function gradientAt(keys: [number, string][], k: number): Rgb {
	if (!keys.length) return [255, 255, 255];
	let prev = keys[0] as [number, string];
	for (const key of keys) {
		if (key[0] >= k) {
			if (key === prev || key[0] === prev[0]) return hexRgb(key[1]);
			const f = (k - prev[0]) / (key[0] - prev[0]);
			const a = hexRgb(prev[1]);
			const b = hexRgb(key[1]);
			return [lerp(a[0], b[0], f), lerp(a[1], b[1], f), lerp(a[2], b[2], f)];
		}
		prev = key;
	}
	return hexRgb(prev[1]);
}

function intersect(a: Clip, b: [number, number, number, number] | null): Clip {
	return b ? [Math.max(a[0], b[0]), Math.max(a[1], b[1]), Math.min(a[2], b[2]), Math.min(a[3], b[3])] : a;
}

/** Draws one node at scale `k` (screen px -> frame px). */
function drawNode(c: Canvas, n: UiNodeAt, k: number, image: FrameOptions["image"]): void {
	if (n.cls === 0) return; // ScreenGui
	const f = n.fields;
	const [bx, by, bw, bh] = n.box;
	const x = bx * k;
	const y = by * k;
	const w = bw * k;
	const h = bh * k;
	if (w <= 0 || h <= 0) return;
	const clip = intersect(c.full, n.clip ? [n.clip[0] * k, n.clip[1] * k, n.clip[2] * k, n.clip[3] * k] : null);
	if (clip[2] <= clip[0] || clip[3] <= clip[1]) return;
	const ga = n.groupAlpha;
	const radius = (f.corner ?? 0) * k;
	if (f.background && f.background.transparency < 1) {
		const base = hexRgb(f.background.color);
		const g = f.gradient;
		let shade: ((u: number, v: number) => Rgb) | undefined;
		if (g?.keys.length) {
			const rad = (g.rotation * Math.PI) / 180;
			const cos = Math.cos(rad);
			const sin = Math.sin(rad);
			shade = (u, v) => {
				const t = Math.max(0, Math.min(1, (u - 0.5) * cos + (v - 0.5) * sin + 0.5));
				const m = gradientAt(g.keys, t);
				return [(base[0] * m[0]) / 255, (base[1] * m[1]) / 255, (base[2] * m[2]) / 255];
			};
		}
		c.fillRect(x, y, w, h, base, (1 - f.background.transparency) * ga, radius, clip, shade);
	}
	if (isImageClass(n.cls) && f.image) {
		const st = f.imageStyle;
		const alpha = (1 - (st?.transparency ?? 0)) * ga;
		const id = /(\d{3,20})/.exec(f.image)?.[1];
		const img = id && image ? image(id) : null;
		if (img) c.drawImage(img, x, y, w, h, hexRgb(st?.color), alpha, radius, clip);
		else if (alpha > 0) {
			// not in the image store (yet): a hatched placeholder, so the agent still sees the node's area
			c.fillRect(x, y, w, h, [120, 120, 140], 0.35 * alpha, radius, clip);
			c.strokeRect(x, y, w, h, [200, 200, 220], 0.6 * alpha, 1, radius, clip);
		}
	}
	if (f.stroke && f.stroke.transparency < 1 && f.stroke.thickness > 0) c.strokeRect(x, y, w, h, hexRgb(f.stroke.color), (1 - f.stroke.transparency) * ga, Math.max(1, f.stroke.thickness * k), radius, clip);
	if (isTextClass(n.cls)) {
		const layout = layoutText(n);
		const s = f.textStyle;
		if (layout && s && s.transparency < 1) {
			const color = hexRgb(s.color);
			const size = layout.size * k;
			const strokeA = (1 - s.strokeTransparency) * (1 - s.transparency) * ga;
			layout.lines.forEach((line, i) => {
				const [lx, ly] = layout.at[i] as [number, number];
				if (strokeA > 0.05) for (const [dx, dy] of [[-1, 0], [1, 0], [0, -1], [0, 1]] as const) c.text(line, lx * k + dx, ly * k + dy, size, hexRgb(s.strokeColor, [0, 0, 0]), strokeA, clip);
				c.text(line, lx * k, ly * k, size, color, (1 - s.transparency) * ga, clip);
			});
		}
	}
}

/** A frame's longest side (px) and its pixels: a forged viewport (w / h are u16 on the wire) can't make a huge canvas. */
export const FRAME_MAX_SIDE = 4096;
export const FRAME_MAX_PIXELS = 2_500_000;
/** Pixel visits per frame (the draw calls' clipped areas, about 20 full overdraws): past it the frame stops drawing nodes. */
const FRAME_WORK_OVERDRAW = 20;
/** A contact sheet's pixels (32 MB as RGBA): its frames are scaled to fit. */
export const SHEET_MAX_PIXELS = 8_000_000;

/** The output size of a `w` x `h` viewport under the caps: the scale `k` and the canvas size (at least 1 x 1). */
export function frameSize(w: number, h: number, opts: Pick<FrameOptions, "maxWidth" | "maxHeight" | "maxPixels"> = {}): { k: number; W: number; H: number } {
	const vw = Number.isFinite(w) && w >= 1 ? w : 1;
	const vh = Number.isFinite(h) && h >= 1 ? h : 1;
	const maxW = Math.max(1, Math.min(opts.maxWidth ?? 960, FRAME_MAX_SIDE));
	const maxH = Math.max(1, Math.min(opts.maxHeight ?? FRAME_MAX_SIDE, FRAME_MAX_SIDE));
	const maxPx = Math.max(1, Math.min(opts.maxPixels ?? FRAME_MAX_PIXELS, FRAME_MAX_PIXELS));
	const k = Math.min(1, maxW / vw, maxH / vh, Math.sqrt(maxPx / (vw * vh)));
	return { k, W: Math.max(1, Math.min(maxW, Math.round(vw * k))), H: Math.max(1, Math.min(maxH, Math.round(vh * k))) };
}

/** The recorded screen at `t` (ms after the replay's start). `truncated`: the frame's draw budget ran out (forged or huge UI). */
export function renderUiFrame(ext: Pick<ExtTimeline, "ui" | "view">, t: number, opts: FrameOptions = {}): { image: Canvas; view: Viewport; drawn: UiNodeAt[]; truncated?: true } {
	const { view, nodes } = uiAt(ext, t);
	const { k, W, H } = frameSize(view.w, view.h, opts);
	const c = new Canvas(W, H, [38, 44, 56]);
	const budget = FRAME_WORK_OVERDRAW * W * H;
	let truncated = false;
	// a faint horizon so the flat background reads as "the world is here"
	c.fillRect(0, H / 2, W, H / 2, [30, 34, 42], 1);
	// the top bar inset (Roblox's buttons live there)
	if (view.inset > 0) c.fillRect(0, 0, W, view.inset * k, [0, 0, 0], 0.35);
	const drawn: UiNodeAt[] = [];
	for (const n of nodes) {
		if (c.work > budget) {
			truncated = true;
			break;
		}
		drawNode(c, n, k, opts.image);
		if (n.cls !== 0) drawn.push(n);
	}
	if (opts.center !== false) {
		const cx = Math.round(W / 2);
		const cy = Math.round(H / 2);
		const r = Math.max(6, Math.round(Math.min(W, H) * 0.03));
		c.strokeRect(cx - r, cy - r, 2 * r, 2 * r, [255, 0, 255], 0.9, 1, r);
		c.fillRect(cx - 1, cy - r - 4, 2, 8, [255, 0, 255], 0.9);
		c.fillRect(cx - 1, cy + r - 4, 2, 8, [255, 0, 255], 0.9);
		c.fillRect(cx - r - 4, cy - 1, 8, 2, [255, 0, 255], 0.9);
		c.fillRect(cx + r - 4, cy - 1, 8, 2, [255, 0, 255], 0.9);
	}
	for (const i of opts.highlight ?? []) {
		const n = drawn.find((d) => d.i === i);
		if (n) c.strokeRect(n.box[0] * k, n.box[1] * k, n.box[2] * k, n.box[3] * k, [255, 60, 60], 1, 2);
	}
	for (const tap of opts.taps ?? []) {
		if (tap.t > t || t - tap.t > 600) continue;
		const r = 10 + ((t - tap.t) / 600) * 10;
		c.strokeRect(tap.x * W - r, tap.y * H - r, 2 * r, 2 * r, [255, 220, 0], 1 - (t - tap.t) / 600, 2, r);
	}
	if (opts.labels) {
		const size = Math.max(9, Math.round(11 * Math.min(1, W / 800)));
		for (const n of drawn) {
			if (n.box[2] * k < 6 || n.box[3] * k < 6) continue;
			c.chip(String(n.i), n.box[0] * k, n.box[1] * k, size, [120, 255, 160]);
		}
	}
	if (opts.caption) c.chip(truncated ? `${opts.caption} · cut` : opts.caption, 4, H - 18, 13, [255, 255, 255]);
	return { image: c, view, drawn, ...(truncated ? { truncated: true as const } : {}) };
}

/** The largest frame each of `frames` cells may be so a sheet stays under SHEET_MAX_PIXELS (width `w` asked). */
export function sheetFrameCaps(frames: number, w: number): { maxWidth: number; maxHeight: number; maxPixels: number } {
	const per = Math.floor(SHEET_MAX_PIXELS / Math.max(1, frames));
	const maxWidth = Math.max(16, Math.min(w, Math.floor(Math.sqrt(per * 4))));
	return { maxWidth, maxHeight: Math.max(16, Math.floor(per / maxWidth)), maxPixels: per };
}

/**
 * Several frames side by side (a contact sheet), each with its time; `cols` across. The cell is the largest frame, so
 * one tall frame would grow every cell: a sheet over `maxPixels` throws (render the frames with sheetFrameCaps).
 */
export function contactSheet(frames: { image: Rgba; label: string }[], cols: number, maxPixels = SHEET_MAX_PIXELS): Canvas {
	const cw = Math.max(1, ...frames.map((f) => f.image.width));
	const ch = Math.max(1, ...frames.map((f) => f.image.height));
	const n = Math.max(1, frames.length);
	const across = Math.max(1, Math.min(cols, n));
	const rows = Math.ceil(n / across);
	const gap = 4;
	const sw = across * (cw + gap) + gap;
	const sh = rows * (ch + gap) + gap;
	if (sw * sh > maxPixels * 1.25) throw new RangeError(`contact sheet ${sw} x ${sh} is over its ${maxPixels} px budget`);
	const sheet = new Canvas(sw, sh, [10, 10, 14]);
	frames.forEach((f, i) => {
		const x = gap + (i % across) * (cw + gap);
		const y = gap + Math.floor(i / across) * (ch + gap);
		sheet.drawImage(f.image, x, y, f.image.width, f.image.height, [255, 255, 255], 1);
		sheet.chip(f.label, x + 3, y + 3, 13, [255, 255, 255]);
	});
	return sheet;
}
