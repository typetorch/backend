/**
 * The hours players start their sessions (plans/29, "Send time per player"): per pid, the UTC hour of each `session`
 * `join` row in the range (default the last 30 days), counted. The notify service uses it for players the game never
 * sent a presence for, so a release's scheduled sends go at each one's usual hour. `pids` (1-400); none = no rows.
 */
import { defineQuery, eventsTable, int, iso, lit, num, str } from "./core.ts";
import { hourOf } from "./notify-common.ts";

export interface NotifyHoursOptions {
	pids: string[];
}

export interface NotifyHoursResult {
	from: string;
	to: string;
	/** pid -> [{ hour (UTC 0-23), n }], the most common first. */
	hours: Record<string, { hour: number; n: number }[]>;
}

const PID = /^[A-Za-z0-9_-]{1,64}$/;
/** 400 pids x 24 hours stays under Basin's 10 000-row LIMIT. */
export const NOTIFY_HOURS_PIDS_MAX = 400;

export const notifyHours = defineQuery<NotifyHoursOptions, NotifyHoursResult>({
	name: "notify-hours",
	summary: "the UTC hours players start sessions at (session join rows per pid and hour; option pids, at most 400)",
	defaultDays: 30,
	options: (input = {}) => {
		const pids = input.pids ?? [];
		if (!Array.isArray(pids) || pids.length > NOTIFY_HOURS_PIDS_MAX || pids.some((p) => typeof p !== "string" || !PID.test(p))) throw new Error(`pids is a list of at most ${NOTIFY_HOURS_PIDS_MAX} pids`);
		return { pids: [...new Set(pids)] };
	},
	statements(ctx, f, o) {
		const who = o.pids.length ? `e.pid IN (${o.pids.map(lit).join(", ")})` : "1 = 0";
		return {
			hours:
				`SELECT e.pid AS pid, ${hourOf("e.t")} % 24 AS h, COUNT(*) AS n FROM ${eventsTable(ctx, f)} e ` +
				`WHERE e.t >= ${int(f.from)} AND e.t < ${int(f.to)} AND e.kind = 'session' AND e.name = 'join' AND ${who} GROUP BY e.pid, ${hourOf("e.t")} % 24 ORDER BY pid, n DESC, h ${ctx.dialect.limit(NOTIFY_HOURS_PIDS_MAX * 24)}`,
		};
	},
	shape(rows, _ctx, f) {
		const hours: Record<string, { hour: number; n: number }[]> = {};
		for (const r of rows.hours ?? []) {
			const pid = str(r.pid);
			const hour = num(r.h);
			if (!pid || !Number.isInteger(hour) || hour < 0 || hour > 23) continue;
			(hours[pid] ??= []).push({ hour, n: num(r.n) });
		}
		return { from: iso(f.from), to: iso(f.to), hours };
	},
});
