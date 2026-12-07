/**
 * Roblox Observability in the explorer: what Roblox itself knows about a server and its player sessions, stored by the
 * backend's sync (GET /v1/roblox/...; optional, with the Open Cloud key). Roblox's play sessions don't name the player:
 * the backend matches each to one of ours by server, start time and device, and says how sure the match is.
 *
 * - RobloxStatus: Roblox's word for how a gone server ended (crashed, out_of_memory, ...).
 * - RobloxSessionsSection: the server page's list of Roblox's sessions on it (client FPS, memory, exit).
 * - RobloxClientLogsSheet: one session's client logs, read from Roblox when opened (sensitive:read).
 * - useRobloxSessions + robloxSessionColumns: the player page's Sessions table gets Roblox's numbers per session.
 *
 * Every value comes from Roblox (or the game's own output) and is shown as text, never as HTML.
 */
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { EmptyState, ErrorState, LoadingBlock, Section } from "@/components/common";
import { DataTable, type DataColumn } from "@/components/data-table";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Sheet, SheetContent, SheetDescription, SheetTitle } from "@/components/ui/sheet";
import { api, ApiError } from "@/lib/api";
import { allows, useAuth } from "@/lib/auth";
import { fmtInt, fmtNum, fmtTime, shortId } from "@/lib/format";
import type { RobloxServerStatus, RobloxSession } from "@/lib/types";
import { ROBLOX_LOG_COLUMNS, type RobloxLogRow } from "./RobloxLogs";
import { MEMORY_ONLY, Tone } from "./shared";

/** Roblox's server statuses that mean something went wrong. */
const BAD_STATUS = new Set(["crashed", "out_of_memory", "moderated"]);

export function statusLabel(status: string | null): string {
	return (status ?? "unknown").replace(/_/g, " ");
}

/** Roblox's word for how a server ended, red when it crashed or ran out of memory. */
export function RobloxStatus({ status }: { status: RobloxServerStatus | undefined }) {
	if (!status) return <span className="text-muted-foreground">–</span>;
	const bad = BAD_STATUS.has(status.status ?? "");
	return (
		<span title={`Roblox: ${statusLabel(status.status)}${status.sessions ? `, ${status.sessions} sessions, ${status.crashed} crashed` : ""}`}>
			<Tone tone={bad ? "bg-[var(--status-critical)]" : "bg-muted-foreground"}>
				{statusLabel(status.status)}
				{status.crashed ? ` · ${fmtInt(status.crashed)} client crash${status.crashed === 1 ? "" : "es"}` : ""}
			</Tone>
		</span>
	);
}

/** Roblox's stored status of these servers (empty while the backend has no key or nothing was synced). */
export function useRobloxServerStatus(jobs: string[]) {
	const asked = jobs.slice(0, 200);
	return useQuery({
		queryKey: ["roblox", "server-status", asked],
		queryFn: ({ signal }) => api.robloxServerStatus(asked, signal),
		enabled: asked.length > 0,
		retry: false,
		staleTime: 60_000,
	});
}

export function ExitReason({ reason }: { reason: string | null }) {
	if (!reason) return <span className="text-muted-foreground">–</span>;
	return reason === "Crashed" ? <Badge variant="destructive">crashed</Badge> : <span className="text-xs">{reason.toLowerCase()}</span>;
}

const fps = (v: number | null) => (v === null ? "–" : fmtNum(v, 0));
const mb = (v: number | null) => (v === null ? "–" : v >= 1024 ? `${fmtNum(v / 1024, 1)} GB` : `${fmtInt(v)} MB`);
const MATCH_TITLE = "Roblox doesn't say whose session it is: the backend matched it by server, start time and device. Unsure = another player with the same device joined that server within seconds.";

function Confidence({ value }: { value: RobloxSession["confidence"] }) {
	if (!value) return <span className="text-muted-foreground">–</span>;
	return (
		<span title={MATCH_TITLE} className={value === "unsure" ? "text-xs text-[var(--status-warning)]" : "text-xs text-muted-foreground"}>
			{value}
		</span>
	);
}

/** One Roblox session's client logs in a side sheet, newest first, read from Roblox when it opens. */
export function RobloxClientLogsSheet({ session, onClose }: { session: RobloxSession | null; onClose(): void }) {
	const [order, setOrder] = useState<"desc" | "asc">("desc");
	const logs = useInfiniteQuery({
		queryKey: ["roblox", "client-logs", session?.id ?? "", order],
		queryFn: ({ pageParam, signal }) => api.robloxClientLogs(session?.id ?? "", { ...(order === "asc" ? { order } : {}), ...(pageParam ? { pageToken: pageParam } : {}) }, signal),
		initialPageParam: "",
		getNextPageParam: (last) => last.nextPageToken ?? undefined,
		enabled: session !== null,
		retry: (count, error) => !(error instanceof ApiError && error.status >= 400 && error.status < 500) && count < 2,
		staleTime: 20_000,
	});
	const rows: RobloxLogRow[] = (logs.data?.pages ?? []).flatMap((p) => p.logs).map((e, n) => ({ ...e, n }));
	return (
		<Sheet open={session !== null} onOpenChange={(o) => !o && onClose()}>
			<SheetContent side="right" className="w-full overflow-y-auto sm:max-w-3xl md:w-[52rem]">
				<div className="space-y-4 p-4">
					<div className="space-y-1 pr-8">
						<SheetTitle>Roblox client log</SheetTitle>
						<SheetDescription>
							{session
								? `What this player's client printed (${session.platform ?? "unknown device"}, started ${fmtTime(session.startedAt)}), as Roblox kept it. Roblox session ${shortId(session.id, 8)}.`
								: ""}
						</SheetDescription>
					</div>
					<Button type="button" variant="outline" size="sm" onClick={() => setOrder((o) => (o === "desc" ? "asc" : "desc"))}>
						{order === "desc" ? "Newest first" : "Oldest first"}
					</Button>
					{logs.isPending ? (
						<LoadingBlock rows={3} />
					) : logs.isError ? (
						<ErrorState error={logs.error} title="Could not load the client log" />
					) : (
						<div className="space-y-2">
							<DataTable
								id="roblox-client-logs"
								label="Roblox client log"
								columns={ROBLOX_LOG_COLUMNS}
								data={rows}
								rowId={(e) => String(e.n)}
								pageSize={100}
								density="compact"
								maxHeight="40rem"
								empty={<EmptyState>Roblox has no client log lines for this session.</EmptyState>}
								{...MEMORY_ONLY}
							/>
							{logs.hasNextPage ? (
								<Button variant="outline" size="sm" onClick={() => logs.fetchNextPage()} disabled={logs.isFetchingNextPage}>
									{logs.isFetchingNextPage ? "Loading..." : "Load more"}
								</Button>
							) : null}
						</div>
					)}
				</div>
			</SheetContent>
		</Sheet>
	);
}

function LogButton({ session, onOpen }: { session: RobloxSession; onOpen(s: RobloxSession): void }) {
	return (
		<Button
			variant="link"
			size="sm"
			className="h-auto p-0 text-xs"
			aria-label={`Roblox client log of session ${shortId(session.id, 8)}`}
			onClick={(e) => {
				// Rows may open something else (the player's session): the button opens the log instead.
				e.stopPropagation();
				onOpen(session);
			}}
		>
			Log
		</Button>
	);
}

/** The Roblox columns for any row that carries a Roblox session (or none). */
export function robloxSessionColumns<T>(of: (row: T) => RobloxSession | undefined, onLog: ((s: RobloxSession) => void) | null): DataColumn<T>[] {
	const columns: DataColumn<T>[] = [
		{ id: "rbxFps", header: "Min FPS", type: "number", title: "The client's lowest frame rate in the session (Roblox)", accessor: (r) => of(r)?.minFps ?? null, cell: (r) => fps(of(r)?.minFps ?? null), align: "right" },
		{ id: "rbxMem", header: "Memory", type: "number", title: "The most memory the client used (Roblox)", accessor: (r) => of(r)?.memoryMb ?? null, cell: (r) => mb(of(r)?.memoryMb ?? null), align: "right" },
		{ id: "rbxRam", header: "Device RAM", type: "number", title: "The device's memory (Roblox)", accessor: (r) => of(r)?.deviceRamMb ?? null, cell: (r) => mb(of(r)?.deviceRamMb ?? null), align: "right", defaultHidden: true },
		{ id: "rbxExit", header: "Exit", type: "enum", title: "How the session ended (Roblox): crashed, ended or active", accessor: (r) => of(r)?.exitReason ?? null, cell: (r) => <ExitReason reason={of(r)?.exitReason ?? null} /> },
		{ id: "rbxOs", header: "OS", type: "enum", accessor: (r) => of(r)?.os ?? null, defaultHidden: true },
		{ id: "rbxMatch", header: "Match", type: "enum", title: MATCH_TITLE, accessor: (r) => of(r)?.confidence ?? null, cell: (r) => <Confidence value={of(r)?.confidence ?? null} /> },
	];
	if (onLog) {
		columns.push({
			id: "rbxLog",
			header: "Client log",
			type: "boolean",
			title: "What the client printed, as Roblox kept it",
			accessor: (r) => of(r) !== undefined,
			cell: (r) => {
				const s = of(r);
				return s ? <LogButton session={s} onOpen={onLog} /> : null;
			},
		});
	}
	return columns;
}

/** Roblox's sessions matched to these sessions of ours (the latest per sid when it ran on several servers). */
export function useRobloxSessions(sids: string[]) {
	const asked = sids.slice(0, 200);
	const q = useQuery({
		queryKey: ["roblox", "sessions", asked],
		queryFn: ({ signal }) => api.robloxSessions(asked, signal),
		enabled: asked.length > 0,
		retry: false,
		staleTime: 60_000,
	});
	const bySid = useMemo(() => {
		const out = new Map<string, RobloxSession>();
		for (const [sid, list] of Object.entries(q.data?.sessions ?? {})) {
			const last = list.at(-1);
			if (last) out.set(sid, last);
		}
		return out;
	}, [q.data]);
	return { bySid, any: bySid.size > 0 };
}

/** The server page: Roblox's play sessions on this server (stored by the sync a few minutes after it closed). */
export function RobloxSessionsSection({ job }: { job: string }) {
	const canReadLogs = allows(useAuth(), "sensitive:read");
	const [open, setOpen] = useState<RobloxSession | null>(null);
	const q = useQuery({ queryKey: ["roblox", "server-sessions", job], queryFn: ({ signal }) => api.robloxServerSessions(job, signal), retry: false, staleTime: 60_000 });
	const status = useRobloxServerStatus([job]);
	const server = status.data?.servers[job];
	const sessions = q.data?.sessions ?? [];
	// Nothing to show (no key, or the sync hasn't reached this server): the section stays out of the way.
	if (q.isPending || q.isError || (!sessions.length && !server)) return null;
	const columns: DataColumn<RobloxSession>[] = [
		{ id: "start", header: "Started (UTC)", type: "date", accessor: (s) => s.startedAt, cell: (s) => fmtTime(s.startedAt), className: "font-mono text-xs tabular-nums whitespace-nowrap" },
		{ id: "platform", header: "Device", type: "enum", accessor: (s) => s.platform },
		{ id: "player", header: "Our session", type: "text", accessor: (s) => s.sid, cell: (s) => (s.sid ? <span className="font-mono text-xs">{shortId(s.sid)}</span> : <span className="text-muted-foreground">not matched</span>) },
		...robloxSessionColumns<RobloxSession>((s) => s, canReadLogs ? setOpen : null),
	];
	const crashed = sessions.filter((s) => s.exitReason === "Crashed").length;
	return (
		<Section
			title="Roblox sessions"
			description={`Roblox's own record of the players' sessions on this server: client FPS, memory and how each ended.${server ? ` Roblox says the server ${statusLabel(server.status)}${server.terminatedAt ? ` at ${fmtTime(server.terminatedAt)}` : ""}.` : ""}`}
		>
			<div className="space-y-2">
				{server ? (
					<p className="flex flex-wrap items-center gap-3 text-xs">
						<RobloxStatus status={server} />
						{server.memoryMb !== null ? <span className="text-muted-foreground">server memory {mb(server.memoryMb)}</span> : null}
						{server.frameRate !== null ? <span className="text-muted-foreground">{fmtNum(server.frameRate, 0)} FPS</span> : null}
						{server.region ? <span className="text-muted-foreground">{server.region}</span> : null}
					</p>
				) : null}
				<DataTable id="roblox-sessions" label="Roblox sessions" columns={columns} data={sessions} rowId={(s) => s.id} density="compact" maxHeight="24rem" {...MEMORY_ONLY} />
				<p className="text-xs text-muted-foreground">
					{fmtInt(sessions.length)} sessions, {fmtInt(sessions.filter((s) => s.sid).length)} matched to ours, {fmtInt(crashed)} crashed.
				</p>
			</div>
			<RobloxClientLogsSheet session={open} onClose={() => setOpen(null)} />
		</Section>
	);
}
