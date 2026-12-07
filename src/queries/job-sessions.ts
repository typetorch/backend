/**
 * The player sessions that ran on some game servers: one row per (session, server) with its first and last event and
 * its device. The Roblox session sync (server/roblox-observability.ts) matches Roblox's play sessions, which don't name
 * the player, to these rows by JobId, start time and device. A session that moved between servers has a row per server,
 * each with its own times. `jobs` are 1-100 JobIds; only the time range filters apply.
 */
import { defineQuery, eventsTable, int, iso, lit, num, str, strOrNull } from "./core.ts";

export interface JobSessionsOptions {
	jobs: string[];
}

export interface JobSessionRow {
	pid: string;
	sid: string;
	job: string;
	/** First and last event on that server, unix ms. */
	t0: number;
	t1: number;
	dev: string | null;
}

export interface JobSessionsResult {
	from: string;
	to: string;
	rows: JobSessionRow[];
}

const JOB = /^[A-Za-z0-9-]{1,64}$/;
/** Rows read at most (100 servers of a few hundred players each). */
const MAX_ROWS = 50_000;

export const jobSessions = defineQuery<JobSessionsOptions, JobSessionsResult>({
	name: "job-sessions",
	summary: "the player sessions that ran on some game servers: per session and server, its first and last event and device (option jobs)",
	defaultDays: 2,
	options: (input = {}) => {
		const jobs = input.jobs ?? [];
		if (!Array.isArray(jobs) || jobs.length < 1 || jobs.length > 100 || jobs.some((j) => typeof j !== "string" || !JOB.test(j))) throw new Error("jobs is a list of 1 to 100 JobIds");
		return { jobs: [...new Set(jobs)] };
	},
	statements(ctx, f, o) {
		return {
			rows:
				`SELECT e.pid AS pid, e.sid AS sid, e.job AS job, MIN(e.t) AS t0, MAX(e.t) AS t1, MIN(e.dev) AS dev FROM ${eventsTable(ctx, f)} e ` +
				`WHERE e.t >= ${int(f.from)} AND e.t < ${int(f.to)} AND e.job IN (${o.jobs.map(lit).join(", ")}) ` +
				`AND e.pid IS NOT NULL AND e.pid <> '' AND e.sid IS NOT NULL AND e.sid <> '' GROUP BY e.pid, e.sid, e.job ORDER BY job, t0, sid ${ctx.dialect.limit(MAX_ROWS)}`,
		};
	},
	shape(rows, _ctx, f) {
		return {
			from: iso(f.from),
			to: iso(f.to),
			rows: (rows.rows ?? []).map((r) => ({ pid: str(r.pid), sid: str(r.sid), job: str(r.job), t0: num(r.t0), t1: num(r.t1), dev: strOrNull(r.dev) })),
		};
	},
});
