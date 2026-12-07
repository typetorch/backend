/**
 * The CLI's owner sync (deprecated, kept for the released CLI): after every signed settings write the CLI sends the
 * record's owners, `PUT /v1/access { seq, owners: [UserId, ...] }` with the admin token. There is no owner list on the
 * backend any more (plans/38: users, roles, permissions, API keys): app.ts turns the difference into users with the admin
 * role (owners new to the list get it, owners dropped from it lose it). This file keeps, in `<data dir>/access.json`:
 *   - `seq` and `cliOwners`: the CLI's last list (a lower seq is refused, so a stale CLI can't bring back a removed owner;
 *     the same seq is accepted only with the same list);
 *   - `owners`: a mirror for an older build after a rollback, which reads this field as its owner list: the users who hold
 *     every permission now (app.ts mirrorLegacyOwners), never more than this build gives.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export const OWNERS_MAX = 200;

export interface AccessRecord {
	seq: number | null;
	/** The CLI's last list. */
	owners: number[];
	updatedAt: string | null;
}

export class AccessError extends Error {
	constructor(
		message: string,
		readonly status: 400 | 409,
		/** The stored seq, on a 409. */
		readonly seq?: number | null,
	) {
		super(message);
	}
}

const ids = (v: unknown): number[] | undefined => (Array.isArray(v) ? v.filter((o): o is number => typeof o === "number" && Number.isSafeInteger(o) && o > 0) : undefined);

/** Checks a PUT body: `{ seq: whole number >= 0, owners: [positive whole numbers] }`. */
export function parseAccessBody(body: unknown): { seq: number; owners: number[] } {
	if (typeof body !== "object" || body === null || Array.isArray(body)) throw new AccessError("body must be an object { seq, owners }", 400);
	const b = body as Record<string, unknown>;
	if (typeof b.seq !== "number" || !Number.isSafeInteger(b.seq) || b.seq < 0) throw new AccessError("seq must be a whole number from 0", 400);
	if (!Array.isArray(b.owners)) throw new AccessError("owners must be an array of Roblox UserIds", 400);
	if (b.owners.length > OWNERS_MAX) throw new AccessError(`at most ${OWNERS_MAX} owners`, 400);
	const owners: number[] = [];
	for (const o of b.owners) {
		const n = typeof o === "string" && /^\d{1,16}$/.test(o) ? Number(o) : o;
		if (typeof n !== "number" || !Number.isSafeInteger(n) || n <= 0) throw new AccessError("owners must be positive whole numbers (Roblox UserIds)", 400);
		if (!owners.includes(n)) owners.push(n);
	}
	return { seq: b.seq, owners: owners.sort((x, y) => x - y) };
}

export class AccessStore {
	private record: AccessRecord = { seq: null, owners: [], updatedAt: null };
	/** The `owners` field an older build reads (see the header). */
	private mirror: number[] = [];

	constructor(
		private readonly file: string,
		private readonly clock: () => number = Date.now,
	) {
		this.read();
	}

	private read(): void {
		this.record = { seq: null, owners: [], updatedAt: null };
		this.mirror = [];
		if (!existsSync(this.file)) return;
		try {
			const parsed = JSON.parse(readFileSync(this.file, "utf8")) as Record<string, unknown>;
			const owners = ids(parsed.owners);
			// A file from before plans/38 (or written by an older build after a rollback) has no cliOwners: its owners are the CLI's.
			const cli = ids(parsed.cliOwners) ?? owners;
			if (cli) {
				this.record = { seq: typeof parsed.seq === "number" ? parsed.seq : null, owners: cli, updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : null };
				this.mirror = owners ?? [];
			}
		} catch {
			// An unreadable file means no CLI list until the CLI sends it again.
		}
	}

	/** Reads the file again (a deploy's previous server may have saved a newer list while both ran). Returns whether the CLI's list changed. */
	reload(): boolean {
		const before = `${this.record.seq}:${this.record.owners.join(",")}`;
		this.read();
		return `${this.record.seq}:${this.record.owners.join(",")}` !== before;
	}

	static at(dataDir: string, clock?: () => number): AccessStore {
		return new AccessStore(join(dataDir, "access.json"), clock);
	}

	/** The CLI's last list (GET /v1/access). */
	get(): AccessRecord {
		return { seq: this.record.seq, owners: [...this.record.owners], updatedAt: this.record.updatedAt };
	}

	/** The CLI's last list of owners. */
	cliOwners(): readonly number[] {
		return this.record.owners;
	}

	private write(): void {
		mkdirSync(dirname(this.file), { recursive: true });
		const tmp = `${this.file}.tmp`;
		writeFileSync(tmp, `${JSON.stringify({ seq: this.record.seq, owners: this.mirror, cliOwners: this.record.owners, updatedAt: this.record.updatedAt })}\n`, { mode: 0o600 });
		renameSync(tmp, this.file);
	}

	/** Sets the rollback mirror (the users holding every permission); writes only when it changed. */
	mirrorOwners(owners: readonly number[]): void {
		const next = [...new Set(owners)].sort((x, y) => x - y);
		if (next.join(",") === this.mirror.join(",") && existsSync(this.file)) return;
		this.mirror = next;
		this.write();
	}

	/**
	 * Replaces the CLI's list. Returns the owners added to and dropped from it (app.ts gives / takes the admin role).
	 * Throws AccessError (409) on a stale seq.
	 */
	put(body: unknown): { record: AccessRecord; added: number[]; removed: number[]; changed: boolean } {
		const next = parseAccessBody(body);
		const current = this.record.seq;
		if (current !== null && next.seq < current) throw new AccessError(`seq ${next.seq} is older than the stored seq ${current}`, 409, current);
		if (current !== null && next.seq === current && next.owners.join(",") !== this.record.owners.join(",")) {
			throw new AccessError(`seq ${next.seq} is already stored with a different list; send a higher seq`, 409, current);
		}
		const same = current === next.seq;
		const added = next.owners.filter((o) => !this.record.owners.includes(o));
		const removed = this.record.owners.filter((o) => !next.owners.includes(o));
		if (!same) {
			this.record = { seq: next.seq, owners: next.owners, updatedAt: new Date(this.clock()).toISOString() };
			this.write();
		}
		return { record: this.get(), added: same ? [] : added, removed: same ? [] : removed, changed: !same };
	}
}
