/**
 * The last owner list an older CLI sent (`<data dir>/access.json`), read only: GET /v1/access shows it, and app.ts turned it
 * into users with the admin role once. PUT /v1/access changes nothing any more.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export interface AccessRecord {
	seq: number | null;
	/** The CLI's last list. */
	owners: number[];
	updatedAt: string | null;
}

const ids = (v: unknown): number[] | undefined => (Array.isArray(v) ? v.filter((o): o is number => typeof o === "number" && Number.isSafeInteger(o) && o > 0) : undefined);

export class AccessStore {
	private record: AccessRecord = { seq: null, owners: [], updatedAt: null };

	constructor(private readonly file: string) {
		this.reload();
	}

	/** Reads the file (again: a deploy's previous server may have saved a newer list while both ran). */
	reload(): void {
		this.record = { seq: null, owners: [], updatedAt: null };
		if (!existsSync(this.file)) return;
		try {
			const parsed = JSON.parse(readFileSync(this.file, "utf8")) as Record<string, unknown>;
			// `cliOwners`: a file from plans/38's first release, whose `owners` was a mirror for rollbacks.
			const owners = ids(parsed.cliOwners) ?? ids(parsed.owners);
			if (owners) this.record = { seq: typeof parsed.seq === "number" ? parsed.seq : null, owners, updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : null };
		} catch {
			// An unreadable file means no list.
		}
	}

	static at(dataDir: string): AccessStore {
		return new AccessStore(join(dataDir, "access.json"));
	}

	/** The CLI's last list (GET /v1/access). */
	get(): AccessRecord {
		return { seq: this.record.seq, owners: [...this.record.owners], updatedAt: this.record.updatedAt };
	}

	/** The CLI's last list of owners. */
	cliOwners(): readonly number[] {
		return this.record.owners;
	}
}
