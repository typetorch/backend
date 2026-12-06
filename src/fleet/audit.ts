/**
 * The fleet audit (POST /v1/fleet/audit): a live game server records one decision of the framework's remote Luau
 * runner (Claude's `run_luau`): who asked, where, what for, the SHA-256 of the code and how it went. Never the code
 * itself: the request has no field for it. Accepted records go into the backend's audit log (server/audit.ts) as
 * action `fleet.run_luau`, so the explorer's Audit page and GET /v1/admin/audit list them (filter by action).
 *
 * Contract (sender: the framework's run_luau, over the game key):
 *   { v: 1, kind: "run_luau", at: unix s, user, name, place, job, branch, artifact, session?, request, conversation?,
 *     description (<= 500), sha256 (64 hex), outcome: "ok" | "error" | "denied" | "timeout", error? (<= 500), ms? }
 * Strict: every field is checked for type and size, unknown fields are refused, non-finite numbers are refused (400).
 * The caps below keep one record's details JSON under the audit log's AUDIT_DETAILS_MAX even when every character
 * needs escaping, so a record is never cut.
 */
import { JOB_ID_MAX } from "./service.ts";

/** The body at most, bytes. */
export const FLEET_AUDIT_BODY_MAX = 8 * 1024;
/** Records per JobId per minute (Studio's empty JobId: per address). */
export const FLEET_AUDIT_PER_JOB_MINUTE = 60;
/**
 * Records per game key per minute, across every server. Kept low: these rows share the audit log's row cap with the
 * admin side's entries, so a leaked game key must not be able to push the admin trail out quickly.
 */
export const FLEET_AUDIT_PER_KEY_MINUTE = 120;
/** The audit log action of a run_luau record. */
export const FLEET_AUDIT_ACTION = "fleet.run_luau";

export type FleetAuditOutcome = "ok" | "error" | "denied" | "timeout";
const OUTCOMES: readonly FleetAuditOutcome[] = ["ok", "error", "denied", "timeout"];

export interface FleetAuditRecord {
	v: 1;
	kind: "run_luau";
	at: number;
	user: number;
	name: string;
	place: number;
	job: string;
	branch: string;
	artifact: string;
	session?: string;
	request: string;
	conversation?: string;
	description: string;
	sha256: string;
	outcome: FleetAuditOutcome;
	error?: string;
	ms?: number;
}

export class FleetAuditInputError extends Error {}

/** String caps (characters). */
export const FLEET_AUDIT_TEXT = { name: 64, job: JOB_ID_MAX, branch: 64, artifact: 128, session: 128, request: 128, conversation: 128, description: 500, error: 500 } as const;

const FIELDS = new Set(["v", "kind", "at", "user", "name", "place", "job", "branch", "artifact", "session", "request", "conversation", "description", "sha256", "outcome", "error", "ms"]);
/** 2001-09-09 .. 2286-11-20 in unix seconds: anything else is not a timestamp. */
const AT_MIN = 1e9;
const AT_MAX = 1e10;
/** A run's duration at most, ms (a day). */
const MS_MAX = 86_400_000;

function fail(message: string): never {
	throw new FleetAuditInputError(message);
}

function text(body: Record<string, unknown>, key: keyof typeof FLEET_AUDIT_TEXT, optional = false): string | undefined {
	const value = body[key];
	if (value === undefined && optional) return undefined;
	const max = FLEET_AUDIT_TEXT[key];
	if (typeof value !== "string" || value.length > max) fail(`${key} must be a string of at most ${max} characters`);
	if (value.includes("\0") || !value.isWellFormed()) fail(`${key} must be well-formed text without NUL characters`);
	return value;
}

function integer(body: Record<string, unknown>, key: "user" | "place"): number {
	const value = body[key];
	if (typeof value !== "number" || !Number.isSafeInteger(value)) fail(`${key} must be an integer`);
	if (key === "place" && value < 0) fail("place must be 0 or more");
	return value;
}

/** A run_luau record checked against the contract, or a FleetAuditInputError (400). */
export function parseFleetAudit(body: unknown): FleetAuditRecord {
	if (typeof body !== "object" || body === null || Array.isArray(body)) fail("body must be a JSON object");
	const b = body as Record<string, unknown>;
	const unknown = Object.keys(b).filter((k) => !FIELDS.has(k));
	if (unknown.length) fail(`unknown field${unknown.length > 1 ? "s" : ""}: ${unknown.slice(0, 5).map((k) => k.slice(0, 32)).join(", ")}`);
	if (b.v !== 1) fail("v must be 1");
	if (b.kind !== "run_luau") fail('kind must be "run_luau"');
	if (typeof b.at !== "number" || !Number.isFinite(b.at) || b.at < AT_MIN || b.at > AT_MAX) fail("at must be a unix time in seconds");
	const user = integer(b, "user");
	const place = integer(b, "place");
	if (typeof b.sha256 !== "string" || !/^[0-9a-fA-F]{64}$/.test(b.sha256)) fail("sha256 must be 64 hex characters");
	if (typeof b.outcome !== "string" || !OUTCOMES.includes(b.outcome as FleetAuditOutcome)) fail(`outcome must be one of ${OUTCOMES.join(", ")}`);
	if (b.ms !== undefined && (typeof b.ms !== "number" || !Number.isFinite(b.ms) || b.ms < 0 || b.ms > MS_MAX)) fail(`ms must be a number from 0 to ${MS_MAX}`);
	const session = text(b, "session", true);
	const conversation = text(b, "conversation", true);
	const error = text(b, "error", true);
	return {
		v: 1,
		kind: "run_luau",
		at: b.at,
		user,
		name: text(b, "name") as string,
		place,
		job: text(b, "job") as string,
		branch: text(b, "branch") as string,
		artifact: text(b, "artifact") as string,
		...(session !== undefined ? { session } : {}),
		request: text(b, "request") as string,
		...(conversation !== undefined ? { conversation } : {}),
		description: text(b, "description") as string,
		sha256: b.sha256.toLowerCase(),
		outcome: b.outcome as FleetAuditOutcome,
		...(error !== undefined ? { error } : {}),
		...(b.ms !== undefined ? { ms: b.ms as number } : {}),
	};
}

/** The audit log's outcome for a record: denied = refused, error / timeout = failed. */
export function auditOutcomeOf(outcome: FleetAuditOutcome): "ok" | "failed" | "refused" {
	return outcome === "ok" ? "ok" : outcome === "denied" ? "refused" : "failed";
}

/** The audit entry's details: the record's fields, field by field (kind is the action, v is dropped). */
export function fleetAuditDetails(r: FleetAuditRecord): Record<string, unknown> {
	return {
		at: r.at,
		user: r.user,
		name: r.name,
		place: r.place,
		job: r.job,
		branch: r.branch,
		artifact: r.artifact,
		...(r.session !== undefined ? { session: r.session } : {}),
		request: r.request,
		...(r.conversation !== undefined ? { conversation: r.conversation } : {}),
		description: r.description,
		sha256: r.sha256,
		outcome: r.outcome,
		...(r.error !== undefined ? { error: r.error } : {}),
		...(r.ms !== undefined ? { ms: r.ms } : {}),
	};
}
