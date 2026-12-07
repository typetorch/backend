/**
 * Settings, Users: the Roblox accounts that may sign in, and their roles. A row opens its editor in place. You can't
 * change yourself, nor anyone who can do more than you (the backend refuses both).
 */
import { useMutation, useQuery } from "@tanstack/react-query";
import { Plus } from "lucide-react";
import { useState } from "react";
import { EmptyState, QueryState } from "@/components/common";
import { ConfirmButton, ErrorLine, Panel, TabHead, Tags } from "@/components/settings/parts";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { api } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import type { AccessRole, AccessUser, Permission } from "@/lib/types";
import { holdsAll, OlderBackend, RolePicker, useHeld, useRefreshAccess, useRoles, USERS_KEY } from "./shared";

/** "123" -> a UserId, "@Name" -> a username, anything else -> null. */
export function parseWho(text: string): { userId: number } | { username: string } | null {
	const t = text.trim();
	if (/^\d{1,16}$/.test(t)) return Number(t) > 0 ? { userId: Number(t) } : null;
	return /^@?[A-Za-z0-9_]{3,20}$/.test(t) ? { username: t.replace(/^@/, "") } : null;
}

function Avatar({ user }: { user: AccessUser }) {
	if (user.avatar) return <img src={user.avatar} alt="" className="size-8 shrink-0 rounded-full bg-muted" />;
	return (
		<span aria-hidden className="flex size-8 shrink-0 items-center justify-center rounded-full bg-muted text-xs font-semibold">
			{(user.name ?? "?").slice(0, 2).toUpperCase()}
		</span>
	);
}

function AddUser({ roles, held, onDone }: { roles: AccessRole[]; held: Permission[]; onDone(): void }) {
	const refresh = useRefreshAccess();
	const [who, setWho] = useState("");
	const [note, setNote] = useState("");
	const [picked, setPicked] = useState<string[]>([]);
	const target = parseWho(who);
	const add = useMutation({
		mutationFn: () => {
			if (!target) throw new Error("not a username or ID");
			return api.addUser({ ...target, roles: picked, ...(note.trim() ? { note: note.trim() } : {}) });
		},
		onSuccess: () => {
			refresh();
			onDone();
		},
	});
	return (
		<Panel>
			<form
				className="space-y-4"
				onSubmit={(e) => {
					e.preventDefault();
					if (target && picked.length && !add.isPending) add.mutate();
				}}
			>
				<div className="grid gap-3 sm:grid-cols-2">
					<div className="space-y-1">
						<Label htmlFor="new-user">Roblox username or ID</Label>
						<Input id="new-user" autoFocus autoComplete="off" spellCheck={false} value={who} onChange={(e) => setWho(e.target.value)} />
					</div>
					<div className="space-y-1">
						<Label htmlFor="new-user-note">Note (optional)</Label>
						<Input id="new-user-note" placeholder="Map team" maxLength={200} value={note} onChange={(e) => setNote(e.target.value)} />
					</div>
				</div>
				<RolePicker roles={roles} value={picked} onChange={setPicked} held={held} />
				<ErrorLine error={add.error} />
				<div className="flex gap-2">
					<Button type="submit" size="sm" disabled={!target || !picked.length || add.isPending}>
						{add.isPending ? "Adding" : "Add user"}
					</Button>
					<Button type="button" size="sm" variant="ghost" onClick={onDone}>
						Cancel
					</Button>
				</div>
			</form>
		</Panel>
	);
}

function EditUser({ user, me, roles, held, onDone }: { user: AccessUser; me: boolean; roles: AccessRole[]; held: Permission[]; onDone(): void }) {
	const refresh = useRefreshAccess();
	const [picked, setPicked] = useState(user.roles);
	const done = () => {
		refresh();
		onDone();
	};
	const save = useMutation({ mutationFn: () => api.updateUser(user.userId, { roles: picked }), onSuccess: done });
	const remove = useMutation({ mutationFn: () => api.removeUser(user.userId), onSuccess: done });
	const profile = (
		<a className="text-xs text-muted-foreground underline underline-offset-2" href={`https://www.roblox.com/users/${user.userId}/profile`} target="_blank" rel="noreferrer noopener">
			Roblox profile
		</a>
	);
	if (me || !holdsAll(held, user.permissions))
		return (
			<Panel>
				<p className="text-sm text-muted-foreground">{me ? "You can't change your own roles. Another admin has to." : "You can't change someone who can do more than you."}</p>
				{profile}
			</Panel>
		);
	return (
		<Panel>
			<RolePicker roles={roles} value={picked} onChange={setPicked} held={held} />
			{profile}
			<ErrorLine error={save.error ?? remove.error} />
			<div className="flex flex-wrap items-center gap-2">
				<Button size="sm" disabled={!picked.length || save.isPending} onClick={() => save.mutate()}>
					{save.isPending ? "Saving" : "Save roles"}
				</Button>
				<Button size="sm" variant="ghost" onClick={onDone}>
					Cancel
				</Button>
				<span className="ml-auto">
					<ConfirmButton label="Remove user" confirm={`Remove ${user.name ?? user.userId}`} warning="They're signed out everywhere." disabled={remove.isPending} onConfirm={() => remove.mutate()} />
				</span>
			</div>
		</Panel>
	);
}

export function UsersTab() {
	const auth = useAuth();
	const roles = useRoles();
	const users = useQuery({ queryKey: USERS_KEY, queryFn: ({ signal }) => api.accessUsers(signal) });
	const [adding, setAdding] = useState(false);
	const [open, setOpen] = useState<number | null>(null);
	const held = useHeld(roles.data?.permissions ?? []);
	const me = auth?.user?.kind === "roblox" ? auth.user.userId : undefined;
	return (
		<>
			<TabHead
				title="Users"
				description="People who can sign in with Roblox. Their roles decide what they can do."
				actions={
					<Button size="sm" disabled={!roles.data || adding} onClick={() => setAdding(true)}>
						<Plus />
						Add user
					</Button>
				}
			/>
			{roles.isError ? <OlderBackend error={roles.error} /> : null}
			{adding && roles.data ? <AddUser roles={roles.data.roles} held={held} onDone={() => setAdding(false)} /> : null}
			<QueryState query={users}>
				{(list) =>
					list.length ? (
						<ul className="border-t">
							{list.map((u) => (
								<li key={u.userId} className="border-b" data-user={u.userId}>
									<button type="button" aria-expanded={open === u.userId} disabled={!roles.data} onClick={() => setOpen(open === u.userId ? null : u.userId)} className="group flex w-full cursor-pointer flex-wrap items-center gap-3 py-3 text-left">
										<Avatar user={u} />
										<span className="min-w-0 flex-1">
											<span className="text-sm font-medium group-hover:underline">{u.name ?? `User ${u.userId}`}</span>
											{u.userId === me ? <span className="ml-2 text-xs text-muted-foreground">You</span> : null}
											<span className="block truncate text-xs text-muted-foreground">{u.note || `ID ${u.userId}`}</span>
										</span>
										<Tags names={u.roles} />
									</button>
									{open === u.userId && roles.data ? <EditUser user={u} me={u.userId === me} roles={roles.data.roles} held={held} onDone={() => setOpen(null)} /> : null}
								</li>
							))}
						</ul>
					) : (
						<EmptyState>No users yet.</EmptyState>
					)
				}
			</QueryState>
		</>
	);
}
