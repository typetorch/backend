/**
 * A tiny software canvas for server-side replay frames: rounded rects, strokes, images (stretched, tinted) and text from
 * the embedded bitmap font (src/render/font-data.ts). Straight alpha, source-over, every draw clipped to a rect.
 * Approximate on purpose: it shows where things are and what they say, not Roblox's exact pixels.
 */
import { FONT_ASCENT, FONT_BLOB, FONT_GLYPHS, FONT_HEIGHT } from "./font-data.ts";
import type { Rgba } from "./png.ts";

export type Rgb = [number, number, number];
/** [x0, y0, x1, y1], x1 / y1 exclusive. */
export type Clip = [number, number, number, number];

export function hexRgb(hex: string | undefined, fallback: Rgb = [255, 255, 255]): Rgb {
	const m = /^#?([0-9a-f]{6})$/i.exec(hex ?? "");
	if (!m) return fallback;
	const n = Number.parseInt(m[1] as string, 16);
	return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

const glyphs = new Map<number, { adv: number; off: number }>();
for (const [code, adv, off] of FONT_GLYPHS) glyphs.set(code, { adv, off });
const blob = Buffer.from(FONT_BLOB, "base64");
const FALLBACK = glyphs.get(63) as { adv: number; off: number }; // "?"

const SPACE = glyphs.get(32) as { adv: number; off: number };
/** Zero-width characters, and the narrow spaces letter-spaced titles use (U+2009 thin, U+200A hair, ...). */
const ZERO = { adv: 0, off: SPACE.off };
const NARROW = { adv: Math.max(1, Math.round(SPACE.adv / 3)), off: SPACE.off };

/** ASCII stand-ins for letters the font lacks; other spaces as spaces. */
function glyphOf(ch: string): { adv: number; off: number } {
	const code = ch.codePointAt(0) ?? 63;
	const g = glyphs.get(code);
	if (g) return g;
	if (code === 0x200b || code === 0x200c || code === 0x200d || code === 0x2060 || code === 0xfeff) return ZERO;
	if (code === 0x2009 || code === 0x200a || code === 0x202f || code === 0x2006 || code === 0x2005) return NARROW;
	if (/\s/u.test(ch)) return SPACE;
	const plain = ch.normalize("NFD").replace(/[̀-ͯ]/g, "");
	return glyphs.get(plain.codePointAt(0) ?? 63) ?? FALLBACK;
}

/** The width of `text` at `size` px (one line). */
export function measureText(text: string, size: number): number {
	let w = 0;
	for (const ch of text) w += glyphOf(ch).adv;
	return (w * size) / FONT_HEIGHT;
}

/** Lines of `text` wrapped to `width` at `size` (words, then characters for a word longer than a line). */
export function wrapText(text: string, size: number, width: number | null): string[] {
	const out: string[] = [];
	for (const para of text.split("\n")) {
		if (width === null) {
			out.push(para);
			continue;
		}
		// widths add up as the line grows (measuring it again for every word or character is quadratic)
		let line = "";
		let lineW = 0;
		for (const word of para.split(/(\s+)/)) {
			if (!word) continue;
			const wordW = measureText(word, size);
			const fits = lineW + wordW <= width;
			if (!fits && !line) {
				// a word longer than the line: break it
				let part = "";
				let partW = 0;
				for (const ch of word) {
					const w = measureText(ch, size);
					if (part && partW + w > width) {
						out.push(part);
						part = "";
						partW = 0;
					}
					part += ch;
					partW += w;
				}
				line = part;
				lineW = partW;
			} else if (fits || !line.trim()) {
				line += word;
				lineW += wordW;
			} else {
				out.push(line.trimEnd());
				const blank = /^\s+$/.test(word);
				line = blank ? "" : word;
				lineW = blank ? 0 : wordW;
			}
		}
		out.push(line.trimEnd());
	}
	return out;
}

/** The largest canvas this module makes (px): 40 M (160 MB as RGBA). Callers budget well under it; this is the backstop. */
export const CANVAS_MAX_PIXELS = 40_000_000;

export class Canvas implements Rgba {
	readonly data: Uint8Array;
	/** Pixels the draw calls visited so far (their clipped areas): a frame stops drawing past its budget. */
	work = 0;
	constructor(
		readonly width: number,
		readonly height: number,
		background: Rgb = [24, 28, 36],
	) {
		if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 || width * height > CANVAS_MAX_PIXELS) throw new RangeError(`canvas ${width} x ${height} is over the ${CANVAS_MAX_PIXELS} px limit`);
		this.data = new Uint8Array(width * height * 4);
		for (let i = 0; i < width * height; i++) {
			this.data[i * 4] = background[0];
			this.data[i * 4 + 1] = background[1];
			this.data[i * 4 + 2] = background[2];
			this.data[i * 4 + 3] = 255;
		}
	}

	get full(): Clip {
		return [0, 0, this.width, this.height];
	}

	/** Blend one pixel (alpha 0..1). */
	blend(x: number, y: number, c: Rgb, alpha: number): void {
		if (alpha <= 0 || x < 0 || y < 0 || x >= this.width || y >= this.height) return;
		const i = (y * this.width + x) * 4;
		const a = Math.min(1, alpha);
		const d = this.data;
		d[i] = (d[i] as number) + (c[0] - (d[i] as number)) * a;
		d[i + 1] = (d[i + 1] as number) + (c[1] - (d[i + 1] as number)) * a;
		d[i + 2] = (d[i + 2] as number) + (c[2] - (d[i + 2] as number)) * a;
	}

	private bounds(x: number, y: number, w: number, h: number, clip: Clip): [number, number, number, number] {
		const out: [number, number, number, number] = [Math.max(Math.floor(x), clip[0], 0), Math.max(Math.floor(y), clip[1], 0), Math.min(Math.ceil(x + w), clip[2], this.width), Math.min(Math.ceil(y + h), clip[3], this.height)];
		if (out[2] > out[0] && out[3] > out[1]) this.work += (out[2] - out[0]) * (out[3] - out[1]);
		return out;
	}

	/** Coverage of pixel (px, py) by a rect with corner radius r (anti-aliased corners). */
	private static cover(px: number, py: number, x: number, y: number, w: number, h: number, r: number): number {
		const cx = px + 0.5;
		const cy = py + 0.5;
		let edge = Math.min(cx - x, x + w - cx, cy - y, y + h - cy) + 0.5;
		if (r > 0) {
			const dx = cx < x + r ? x + r - cx : cx > x + w - r ? cx - (x + w - r) : 0;
			const dy = cy < y + r ? y + r - cy : cy > y + h - r ? cy - (y + h - r) : 0;
			if (dx > 0 && dy > 0) edge = Math.min(edge, r - Math.hypot(dx, dy) + 0.5);
		}
		return Math.max(0, Math.min(1, edge));
	}

	fillRect(x: number, y: number, w: number, h: number, c: Rgb, alpha: number, radius = 0, clip: Clip = this.full, shade?: (u: number, v: number) => Rgb): void {
		if (alpha <= 0 || w <= 0 || h <= 0) return;
		const r = Math.min(radius, w / 2, h / 2);
		const [x0, y0, x1, y1] = this.bounds(x, y, w, h, clip);
		for (let py = y0; py < y1; py++)
			for (let px = x0; px < x1; px++) {
				const cov = Canvas.cover(px, py, x, y, w, h, r);
				if (cov > 0) this.blend(px, py, shade ? shade((px + 0.5 - x) / w, (py + 0.5 - y) / h) : c, alpha * cov);
			}
	}

	strokeRect(x: number, y: number, w: number, h: number, c: Rgb, alpha: number, thickness: number, radius = 0, clip: Clip = this.full): void {
		if (alpha <= 0 || thickness <= 0) return;
		const t = thickness;
		const ro = Math.min(radius + t, (w + 2 * t) / 2, (h + 2 * t) / 2);
		const ri = Math.max(0, Math.min(radius, w / 2, h / 2));
		const [x0, y0, x1, y1] = this.bounds(x - t, y - t, w + 2 * t, h + 2 * t, clip);
		for (let py = y0; py < y1; py++)
			for (let px = x0; px < x1; px++) {
				const cov = Canvas.cover(px, py, x - t, y - t, w + 2 * t, h + 2 * t, ro) - Canvas.cover(px, py, x, y, w, h, ri);
				if (cov > 0) this.blend(px, py, c, alpha * cov);
			}
	}

	/** An image stretched into the rect (nearest sample; `src` a sub-rect of it), multiplied by `tint`. */
	drawImage(img: Rgba, x: number, y: number, w: number, h: number, tint: Rgb, alpha: number, radius = 0, clip: Clip = this.full, src?: [number, number, number, number]): void {
		if (alpha <= 0 || w <= 0 || h <= 0) return;
		const [sx, sy, sw, sh] = src ?? [0, 0, img.width, img.height];
		const r = Math.min(radius, w / 2, h / 2);
		const [x0, y0, x1, y1] = this.bounds(x, y, w, h, clip);
		for (let py = y0; py < y1; py++) {
			const iy = Math.min(img.height - 1, Math.max(0, Math.floor(sy + ((py + 0.5 - y) / h) * sh)));
			for (let px = x0; px < x1; px++) {
				const ix = Math.min(img.width - 1, Math.max(0, Math.floor(sx + ((px + 0.5 - x) / w) * sw)));
				const k = (iy * img.width + ix) * 4;
				const a = ((img.data[k + 3] as number) / 255) * alpha * (r > 0 ? Canvas.cover(px, py, x, y, w, h, r) : 1);
				if (a <= 0) continue;
				this.blend(px, py, [((img.data[k] as number) * tint[0]) / 255, ((img.data[k + 1] as number) * tint[1]) / 255, ((img.data[k + 2] as number) * tint[2]) / 255], a);
			}
		}
	}

	/** One line of text with its top-left at (x, y), `size` px tall. Returns the advance. */
	text(line: string, x: number, y: number, size: number, c: Rgb, alpha: number, clip: Clip = this.full): number {
		const scale = size / FONT_HEIGHT;
		let pen = x;
		for (const ch of line) {
			const g = glyphOf(ch);
			const gw = g.adv * scale;
			if (g.adv === 0 || g === NARROW) {
				pen += gw;
				continue;
			}
			const [x0, y0, x1, y1] = this.bounds(pen, y, gw, size, clip);
			for (let py = y0; py < y1; py++) {
				const gy = Math.max(0, Math.min(FONT_HEIGHT - 1, Math.floor((py + 0.5 - y) / scale)));
				for (let px = x0; px < x1; px++) {
					const gx = Math.max(0, Math.min(g.adv - 1, Math.floor((px + 0.5 - pen) / scale)));
					const n = gy * g.adv + gx;
					const byte = blob[g.off + (n >> 1)] as number;
					const v = n & 1 ? byte & 15 : byte >> 4;
					if (v) this.blend(px, py, c, (v / 15) * alpha);
				}
			}
			pen += gw;
		}
		return pen - x;
	}

	/** A label on a dark chip (for node ids and notes on the frame). */
	chip(label: string, x: number, y: number, size: number, fg: Rgb, bg: Rgb = [0, 0, 0]): void {
		const w = measureText(label, size) + 4;
		const cx = Math.max(0, Math.min(this.width - w, x));
		const cy = Math.max(0, Math.min(this.height - size - 2, y));
		this.fillRect(cx, cy, w, size + 2, bg, 0.75, 2);
		this.text(label, cx + 2, cy + 1, size, fg, 1);
	}
}

export { FONT_ASCENT, FONT_HEIGHT };
