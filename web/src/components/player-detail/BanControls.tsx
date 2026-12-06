/**
 * "Ban player" / "Unban" on the player's Bans view (admins; POST /v1/players/<pid>/ban and /unban): each opens a
 * confirmation that names the player and says what happens. The UserId it names goes with the request, so the backend
 * refuses when the pid belongs to someone else by now. Whatever the answer, the bans are read again.
 */
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Ban, Undo2 } from "lucide-react";
import { useId, useState, type FormEvent, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { api } from "@/lib/api";
import type { BanRequest, PlayerBans } from "@/lib/types";

/** Roblox's limits. */
const DISPLAY_REASON_MAX = 400;
const PRIVATE_REASON_MAX = 1000;

const LENGTHS = [
	{ id: "1h", label: "1 hour", seconds: 3600 },
	{ id: "1d", label: "1 day", seconds: 86_400 },
	{ id: "7d", label: "7 days", seconds: 7 * 86_400 },
	{ id: "30d", label: "30 days", seconds: 30 * 86_400 },
	{ id: "custom", label: "Custom", seconds: undefined },
	{ id: "permanent", label: "Permanent", seconds: null },
] as const;
type LengthId = (typeof LENGTHS)[number]["id"];

function Confirm({ title, text, children }: { title: string; text: ReactNode; children: ReactNode }) {
	const titleId = useId();
	const textId = useId();
	return (
		<div role="alertdialog" aria-labelledby={titleId} aria-describedby={textId} className="space-y-3 rounded-lg border border-destructive/50 p-3">
			<p id={titleId} className="text-sm font-medium break-words">
				{title}
			</p>
			<p id={textId} className="text-sm text-muted-foreground">
				{text}
			</p>
			{children}
		</div>
	);
}

function BanForm({ who, busy, onBan, onCancel }: { who: string; busy: boolean; onBan: (ban: Omit<BanRequest, "uid">) => void; onCancel: () => void }) {
	const id = useId();
	const [length, setLength] = useState<LengthId>("1d");
	const [days, setDays] = useState("3");
	const [displayReason, setDisplayReason] = useState("");
	const [privateReason, setPrivateReason] = useState("");
	const [alts, setAlts] = useState(true);
	const chosen = LENGTHS.find((l) => l.id === length) as (typeof LENGTHS)[number];
	const customDays = /^[1-9]\d{0,5}$/.test(days.trim()) ? Number(days) : undefined;
	const seconds = chosen.id === "custom" ? (customDays === undefined ? undefined : customDays * 86_400) : chosen.seconds;
	const words = chosen.id === "custom" ? (customDays === undefined ? undefined : `${customDays} ${customDays === 1 ? "day" : "days"}`) : chosen.label;
	const ready = seconds !== undefined && displayReason.trim() !== "" && !busy;
	const submit = (e: FormEvent) => {
		e.preventDefault();
		if (!ready) return;
		onBan({ durationSeconds: seconds, displayReason: displayReason.trim(), ...(privateReason.trim() ? { privateReason: privateReason.trim() } : {}), excludeAltAccounts: !alts });
	};
	return (
		<Confirm
			title={`Ban ${who}?`}
			text={`They are kicked and can't join any place of this experience${seconds === null ? " again until you unban them" : words ? ` for ${words}` : ""}. ${alts ? "Their alt accounts are banned too." : "Their alt accounts can still join."}`}
		>
			<form onSubmit={submit} className="space-y-3">
				<div role="group" aria-label="Ban length" className="flex flex-wrap items-center gap-2">
					{LENGTHS.map((l) => (
						<Button key={l.id} type="button" size="sm" variant={l.id === length ? "secondary" : "outline"} aria-pressed={l.id === length} onClick={() => setLength(l.id)} disabled={busy}>
							{l.label}
						</Button>
					))}
					{length === "custom" ? (
						<span className="flex items-center gap-1.5 text-sm">
							<Input className="w-20" inputMode="numeric" aria-label="Days" value={days} onChange={(e) => setDays(e.target.value)} aria-invalid={customDays === undefined} disabled={busy} />
							days
						</span>
					) : null}
				</div>
				<div className="space-y-1">
					<Label htmlFor={`${id}-shown`}>Reason shown to the player</Label>
					<Textarea id={`${id}-shown`} value={displayReason} maxLength={DISPLAY_REASON_MAX} onChange={(e) => setDisplayReason(e.target.value)} disabled={busy} required />
				</div>
				<div className="space-y-1">
					<Label htmlFor={`${id}-private`}>Private reason (optional)</Label>
					<Textarea id={`${id}-private`} value={privateReason} maxLength={PRIVATE_REASON_MAX} onChange={(e) => setPrivateReason(e.target.value)} disabled={busy} />
				</div>
				<label className="flex items-center gap-2 text-sm">
					<input type="checkbox" className="size-4 shrink-0 accent-primary" checked={alts} onChange={(e) => setAlts(e.target.checked)} disabled={busy} />
					Ban their alt accounts too
				</label>
				<div className="flex flex-wrap justify-end gap-2">
					<Button type="button" variant="ghost" size="sm" onClick={onCancel} disabled={busy}>
						Cancel
					</Button>
					<Button type="submit" variant="destructive" size="sm" disabled={!ready}>
						<Ban />
						{busy ? "Banning" : seconds === null ? "Ban permanently" : words ? `Ban for ${words}` : "Ban"}
					</Button>
				</div>
			</form>
		</Confirm>
	);
}

export function BanControls({ pid, uid, name, banned }: { pid: string; uid: number; /** The player's Roblox name, when known. */ name?: string | undefined; banned: boolean }) {
	const client = useQueryClient();
	const [open, setOpen] = useState<"ban" | "unban" | null>(null);
	const who = name ? `${name}, UserId ${uid}` : `UserId ${uid}`;
	const change = useMutation({
		mutationFn: (ban: Omit<BanRequest, "uid"> | null) => (ban ? api.banPlayer(pid, { ...ban, uid }) : api.unbanPlayer(pid, uid)),
		retry: false,
		onSuccess: (answer) => {
			setOpen(null);
			client.setQueryData<PlayerBans>(["player-bans", pid], (old) => (old ? { ...old, current: answer.current } : old));
		},
		onSettled: () => void client.invalidateQueries({ queryKey: ["player-bans", pid] }),
	});
	const show = (kind: "ban" | "unban" | null) => {
		change.reset();
		setOpen(kind);
	};
	const busy = change.isPending;
	return (
		<div className="space-y-2">
			{open === "ban" ? (
				<BanForm who={who} busy={busy} onBan={(ban) => change.mutate(ban)} onCancel={() => show(null)} />
			) : open === "unban" ? (
				<Confirm title={`Unban ${who}?`} text="They can join this experience again. A ban on a single place stays.">
					<div className="flex flex-wrap justify-end gap-2">
						<Button type="button" variant="ghost" size="sm" onClick={() => show(null)} disabled={busy}>
							Cancel
						</Button>
						<Button type="button" size="sm" onClick={() => change.mutate(null)} disabled={busy}>
							<Undo2 />
							{busy ? "Unbanning" : "Unban"}
						</Button>
					</div>
				</Confirm>
			) : banned ? (
				<Button type="button" variant="outline" size="sm" onClick={() => show("unban")}>
					<Undo2 />
					Unban
				</Button>
			) : (
				<Button type="button" variant="destructive" size="sm" onClick={() => show("ban")}>
					<Ban />
					Ban player
				</Button>
			)}
			{change.isError ? (
				<p role="alert" className="text-sm text-destructive">
					{change.error.message}
				</p>
			) : change.isSuccess ? (
				<p role="status" className="text-sm text-muted-foreground">
					{change.variables ? "Banned." : "Unbanned."}
				</p>
			) : null}
		</div>
	);
}
