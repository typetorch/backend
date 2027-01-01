/**
 * Plans/25 remote debug routes (the hub is remote-debug.ts). The host (app.ts) decides who is calling; this file only
 * routes, checks inputs and applies the limits. Other /v1/fleet/servers/<job>/... routes (the TPS and memory history,
 * `/metrics`, from the heartbeat-metrics work) are not claimed here: isRemoteDebugPath leaves them to the fleet routes.
 *
 *   game (API key, JobId in X-TT-Job or ?j=)
 *   GET  /v1/fleet/commands?wait=0-8                  -> { watch, commands: [{ id, op, args, by, exp }] }
 *   POST /v1/fleet/results  { j, results: [...] }     -> 202 { accepted, ignored }
 *
 *   admin (the admin token or an explorer session; GET /v1/fleet/servers/<job> also for the read-only web role)
 *   GET  /v1/fleet/servers/<job>                      -> { server, state, debug, history }   (state: live, closed, lost,
 *                                                        gone (no row, but alerts, reports, bundles or metrics name it) or
 *                                                        unknown; history: its alerts, deploy reports, debug bundles, swaps
 *                                                        and the time range its metrics cover)
 *   POST /v1/fleet/servers/<job>/watch                -> { job, ...debug, wake }   (wake: a wake message went out lately
 *                                                        for this job: "Waking server..."; remote-debug-wake.ts)
 *   POST /v1/fleet/servers/<job>/commands { op, args } -> 202 { id, op, state, expiresAt }
 *   GET  /v1/fleet/servers/<job>/commands/<id>        -> the command and, once answered, its result (also fleet:exec,
 *                                                        for the caller's own execs)
 *   GET  /v1/fleet/debug/audit?limit=                 -> { entries }
 *
 *   exec (plans/37 v2: the `fleet:exec` permission; the generic .../commands refuses op "exec")
 *   POST /v1/fleet/servers/<job>/exec { args, wait? }  -> 200 { id, state, result?, error? }: writes the append-only audit
 *                                                        row and raises the exec alert (both must succeed, else 503),
 *                                                        watches the job, sends the instant wake, queues op `exec` and
 *                                                        holds up to `wait` (0-45) s for the answer; still queued / sent:
 *                                                        poll .../commands/<id>
 */
import type { FleetService } from "./service.ts";
import { JOB_ID_MAX, withoutIps } from "./service.ts";
import { callerKey, checkCommand, EXEC_ARGS_MAX, execAudit, RemoteDebugInputError, type Caller, type RemoteDebugHub } from "./remote-debug.ts";
import type { RemoteDebugWaker } from "./remote-debug-wake.ts";
import type { ExecOutcome, ExecQueued } from "./exec-audit.ts";

/**
 * POST /v1/fleet/results at most: a POST carries several answers, each at most RESULT_MAX (256 KB of JSON text; the
 * kernel refuses more than 200 KB itself), so 1 MB holds four full ones plus their envelopes.
 */
export const RESULTS_BODY_MAX = 1024 * 1024;
/** POST .../commands at most. */
const COMMAND_BODY_MAX = 32 * 1024;
/** Plans/37: POST .../exec at most: the args cap and room for the rest. */
export const EXEC_BODY_MAX = EXEC_ARGS_MAX + 4 * 1024;
/**
 * Plans/37 v2: execs per caller per UTC day, and their stored bytecode (base64 characters), checked before the audit
 * row is written (429 exec_quota): the audit is never pruned, so this bounds how fast one caller can grow it.
 */
export const EXEC_DAY_MAX = 200;
export const EXEC_DAY_BYTES = 20 * 1024 * 1024;
const DAY_MS = 86_400_000;
/** Plans/37: the longest POST .../exec holds for the answer, seconds. */
export const EXEC_WAIT_MAX_S = 45;
const JOB_PATTERN = /^[A-Za-z0-9_.:{}-]{1,64}$/;
const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
/** The server page's routes: /v1/fleet/servers/<job>, .../watch, .../commands, .../commands/<id> (nothing else). */
const SERVER_ROUTE = /^\/v1\/fleet\/servers\/([^/]+)(?:\/(watch|commands|exec)(?:\/([^/]+))?)?$/;

export interface Limiter {
	take(key: string): boolean;
	retryAfter(key: string): number;
}

export interface RemoteDebugLimiters {
	/** Kernel polls per JobId a minute. */
	poll: Limiter;
	/** Kernel result posts per JobId a minute. */
	results: Limiter;
	/** Commands per explorer user a minute. */
	userCommands: Limiter;
	/** Commands per JobId a minute. */
	jobCommands: Limiter;
	/** Watches per explorer user a minute. */
	watches: Limiter;
	/** Plans/37: execs per caller a minute. */
	exec?: Limiter;
}

export interface RemoteDebugHttpOptions {
	hub: RemoteDebugHub;
	fleet: FleetService;
	/** The request carries the API key. */
	isGame(req: Request): boolean;
	/** The answer for a game route without the API key (401, counted per address). */
	badGameKey(req: Request): Response;
	/**
	 * The signed-in gate: the caller, or the answer to send (401/403/404/429). `read` (one server's view) lets the
	 * read-only web role in; `manage` (a watch, a command, a command's answer, the audit with its addresses) is for admins.
	 */
	admin(
		req: Request,
		/** read: a server's row; manage: fleet:debug; exec: POST .../exec (fleet:exec); answer: a command's answer (either). */
		need: "read" | "manage" | "exec" | "answer",
	):
		| {
				caller: Caller;
				/** The caller may see game servers' addresses (sensitive:read). */
				ips?: boolean;
				/**
				 * Plans/37 v2: the caller reads the explorer (explorer:read). A caller let in on `fleet:exec` alone reads a
				 * server's row and state only (the CLI checks its rules before signing), not its history or debug state.
				 */
				reads?: boolean;
		  }
		| { response: Response };
	limiters: RemoteDebugLimiters;
	/** Plans/25 "Instant wake": publishes a wake when a watch starts on a job that isn't polling (none: heartbeats only). */
	waker?: Pick<RemoteDebugWaker, "wake" | "waking">;
	/** Reads a body up to `max` bytes (undefined = over). */
	readCapped(req: Request, max: number): Promise<Uint8Array | null | undefined>;
	/** Turns off the idle timeout of a held request (the kernel's long-poll). */
	keepOpen?(req: Request): void;
	ip: string;
	/**
	 * Plans/37 v2: the exec's audit row and alert, before it is queued. `queued` writes the append-only row (with the full
	 * bytecode) and raises the alert; when it throws the exec is refused with 503 and never queued. `outcome` records an
	 * exec that was audited but then not queued. Without it, every exec is refused (503): nothing runs unaudited.
	 */
	execAudit?: { queued(e: ExecQueued): Promise<void>; outcome(e: ExecOutcome): void; usage(who: string, since: number): Promise<{ execs: number; bytes: number }> };
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
	return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store", ...headers } });
}

const tooMany = (seconds: number, what = "rate limited") => json(429, { error: what }, { "retry-after": String(Math.max(1, seconds)) });

function jobOf(req: Request, url: URL): string | undefined {
	const job = req.headers.get("x-tt-job") ?? url.searchParams.get("j") ?? "";
	return job.length > 0 && job.length <= JOB_ID_MAX && JOB_PATTERN.test(job) ? job : undefined;
}

async function readJson(req: Request, o: RemoteDebugHttpOptions, max: number): Promise<unknown | Response> {
	const raw = await o.readCapped(req, max);
	if (!raw) return json(413, { error: `body over ${max} bytes` });
	try {
		return raw.length ? JSON.parse(Buffer.from(raw).toString("utf8")) : {};
	} catch {
		return json(400, { error: "body is not JSON" });
	}
}

/** Whether `path` is one of these routes (the host routes them here before the other fleet routes). */
export function isRemoteDebugPath(path: string): boolean {
	return path === "/v1/fleet/commands" || path === "/v1/fleet/results" || path === "/v1/fleet/debug/audit" || SERVER_ROUTE.test(path);
}

export async function handleRemoteDebug(req: Request, url: URL, path: string, o: RemoteDebugHttpOptions): Promise<Response> {
	const method = req.method;
	try {
		// Game routes -------------------------------------------------------------------------------------------------------
		if (path === "/v1/fleet/commands" || path === "/v1/fleet/results") {
			if (!o.isGame(req)) return o.badGameKey(req);
			const job = jobOf(req, url);
			if (path === "/v1/fleet/commands") {
				if (method !== "GET") return json(405, { error: "GET only" });
				if (!job) return json(400, { error: "the JobId is required (X-TT-Job or ?j=), at most 64 characters" });
				// Only servers the fleet knows (a heartbeat came) can have commands; others get nothing and leave no trace (not
				// even a limiter bucket: made-up JobIds can't grow the per-JobId limiter, like the fleet's new-JobId gate).
				if (!(await o.fleet.knows(job))) return json(200, { watch: false, commands: [] });
				if (!o.limiters.poll.take(job)) return tooMany(o.limiters.poll.retryAfter(job));
				const wait = Number(url.searchParams.get("wait") ?? "0");
				o.keepOpen?.(req);
				return json(200, await o.hub.poll(job, Number.isFinite(wait) ? wait : 0, req.signal));
			}
			if (method !== "POST") return json(405, { error: "POST only" });
			const body = await readJson(req, o, RESULTS_BODY_MAX);
			if (body instanceof Response) return body;
			const b = (typeof body === "object" && body !== null ? body : {}) as { j?: unknown; results?: unknown };
			const bodyJob = typeof b.j === "string" && JOB_PATTERN.test(b.j) ? b.j : job;
			if (!bodyJob) return json(400, { error: "j (the JobId) is required" });
			// A JobId with no command out answers nothing useful: ignored before the per-JobId limiter (no bucket for it).
			if (!o.hub.awaiting(bodyJob)) return json(202, { accepted: 0, ignored: Array.isArray(b.results) ? Math.min(b.results.length, 32) : 0 });
			if (!o.limiters.results.take(bodyJob)) return tooMany(o.limiters.results.retryAfter(bodyJob));
			return json(202, o.hub.complete(bodyJob, b.results));
		}

		// Admin routes ------------------------------------------------------------------------------------------------------
		const m = SERVER_ROUTE.exec(path);
		// Plans/37 v2: the exec route needs `fleet:exec`; a command's answer takes it too (the hub shows a caller only its own
		// commands).
		const gate = o.admin(req, method === "GET" && m && !m[2] ? "read" : m && m[2] === "exec" ? "exec" : m && m[2] === "commands" && m[3] && method === "GET" ? "answer" : "manage");
		if ("response" in gate) return gate.response;
		const caller = gate.caller;
		const who = callerKey(caller);
		if (path === "/v1/fleet/debug/audit") {
			if (method !== "GET") return json(405, { error: "GET only" });
			const limit = Number(url.searchParams.get("limit") ?? "100");
			return json(200, { entries: o.hub.auditLog(Number.isFinite(limit) ? limit : 100) });
		}
		if (!m) return json(404, { error: "not found" });
		let job: string;
		try {
			job = decodeURIComponent(m[1]);
		} catch {
			return json(400, { error: "bad JobId" });
		}
		if (!JOB_PATTERN.test(job)) return json(400, { error: "bad JobId" });
		const part = m[2];
		if (!part) {
			if (method !== "GET") return json(405, { error: "GET only" });
			const found = await o.fleet.server(job);
			const server = found.server && !gate.ips ? withoutIps(found.server) : found.server;
			// Plans/37 v2: a caller with fleet:exec but not explorer:read gets the row and its state only.
			if (gate.reads === false) return json(200, { server, state: found.state });
			// The server's addresses are for owners; the read-only web role gets its location.
			return json(200, { ...found, server, debug: o.hub.status(job) });
		}
		if (part === "exec") return await exec(req, job, caller, who, o, m[3]);
		if (part === "watch") {
			if (method !== "POST" || m[3]) return json(405, { error: "POST only" });
			if (!o.limiters.watches.take(who)) return tooMany(o.limiters.watches.retryAfter(who));
			const { state } = await o.fleet.server(job);
			// A closed, gone or unknown server has nothing to debug: no watch, so its (missing) heartbeats get no rd.
			if (state === "closed" || state === "gone" || state === "unknown")
				return json(409, { error: state === "closed" ? "this server closed" : state === "gone" ? "this server is gone" : "no heartbeat from this JobId", state });
			const before = o.hub.status(job);
			const status = o.hub.watch(job, caller);
			// Instant wake: a watch that starts (new, or after it lapsed) on a server that isn't polling publishes one wake
			// message (rate-limited, in the background; a failure never touches the watch). The page's 20 s repeats don't.
			if (o.waker && !before.watched && !status.connected) o.waker.wake(job);
			return json(200, { job, ...status, wake: !status.connected && (o.waker?.waking(job) ?? false) });
		}
		// commands
		if (m[3]) {
			if (method !== "GET") return json(405, { error: "GET only" });
			if (!ID_PATTERN.test(m[3])) return json(404, { error: "no such command" });
			const view = o.hub.get(m[3], caller, job);
			return view ? json(200, view) : json(404, { error: "no such command (or its answer was dropped: answers are kept 3 minutes)" });
		}
		if (method !== "POST") return json(405, { error: "POST only" });
		const body = await readJson(req, o, COMMAND_BODY_MAX);
		if (body instanceof Response) return body;
		const b = (typeof body === "object" && body !== null ? body : {}) as { op?: unknown; args?: unknown };
		// Plans/37 v2: an exec goes through POST .../exec only (its audit row and alert come first there). Refused before any
		// limit is taken.
		if (b.op === "exec") return json(400, { error: 'op "exec" goes through POST /v1/fleet/servers/<job>/exec only' });
		const limited = takeLimits(o, who, job, false);
		if (limited) return limited;
		const queued = o.hub.enqueue(job, b.op, b.args, caller, o.ip);
		if (queued === "not_watched") return json(409, { error: "this server isn't watched: open its page (POST .../watch) first" });
		if (queued === "busy") return tooMany(2, "this server already has 8 commands waiting");
		return json(202, queued);
	} catch (error) {
		if (error instanceof RemoteDebugInputError) return json(400, { error: error.message });
		throw error;
	}
}

/** The per-caller and per-job command limits, and for an exec the exec limit (plans/37: 20 a minute per caller). */
function takeLimits(o: RemoteDebugHttpOptions, who: string, job: string, exec: boolean): Response | undefined {
	if (exec && o.limiters.exec && !o.limiters.exec.take(who)) return tooMany(o.limiters.exec.retryAfter(who), "rate limited: too many execs from you this minute");
	if (!o.limiters.userCommands.take(who)) return tooMany(o.limiters.userCommands.retryAfter(who), "rate limited: too many commands from you this minute");
	if (!o.limiters.jobCommands.take(job)) return tooMany(o.limiters.jobCommands.retryAfter(job), "rate limited: too many commands to this server this minute");
	return undefined;
}

/**
 * Plans/37 v2 POST /v1/fleet/servers/<job>/exec `{ args, wait? }`: checks the args (shape only; the kernel checks the
 * signature), takes the limits, writes the append-only audit row and raises the exec alert (o.execAudit; either failing
 * refuses the exec with 503, before anything is queued), watches the job like the server page does, sends the instant
 * wake when it isn't polling, queues op `exec` under the audited id and holds up to `wait` s for the answer.
 * 200 `{ id, state, result?, error? }`; while still queued / sent the CLI polls GET .../commands/<id>.
 */
async function exec(req: Request, job: string, caller: Caller, who: string, o: RemoteDebugHttpOptions, extra: string | undefined): Promise<Response> {
	if (req.method !== "POST" || extra) return json(405, { error: "POST only" });
	const body = await readJson(req, o, EXEC_BODY_MAX);
	if (body instanceof Response) return body;
	if (typeof body !== "object" || body === null || Array.isArray(body)) return json(400, { error: "body: { args, wait? }" });
	const b = body as { args?: unknown; wait?: unknown };
	for (const key of Object.keys(b)) if (key !== "args" && key !== "wait") return json(400, { error: `unknown field ${JSON.stringify(key.slice(0, 40))}` });
	const wait = b.wait ?? 0;
	if (typeof wait !== "number" || !Number.isInteger(wait) || wait < 0 || wait > EXEC_WAIT_MAX_S) return json(400, { error: `wait: whole seconds, 0-${EXEC_WAIT_MAX_S}` });
	// The shape first: a refused exec watches nothing, wakes nothing, costs no limit and leaves no audit row.
	const { args } = checkCommand("exec", b.args);
	if (!o.execAudit) return json(503, { error: "exec_audit_unavailable: this server can't record execs, so it queues none" });
	const found = await o.fleet.server(job);
	if (found.state === "closed" || found.state === "gone" || found.state === "unknown")
		return json(409, { error: found.state === "closed" ? "this server closed" : found.state === "gone" ? "this server is gone" : "no heartbeat from this JobId", state: found.state });
	// The daily quota before the minute limits (a refused exec costs none) and before the audit row.
	const now = o.hub.now();
	const day = now - (now % DAY_MS);
	let used: { execs: number; bytes: number };
	try {
		used = await o.execAudit.usage(who, day);
	} catch (error) {
		return json(503, { error: `exec_audit_unavailable: ${(error as Error).message.slice(0, 160)}` });
	}
	if (used.execs + 1 > EXEC_DAY_MAX || used.bytes + Math.ceil((String(args.bytecode).length * 3) / 4) > EXEC_DAY_BYTES)
		return json(
			429,
			{ error: `exec_quota: at most ${EXEC_DAY_MAX} execs or ${EXEC_DAY_BYTES / 1024 / 1024} MB of bytecode per caller per UTC day (you have ${used.execs}, ${Math.ceil(used.bytes / 1024)} KB); it resets at 00:00 UTC` },
			{ "retry-after": String(Math.max(1, Math.ceil((day + DAY_MS - now) / 1000))) },
		);
	const limited = takeLimits(o, who, job, true);
	if (limited) return limited;
	const row = found.server as { branch?: unknown; rules?: unknown } | null;
	const branch = typeof row?.branch === "string" && row.branch ? row.branch.slice(0, 64) : null;
	const serverRules = row?.rules === "dev" || row?.rules === "prod" ? row.rules : null;
	const summary = execAudit(args);
	const id = o.hub.newCommandId();
	try {
		await o.execAudit.queued({
			id,
			execId: String(args.id),
			at: o.hub.now(),
			who,
			ip: o.ip,
			job,
			branch,
			rules: args.rules === "dev" ? "dev" : "prod",
			serverRules,
			label: summary.label ?? null,
			h: summary.h,
			bytes: summary.bytes,
			timeout: summary.timeout,
			bytecode: String(args.bytecode),
		});
	} catch (error) {
		// The row may have been written before the alert failed: close it, so the audit shows it never ran.
		o.execAudit.outcome({ id, job, at: o.hub.now(), outcome: "not_queued", ms: null, signer: null });
		return json(503, { error: `exec_audit_unavailable: ${(error as Error).message.slice(0, 160)}` });
	}
	const before = o.hub.status(job);
	const status = o.hub.watch(job, caller);
	if (o.waker && !before.watched && !status.connected) o.waker.wake(job);
	const queued = o.hub.enqueue(job, "exec", args, caller, o.ip, { ...(branch ? { branch } : {}), exec: { id } });
	if (queued === "not_watched" || queued === "busy") {
		o.execAudit.outcome({ id, job, at: o.hub.now(), outcome: "not_queued", ms: null, signer: null });
		return queued === "busy" ? tooMany(2, "this server already has 8 commands waiting") : json(409, { error: "this server isn't watched" });
	}
	let view = queued;
	if (wait > 0) {
		o.keepOpen?.(req);
		view = (await o.hub.waitForAnswer(queued.id, caller, wait * 1000, req.signal)) ?? queued;
	}
	return json(200, { id: view.id, state: view.state, ...(view.state === "done" ? { result: view.result } : {}), ...(view.error !== undefined ? { error: view.error } : {}) });
}
