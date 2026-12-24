/**
 * Roblox's game server crash dumps in the explorer (GET /v1/roblox/crash-dumps...; the backend's optional sync of Open
 * Cloud's Experimental crash dump API). Each dump is tied to the fleet's server that crashed and the build it ran
 * (artifact, branch, generation, kernel), by the JobId inside the dump when it names one, else by place, version and time.
 *
 * - CrashesByBuildSection: the Fleet page's "build X crashed N servers" (last 24 hours or 7 days); a build opens its dumps.
 * - CrashDumpsSection: one server's or one build's dumps (the server page, the deploy page); hidden while there are none.
 * - CrashDumpSheet: one dump's full JSON, as Roblox gave it (sensitive:read: a DataModel dump may name players).
 *
 * Every value comes from Roblox and is shown as text, never as HTML.
 */
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { EmptyState, ErrorState, LoadingBlock, Section } from "@/components/common";
import { DataTable, type DataColumn } from "@/components/data-table";
import { Button } from "@/components/ui/button";
import { Sheet, SheetContent, SheetDescription, SheetTitle } from "@/components/ui/sheet";
import { api } from "@/lib/api";
import { allows, useAuth } from "@/lib/auth";
import { fmtBytes, fmtDuration, fmtInt, fmtTime, shortId } from "@/lib/format";
import type { BuildCrashes, CrashDump, CrashDumpState } from "@/lib/types";
import { JobLink, MEMORY_ONLY } from "./shared";

const MATCH_TITLE =
	"How the dump was tied to the server: job = the dump names its JobId; likely = the only server of that place version whose heartbeats stopped then; unsure = another server stopped at about the same time.";

function MatchWord({ value }: { value: CrashDump["match"] }) {
	if (!value) return <span className="text-xs text-muted-foreground">not matched</span>;
	return (
		<span title={MATCH_TITLE} className={value === "unsure" ? "text-xs text-[var(--status-warning)]" : "text-xs text-muted-foreground"}>
			{value === "job" ? "by JobId" : value}
		</span>
	);
}

/** One line about the sync: off, its last problem, or when it last ran. */
export function CrashSyncNote({ state }: { state: CrashDumpState | undefined }) {
	if (!state) return null;
	if (!state.configured)
		return <p className="text-xs text-muted-foreground">Off: the backend needs OPENCLOUD_OBSERVABILITY_KEY (a personal Open Cloud key with universe.crash-dump:read) and TYPETORCH_UNIVERSE_ID.</p>;
	if (state.error) return <p className="text-xs text-[var(--status-warning)]">Last sync: {state.error}</p>;
	return (
		<p className="text-xs text-muted-foreground">
			{fmtInt(state.dumps)} dumps kept, {fmtInt(state.matched)} tied to a server. Synced every 5 minutes{state.lastSyncAt ? `, last at ${fmtTime(state.lastSyncAt)}` : ""}.
		</p>
	);
}

function dumpColumns(onOpen: ((d: CrashDump) => void) | null, show: { server: boolean; build: boolean }): DataColumn<CrashDump>[] {
	const columns: DataColumn<CrashDump>[] = [
		{ id: "at", header: "Crashed (UTC)", type: "date", accessor: (d) => d.crashedAt, cell: (d) => fmtTime(d.crashedAt), className: "font-mono text-xs tabular-nums whitespace-nowrap" },
	];
	if (show.server)
		columns.push({ id: "job", header: "Server", type: "text", accessor: (d) => d.jobId, cell: (d) => (d.jobId ? <JobLink job={d.jobId} /> : <span className="text-muted-foreground">–</span>), className: "font-mono text-xs" });
	columns.push({ id: "match", header: "Match", type: "enum", title: MATCH_TITLE, accessor: (d) => d.match, cell: (d) => <MatchWord value={d.match} /> });
	if (show.build) {
		columns.push({ id: "artifact", header: "Build", type: "enum", accessor: (d) => d.artifact, className: "font-mono text-xs" });
		columns.push({ id: "branch", header: "Branch", type: "enum", accessor: (d) => d.branch });
	}
	columns.push(
		{ id: "generation", header: "Generation", type: "number", accessor: (d) => d.generation, align: "right" },
		{ id: "kernel", header: "Kernel", type: "enum", accessor: (d) => d.kernel, className: "text-xs" },
		{ id: "uptime", header: "Uptime", type: "number", title: "How long the server had run (Roblox)", accessor: (d) => d.uptimeS, cell: (d) => (d.uptimeS === null ? "–" : fmtDuration(d.uptimeS * 1000)), align: "right" },
		{ id: "placeVersion", header: "Place version", type: "number", accessor: (d) => d.placeVersion, align: "right", defaultHidden: true },
		{ id: "engine", header: "Engine", type: "enum", accessor: (d) => d.engineVersion, className: "font-mono text-xs", defaultHidden: true },
		{ id: "dump", header: "Dump id", type: "text", accessor: (d) => d.dumpId, cell: (d) => <span className="font-mono text-xs">{shortId(d.dumpId, 10)}</span>, defaultHidden: true },
	);
	if (onOpen) {
		columns.push({
			id: "open",
			header: "Dump",
			type: "boolean",
			title: "The full dump Roblox gave",
			accessor: (d) => d.hasDetail,
			cell: (d) =>
				d.hasDetail ? (
					<Button
						variant="link"
						size="sm"
						className="h-auto p-0 text-xs"
						aria-label={`Crash dump ${d.dumpId}`}
						onClick={(e) => {
							e.stopPropagation();
							onOpen(d);
						}}
					>
						View{d.detailBytes ? ` (${fmtBytes(d.detailBytes)})` : ""}
					</Button>
				) : (
					<span className="text-xs text-muted-foreground">not read yet</span>
				),
		});
	}
	return columns;
}

/** One dump's full JSON in a side sheet (read when it opens). */
export function CrashDumpSheet({ dump, onClose }: { dump: CrashDump | null; onClose(): void }) {
	const q = useQuery({ queryKey: ["crash-dumps", "one", dump?.dumpId ?? ""], queryFn: ({ signal }) => api.crashDump(dump?.dumpId ?? "", signal), enabled: dump !== null, retry: false, staleTime: 5 * 60_000 });
	const extra = dump ? Object.entries(dump.extra) : [];
	return (
		<Sheet open={dump !== null} onOpenChange={(o) => !o && onClose()}>
			<SheetContent side="right" className="w-full overflow-y-auto sm:max-w-3xl md:w-[52rem]">
				<div className="space-y-4 p-4">
					<div className="space-y-1 pr-8">
						<SheetTitle>Crash dump</SheetTitle>
						<SheetDescription>
							{dump
								? `Roblox's dump ${dump.dumpId}: crashed ${fmtTime(dump.crashedAt)}${dump.artifact ? `, build ${dump.artifact}` : ""}${dump.generation !== null ? ` generation ${dump.generation}` : ""}${dump.engineVersion ? `, engine ${dump.engineVersion}` : ""}.`
								: ""}
						</SheetDescription>
					</div>
					{extra.length ? (
						<dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-xs">
							{extra.map(([k, v]) => (
								<div key={k} className="contents">
									<dt className="text-muted-foreground">{k}</dt>
									<dd className="font-mono break-all">{String(v)}</dd>
								</div>
							))}
						</dl>
					) : null}
					{q.isPending ? (
						<LoadingBlock rows={4} />
					) : q.isError ? (
						<ErrorState error={q.error} title="Could not load the dump" />
					) : (
						<pre data-testid="crash-dump-json" className="max-h-[70vh] overflow-auto rounded-md border bg-muted/40 p-3 font-mono text-xs whitespace-pre-wrap break-all">
							{JSON.stringify(q.data.detail, null, 2)}
						</pre>
					)}
				</div>
			</SheetContent>
		</Sheet>
	);
}

/** One server's or one build's crash dumps; nothing at all while there are none (or the sync is off). */
export function CrashDumpsSection({ job, artifact }: { job?: string; artifact?: string }) {
	const canRead = allows(useAuth(), "sensitive:read");
	const [open, setOpen] = useState<CrashDump | null>(null);
	const q = useQuery({
		queryKey: ["crash-dumps", "list", job ?? "", artifact ?? ""],
		queryFn: ({ signal }) => api.crashDumps({ ...(job ? { job } : {}), ...(artifact ? { artifact } : {}), limit: 500 }, signal),
		enabled: Boolean(job || artifact),
		retry: false,
		staleTime: 60_000,
	});
	const dumps = q.data?.dumps ?? [];
	if (q.isPending || q.isError || !dumps.length) return null;
	const servers = new Set(dumps.map((d) => d.jobId).filter(Boolean)).size;
	return (
		<Section
			title="Crash dumps"
			description={
				job
					? "Roblox recorded a crash of this server (Open Cloud crash dumps, Experimental)."
					: `Roblox's crash dumps of servers running this build: ${fmtInt(dumps.length)} crash${dumps.length === 1 ? "" : "es"} on ${fmtInt(servers)} server${servers === 1 ? "" : "s"}.`
			}
		>
			<div className="space-y-2">
				<DataTable
					id={job ? "server-crash-dumps" : "build-crash-dumps"}
					label="Crash dumps"
					columns={dumpColumns(canRead ? setOpen : null, { server: !job, build: !artifact })}
					data={dumps}
					rowId={(d) => d.dumpId}
					defaultSort={[{ id: "at", desc: true }]}
					density="compact"
					maxHeight="24rem"
					{...MEMORY_ONLY}
				/>
				<CrashSyncNote state={q.data?.state} />
			</div>
			<CrashDumpSheet dump={open} onClose={() => setOpen(null)} />
		</Section>
	);
}

const BUILD_COLUMNS: DataColumn<BuildCrashes>[] = [
	{ id: "artifact", header: "Build", type: "text", accessor: (b) => b.artifact, className: "font-mono text-xs" },
	{ id: "branch", header: "Branch", type: "enum", accessor: (b) => b.branch },
	{ id: "servers", header: "Servers crashed", type: "number", accessor: (b) => b.servers, cell: (b) => <span className="font-medium text-[var(--status-critical)]">{fmtInt(b.servers)}</span>, align: "right" },
	{ id: "crashes", header: "Dumps", type: "number", accessor: (b) => b.crashes, align: "right" },
	{ id: "generations", header: "Generations", type: "text", accessor: (b) => b.generations.join(", ") || null, className: "text-xs" },
	{ id: "kernels", header: "Kernels", type: "text", accessor: (b) => b.kernels.join(", ") || null, className: "text-xs" },
	{ id: "last", header: "Last crash (UTC)", type: "date", accessor: (b) => b.lastAt, cell: (b) => fmtTime(b.lastAt), className: "font-mono text-xs tabular-nums whitespace-nowrap" },
];

/** The Fleet page: crashes per build ("build X crashed N servers"); hidden while the sync is off and nothing is stored. */
export function CrashesByBuildSection() {
	const [hours, setHours] = useState(24);
	const [picked, setPicked] = useState<string | null>(null);
	const q = useQuery({ queryKey: ["crash-dumps", "builds", hours], queryFn: ({ signal }) => api.crashDumpBuilds(hours, signal), retry: false, staleTime: 60_000, refetchInterval: 5 * 60_000 });
	if (q.isPending) return null;
	if (q.isError) return null;
	const data = q.data;
	if (!data.state.configured && !data.state.dumps) return null;
	return (
		<Section
			title="Crashes by build"
			description="Roblox's crash dumps of our game servers, each tied to the build the server ran. Pick a build to see its crashes."
			actions={
				<div className="flex gap-1">
					{[24, 7 * 24].map((h) => (
						<Button key={h} type="button" size="sm" variant={hours === h ? "secondary" : "ghost"} onClick={() => setHours(h)}>
							{h === 24 ? "24 hours" : "7 days"}
						</Button>
					))}
				</div>
			}
		>
			<div className="space-y-2">
				<DataTable
					id="fleet-crashes-by-build"
					label="Crashes by build"
					columns={BUILD_COLUMNS}
					data={data.builds}
					rowId={(b) => b.artifact}
					onRowClick={(b) => setPicked((p) => (p === b.artifact ? null : b.artifact))}
					defaultSort={[{ id: "servers", desc: true }]}
					density="compact"
					maxHeight="20rem"
					empty={<EmptyState>No crash dump tied to a build in the last {hours === 24 ? "24 hours" : "7 days"}.</EmptyState>}
					{...MEMORY_ONLY}
				/>
				{data.unmatched ? <p className="text-xs text-muted-foreground">{fmtInt(data.unmatched)} more dumps couldn't be tied to one of our servers.</p> : null}
				<CrashSyncNote state={data.state} />
			</div>
			{picked ? <CrashDumpsSection artifact={picked} /> : null}
		</Section>
	);
}
