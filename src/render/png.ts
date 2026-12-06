/**
 * PNG without dependencies: an RGBA canvas encoder (node:zlib) and a small decoder for the image store's PNGs (8-bit
 * grey, RGB, palette (+tRNS), grey+alpha, RGBA; no interlace). Used by the server-side replay frames (src/render/ui-frame.ts),
 * so an agent can see a recorded screen without a browser.
 */
import { deflateSync, inflateSync } from "node:zlib";

export interface Rgba {
	width: number;
	height: number;
	/** width * height * 4 bytes, row-major, straight (not premultiplied) alpha. */
	data: Uint8Array;
}

const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);

const CRC_TABLE = (() => {
	const table = new Uint32Array(256);
	for (let n = 0; n < 256; n++) {
		let c = n;
		for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
		table[n] = c >>> 0;
	}
	return table;
})();

function crc32(bytes: Uint8Array, start = 0, end = bytes.length): number {
	let c = 0xffffffff;
	for (let i = start; i < end; i++) c = (CRC_TABLE[(c ^ (bytes[i] as number)) & 0xff] as number) ^ (c >>> 8);
	return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, body: Uint8Array): Uint8Array {
	const out = new Uint8Array(12 + body.length);
	const view = new DataView(out.buffer);
	view.setUint32(0, body.length);
	for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
	out.set(body, 8);
	view.setUint32(8 + body.length, crc32(out, 4, 8 + body.length));
	return out;
}

/** An RGBA image as PNG (filter 0 rows: canvases are flat colour mostly, deflate does the work). */
export function encodePng(image: Rgba): Uint8Array {
	const { width, height, data } = image;
	const raw = new Uint8Array((width * 4 + 1) * height);
	for (let y = 0; y < height; y++) raw.set(data.subarray(y * width * 4, (y + 1) * width * 4), y * (width * 4 + 1) + 1);
	const ihdr = new Uint8Array(13);
	const v = new DataView(ihdr.buffer);
	v.setUint32(0, width);
	v.setUint32(4, height);
	ihdr[8] = 8; // bit depth
	ihdr[9] = 6; // RGBA
	const parts = [SIGNATURE, chunk("IHDR", ihdr), chunk("IDAT", new Uint8Array(deflateSync(raw, { level: 6 }))), chunk("IEND", new Uint8Array(0))];
	const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
	let at = 0;
	for (const p of parts) {
		out.set(p, at);
		at += p.length;
	}
	return out;
}

/** Most pixels a decoded image may have (the store's thumbnails are 700 x 700): 4 M px, 16 MB as RGBA. */
const MAX_PIXELS = 2048 * 2048;

/** A PNG as RGBA, or null when it is not one this decoder reads (16-bit, interlaced, malformed). */
export function decodePng(bytes: Uint8Array): Rgba | null {
	try {
		for (let i = 0; i < 8; i++) if (bytes[i] !== SIGNATURE[i]) return null;
		const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
		let at = 8;
		let width = 0;
		let height = 0;
		let depth = 0;
		let type = 0;
		let interlace = 0;
		let palette: Uint8Array | null = null;
		let trns: Uint8Array | null = null;
		const idat: Uint8Array[] = [];
		while (at + 8 <= bytes.length) {
			const len = view.getUint32(at);
			const name = String.fromCharCode(bytes[at + 4] as number, bytes[at + 5] as number, bytes[at + 6] as number, bytes[at + 7] as number);
			const body = bytes.subarray(at + 8, at + 8 + len);
			if (name === "IHDR") {
				width = view.getUint32(at + 8);
				height = view.getUint32(at + 12);
				depth = body[8] as number;
				type = body[9] as number;
				interlace = body[12] as number;
			} else if (name === "PLTE") palette = body;
			else if (name === "tRNS") trns = body;
			else if (name === "IDAT") idat.push(body);
			else if (name === "IEND") break;
			at += 12 + len;
		}
		if (!width || !height || width * height > MAX_PIXELS || depth !== 8 || interlace !== 0) return null;
		const channels = ({ 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 } as Record<number, number>)[type];
		if (!channels || (type === 3 && !palette)) return null;
		const joined = new Uint8Array(idat.reduce((n, p) => n + p.length, 0));
		let o = 0;
		for (const p of idat) {
			joined.set(p, o);
			o += p.length;
		}
		const stride = width * channels;
		// The header's size bounds the inflate (a small crafted IDAT can't expand past what the image needs); over it throws.
		const raw = new Uint8Array(inflateSync(joined, { maxOutputLength: (stride + 1) * height }));
		if (raw.length < (stride + 1) * height) return null;
		const pixels = new Uint8Array(stride * height);
		for (let y = 0; y < height; y++) {
			const filter = raw[y * (stride + 1)] as number;
			const src = y * (stride + 1) + 1;
			const dst = y * stride;
			for (let x = 0; x < stride; x++) {
				const r = raw[src + x] as number;
				const a = x >= channels ? (pixels[dst + x - channels] as number) : 0;
				const b = y > 0 ? (pixels[dst - stride + x] as number) : 0;
				const c = y > 0 && x >= channels ? (pixels[dst - stride + x - channels] as number) : 0;
				let value: number;
				if (filter === 0) value = r;
				else if (filter === 1) value = r + a;
				else if (filter === 2) value = r + b;
				else if (filter === 3) value = r + ((a + b) >> 1);
				else if (filter === 4) {
					const p = a + b - c;
					const pa = Math.abs(p - a);
					const pb = Math.abs(p - b);
					const pc = Math.abs(p - c);
					value = r + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c);
				} else return null;
				pixels[dst + x] = value & 0xff;
			}
		}
		const data = new Uint8Array(width * height * 4);
		for (let i = 0, p = 0; i < width * height; i++, p += channels) {
			const d = i * 4;
			if (type === 6) {
				data[d] = pixels[p] as number;
				data[d + 1] = pixels[p + 1] as number;
				data[d + 2] = pixels[p + 2] as number;
				data[d + 3] = pixels[p + 3] as number;
			} else if (type === 2) {
				data[d] = pixels[p] as number;
				data[d + 1] = pixels[p + 1] as number;
				data[d + 2] = pixels[p + 2] as number;
				const t = trns && trns.length >= 6 && pixels[p] === trns[1] && pixels[p + 1] === trns[3] && pixels[p + 2] === trns[5];
				data[d + 3] = t ? 0 : 255;
			} else if (type === 3) {
				const k = pixels[p] as number;
				const pal = palette as Uint8Array;
				data[d] = pal[k * 3] ?? 0;
				data[d + 1] = pal[k * 3 + 1] ?? 0;
				data[d + 2] = pal[k * 3 + 2] ?? 0;
				data[d + 3] = trns && k < trns.length ? (trns[k] as number) : 255;
			} else {
				const g = pixels[p] as number;
				data[d] = g;
				data[d + 1] = g;
				data[d + 2] = g;
				data[d + 3] = type === 4 ? (pixels[p + 1] as number) : trns && trns.length >= 2 && g === trns[1] ? 0 : 255;
			}
		}
		return { width, height, data };
	} catch {
		return null;
	}
}
