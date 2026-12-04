/**
 * Replays for agents: what a person sees by watching a recording, as images and findings an LLM agent can read, over
 * plain routes and an MCP server (every signed-in role; read-only).
 *
 *   GET  /v1/recordings/<sid>/frame.png    the recorded screen at `t` (ms after the start, or 12.5s): the UI as drawn
 *                                           by src/render/ui-frame.ts, the screen centre, taps; `labels=1` numbers the
 *                                           nodes, `highlight=3,7` outlines some, `w` caps the width (960)
 *   GET  /v1/recordings/<sid>/sheet.png    a contact sheet: a frame every `every` ms (default: 24 across the session)
 *   GET  /v1/recordings/<sid>/ui           the UI tree at `t` as JSON (i, path, class, box, text, colours)
 *   GET  /v1/recordings/<sid>/ui-lint      the UI lint (src/recording-ui-lint.ts) of one extended session
 *   GET  /v1/recordings/<sid>/summary      one session in a page: device, viewport, maps, a timeline of inputs, screens and
 *                                           events, fps, AFK, the lint's counts
 *   GET  /v1/recordings/ui-lint            the lint over the latest extended sessions (`days`, `dev`, `limit` <= 25),
 *                                           grouped by rule, node path and text, with an example session and moment
 *   POST /v1/mcp                           MCP (Streamable HTTP, JSON answers, no SSE): the same as tools, plus the
 *                                           logical queries (list_queries, run_query)
 *
 * Every route takes `days` (how far back to look for the session, default 30) or `from` / `to`. A frame is only as good
 * as the extended recording: sessions without tt-ext-1 rows have no UI (the routes say so).
 */
import { encodePng, decodePng, type Rgba } from "../render/png.ts";
import { contactSheet, layoutText, renderUiFrame } from "../render/ui-frame.ts";
import { LINT_RULES, lintUi, type LintIssue, type LintResult } from "../recording-ui-lint.ts";
import { isTextClass, plainText, uiAt, uiClassName, uiPath, visibleBox } from "../recording-ui.ts";
import type { ReplayResult } from "../queries/recordings.ts";
import { DEVICES } from "../schema.ts";
import { PACKAGE } from "../version.ts";

const DAY_MS = 86_400_000;
const SID = /^[A-Za-z0-9_-]{1,64}$/;

export interface AgentReplayDeps {
	/** Runs a logical query as POST /v1/query/<name> would (validation, identities): the parsed `{ result }` or an error. */
	query(name: string, filters: Record<string, unknown>, options: Record<string, unknown>): Promise<{ ok: true; result: unknown } | { ok: false; status: number; error: string }>;
	/** The logical queries: name, summary, default days. */
	queries(): { name: string; summary: string; defaultDays: number }[];
	/** An image store PNG by asset id (null: not stored yet, or not a PNG). */
	imageBytes(id: string): Uint8Array | null;
	now(): number;
}

export const isAgentReplayPath = (path: string): boolean => path === "/v1/mcp" || path === "/v1/recordings/ui-lint" || /^\/v1\/recordings\/[^/]+\/(frame\.png|sheet\.png|ui|ui-lint|summary)$/.test(path);

class HttpError extends Error {
	constructor(
		readonly status: number,
		message: string,
	) {
		super(message);
	}
}

const json = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
const png = (bytes: Uint8Array): Response => new Response(bytes, { status: 200, headers: { "content-type": "image/png", "cache-control": "private, max-age=60" } });

/** `t` as ms: a number (ms), "12.5s", "1:05" (m:ss) or "90000ms". */
export function parseMoment(value: unknown, fallback = 0): number {
	if (value === undefined || value === null || value === "") return fallback;
	if (typeof value === "number" && Number.isFinite(value)) return Math.max(0, Math.round(value));
	const s = String(value).trim();
	let m = /^(\d+(?:\.\d+)?)\s*s$/i.exec(s);
	if (m) return Math.round(Number(m[1]) * 1000);
	m = /^(\d+):(\d{1,2}(?:\.\d+)?)$/.exec(s);
	if (m) return Math.round((Number(m[1]) * 60 + Number(m[2])) * 1000);
	m = /^(\d+(?:\.\d+)?)\s*(ms)?$/i.exec(s);
	if (m) return Math.round(Number(m[1]));
	throw new HttpError(400, `t must be ms, "12.5s" or "m:ss" (got ${JSON.stringify(s.slice(0, 20))})`);
}

function intIn(value: unknown, name: string, min: number, max: number, fallback: number): number {
	if (value === undefined || value === null || value === "") return fallback;
	const n = Number(value);
	if (!Number.isFinite(n)) throw new HttpError(400, `${name} must be a number`);
	return Math.max(min, Math.min(max, Math.round(n)));
}

const secs = (ms: number) => `${(ms / 1000).toFixed(1)}s`;

export function createAgentReplays(deps: AgentReplayDeps) {
	// A few replays and decoded images, so an agent stepping through one session doesn't decode it every call.
	const replays = new Map<string, { at: number; value: ReplayResult }>();
	const images = new Map<string, Rgba | null>();

	function rangeOf(input: Record<string, unknown>): Record<string, unknown> {
		if (input.from !== undefined || input.to !== undefined) return { ...(input.from !== undefined ? { from: input.from } : {}), ...(input.to !== undefined ? { to: input.to } : {}) };
		const days = intIn(input.days, "days", 1, 400, 30);
		return { from: new Date(deps.now() - days * DAY_MS).toISOString() };
	}

	async function run(name: string, filters: Record<string, unknown>, options: Record<string, unknown>): Promise<unknown> {
		const answer = await deps.query(name, filters, options);
		if (!answer.ok) throw new HttpError(answer.status, answer.error);
		return answer.result;
	}

	async function replay(sid: string, input: Record<string, unknown>): Promise<ReplayResult> {
		if (!SID.test(sid)) throw new HttpError(400, "sid must be 1-64 characters [A-Za-z0-9_-]");
		const filters = rangeOf(input);
		const key = `${sid}|${JSON.stringify(filters)}`;
		const known = replays.get(key);
		if (known && deps.now() - known.at < 60_000) return known.value;
		const value = (await run("recording-replay", filters, { sid })) as ReplayResult;
		if (!value.found) throw new HttpError(404, `no recording of session ${sid} in that range (try a larger days)`);
		replays.set(key, { at: deps.now(), value });
		while (replays.size > 8) replays.delete(replays.keys().next().value as string);
		return value;
	}

	function extOf(r: ReplayResult): NonNullable<ReplayResult["extended"]> {
		if (!r.extended) throw new HttpError(409, `session ${r.sid} has no extended recording (no tt-ext-1 rows): no UI to draw. recording-sessions marks the ones that do (extended: true)`);
		return r.extended;
	}

	function image(id: string): Rgba | null {
		if (images.has(id)) return images.get(id) ?? null;
		const bytes = deps.imageBytes(id);
		const decoded = bytes ? decodePng(bytes) : null;
		// a miss is not kept: the store may have it on the next call
		if (decoded) {
			images.set(id, decoded);
			while (images.size > 300) images.delete(images.keys().next().value as string);
		}
		return decoded;
	}

	const tapsOf = (r: ReplayResult) => (r.inputs ?? []).flatMap((i) => (typeof i.x === "number" && typeof i.y === "number" ? [{ t: i.t, x: i.x, y: i.y }] : []));

	async function frame(sid: string, input: Record<string, unknown>): Promise<{ png: Uint8Array; t: number; nodes: ReturnType<typeof nodesAt> }> {
		const r = await replay(sid, input);
		const ext = extOf(r);
		const t = Math.min(parseMoment(input.t), r.duration ?? Number.MAX_SAFE_INTEGER);
		const highlight = String(input.highlight ?? "")
			.split(",")
			.map(Number)
			.filter((n) => Number.isInteger(n) && n >= 0);
		const { image: canvas } = renderUiFrame(ext, t, {
			maxWidth: intIn(input.w ?? input.width, "w", 160, 1920, 960),
			labels: input.labels === true || input.labels === "1" || input.labels === "true",
			highlight,
			taps: tapsOf(r),
			image,
			caption: `${secs(t)} · ${r.dev ?? "?"}`,
		});
		return { png: encodePng(canvas), t, nodes: nodesAt(r, t) };
	}

	function nodesAt(r: ReplayResult, t: number) {
		const ext = extOf(r);
		const { view, nodes } = uiAt(ext, t);
		return {
			t,
			viewport: { w: view.w, h: view.h, inset: view.inset },
			nodes: nodes
				.filter((n) => n.cls !== 0 && visibleBox(n))
				.map((n) => {
					const f = n.fields;
					const out: Record<string, unknown> = { i: n.i, cls: uiClassName(n.cls), path: uiPath(ext.ui, n.i), box: n.box.map(Math.round) };
					if (isTextClass(n.cls)) {
						const text = plainText(f).trim();
						if (text) out.text = text.slice(0, 120);
						const layout = layoutText(n);
						if (layout) out.textPx = Math.round(layout.size);
					}
					if (f.image) out.image = f.image;
					if (f.background && f.background.transparency < 1) out.bg = `${f.background.color}${f.background.transparency ? ` @${Math.round((1 - f.background.transparency) * 100)}%` : ""}`;
					if (n.groupAlpha < 1) out.alpha = Math.round(n.groupAlpha * 100) / 100;
					return out;
				}),
		};
	}

	async function sheet(sid: string, input: Record<string, unknown>): Promise<{ png: Uint8Array; times: number[] }> {
		const r = await replay(sid, input);
		const ext = extOf(r);
		const duration = r.duration ?? 0;
		const from = Math.min(parseMoment(input.from_t ?? input.fromT), duration);
		const to = Math.max(from, Math.min(parseMoment(input.to_t ?? input.toT, duration), duration));
		const max = intIn(input.frames, "frames", 1, 48, 24);
		const every = Math.max(250, input.every !== undefined ? parseMoment(input.every) : Math.ceil((to - from) / max) || 1000);
		const times: number[] = [];
		for (let t = from; t <= to && times.length < max; t += every) times.push(t);
		const cols = intIn(input.cols, "cols", 1, 8, 4);
		const width = intIn(input.w ?? input.width, "w", 120, 640, 320);
		const frames = times.map((t) => ({ image: renderUiFrame(ext, t, { maxWidth: width, image, taps: tapsOf(r) }).image, label: secs(t) }));
		return { png: encodePng(contactSheet(frames, cols)), times };
	}

	// Lint results by session and its size (a finished session never changes; one still being written grows).
	const lints = new Map<string, LintResult>();
	async function lint(sid: string, input: Record<string, unknown>): Promise<LintResult & { sid: string }> {
		const r = await replay(sid, input);
		const ext = extOf(r);
		const key = `${sid}|${ext.chunks}|${r.duration ?? 0}`;
		let result = lints.get(key);
		if (!result) {
			result = lintUi(ext, { device: r.dev ?? "unknown", duration: r.duration ?? 0 });
			lints.set(key, result);
			while (lints.size > 200) lints.delete(lints.keys().next().value as string);
		}
		return { sid, ...result };
	}

	async function summary(sid: string, input: Record<string, unknown>): Promise<Record<string, unknown>> {
		const r = await replay(sid, input);
		const lines: string[] = [];
		for (const m of r.maps ?? []) lines.push(`${secs(m.t)} map ${m.map}`);
		for (const i of r.inputs ?? []) {
			if (i.type === "hover" || i.type === "scroll" || i.type === "key" || i.type === "pad" || i.type === "stick_stop") continue;
			lines.push(`${secs(i.t)} ${i.type}${i.target ? ` ${i.target}` : ""}${typeof i.x === "number" && typeof i.y === "number" ? ` @${i.x.toFixed(2)},${i.y.toFixed(2)}` : ""}${i.processed ? " (UI)" : ""}`);
		}
		for (const e of r.events ?? []) if (e.kind !== "recording_meta") lines.push(`${secs(e.t)} event ${e.kind}:${e.name}${e.props ? ` ${JSON.stringify(e.props).slice(0, 120)}` : ""}`);
		for (const s of r.signals ?? []) lines.push(`${secs(s.t)} signal ${s.kind}${s.target ? ` ${s.target}` : ""}${s.zone ? ` in ${s.zone}` : ""}`);
		const timeline = lines.sort((a, b) => Number.parseFloat(a) - Number.parseFloat(b));
		const fps = (r.extended?.view.length ? r.extended.view.map((v) => v[5]) : (r.fps ?? []).map((f) => f[1])).filter((v) => v > 0).sort((a, b) => a - b);
		const out: Record<string, unknown> = {
			sid: r.sid,
			dev: r.dev,
			why: r.why,
			start: r.start ? new Date(r.start).toISOString() : undefined,
			seconds: Math.round((r.duration ?? 0) / 1000),
			map: r.map,
			fps: fps.length ? { min: fps[0], p10: fps[Math.floor(fps.length * 0.1)], median: fps[Math.floor(fps.length / 2)] } : null,
			timeline: timeline.slice(0, 400),
			...(timeline.length > 400 ? { timelineMore: timeline.length - 400 } : {}),
		};
		if (r.extended) {
			const ext = r.extended;
			const viewports = [...new Set(ext.view.map((v) => `${v[1]}x${v[2]} (inset ${v[3]}, fov ${v[4]})`))];
			const l = await lint(r.sid, input);
			out.extended = {
				viewports,
				afk: ext.afk.map(([a, b]) => `${secs(a)}-${b === null ? "end" : secs(b)}`),
				uiNodes: ext.ui.length,
				entities: ext.entities.length,
				...(ext.truncated ? { truncated: true } : {}),
				...(ext.gaps ? { gaps: ext.gaps } : {}),
			};
			out.lint = { issues: l.issues.length, byRule: Object.fromEntries(Object.keys(LINT_RULES).map((k) => [k, l.issues.filter((i) => i.rule === k).length]).filter(([, n]) => n)), top: l.issues.slice(0, 5).map(brief) };
			out.see = `frame.png?t=<ms> or the MCP tool render_frame; sheet.png for an overview`;
		} else out.extended = null;
		return out;
	}

	const brief = (i: LintIssue) => `${i.severity} ${i.rule}: ${i.path}${i.text ? ` "${i.text}"` : ""} for ${secs(i.ms)}, e.g. at ${secs(i.at)} (${i.detail})`;

	/** The lint over the latest extended sessions, grouped. */
	async function lintRecent(input: Record<string, unknown>): Promise<Record<string, unknown>> {
		const filters = rangeOf(input);
		if (input.dev !== undefined) {
			const dev = String(input.dev);
			if (!(DEVICES as readonly string[]).includes(dev)) throw new HttpError(400, `dev must be one of ${DEVICES.join(", ")}`);
			filters.dev = dev;
		}
		if (typeof input.art === "string" && input.art) filters.art = input.art;
		const limit = intIn(input.limit, "limit", 1, 25, 10);
		const list = (await run("recording-sessions", filters, { limit: 500 })) as { sessions: { sid: string; dev: string; start: number; extended?: boolean }[] };
		const picked = list.sessions
			.filter((s) => s.extended)
			.sort((a, b) => b.start - a.start)
			.slice(0, limit);
		const groups = new Map<string, { rule: string; severity: string; path: string; text?: string; sessions: number; devices: Record<string, number>; ms: number; example: { sid: string; at: number; detail: string } }>();
		const failed: string[] = [];
		for (const s of picked) {
			let result: LintResult;
			try {
				result = (await lint(s.sid, input)) as LintResult;
			} catch (error) {
				failed.push(`${s.sid}: ${(error as Error).message}`);
				continue;
			}
			const seen = new Set<string>();
			for (const i of result.issues) {
				const key = `${i.rule}|${i.path}|${(i.text ?? "").replace(/\d+/g, "#")}`;
				let g = groups.get(key);
				if (!g) {
					g = { rule: i.rule, severity: i.severity, path: i.path, ...(i.text ? { text: i.text } : {}), sessions: 0, devices: {}, ms: 0, example: { sid: s.sid, at: i.at, detail: i.detail } };
					groups.set(key, g);
				}
				g.ms += i.ms;
				if (!seen.has(key)) {
					seen.add(key);
					g.sessions++;
					g.devices[s.dev] = (g.devices[s.dev] ?? 0) + 1;
				}
			}
		}
		const rank: Record<string, number> = { high: 0, medium: 1, low: 2 };
		const issues = [...groups.values()].sort((a, b) => (rank[a.severity] ?? 3) - (rank[b.severity] ?? 3) || b.sessions - a.sessions || b.ms - a.ms);
		return { sessions: picked.length, extendedInRange: list.sessions.filter((s) => s.extended).length, issues: issues.slice(0, 100), ...(failed.length ? { failed } : {}) };
	}

	// Routes ------------------------------------------------------------------------------------------------------------

	async function handle(req: Request, path: string, url: URL): Promise<Response> {
		if (path === "/v1/mcp") return mcp(req);
		if (req.method !== "GET" && req.method !== "HEAD") return json(405, { error: "GET only" });
		const input = Object.fromEntries(url.searchParams);
		try {
			if (path === "/v1/recordings/ui-lint") return json(200, await lintRecent(input));
			const m = /^\/v1\/recordings\/([^/]+)\/(frame\.png|sheet\.png|ui|ui-lint|summary)$/.exec(path) as RegExpExecArray;
			const sid = decodeURIComponent(m[1] as string);
			if (m[2] === "frame.png") return png((await frame(sid, input)).png);
			if (m[2] === "sheet.png") return png((await sheet(sid, input)).png);
			if (m[2] === "ui") return json(200, nodesAt(await replay(sid, input), parseMoment(input.t)));
			if (m[2] === "ui-lint") return json(200, await lint(sid, input));
			return json(200, await summary(sid, input));
		} catch (error) {
			if (error instanceof HttpError) return json(error.status, { error: error.message });
			throw error;
		}
	}

	// MCP ---------------------------------------------------------------------------------------------------------------

	const RANGE = {
		days: { type: "integer", description: "how many days back to look for the session (default 30)" },
	};
	const SID_ARG = { sid: { type: "string", description: "the session id (recording-sessions / list_recordings gives them)" } };
	const TOOLS: { name: string; description: string; inputSchema: Record<string, unknown>; call(args: Record<string, unknown>): Promise<McpContent[]> }[] = [
		{
			name: "list_recordings",
			description:
				"Recorded first sessions (newest first): sid, device, seconds, why the recording ended, maps, and `extended` (true = the session has the extended recording: the on-screen UI, viewport, other players; only those can be rendered). Filter by device to check phones.",
			inputSchema: {
				type: "object",
				properties: {
					...RANGE,
					dev: { type: "string", enum: [...DEVICES] },
					extended: { type: "boolean", description: "only sessions with the extended recording (default true)" },
					why: { type: "string", description: "why the recording ended: left (the player quit), window, cap, end" },
					art: { type: "string", description: "one build (artifact id)" },
					limit: { type: "integer", description: "at most this many (default 20, max 100)" },
				},
			},
			async call(a) {
				const filters = rangeOf(a);
				if (typeof a.dev === "string") filters.dev = a.dev;
				if (typeof a.art === "string") filters.art = a.art;
				const res = (await run("recording-sessions", filters, { limit: 500, ...(typeof a.why === "string" ? { why: a.why } : {}) })) as { total: number; sessions: Record<string, unknown>[] };
				const only = a.extended !== false;
				const rows = res.sessions
					.filter((s) => !only || s.extended)
					.sort((x, y) => (y.start as number) - (x.start as number))
					.slice(0, intIn(a.limit, "limit", 1, 100, 20))
					.map((s) => ({ sid: s.sid, dev: s.dev, start: new Date(s.start as number).toISOString(), seconds: s.seconds, why: s.why, art: s.art, maps: s.maps, extended: !!s.extended, signals: s.signals }));
				return [text(JSON.stringify({ total: res.total, shown: rows.length, sessions: rows }, null, 1))];
			},
		},
		{
			name: "replay_summary",
			description: "One session as text: device, viewport(s), maps, a timeline of taps / clicks (with screen position), buttons, screens, prompts, deaths and game events, fps, AFK spans, and the UI lint's top issues. Start here, then render_frame the moments that matter.",
			inputSchema: { type: "object", properties: { ...SID_ARG, ...RANGE }, required: ["sid"] },
			async call(a) {
				return [text(JSON.stringify(await summary(String(a.sid), a), null, 1))];
			},
		},
		{
			name: "render_frame",
			description:
				"An image of what the player's screen showed at moment t of an extended session: every visible UI node (backgrounds, images, text in a stand-in font), the screen centre marked in magenta (where a crosshair sits), the top bar inset, recent taps in yellow. The 3D world is NOT drawn (flat background). Also returns the visible nodes (i, class path, box in screen px, text, text px) so you can name what you see. Use labels to number nodes and highlight to outline some (e.g. a lint issue's node).",
			inputSchema: {
				type: "object",
				properties: {
					...SID_ARG,
					t: { type: ["number", "string"], description: 'ms after the start, or "12.5s", or "m:ss"' },
					labels: { type: "boolean", description: "draw each node's i" },
					highlight: { type: "string", description: "comma-separated node i's to outline in red" },
					width: { type: "integer", description: "image width cap, 160-1920 (default 960)" },
					...RANGE,
				},
				required: ["sid", "t"],
			},
			async call(a) {
				const f = await frame(String(a.sid), { ...a, labels: a.labels ? "1" : undefined });
				const nodes = f.nodes;
				return [imageContent(f.png), text(JSON.stringify({ t: f.t, viewport: nodes.viewport, nodes: nodes.nodes.slice(0, 150), ...(nodes.nodes.length > 150 ? { more: nodes.nodes.length - 150 } : {}) }))];
			},
		},
		{
			name: "contact_sheet",
			description: "Many small frames of one extended session in one image (default 24 across the whole session, or every `every` ms between from_t and to_t), each labelled with its time. The fastest way to see a session's UI over time; zoom in with render_frame.",
			inputSchema: {
				type: "object",
				properties: {
					...SID_ARG,
					every: { type: ["number", "string"], description: "ms between frames (or 5s)" },
					from_t: { type: ["number", "string"] },
					to_t: { type: ["number", "string"] },
					frames: { type: "integer", description: "at most this many (default 24, max 48)" },
					cols: { type: "integer", description: "frames across (default 4)" },
					width: { type: "integer", description: "each frame's width (default 320)" },
					...RANGE,
				},
				required: ["sid"],
			},
			async call(a) {
				const s = await sheet(String(a.sid), a);
				return [imageContent(s.png), text(`frames at ${s.times.map(secs).join(", ")}`)];
			},
		},
		{
			name: "ui_tree",
			description: "The on-screen UI at moment t as JSON: each visible node's i, class path (nodes have no names on the wire: Class[k] among siblings), box [x, y, w, h] in full-screen px, text, text size, image, background.",
			inputSchema: { type: "object", properties: { ...SID_ARG, t: { type: ["number", "string"] }, ...RANGE }, required: ["sid", "t"] },
			async call(a) {
				return [text(JSON.stringify(nodesAt(await replay(String(a.sid), a), parseMoment(a.t))))];
			},
		},
		{
			name: "ui_lint",
			description: `Layout problems in one extended session, found by walking its recorded UI over time: ${Object.entries(LINT_RULES)
				.map(([k, v]) => `${k} (${v.severity}): ${v.what}`)
				.join("; ")}. Each issue has the node, its text, the screen time, and \`at\`: render_frame there with highlight=<node> to see it.`,
			inputSchema: { type: "object", properties: { ...SID_ARG, ...RANGE }, required: ["sid"] },
			async call(a) {
				return [text(JSON.stringify(await lint(String(a.sid), a)))];
			},
		},
		{
			name: "ui_lint_recent",
			description: "The UI lint over the latest extended sessions, grouped by rule, node path and text: how many sessions and which devices hit each problem, with an example session and moment. Run it after a UI change ships (dev = phone for mobile).",
			inputSchema: {
				type: "object",
				properties: { ...RANGE, dev: { type: "string", enum: [...DEVICES] }, art: { type: "string", description: "one build (artifact id)" }, limit: { type: "integer", description: "sessions to lint (default 10, max 25; a few seconds each the first time)" } },
			},
			async call(a) {
				return [text(JSON.stringify(await lintRecent({ ...a, days: a.days ?? 7 })))];
			},
		},
		{
			name: "list_queries",
			description: "The backend's logical analytics queries (name, what it answers, default days). Run one with run_query.",
			inputSchema: { type: "object", properties: {} },
			async call() {
				return [text(deps
					.queries()
					.map((q) => `${q.name}: ${q.summary} (default ${q.defaultDays} days)`)
					.join("\n"))];
			},
		},
		{
			name: "run_query",
			description: 'Run a logical query (see list_queries) like POST /v1/query/<name>: filters { from, to, dev, art, branch, players: "new" | "returning", variant, country, ... }, options per query. The JSON answer is cut at max_chars.',
			inputSchema: {
				type: "object",
				properties: { name: { type: "string" }, filters: { type: "object" }, options: { type: "object" }, max_chars: { type: "integer", description: "default 30000, max 200000" } },
				required: ["name"],
			},
			async call(a) {
				const filters = (a.filters && typeof a.filters === "object" ? a.filters : {}) as Record<string, unknown>;
				const options = (a.options && typeof a.options === "object" ? a.options : {}) as Record<string, unknown>;
				const body = JSON.stringify(await run(String(a.name), filters, options));
				const max = intIn(a.max_chars, "max_chars", 1000, 200_000, 30_000);
				return [text(body.length > max ? `${body.slice(0, max)}\n… cut at ${max} of ${body.length} characters (narrow the filters or raise max_chars)` : body)];
			},
		},
	];

	type McpContent = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };
	const text = (t: string): McpContent => ({ type: "text", text: t });
	const imageContent = (bytes: Uint8Array): McpContent => ({ type: "image", data: Buffer.from(bytes).toString("base64"), mimeType: "image/png" });

	const PROTOCOLS = ["2025-06-18", "2025-03-26", "2024-11-05"];
	const INSTRUCTIONS =
		"TypeTorch backend: a Roblox game's analytics and recorded first sessions. To check how the UI looks to players (e.g. after a UI change, on phones): list_recordings (dev: phone), then replay_summary, contact_sheet and render_frame on a session, or ui_lint_recent for problems across sessions. Frames draw the recorded UI only (no 3D world); the magenta circle is the screen centre. For numbers, list_queries then run_query. Read-only.";

	type RpcMessage = { jsonrpc?: string; id?: string | number | null; method?: string; params?: Record<string, unknown> };

	async function rpc(msg: RpcMessage): Promise<Record<string, unknown> | null> {
		const id = msg.id ?? null;
		const ok = (result: unknown) => ({ jsonrpc: "2.0", id, result });
		const fail = (code: number, message: string) => ({ jsonrpc: "2.0", id, error: { code, message } });
		if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") return fail(-32600, "invalid request");
		const isNotification = msg.id === undefined;
		switch (msg.method) {
			case "initialize": {
				const asked = String(msg.params?.protocolVersion ?? "");
				return ok({ protocolVersion: PROTOCOLS.includes(asked) ? asked : PROTOCOLS[0], capabilities: { tools: { listChanged: false } }, serverInfo: { name: "typetorch-backend", version: PACKAGE.version }, instructions: INSTRUCTIONS });
			}
			case "ping":
				return ok({});
			case "tools/list":
				return ok({ tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema, annotations: { readOnlyHint: true, openWorldHint: false } })) });
			case "tools/call": {
				const name = String(msg.params?.name ?? "");
				const tool = TOOLS.find((t) => t.name === name);
				if (!tool) return fail(-32602, `unknown tool ${JSON.stringify(name)}`);
				const args = (msg.params?.arguments && typeof msg.params.arguments === "object" ? msg.params.arguments : {}) as Record<string, unknown>;
				try {
					return ok({ content: await tool.call(args) });
				} catch (error) {
					// tool errors go back to the model as results it can act on
					return ok({ content: [text(error instanceof HttpError ? error.message : `failed: ${(error as Error).message}`)], isError: true });
				}
			}
			default:
				if (isNotification || msg.method.startsWith("notifications/")) return null;
				return fail(-32601, `method not found: ${msg.method}`);
		}
	}

	async function mcp(req: Request): Promise<Response> {
		if (req.method === "GET" || req.method === "DELETE") return new Response(null, { status: 405, headers: { allow: "POST" } });
		if (req.method !== "POST") return json(405, { error: "POST only" });
		const raw = await req.text();
		if (raw.length > 256 * 1024) return json(413, { jsonrpc: "2.0", id: null, error: { code: -32600, message: "body too large" } });
		let body: unknown;
		try {
			body = JSON.parse(raw);
		} catch {
			return json(400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } });
		}
		if (Array.isArray(body)) {
			const answers = (await Promise.all(body.map((m) => rpc(m as RpcMessage)))).filter((a) => a !== null);
			return answers.length ? json(200, answers) : new Response(null, { status: 202 });
		}
		const answer = await rpc(body as RpcMessage);
		return answer ? json(200, answer) : new Response(null, { status: 202 });
	}

	return { handle, frame, sheet, lint, lintRecent, summary, nodesAt, mcp, tools: TOOLS.map((t) => t.name) };
}
