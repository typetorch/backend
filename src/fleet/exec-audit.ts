/**
 * Plans/37 v2: the remote exec audit, append-only, in the fleet SQLite file.
 *
 * Every exec writes a `queued` row BEFORE the server can pick the command up (the HTTP handler awaits it and refuses the
 * exec with 503 when the write fails, so nothing runs unaudited): when, who, from where, which JobId and branch, the rules
 * it was signed for (and the server's row said), the label, the hash and the FULL bytecode (base64). When the exec ends
 * (answered, refused, failed, expired, or never queued) an `outcome` row follows with the outcome, the run time and the
 * signer's fingerprint the kernel reported. Rows are never changed or removed: SQLite triggers abort every UPDATE and
 * DELETE on the table, nothing rotates or prunes it, and the backend has no route that writes it. (Someone with the
 * server's disk can still edit the file: this keeps the backend and its bugs from losing the record, it is not a
 * tamper-proof log.)
 *
 * Never stored: the snippet's result or output (game data, memory only like every remote-debug answer), the source (the
 * backend never sees it; the CLI keeps it in its local log).
 */
import type { FleetDb, SqlValue } from "./db.ts";

export const EXEC_AUDIT_SCHEMA = `
CREATE TABLE IF NOT EXISTS exec_audit (
	seq INTEGER PRIMARY KEY AUTOINCREMENT,
	kind TEXT NOT NULL CHECK (kind IN ('queued', 'outcome')),
	id TEXT NOT NULL, exec_id TEXT, at INTEGER NOT NULL, who TEXT, ip TEXT, job TEXT NOT NULL, branch TEXT,
	rules TEXT, server_rules TEXT, label TEXT, h TEXT, bytes INTEGER, timeout INTEGER, bytecode TEXT,
	signer TEXT, outcome TEXT, ms INTEGER);
CREATE UNIQUE INDEX IF NOT EXISTS exec_audit_once ON exec_audit (id, kind);
CREATE INDEX IF NOT EXISTS exec_audit_job ON exec_audit (job, seq);
CREATE INDEX IF NOT EXISTS exec_audit_who ON exec_audit (who, at);
CREATE TRIGGER IF NOT EXISTS exec_audit_no_update BEFORE UPDATE ON exec_audit BEGIN SELECT RAISE(ABORT, 'exec_audit is append-only'); END;
CREATE TRIGGER IF NOT EXISTS exec_audit_no_delete BEFORE DELETE ON exec_audit BEGIN SELECT RAISE(ABORT, 'exec_audit is append-only'); END;
`;

/** What the `queued` row holds (the HTTP handler fills it from the checked args and the server's row). */
export interface ExecQueued {
	/** The remote-debug command id (the audit entry's id). */
	id: string;
	/** The signed request id (args.id). */
	execId: string;
	at: number;
	/** callerKey: `roblox:<UserId>`, `token` (the admin token) or `key:<id>` (an API key). */
	who: string;
	ip: string;
	job: string;
	branch: string | null;
	/** The rules the request was signed for (args.rules). */
	rules: "dev" | "prod";
	/** The rules the server's row said when it was queued (heartbeat `rules`), or null (older kernel: treated as prod). */
	serverRules: "dev" | "prod" | null;
	label: string | null;
	h: string;
	bytes: number;
	timeout: number;
	/** The compiled snippet, base64, exactly as signed. */
	bytecode: string;
}

/** What the `outcome` row holds. */
export interface ExecOutcome {
	id: string;
	job: string;
	at: number;
	/** "ok", "error" (the snippet raised), a kernel refusal code, "failed", "expired", or "not_queued" (busy, no watch, alert failed). */
	outcome: string;
	ms: number | null;
	/** The signer's fingerprint the kernel reported (8 lowercase hex), or null. */
	signer: string | null;
}

/** One exec as the audit routes answer it: its queued row and, once it ended, its outcome. */
export interface ExecAuditEntry {
	id: string;
	execId: string | null;
	at: string;
	who: string | null;
	ip: string | null;
	job: string;
	branch: string | null;
	rules: string | null;
	serverRules: string | null;
	label: string | null;
	h: string | null;
	bytes: number | null;
	timeout: number | null;
	signer: string | null;
	/** null while it hasn't ended (or the backend stopped before it did). */
	outcome: string | null;
	outcomeAt: string | null;
	ms: number | null;
	/** The list position (the next page's `before`). */
	seq: number;
	/** GET .../exec/audit/<id> only. */
	bytecode?: string;
}

export const EXEC_AUDIT_PAGE_MAX = 200;
const SIGNER = /^[0-9a-f]{8}$/;

interface Row {
	seq: number;
	id: string;
	exec_id: string | null;
	at: number;
	who: string | null;
	ip: string | null;
	job: string;
	branch: string | null;
	rules: string | null;
	server_rules: string | null;
	label: string | null;
	h: string | null;
	bytes: number | null;
	timeout: number | null;
	bytecode?: string | null;
	o_at: number | null;
	signer: string | null;
	outcome: string | null;
	ms: number | null;
}

const SELECT = `SELECT q.seq, q.id, q.exec_id, q.at, q.who, q.ip, q.job, q.branch, q.rules, q.server_rules, q.label, q.h, q.bytes, q.timeout, o.at AS o_at, o.signer, o.outcome, o.ms`;
const FROM = `FROM exec_audit q LEFT JOIN exec_audit o ON o.id = q.id AND o.kind = 'outcome' WHERE q.kind = 'queued'`;

export class ExecAuditStore {
	private constructor(private readonly db: FleetDb) {}

	static async open(db: FleetDb): Promise<ExecAuditStore> {
		await db.exec(EXEC_AUDIT_SCHEMA);
		return new ExecAuditStore(db);
	}

	/** The queued row. Throws when it can't be written: the caller must then not queue the exec. */
	async queued(e: ExecQueued): Promise<void> {
		const values: SqlValue[] = [e.id, e.execId, e.at, e.who, e.ip, e.job, e.branch, e.rules, e.serverRules, e.label, e.h, e.bytes, e.timeout, e.bytecode];
		await this.db.run("INSERT INTO exec_audit (kind, id, exec_id, at, who, ip, job, branch, rules, server_rules, label, h, bytes, timeout, bytecode) VALUES ('queued', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", values);
	}

	/** The outcome row (once per exec: a second outcome for the same id is ignored). */
	async outcome(e: ExecOutcome): Promise<void> {
		const signer = e.signer !== null && SIGNER.test(e.signer) ? e.signer : null;
		await this.db.run("INSERT OR IGNORE INTO exec_audit (kind, id, at, job, outcome, ms, signer) VALUES ('outcome', ?, ?, ?, ?, ?, ?)", [e.id, e.at, e.job, e.outcome.slice(0, 64), e.ms, signer]);
	}

	/** Newest first; `before` = the last page's last `seq`. */
	async list(o: { job?: string; before?: number; limit?: number } = {}): Promise<{ entries: ExecAuditEntry[]; next: number | null }> {
		const limit = Math.max(1, Math.min(EXEC_AUDIT_PAGE_MAX, Math.floor(o.limit ?? 50)));
		const where: string[] = [];
		const params: SqlValue[] = [];
		if (o.job !== undefined) {
			where.push("q.job = ?");
			params.push(o.job);
		}
		if (o.before !== undefined) {
			where.push("q.seq < ?");
			params.push(o.before);
		}
		const rows = await this.db.all<Row>(`${SELECT} ${FROM}${where.map((w) => ` AND ${w}`).join("")} ORDER BY q.seq DESC LIMIT ?`, [...params, limit + 1]);
		const page = rows.slice(0, limit).map((r) => entryOf(r));
		return { entries: page, next: rows.length > limit ? page[page.length - 1].seq : null };
	}

	/** One exec with its bytecode, or undefined. */
	async get(id: string): Promise<ExecAuditEntry | undefined> {
		const row = await this.db.first<Row>(`${SELECT}, q.bytecode ${FROM} AND q.id = ?`, [id]);
		return row ? { ...entryOf(row), bytecode: row.bytecode ?? "" } : undefined;
	}

	/**
	 * What one caller queued since `since` (ms): execs and stored bytecode characters (base64), for the daily quota.
	 * Every queued row counts, the ones the queue then refused too (they take the same room).
	 */
	async usage(who: string, since: number): Promise<{ execs: number; bytes: number }> {
		const row = await this.db.first<{ n: number; b: number | null }>("SELECT COUNT(*) AS n, SUM(length(bytecode)) AS b FROM exec_audit WHERE kind = 'queued' AND who = ? AND at >= ?", [who, since]);
		return { execs: Number(row?.n ?? 0), bytes: Number(row?.b ?? 0) };
	}

	/** Counts for /healthz. */
	async count(): Promise<number> {
		const row = await this.db.first<{ n: number }>("SELECT COUNT(*) AS n FROM exec_audit WHERE kind = 'queued'");
		return Number(row?.n ?? 0);
	}
}

function entryOf(r: Row): ExecAuditEntry {
	return {
		id: r.id,
		execId: r.exec_id,
		at: new Date(r.at).toISOString(),
		who: r.who,
		ip: r.ip,
		job: r.job,
		branch: r.branch,
		rules: r.rules,
		serverRules: r.server_rules,
		label: r.label,
		h: r.h,
		bytes: r.bytes,
		timeout: r.timeout,
		signer: r.signer,
		outcome: r.outcome,
		outcomeAt: r.o_at === null ? null : new Date(r.o_at).toISOString(),
		ms: r.ms,
		seq: r.seq,
	};
}
