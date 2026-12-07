/**
 * Settings, Backups (the backend README's "Backups and restore"): the backups the server keeps, a new one, and the
 * download (a tar of a fresh backup; the backend leaves the alert webhook URL and instance.key out of it). data:manage.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Archive, Download } from "lucide-react";
import { QueryState } from "@/components/common";
import { DiskWarning } from "@/components/DiskWarning";
import { MigrationCard } from "@/components/MigrationCard";
import { Button } from "@/components/ui/button";
import { api, ApiError } from "@/lib/api";
import { fmtAgo, fmtBytes, fmtIn, fmtInt, fmtTime, plural } from "@/lib/format";
import type { BackupsStatus } from "@/lib/types";
import { Group, Row, TabHead } from "./parts";

export const BACKUPS_KEY = ["admin-backups"] as const;

/** Saves a Blob as a file (an object URL on a temporary link). */
function saveBlob(blob: Blob, name: string): void {
	const url = URL.createObjectURL(blob);
	const a = document.createElement("a");
	a.href = url;
	a.download = name;
	document.body.append(a);
	a.click();
	a.remove();
	setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

const failure = (error: Error) => (error instanceof ApiError && error.status === 429 ? "Two a minute at most: wait a moment." : error.message);
const REASONS = { scheduled: "on schedule", manual: "by hand", download: "for a download" } as const;

function Recent({ s }: { s: BackupsStatus }) {
	return (
		<>
			{s.last && !s.last.ok ? (
				<p className="mb-3 text-sm text-destructive">
					The last backup failed {fmtAgo(s.last.at)}: {s.last.error}
				</p>
			) : null}
			<Group title="Recent">
				{s.backups.map((b) => (
					<Row key={b.name} title={<span title={b.name}>{b.createdAt ? fmtTime(b.createdAt) : b.name}</span>} sub={[b.bytes === null ? "" : fmtBytes(b.bytes), b.reason ? `made ${REASONS[b.reason]}` : ""].filter(Boolean).join(", ")} />
				))}
				{s.backups.length ? null : <p className="py-3 text-sm text-muted-foreground">The server has no backups so far.</p>}
			</Group>
			<div className="mt-3 space-y-2">
				<p className="text-xs text-muted-foreground">
					{s.everyHours > 0 ? `Every ${plural(s.everyHours, "hour")}, keeping the newest ${fmtInt(s.keep)}` : `No schedule (TYPETORCH_BACKUP_HOURS=0); keeping the newest ${fmtInt(s.keep)}`}, in <span className="font-mono break-all">{s.dir}</span>.
					{s.next && s.everyHours > 0 ? ` Next ${new Date(s.next).getTime() > Date.now() ? fmtIn(s.next) : "soon"}.` : ""}
				</p>
				<DiskWarning disk={s.disk} />
			</div>
		</>
	);
}

export function BackupsTab() {
	const client = useQueryClient();
	const q = useQuery({ queryKey: BACKUPS_KEY, queryFn: ({ signal }) => api.backups(signal), refetchInterval: 60_000 });
	const now = useMutation({ mutationFn: () => api.backupNow(), onSuccess: (status) => client.setQueryData(BACKUPS_KEY, status) });
	const download = useMutation({ mutationFn: () => api.downloadBackup(), onSuccess: ({ blob, name }) => saveBlob(blob, name) });
	const busy = !q.data || q.data.running || now.isPending || download.isPending;
	return (
		<>
			<TabHead
				title="Backups"
				description="Copies of everything, made while the server runs."
				actions={
					<>
						<Button variant="outline" size="sm" onClick={() => download.mutate()} disabled={busy} title="A fresh backup as one file, without the alert webhook and the server's own key">
							<Download />
							{download.isPending ? "Preparing download" : "Download backup"}
						</Button>
						<Button size="sm" onClick={() => now.mutate()} disabled={busy}>
							<Archive />
							{now.isPending ? "Backing up" : "Back up now"}
						</Button>
					</>
				}
			/>
			{[now.error, download.error].map((e) => (e ? <p key={e.message} role="alert" className="mb-3 text-sm text-destructive">{failure(e)}</p> : null))}
			{download.isSuccess ? <p role="status" className="mb-3 text-sm">Saved {download.data.name}.</p> : null}
			<QueryState query={q} loadingRows={2}>
				{(s) => <Recent s={s} />}
			</QueryState>
			<div className="mt-7">
				<MigrationCard />
			</div>
		</>
	);
}
