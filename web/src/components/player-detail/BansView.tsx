/**
 * The player's Roblox bans (GET /v1/players/<pid>/bans: Open Cloud user restrictions, read by the backend): the current
 * experience-wide ban on top, then every ban and unban Roblox logged (the whole experience or one place; by a person or a
 * game server script such as the anti-cheat). Sessions with sensitive:read also see the private reason and who banned; the viewer role doesn't.
 * Sessions with players:ban ban and unban here (BanControls).
 */
import type { UseQueryResult } from "@tanstack/react-query";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Ban, RefreshCw } from "lucide-react";
import { EmptyState, QueryState } from "@/components/common";
import { UserIdLink } from "@/components/Identity";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { api } from "@/lib/api";
import { allows, useAuth } from "@/lib/auth";
import { fmtAgo, fmtTime } from "@/lib/format";
import type { BanLog, BanState, PlayerBans } from "@/lib/types";
import { BanControls } from "./BanControls";

/** "1 h", "3 d", "permanent". */
export function fmtBanLength(seconds: number | null | undefined): string {
	if (seconds === null || seconds === undefined) return "permanent";
	if (seconds < 3600) return `${Math.max(1, Math.round(seconds / 60))} min`;
	if (seconds < 86_400) return `${Math.round(seconds / 3600)} h`;
	return `${Math.round(seconds / 86_400)} d`;
}

/** Whether the current ban still holds now (active and not past its end). */
export function isBannedNow(current: BanState | null | undefined, now = Date.now()): boolean {
	if (!current?.active) return false;
	return !current.ends || Date.parse(current.ends) > now;
}

export function usePlayerBans(pid: string): UseQueryResult<PlayerBans, Error> {
	return useQuery({ queryKey: ["player-bans", pid], queryFn: ({ signal }) => api.playerBans(pid, false, signal), retry: false, staleTime: 60_000 });
}

/** The "Banned" badge next to the player's name (nothing when not banned or unknown). */
export function BanBadge({ bans }: { bans: PlayerBans | undefined }) {
	if (!isBannedNow(bans?.current)) return null;
	const c = bans?.current as BanState;
	return (
		<Badge variant="destructive" title={c.displayReason ?? undefined}>
			<Ban />
			Banned{c.ends ? ` until ${fmtTime(c.ends)}` : " permanently"}
		</Badge>
	);
}

function Who({ by }: { by: BanLog["by"] }) {
	if (by.kind === "user") return <UserIdLink uid={by.uid} className="underline-offset-2 hover:underline" />;
	if (by.kind === "script") return <span>a game server script</span>;
	if (by.kind === "hidden") return <span className="text-muted-foreground">needs sensitive:read</span>;
	return <span className="text-muted-foreground">unknown</span>;
}

function Current({ current, now }: { current: BanState | null | undefined; now: number }) {
	if (!current || !current.active) return <p className="text-sm">Not banned from the experience right now.</p>;
	const holds = isBannedNow(current, now);
	return (
		<div className={`space-y-2 rounded-lg border p-3 ${holds ? "border-destructive/50 bg-destructive/5" : ""}`}>
			<div className="flex flex-wrap items-center gap-2">
				<Badge variant={holds ? "destructive" : "secondary"}>{holds ? "Banned" : "Ban ended"}</Badge>
				<span className="text-sm font-medium">{fmtBanLength(current.durationSeconds)}</span>
				{current.inherited ? <Badge variant="outline">alt account ban</Badge> : null}
				{current.excludeAltAccounts ? <Badge variant="outline">alts not banned</Badge> : null}
			</div>
			<dl className="grid grid-cols-1 gap-x-4 gap-y-2 text-sm sm:grid-cols-3">
				<div>
					<dt className="text-xs text-muted-foreground">Since</dt>
					<dd className="font-mono text-xs">{fmtTime(current.start)}</dd>
				</div>
				<div>
					<dt className="text-xs text-muted-foreground">Ends</dt>
					<dd className="font-mono text-xs">{current.ends ? `${fmtTime(current.ends)}` : "never"}</dd>
				</div>
				<div>
					<dt className="text-xs text-muted-foreground">Shown to the player</dt>
					<dd className="break-words">{current.displayReason || "–"}</dd>
				</div>
				{"privateReason" in current ? (
					<div className="sm:col-span-3">
						<dt className="text-xs text-muted-foreground">Private reason</dt>
						<dd className="break-words">{current.privateReason || "–"}</dd>
					</div>
				) : null}
			</dl>
		</div>
	);
}

function History({ history, owner }: { history: BanLog[]; owner: boolean }) {
	if (history.length === 0) return <EmptyState>No bans or unbans on record.</EmptyState>;
	return (
		<ol aria-label="Ban history" className="space-y-2">
			{history.map((h, i) => (
				<li key={`${h.time}-${i}`} className="rounded-lg border p-3 text-sm">
					<div className="flex flex-wrap items-center gap-2">
						<Badge variant={h.active ? "destructive" : "secondary"}>{h.active ? "Banned" : "Unbanned"}</Badge>
						{h.active ? <span className="font-medium">{fmtBanLength(h.durationSeconds)}</span> : null}
						<span className="text-xs text-muted-foreground">{h.placeId ? `place ${h.placeId}` : "whole experience"}</span>
						<span className="ml-auto font-mono text-xs text-muted-foreground" title={fmtTime(h.time)}>
							{fmtTime(h.time)} ({fmtAgo(h.time)})
						</span>
					</div>
					<dl className="mt-1 grid grid-cols-1 gap-x-4 gap-y-1 sm:grid-cols-3">
						{h.displayReason ? (
							<div>
								<dt className="text-xs text-muted-foreground">Shown to the player</dt>
								<dd className="break-words">{h.displayReason}</dd>
							</div>
						) : null}
						{owner ? (
							<>
								<div>
									<dt className="text-xs text-muted-foreground">By</dt>
									<dd>
										<Who by={h.by} />
									</dd>
								</div>
								<div>
									<dt className="text-xs text-muted-foreground">Private reason</dt>
									<dd className="break-words">{h.privateReason || "–"}</dd>
								</div>
							</>
						) : null}
					</dl>
				</li>
			))}
		</ol>
	);
}

export function BansView({ pid, name }: { pid: string; /** The player's Roblox name, when known. */ name?: string | undefined }) {
	const mayBan = allows(useAuth(), "players:ban");
	const q = usePlayerBans(pid);
	const client = useQueryClient();
	const refresh = useMutation({
		mutationFn: (of: string) => api.playerBans(of, true),
		onSuccess: (fresh, of) => client.setQueryData(["player-bans", of], fresh),
	});
	const failed = refresh.isError && refresh.variables === pid ? refresh.error.message : undefined;
	return (
		<QueryState query={q} loadingRows={3}>
			{(b) =>
				!b.linked ? (
					<EmptyState>This player has no known UserId, so their Roblox bans can't be looked up.</EmptyState>
				) : b.configured === false ? (
					<EmptyState>Bans are off on this backend: it needs OPENCLOUD_API_KEY with universe.user-restriction:read and TYPETORCH_UNIVERSE_ID.</EmptyState>
				) : (
					<div className="space-y-4">
						<section aria-label="Current ban" className="space-y-2">
							<div className="flex items-center gap-2">
								<h3 className="text-xs font-medium text-muted-foreground">Now</h3>
								<span className="ml-auto text-xs text-muted-foreground">read {fmtAgo(b.readAt)}{b.stale ? " (Roblox busy: older answer)" : ""}</span>
								<Button variant="ghost" size="sm" onClick={() => refresh.mutate(pid)} disabled={refresh.isPending} aria-label="Read again from Roblox">
									<RefreshCw className={refresh.isPending ? "animate-spin" : undefined} />
								</Button>
							</div>
							{failed ? (
								<p role="alert" className="text-sm text-destructive">
									{failed}
								</p>
							) : null}
							<Current current={b.current} now={Date.now()} />
							{mayBan && b.uid !== undefined ? <BanControls key={`${pid}:${b.uid}`} pid={pid} uid={b.uid} name={name} banned={isBannedNow(b.current)} /> : null}
						</section>
						<section aria-label="History" className="space-y-2">
							<h3 className="text-xs font-medium text-muted-foreground">History</h3>
							<History history={b.history ?? []} owner={Boolean(b.owner)} />
							{b.more ? <p className="text-xs text-muted-foreground">The newest 100; Creator Hub has the rest.</p> : null}
							{!b.owner ? <p className="text-xs text-muted-foreground">Private reasons and who banned need a role with sensitive:read.</p> : null}
						</section>
					</div>
				)
			}
		</QueryState>
	);
}
