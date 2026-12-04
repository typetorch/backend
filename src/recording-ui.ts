/**
 * The recorded UI (plans/36 tt-ext-1 `extended.ui`) at a moment, on the server: which nodes are alive, their fields at
 * that moment, the draw order, where each sits on the full screen (the top bar inset applied), what clips it, and how
 * transparent its CanvasGroups make it. The same rules as the explorer's web/src/pages/recordings/ui-state.ts (kept in
 * step by hand: the web can't import the server), shared by the frame renderer (src/render/ui-frame.ts) and the UI lint
 * (src/recording-ui-lint.ts).
 */
import type { ExtTimeline, ExtUiFields, ExtUiNode } from "./recording-ext.ts";

export const UI_CLASS_NAMES = ["ScreenGui", "Frame", "TextLabel", "TextButton", "TextBox", "ImageLabel", "ImageButton", "ScrollingFrame", "ViewportFrame", "CanvasGroup", "VideoFrame"] as const;
export const uiClassName = (cls: number): string => UI_CLASS_NAMES[cls] ?? "Frame";
export const isTextClass = (cls: number) => cls === 2 || cls === 3 || cls === 4;
export const isImageClass = (cls: number) => cls === 5 || cls === 6;
export const isButtonClass = (cls: number) => cls === 3 || cls === 6;
/** ScrollingFrame and CanvasGroup always clip their descendants. */
export const alwaysClips = (cls: number) => cls === 7 || cls === 9;

export interface Viewport {
	/** Full screen size (px) and the top bar inset; AbsolutePosition y is measured below the inset. */
	w: number;
	h: number;
	inset: number;
	fov: number;
	fps: number;
}

/** The View record in force at `t` (else the first; else a 16:9 desktop guess). */
export function viewAt(ext: Pick<ExtTimeline, "view">, t: number): Viewport {
	let v = ext.view[0];
	for (const row of ext.view) {
		if (row[0] > t) break;
		v = row;
	}
	if (!v) return { w: 1280, h: 720, inset: 36, fov: 70, fps: 0 };
	return { w: Math.max(1, v[1]), h: Math.max(1, v[2]), inset: v[3], fov: v[4], fps: v[5] };
}

interface Folded {
	node: ExtUiNode;
	times: number[];
	states: ExtUiFields[];
}

const folded = new WeakMap<readonly ExtUiNode[], { list: Folded[]; byI: Map<number, ExtUiNode> }>();

function fold(ui: readonly ExtUiNode[]): { list: Folded[]; byI: Map<number, ExtUiNode> } {
	const known = folded.get(ui);
	if (known) return known;
	const list: Folded[] = [];
	const byI = new Map<number, ExtUiNode>();
	for (const node of ui) {
		byI.set(node.i, node);
		const changes = [...(node.ch ?? [])].sort((a, b) => a[0] - b[0]);
		const times: number[] = [];
		const states: ExtUiFields[] = [node.f];
		let current = node.f;
		for (const [t, change] of changes) {
			current = { ...current, ...change };
			times.push(t);
			states.push(current);
		}
		list.push({ node, times, states });
	}
	const out = { list, byI };
	folded.set(ui, out);
	return out;
}

function lastAtOrBefore(times: readonly number[], t: number): number {
	let lo = 0;
	let hi = times.length - 1;
	let found = -1;
	while (lo <= hi) {
		const mid = (lo + hi) >> 1;
		if ((times[mid] as number) <= t) {
			found = mid;
			lo = mid + 1;
		} else hi = mid - 1;
	}
	return found;
}

/** Every moment the UI changes (node births, deaths, field changes), ascending, unique. */
export function uiChangeTimes(ui: readonly ExtUiNode[]): number[] {
	const set = new Set<number>();
	for (const n of ui) {
		set.add(n.from);
		if (n.to !== null) set.add(n.to);
		for (const [t] of n.ch ?? []) set.add(t);
	}
	return [...set].sort((a, b) => a - b);
}

export interface UiNodeAt {
	i: number;
	cls: number;
	parent: number | null;
	fields: ExtUiFields;
	/** The root ScreenGui's `i` (itself for a ScreenGui). */
	screen: number;
	/** Full-screen px: [x, y, w, h] (the inset added to y). */
	box: [number, number, number, number];
	/** The clipping ancestors' intersection (full-screen px, [x0, y0, x1, y1]), or null. */
	clip: [number, number, number, number] | null;
	/** 1 - the product of the CanvasGroups' opacities above it (and its own). */
	groupAlpha: number;
}

/** The nodes alive at `t`, in draw order (the root ScreenGui's DisplayOrder, the ScreenGui first, then `order`, then `i`). */
export function uiAt(ext: Pick<ExtTimeline, "ui" | "view">, t: number): { view: Viewport; nodes: UiNodeAt[] } {
	const view = viewAt(ext, t);
	const { list } = fold(ext.ui);
	const alive = new Map<number, { i: number; cls: number; parent: number | null; fields: ExtUiFields }>();
	for (const entry of list) {
		const n = entry.node;
		if (n.from > t || (n.to !== null && t >= n.to)) continue;
		const fields = entry.states[lastAtOrBefore(entry.times, t) + 1] as ExtUiFields;
		const parent = fields.parent !== undefined ? fields.parent : n.parent;
		alive.set(n.i, { i: n.i, cls: n.cls, parent, fields });
	}
	const memo = new Map<number, { screen: number; clip: [number, number, number, number] | null; alpha: number }>();
	// `depth` guards a parent cycle (a malformed stream): past 256 levels the chain stops there.
	const up = (i: number, depth: number): { screen: number; clip: [number, number, number, number] | null; alpha: number } => {
		const known = memo.get(i);
		if (known) return known;
		const s = alive.get(i);
		if (!s) return { screen: i, clip: null, alpha: 1 };
		const own = { clip: null as [number, number, number, number] | null, alpha: 1 - (s.fields.group?.transparency ?? 0) };
		let out: { screen: number; clip: [number, number, number, number] | null; alpha: number };
		const parent = s.parent === null ? undefined : alive.get(s.parent);
		if (!parent || depth > 256 || parent.i === s.i) out = { screen: s.i, clip: null, alpha: own.alpha };
		else {
			const p = up(parent.i, depth + 1);
			let clip = p.clip;
			if (parent.cls !== 0 && (parent.fields.clip || alwaysClips(parent.cls)) && parent.fields.rect) {
				const [x, y, w, h] = parent.fields.rect;
				const r: [number, number, number, number] = [x, y + view.inset, x + w, y + view.inset + h];
				clip = clip ? [Math.max(clip[0], r[0]), Math.max(clip[1], r[1]), Math.min(clip[2], r[2]), Math.min(clip[3], r[3])] : r;
			}
			out = { screen: p.screen, clip, alpha: p.alpha * own.alpha };
		}
		memo.set(i, out);
		return out;
	};
	const nodes: UiNodeAt[] = [];
	for (const s of alive.values()) {
		const u = up(s.i, 0);
		const [x, y, w, h] = s.fields.rect ?? [0, 0, 0, 0];
		nodes.push({ ...s, screen: u.screen, box: [x, y + view.inset, w, h], clip: u.clip, groupAlpha: u.alpha });
	}
	const key = (n: UiNodeAt): [number, number, number, number] => [alive.get(n.screen)?.fields.order ?? 0, n.screen, n.i === n.screen ? 0 : 1, n.fields.order ?? 0];
	nodes.sort((a, b) => {
		const ka = key(a);
		const kb = key(b);
		for (let k = 0; k < 4; k++) if (ka[k] !== kb[k]) return (ka[k] as number) - (kb[k] as number);
		return a.i - b.i;
	});
	return { view, nodes };
}

/**
 * A readable path: each node's Name when the recording has it (framework 0.7.6: "HUD/Crosshair/Dot"), else its class and
 * index among same-class siblings, 1-based ("ScreenGui[2]/Frame[1]"). Named nodes take no index: a ScreenGui the game
 * re-creates keeps its path.
 */
const paths = new WeakMap<readonly ExtUiNode[], Map<number, string>>();

export function uiPath(ui: readonly ExtUiNode[], i: number): string {
	let known = paths.get(ui);
	if (!known) {
		known = new Map();
		paths.set(ui, known);
	}
	const hit = known.get(i);
	if (hit !== undefined) return hit;
	const out = uiPathNow(ui, i);
	known.set(i, out);
	return out;
}

/** Same-class siblings by parent, built once per `ui`. */
const siblingsOf = new WeakMap<readonly ExtUiNode[], Map<string, number[]>>();

/** A node's recorded Name (framework 0.7.6), from its first fields or a later change; "/" kept out of paths. */
export function nameOf(node: ExtUiNode): string | undefined {
	let name = node.f.name;
	for (const [, change] of node.ch ?? []) if (change.name) name = change.name;
	return name ? name.replace(/\//g, "∕") : undefined;
}

function uiPathNow(ui: readonly ExtUiNode[], i: number): string {
	let sib = siblingsOf.get(ui);
	if (!sib) {
		sib = new Map();
		for (const n of [...ui].sort((a, b) => a.i - b.i)) {
			const key = `${n.parent}|${n.cls}`;
			const list = sib.get(key);
			if (list) list.push(n.i);
			else sib.set(key, [n.i]);
		}
		siblingsOf.set(ui, sib);
	}
	const { byI } = fold(ui);
	const parts: string[] = [];
	const seen = new Set<number>();
	let node = byI.get(i);
	while (node && !seen.has(node.i)) {
		seen.add(node.i);
		const current = node;
		const name = nameOf(current);
		if (name) parts.unshift(name);
		else {
			const siblings = sib.get(`${current.parent}|${current.cls}`) ?? [current.i];
			parts.unshift(`${uiClassName(current.cls)}[${siblings.indexOf(current.i) + 1}]`);
		}
		node = current.parent === null ? undefined : byI.get(current.parent);
	}
	return parts.join("/");
}

/** Roblox rich text without its tags (entities decoded, <br /> as a newline). */
export function plainText(fields: ExtUiFields): string {
	const text = fields.text ?? "";
	if (!fields.textStyle?.rich) return text;
	return text
		.replace(/<\s*br\s*\/?\s*>/gi, "\n")
		.replace(/<[^<>]*>/g, "")
		.replace(/&(lt|gt|amp|quot|apos);/g, (_, n: string) => ({ lt: "<", gt: ">", amp: "&", quot: '"', apos: "'" })[n] as string);
}

/** The visible part of a node's box (its clip applied), or null when nothing of it shows. */
export function visibleBox(n: Pick<UiNodeAt, "box" | "clip">): [number, number, number, number] | null {
	let [x0, y0] = n.box;
	let x1 = n.box[0] + n.box[2];
	let y1 = n.box[1] + n.box[3];
	if (n.clip) {
		x0 = Math.max(x0, n.clip[0]);
		y0 = Math.max(y0, n.clip[1]);
		x1 = Math.min(x1, n.clip[2]);
		y1 = Math.min(y1, n.clip[3]);
	}
	return x1 > x0 && y1 > y0 ? [x0, y0, x1, y1] : null;
}
