/** Settings, Activity: who changed settings and access, in plain sentences. Values and keys are never recorded. */
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Link } from "react-router";
import { accessWhatFor } from "@/components/access/shared";
import { EmptyState, ErrorState } from "@/components/common";
import { Button } from "@/components/ui/button";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { api } from "@/lib/api";
import { allows, useAuth } from "@/lib/auth";
import { fmtAgo, fmtTime } from "@/lib/format";
import type { RuntimeSetting, SettingsAuditEntry } from "@/lib/types";
import { labelOf, PICKED, type SettingsForm } from "./form";
import { TabHead } from "./parts";

const ACCESS_ACTIONS = ["keys.*", "roles.*", "users.*", "access.*"] as const;
const FILTERS = ["All", "Access", "Settings"] as const;

/** "roblox user 1001 (OwnerName)" -> "OwnerName", "key cli (abcdefghij)" -> "key cli"; anything else as it is. */
export function actorName(who: string): string {
	return who.match(/^(?:roblox|typetorch\.dev) user \d+ \((.+)\)$/)?.[1] ?? who.match(/^(key .+) \([a-z0-9]+\)$/)?.[1] ?? who;
}

/** A settings change as the end of a sentence that starts with who did it. */
export function settingsWhatFor(e: SettingsAuditEntry, settings: readonly RuntimeSetting[]): string {
	if (e.action === "test-alert") return `sent a test alert${e.result?.startsWith("sent") ? "" : `: ${e.result ?? "no answer"}`}`;
	const names = (keys: string[]) =>
		keys
			.map((k) => {
				const s = settings.find((x) => x.key === k);
				return s ? labelOf(s) : k;
			})
			.join(", ");
	return [e.set?.length ? `changed ${names(e.set)}` : "", e.reset?.length ? `reset ${names(e.reset)}` : ""].filter(Boolean).join(" and ") || "saved without a change";
}

export function ActivityTab({ form }: { form: SettingsForm }) {
	const auth = useAuth();
	const access = allows(auth, "access:manage");
	const [filter, setFilter] = useState<(typeof FILTERS)[number]>("All");
	const query = useQuery({
		queryKey: ["access-audit"],
		queryFn: async ({ signal }) => (await Promise.all(ACCESS_ACTIONS.map((action) => api.audit({ action, limit: 50 }, signal)))).flatMap((p) => p.entries),
		enabled: access,
	});
	const rows = [
		...form.data.audit.map((e, i) => ({ id: `s${i}`, kind: "Settings", at: e.at, who: e.who, what: settingsWhatFor(e, form.data.settings), failed: false })),
		...(access ? (query.data ?? []) : []).map((e) => ({ id: `a${e.id}`, kind: "Access", at: e.at, who: e.actor, what: e.outcome === "ok" ? accessWhatFor(e) : `${accessWhatFor(e)}, ${e.outcome}`, failed: e.outcome !== "ok" })),
	]
		.filter((r) => filter === "All" || r.kind === filter)
		.sort((a, b) => b.at.localeCompare(a.at));
	return (
		<>
			<TabHead
				title="Activity"
				description="Who changed settings and access."
				actions={
					<Button asChild size="sm" variant="outline">
						<Link to="/audit">Full audit log</Link>
					</Button>
				}
			/>
			{access ? (
				<ToggleGroup type="single" variant="outline" size="sm" spacing={0} className="mb-3" aria-label="Show" value={filter} onValueChange={(v) => v && setFilter(v as typeof filter)}>
					{FILTERS.map((f) => (
						<ToggleGroupItem key={f} value={f} className={PICKED}>
							{f}
						</ToggleGroupItem>
					))}
				</ToggleGroup>
			) : null}
			{query.isError ? <ErrorState error={query.error} title="Could not load the access changes" /> : null}
			{rows.length ? (
				<ul className="border-t">
					{rows.map((r) => (
						<li key={r.id} className="flex items-baseline justify-between gap-4 border-b py-2.5 text-sm">
							<span className={`min-w-0 break-words ${r.failed ? "text-destructive" : ""}`}>
								<span className="font-medium" title={r.who}>
									{actorName(r.who)}
								</span>{" "}
								{r.what}
							</span>
							<span className="shrink-0 text-xs text-muted-foreground" title={fmtTime(r.at)}>
								{fmtAgo(r.at)}
							</span>
						</li>
					))}
				</ul>
			) : query.isLoading ? (
				<p className="text-sm text-muted-foreground">Loading</p>
			) : (
				<EmptyState>No changes so far.</EmptyState>
			)}
		</>
	);
}
