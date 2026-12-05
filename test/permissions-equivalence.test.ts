/**
 * Equivalence (plans/38 test 2): every route in the OpenAPI spec × every legacy principal gives the same allow / deny as
 * the code before the permissions refactor, recorded in test/fixtures/permissions-matrix.json by the same driver
 * (test/permissions-matrix.ts). Intentional differences are listed in CHANGED below, each with its reason.
 *
 * Record again (only when a route is added, with its new cells checked by hand): TT_RECORD_MATRIX=1 bun test permissions-equivalence
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { classOf, PRINCIPALS, runMatrix, specRoutes, type Matrix, type MatrixRun, type PrincipalName } from "./permissions-matrix.ts";

const FIXTURE = new URL("./fixtures/permissions-matrix.json", import.meta.url);
const RECORD = process.env.TT_RECORD_MATRIX === "1";

/** Cells whose allow / deny changes on purpose: route key -> principal -> the new class. */
const CHANGED: Record<string, Partial<Record<PrincipalName, "allow" | "deny">>> = {};

describe("permissions equivalence", () => {
	let run: MatrixRun;
	beforeAll(async () => {
		run = await runMatrix();
		if (RECORD) writeFileSync(FIXTURE, `${JSON.stringify(run.matrix, null, "\t")}\n`);
	}, 600_000);
	afterAll(() => run?.close());

	test("the fixture is meaningful: many allows and many denies, no rate limits, every route", () => {
		const recorded = JSON.parse(readFileSync(FIXTURE, "utf8")) as Matrix;
		const cells = Object.values(recorded).flatMap((row) => Object.values(row));
		const allows = cells.filter((c) => c && classOf(c) === "allow").length;
		const denies = cells.length - allows;
		expect(allows).toBeGreaterThan(cells.length / 4);
		expect(denies).toBeGreaterThan(cells.length / 4);
		// No per-key rate limit and no lockout (each call has its own address); a route's own limit after the gate is fine.
		expect(cells.some((c) => c?.error === "rate_limited" || /too many|blocked/i.test(c?.error ?? ""))).toBe(false);
		for (const route of specRoutes()) if (!(route.key in recorded)) throw new Error(`${route.key} is not in the fixture: record it (see the header)`);
	});

	test("every route × every legacy principal: the same allow / deny as before (CHANGED aside)", () => {
		expect(existsSync(FIXTURE)).toBe(true);
		const recorded = JSON.parse(readFileSync(FIXTURE, "utf8")) as Matrix;
		const diffs: string[] = [];
		for (const [key, row] of Object.entries(recorded)) {
			const now = run.matrix[key];
			if (!now) continue;
			for (const p of PRINCIPALS) {
				const before = row[p];
				const after = now[p];
				if (!before || !after) continue;
				const expected = CHANGED[key]?.[p] ?? classOf(before);
				if (classOf(after) !== expected) diffs.push(`${key} as ${p}: was ${before.status} ${before.error ?? ""}, now ${after.status} ${after.error ?? ""}`);
				// A refusal keeps its kind: 401 (who are you) stays 401, 403 (not allowed) stays 403.
				else if (expected === "deny" && !CHANGED[key]?.[p] && before.status !== after.status) diffs.push(`${key} as ${p}: refused with ${before.status}, now ${after.status} ${after.error ?? ""}`);
			}
		}
		expect(diffs).toEqual([]);
	});
});
