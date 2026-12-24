/**
 * Hotfix drafts (plans/42, opt-in per game: runtime setting `hotfixDrafts`, env TYPETORCH_HOTFIX_DRAFTS, off by
 * default). When a prod error spike, a new error after a prod deploy, or a prod build's crash dumps raise an alert, the
 * backend records a draft: the alert plus an evidence bundle (the top errors with their sample stacks and where they
 * happen, the build's crash dumps, the branch's recent deploys). That is all it does. It never acts on Roblox, never
 * starts an agent and never deploys: a developer runs `typetorch hotfix draft` on their own machine, which reads the
 * draft, writes the fix on a git branch with their local Claude Code, and ends with a deploy PROPOSAL that a person
 * approves at a terminal (`typetorch approve`). The CLI reports back here which git branch and proposal it made.
 *
 *   GET  /v1/hotfix/drafts?status=&limit=     drafts, newest first (no evidence)               explorer:read
 *   GET  /v1/hotfix/drafts/<id>               one draft with its evidence                       sensitive:read
 *   POST /v1/hotfix/drafts      { alertId }   a draft for an alert a developer picked           settings:write
 *   POST /v1/hotfix/drafts/<id> { status, gitBranch?, branch?, proposalId?, note?, by? }       settings:write
 *
 * Error text is written by game code and, for client errors, by players' clients: the evidence keeps it as data, with
 * secret-looking runs replaced, control characters dropped and every field cut short; the whole bundle stays under
 * EVIDENCE_MAX_BYTES. The CLI cleans it again before an agent sees it.
 */
import type { FleetDb } from "../fleet/db.ts";
import type { DeployRecord } from "../fleet/deploys.ts";
import type { Alert } from "../fleet/service.ts";
import type { ErrorDetail, ErrorKindSummary, ErrorWindow, ErrorFilter } from "../errors/store.ts";
import type { StoredDump } from "./crash-dumps.ts";

/** The alert codes that record a draft by themselves (with the setting on, for prod-channel builds only). */
export const DRAFT_CODES = ["backend_error_spike", "backend_error_new", "crash_dumps"] as const;
export const DRAFT_STATUSES = ["open", "drafting", "proposed", "dismissed", "failed"] as const;
export type DraftStatus = (typeof DRAFT_STATUSES)[number];
/** An automatic draft is not made again for the same build and code within this long (one per incident). */
export const DEDUP_MS = 6 * 3_600_000;
/** The evidence's error window: the hour before the alert. */
export const EVIDENCE_WINDOW_MS = 3_600_000;
export const EVIDENCE_MAX_BYTES = 48 * 1024;
export const ERRORS_KEPT = 5;
export const DUMPS_KEPT = 5;
export const DEPLOYS_KEPT = 5;
export const STACK_MAX = 3000;
export const TEXT_MAX = 500;
/** Drafts kept (oldest pruned past it). */
export const DRAFTS_KEPT = 500;

export const GIT_BRANCH = /^hotfix\/[a-z0-9][a-z0-9._-]{0,59}$/;
export const TT_BRANCH = /^[a-z0-9][a-z0-9_-]{0,47}$/;
export const PROPOSAL_ID = /^[0-9a-f]{8}$/;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS hotfix_drafts (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	alert_id INTEGER NOT NULL UNIQUE,
	code TEXT NOT NULL,
	artifact TEXT,
	branch TEXT,
	channel TEXT,
	auto INTEGER NOT NULL,
	status TEXT NOT NULL,
	created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL,
	git_branch TEXT,
	proposal_branch TEXT,
	proposal_id TEXT,
	note TEXT,
	updated_by TEXT,
	evidence TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS hotfix_drafts_build ON hotfix_drafts (artifact, code, created_at);
`;

export interface HotfixEvidence {
	alert: { id: number; code: string; level: string; message: string; branch: string | null; artifact: string | null; at: string; details: Record<string, unknown> };
	build: { artifact: string | null; branch: string | null; channel: string | null };
	window: { from: string; to: string };
	errors: {
		fp: string;
		template: string;
		stack: string | null;
		realm: string;
		count: number;
		players: number;
		firstAt: string;
		builds: { build: string; n: number }[];
		jobs: { job: string; n: number }[];
	}[];
	crashDumps: { dumpId: string; crashedAt: string | null; job: string | null; match: string | null; placeVersion: number | null; engineVersion: string | null; uptimeS: number | null; kernel: string | null; generation: number | null }[];
	deploys: { seq: number; branch: string | null; artifact: string | null; channel: string | null; kind: string; from: string | null; at: string; message: string | null; startedBy: string | null }[];
	/** Some evidence was left out to stay under EVIDENCE_MAX_BYTES. */
	cut?: true;
}

export interface HotfixDraft {
	id: number;
	alertId: number;
	code: string;
	artifact: string | null;
	branch: string | null;
	channel: string | null;
	/** Recorded by the alert itself (else a developer asked for it). */
	auto: boolean;
	status: DraftStatus;
	createdAt: string;
	updatedAt: string;
	gitBranch: string | null;
	/** The TypeTorch branch the proposal targets. */
	proposalBranch: string | null;
	proposalId: string | null;
	note: string | null;
	updatedBy: string | null;
}

export interface HotfixSources {
	errors: { list(w: ErrorWindow, filter?: ErrorFilter, options?: { limit?: number }): Promise<{ kinds: ErrorKindSummary[] }>; detail(fp: string, w: ErrorWindow, filter?: ErrorFilter): Promise<ErrorDetail | undefined> };
	crashDumps?: (artifact: string, limit: number) => Promise<StoredDump[]>;
	deploys?: (branch: string | undefined, limit: number) => Promise<DeployRecord[]>;
	alert: (id: number) => Promise<Alert | undefined>;
}

export interface HotfixDraftsOptions {
	db: FleetDb;
	sources: HotfixSources;
	/** The runtime setting: read on every alert. */
	enabled: () => boolean;
	clock?: () => number;
	log?: (line: string) => void;
}

export class HotfixDraftError extends Error {
	constructor(
		message: string,
		readonly status = 400,
	) {
		super(message);
	}
}

// Secret-looking runs: bearer / basic credentials, key=value pairs whose name says secret, Roblox cookies, private
// keys, long opaque tokens (hex 32+, base64 40+), and query strings (URLs keep their host and path).
const SECRET_PATTERNS: [RegExp, string][] = [
	[/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g, "[private key removed]"],
	[/_\|WARNING:-DO-NOT-SHARE-THIS[^\s"']*/gi, "[cookie removed]"],
	[/\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 [removed]"],
	[/\b([A-Za-z0-9_-]*(?:api[_-]?key|token|secret|password|passwd|cookie|authorization|auth|session|sig)[A-Za-z0-9_-]*)(\s*[=:]\s*)("?)[^\s"',;&]{4,}\3/gi, "$1$2$3[removed]$3"],
	[/(https?:\/\/[^\s?#"']+)\?[^\s#"']*/gi, "$1?[query removed]"],
	[/\b[0-9a-f]{32,}\b/gi, "[hex removed]"],
	[/\b[A-Za-z0-9+/_-]{40,}={0,2}/g, "[token removed]"],
];

/** Secret-looking runs replaced, control characters (but newline and tab) dropped, cut to `max` characters. */
export function cleanText(value: unknown, max = TEXT_MAX): string {
	let text = typeof value === "string" ? value : value === undefined || value === null ? "" : String(value);
	text = text.slice(0, max * 4);
	// biome-ignore lint/suspicious/noControlCharactersInRegex: dropping them is the point
	text = text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, "");
	for (const [re, to] of SECRET_PATTERNS) text = text.replace(re, to);
	return text.length > max ? `${text.slice(0, max)}…` : text;
}

function cleanDetails(details: Record<string, unknown> | null): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	for (const [k, v] of Object.entries(details ?? {}).slice(0, 20)) {
		if (typeof v === "number" || typeof v === "boolean") out[k.slice(0, 40)] = v;
		else if (typeof v === "string") out[k.slice(0, 40)] = cleanText(v, 200);
	}
	return out;
}

const iso = (ms: number) => new Date(ms).toISOString();

export class HotfixDrafts {
	private readonly clock: () => number;
	private readonly log: (line: string) => void;

	private constructor(private readonly o: HotfixDraftsOptions) {
		this.clock = o.clock ?? Date.now;
		this.log = o.log ?? (() => {});
	}

	static async open(options: HotfixDraftsOptions): Promise<HotfixDrafts> {
		await options.db.exec(SCHEMA);
		return new HotfixDrafts(options);
	}

	get enabled(): boolean {
		return this.o.enabled();
	}

	/**
	 * An alert was raised: with the setting on, a draft for a prod-channel build's error spike, new error or crash dumps
	 * (once per build and code within DEDUP_MS). Never throws (the bus calls it).
	 */
	async onAlert(alert: Alert): Promise<HotfixDraft | null> {
		try {
			if (!this.o.enabled()) return null;
			if (!(DRAFT_CODES as readonly string[]).includes(alert.code) || alert.source !== "server") return null;
			const evidence = await this.evidence(alert);
			if (evidence.build.channel !== "prod") return null;
			const since = this.clock() - DEDUP_MS;
			const recent = await this.o.db.first<{ id: number }>(
				"SELECT id FROM hotfix_drafts WHERE auto = 1 AND code = ? AND COALESCE(artifact, '') = ? AND created_at >= ? LIMIT 1",
				[alert.code, evidence.build.artifact ?? "", since],
			);
			if (recent) return null;
			return await this.insert(alert, evidence, true);
		} catch (error) {
			this.log(`hotfix drafts: alert ${alert.id} not drafted (${(error as Error).message.slice(0, 160)})`);
			return null;
		}
	}

	/** A developer asked for a draft of this alert (any code, any channel): the existing one, or a new one. */
	async forAlert(alertId: number): Promise<{ draft: HotfixDraft; created: boolean }> {
		const existing = await this.o.db.first<Row>("SELECT * FROM hotfix_drafts WHERE alert_id = ?", [alertId]);
		if (existing) return { draft: toDraft(existing), created: false };
		const alert = await this.o.sources.alert(alertId);
		if (!alert) throw new HotfixDraftError("no such alert", 404);
		return { draft: await this.insert(alert, await this.evidence(alert), false), created: true };
	}

	async list(options: { status?: DraftStatus; limit?: number } = {}): Promise<HotfixDraft[]> {
		const limit = Math.min(200, Math.max(1, options.limit ?? 50));
		const rows = options.status
			? await this.o.db.all<Row>("SELECT * FROM hotfix_drafts WHERE status = ? ORDER BY id DESC LIMIT ?", [options.status, limit])
			: await this.o.db.all<Row>("SELECT * FROM hotfix_drafts ORDER BY id DESC LIMIT ?", [limit]);
		return rows.map(toDraft);
	}

	async get(id: number): Promise<(HotfixDraft & { evidence: HotfixEvidence }) | null> {
		const row = await this.o.db.first<Row>("SELECT * FROM hotfix_drafts WHERE id = ?", [id]);
		if (!row) return null;
		let evidence: HotfixEvidence;
		try {
			evidence = JSON.parse(row.evidence) as HotfixEvidence;
		} catch {
			throw new HotfixDraftError("the draft's evidence is unreadable", 500);
		}
		return { ...toDraft(row), evidence };
	}

	/** The CLI's report: drafting, proposed (with the proposal), dismissed, failed. */
	async update(id: number, raw: unknown): Promise<HotfixDraft> {
		const body = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
		for (const key of Object.keys(body)) if (!["status", "gitBranch", "branch", "proposalId", "note", "by"].includes(key)) throw new HotfixDraftError(`unknown field ${JSON.stringify(key.slice(0, 40))}`);
		const status = body.status;
		if (typeof status !== "string" || !(DRAFT_STATUSES as readonly string[]).includes(status)) throw new HotfixDraftError(`status must be one of ${DRAFT_STATUSES.join(", ")}`);
		const opt = (key: string, re: RegExp, what: string): string | null => {
			const v = body[key];
			if (v === undefined || v === null) return null;
			if (typeof v !== "string" || !re.test(v)) throw new HotfixDraftError(`${key} must be ${what}`);
			return v;
		};
		const gitBranch = opt("gitBranch", GIT_BRANCH, "hotfix/<name> (a-z 0-9 . _ -)");
		const branch = opt("branch", TT_BRANCH, "a TypeTorch branch name");
		const proposalId = opt("proposalId", PROPOSAL_ID, "8 hex characters");
		if (status === "proposed" && (!proposalId || !branch)) throw new HotfixDraftError("status proposed needs proposalId and branch");
		const note = body.note === undefined || body.note === null ? null : cleanText(body.note, TEXT_MAX);
		const by = body.by === undefined || body.by === null ? null : cleanText(body.by, 64);
		const now = this.clock();
		const done = await this.o.db.run(
			"UPDATE hotfix_drafts SET status = ?, git_branch = COALESCE(?, git_branch), proposal_branch = COALESCE(?, proposal_branch), proposal_id = COALESCE(?, proposal_id), note = COALESCE(?, note), updated_by = ?, updated_at = ? WHERE id = ?",
			[status, gitBranch, branch, proposalId, note, by, now, id],
		);
		if (!done.changes) throw new HotfixDraftError("no such draft", 404);
		const row = await this.o.db.first<Row>("SELECT * FROM hotfix_drafts WHERE id = ?", [id]);
		return toDraft(row as Row);
	}

	/** The evidence for an alert, cleaned and capped. */
	async evidence(alert: Alert): Promise<HotfixEvidence> {
		const to = Math.max(alert.at, this.clock() - 60_000) + 60_000;
		const w: ErrorWindow = { from: to - EVIDENCE_WINDOW_MS, to, bucketSeconds: 300 };
		const details = alert.details ?? {};
		let artifact = alert.artifact;
		let branch = alert.branch;
		const fp = typeof details.fp === "string" ? details.fp : undefined;
		const focus = fp ? await this.o.sources.errors.detail(fp, w) : undefined;
		// An error spike names only the kind: its build and branch are where it happened most.
		if (focus && !artifact) artifact = focus.byBuild.find((b) => b.build !== "(unknown)")?.build ?? null;
		if (focus && !branch) branch = focus.byBranch.find((b) => b.branch !== "(unknown)")?.branch ?? null;
		const deploys = this.o.sources.deploys ? await this.o.sources.deploys(branch ?? undefined, DEPLOYS_KEPT) : [];
		const dumps = artifact && this.o.sources.crashDumps ? await this.o.sources.crashDumps(artifact, DUMPS_KEPT) : [];
		const channel = deploys.find((d) => d.artifact === artifact)?.channel ?? deploys.find((d) => d.branch === branch)?.channel ?? dumps.find((d) => d.channel)?.channel ?? null;
		const filter: ErrorFilter = artifact ? { build: artifact } : branch ? { branch } : {};
		const top = (await this.o.sources.errors.list(w, filter, { limit: ERRORS_KEPT })).kinds;
		const fps = [...new Set([...(fp ? [fp] : []), ...top.map((k) => k.fp)])].slice(0, ERRORS_KEPT);
		const errors: HotfixEvidence["errors"] = [];
		for (const f of fps) {
			const d = f === fp && focus ? focus : await this.o.sources.errors.detail(f, w, filter);
			if (!d) continue;
			errors.push({
				fp: cleanText(d.kind.fp, 64),
				template: cleanText(d.kind.template, TEXT_MAX),
				stack: d.kind.stack ? cleanText(d.kind.stack.split("\n").slice(0, 40).join("\n"), STACK_MAX) : null,
				realm: cleanText(d.kind.realm, 16),
				count: d.count,
				players: d.players,
				firstAt: d.kind.firstAt,
				builds: d.byBuild.slice(0, 5).map((b) => ({ build: cleanText(b.build, 96), n: b.n })),
				jobs: d.byJob.slice(0, 5).map((j) => ({ job: cleanText(j.job, 64), n: j.n })),
			});
		}
		const evidence: HotfixEvidence = {
			alert: { id: alert.id, code: alert.code, level: alert.level, message: cleanText(alert.message, TEXT_MAX), branch: alert.branch, artifact: alert.artifact, at: iso(alert.at), details: cleanDetails(alert.details) },
			build: { artifact, branch, channel },
			window: { from: iso(w.from), to: iso(w.to) },
			errors,
			crashDumps: dumps.map((d) => ({ dumpId: d.dumpId, crashedAt: d.crashedAt, job: d.jobId, match: d.match, placeVersion: d.placeVersion, engineVersion: d.engineVersion, uptimeS: d.uptimeS, kernel: d.kernel, generation: d.generation })),
			deploys: deploys.slice(0, DEPLOYS_KEPT).map((d) => ({ seq: d.seq, branch: d.branch, artifact: d.artifact, channel: d.channel, kind: d.kind, from: d.from, at: d.startedAt, message: d.message ? cleanText(d.message, 200) : null, startedBy: d.startedBy ? cleanText(d.startedBy, 64) : null })),
		};
		// Under the cap: drop the last error (the least frequent) until it fits, then the stacks.
		while (JSON.stringify(evidence).length > EVIDENCE_MAX_BYTES && evidence.errors.length > 1) (evidence.errors.pop(), (evidence.cut = true));
		if (JSON.stringify(evidence).length > EVIDENCE_MAX_BYTES) for (const e of evidence.errors) ((e.stack = e.stack ? e.stack.slice(0, 500) : null), (evidence.cut = true));
		return evidence;
	}

	private async insert(alert: Alert, evidence: HotfixEvidence, auto: boolean): Promise<HotfixDraft> {
		const now = this.clock();
		await this.o.db.run(
			"INSERT INTO hotfix_drafts (alert_id, code, artifact, branch, channel, auto, status, created_at, updated_at, evidence) VALUES (?, ?, ?, ?, ?, ?, 'open', ?, ?, ?) ON CONFLICT (alert_id) DO NOTHING",
			[alert.id, alert.code, evidence.build.artifact, evidence.build.branch, evidence.build.channel, auto ? 1 : 0, now, now, JSON.stringify(evidence)],
		);
		await this.o.db.run("DELETE FROM hotfix_drafts WHERE id <= (SELECT id FROM hotfix_drafts ORDER BY id DESC LIMIT 1 OFFSET ?)", [DRAFTS_KEPT]);
		const row = await this.o.db.first<Row>("SELECT * FROM hotfix_drafts WHERE alert_id = ?", [alert.id]);
		const draft = toDraft(row as Row);
		this.log(`hotfix drafts: draft ${draft.id} for alert ${alert.id} (${alert.code}${evidence.build.artifact ? `, build ${evidence.build.artifact}` : ""})`);
		return draft;
	}
}

interface Row {
	id: number;
	alert_id: number;
	code: string;
	artifact: string | null;
	branch: string | null;
	channel: string | null;
	auto: number;
	status: string;
	created_at: number;
	updated_at: number;
	git_branch: string | null;
	proposal_branch: string | null;
	proposal_id: string | null;
	note: string | null;
	updated_by: string | null;
	evidence: string;
}

function toDraft(r: Row): HotfixDraft {
	return {
		id: Number(r.id),
		alertId: Number(r.alert_id),
		code: r.code,
		artifact: r.artifact,
		branch: r.branch,
		channel: r.channel,
		auto: Number(r.auto) === 1,
		status: r.status as DraftStatus,
		createdAt: iso(Number(r.created_at)),
		updatedAt: iso(Number(r.updated_at)),
		gitBranch: r.git_branch,
		proposalBranch: r.proposal_branch,
		proposalId: r.proposal_id,
		note: r.note,
		updatedBy: r.updated_by,
	};
}
