/**
 * Settings, Access (plans/38): who gets in. Keys (machines: game servers, the CLI, bots and agents), Groups (sets of
 * permissions), Members (Roblox users who sign in) and Devices (trusted browsers, the mobile app's sessions).
 *
 * Built-in keys are the backend's environment tokens, explained in plain words; they are rotated on Coolify, never here.
 * Built-in groups are fixed; custom groups are editable. Members from the CLI's owner list and the Viewers setting are
 * shown read-only (they are managed there). A control is off when the session may not give what it would give: the
 * backend refuses granting up either way. A new key is shown once and never again.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CircleAlert, Copy, KeyRound, Plus, Trash2, Users } from "lucide-react";
import { useId, useState, type ReactNode } from "react";
import { useSearchParams } from "react-router";
import { CentralLoginSection } from "@/components/CentralLoginSection";
import { EmptyState, QueryState, Section } from "@/components/common";
import { DataTable, type DataColumn } from "@/components/data-table";
import { MobileSessionsCard } from "@/components/MobileSessionsCard";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { api, ApiError } from "@/lib/api";
import { allows, useAuth } from "@/lib/auth";
import { fmtAgo, fmtTime } from "@/lib/format";
import type { AccessGroup, AccessKey, AccessMember, AuditEntry, CentralLoginInfo, CreatedKey, GroupList, Permission, PermissionInfo } from "@/lib/types";

export const KEYS_KEY = ["access-keys"] as const;
export const GROUPS_KEY = ["access-groups"] as const;
export const MEMBERS_KEY = ["access-members"] as const;

export const ACCESS_TABS = ["keys", "groups", "members", "devices"] as const;
export type AccessTab = (typeof ACCESS_TABS)[number];
const TAB_TITLES: Record<AccessTab, string> = { keys: "Keys", groups: "Groups", members: "Members", devices: "Devices" };

/** Where a member comes from, in plain words. */
export const SOURCE_TEXT: Record<AccessMember["source"], string> = { explorer: "Added here", settings: "Owner list (CLI)", env: "Viewers setting" };

/** Whether the session holds every permission of a set (it can only give what it holds). */
export function holdsAll(held: readonly Permission[] | undefined, wanted: readonly Permission[]): boolean {
	return wanted.every((p) => held?.includes(p));
}

/** The permissions of some groups, in the list's order. */
export function permissionsOfGroups(groups: readonly AccessGroup[], names: readonly string[], order: readonly PermissionInfo[]): Permission[] {
	const held = new Set(groups.filter((g) => names.includes(g.name)).flatMap((g) => g.permissions));
	return order.map((p) => p.name).filter((p) => held.has(p));
}

/** What an access change did, in a few words. */
export function accessWhatFor(e: Pick<AuditEntry, "action" | "details">): string {
	const d = (e.details ?? {}) as Record<string, unknown>;
	const list = (v: unknown) => (Array.isArray(v) ? v.join(", ") : "");
	const subject = typeof d.name === "string" ? d.name : typeof d.userId === "number" ? String(d.userId) : typeof d.id === "string" ? d.id : "";
	const change = d.before !== undefined || d.after !== undefined ? `${list(d.before) || "none"} -> ${list(d.after) || "none"}` : list(d.groups) || list(d.permissions);
	return [subject, change, typeof d.error === "string" ? `(${d.error})` : ""].filter(Boolean).join(" ");
}

const message = (error: unknown) => (error instanceof ApiError || error instanceof Error ? error.message : String(error));

function ErrorLine({ error }: { error: unknown }) {
	if (!error) return null;
	return (
		<p role="alert" className="text-xs text-destructive break-words">
			{message(error)}
		</p>
	);
}

/** The permissions the session holds (the backend's answer, or every one for an older backend's admin). */
function useHeld(order: readonly PermissionInfo[]): Permission[] {
	const auth = useAuth();
	return order.map((p) => p.name).filter((p) => allows(auth, p));
}

/** Group checkboxes: each with its description; a group the session can't give is off. */
function GroupPicker({ groups, value, onChange, held, label }: { groups: AccessGroup[]; value: string[]; onChange(next: string[]): void; held: Permission[]; label: string }) {
	const id = useId();
	return (
		<fieldset className="space-y-1.5" aria-label={label}>
			<legend className="text-sm font-medium">{label}</legend>
			<div className="grid gap-1.5 sm:grid-cols-2">
				{groups.map((g) => {
					const allowed = holdsAll(held, g.permissions);
					const checked = value.includes(g.name);
					return (
						<label key={g.name} htmlFor={`${id}-${g.name}`} className={`flex items-start gap-2 rounded-md border p-2 text-sm ${allowed ? "cursor-pointer" : "opacity-60"}`} title={allowed ? undefined : "You don't hold every permission of this group"}>
							<input
								id={`${id}-${g.name}`}
								type="checkbox"
								className="mt-0.5 size-4 accent-primary"
								checked={checked}
								disabled={!allowed && !checked}
								onChange={(e) => onChange(e.target.checked ? [...value, g.name] : value.filter((n) => n !== g.name))}
							/>
							<span className="min-w-0">
								<span className="flex flex-wrap items-center gap-1.5 font-medium">
									{g.name}
									{g.builtIn ? <Badge variant="outline">built-in</Badge> : null}
								</span>
								<span className="block text-xs text-muted-foreground">{g.description || g.permissions.join(", ")}</span>
							</span>
						</label>
					);
				})}
			</div>
		</fieldset>
	);
}

function GroupBadges({ names }: { names: readonly string[] }) {
	return (
		<span className="flex flex-wrap gap-1">
			{names.map((n) => (
				<Badge key={n} variant={n === "admin" ? "default" : "secondary"}>
					{n}
				</Badge>
			))}
		</span>
	);
}

// Keys ----------------------------------------------------------------------------------------------------------------

/** The built-in keys (the backend's environment tokens) in plain words. */
function BuiltInKeys({ keys }: { keys: AccessKey[] }) {
	return (
		<Section title="Built-in keys" description="The backend's environment tokens. They always work, can't be revoked here, and are changed (rotated) in the environment on Coolify, then redeployed.">
			<ul className="space-y-3">
				{keys.map((k) => (
					<li key={k.id} className="grid gap-1 border-b pb-3 last:border-b-0 last:pb-0 md:grid-cols-[16rem_1fr]">
						<div className="min-w-0 space-y-1">
							<div className="flex flex-wrap items-center gap-1.5">
								<KeyRound className="size-4 text-muted-foreground" aria-hidden />
								<span className="font-medium">{k.id === "env:admin" ? "Admin key" : k.id === "env:lookup" ? "Lookup key" : k.id === "env:fleet-previous" ? "Previous fleet key" : k.id === "env:fleet" ? "Fleet key" : k.name}</span>
								<GroupBadges names={k.groups} />
							</div>
							<div className="break-all font-mono text-[11px] text-muted-foreground">{k.name}</div>
						</div>
						<p className="text-sm text-muted-foreground">{k.about}</p>
					</li>
				))}
			</ul>
		</Section>
	);
}

function NewKeyShown({ made, onDone }: { made: CreatedKey; onDone(): void }) {
	const [copied, setCopied] = useState(false);
	return (
		<Alert>
			<KeyRound />
			<AlertTitle>Key {made.name} made: store it now</AlertTitle>
			<AlertDescription className="space-y-2">
				<p>It is shown only this once: the backend keeps a hash, never the key. Put it in the secret store of whatever uses it.</p>
				<div className="flex flex-wrap items-center gap-2">
					<Input readOnly aria-label="The new key" className="h-8 max-w-xl font-mono text-xs" value={made.key} onFocus={(e) => e.currentTarget.select()} />
					<Button
						variant="outline"
						size="sm"
						onClick={() => {
							void navigator.clipboard?.writeText(made.key).then(
								() => setCopied(true),
								() => setCopied(false),
							);
						}}
					>
						<Copy />
						{copied ? "Copied" : "Copy"}
					</Button>
					<Button variant="ghost" size="sm" onClick={onDone}>
						Done
					</Button>
				</div>
			</AlertDescription>
		</Alert>
	);
}

const EXPIRY: { label: string; days: number | undefined }[] = [
	{ label: "Never", days: undefined },
	{ label: "30 days", days: 30 },
	{ label: "90 days", days: 90 },
	{ label: "1 year", days: 365 },
];

function CreateKey({ groups, held, onMade }: { groups: AccessGroup[]; held: Permission[]; onMade(made: CreatedKey): void }) {
	const client = useQueryClient();
	const [name, setName] = useState("");
	const [picked, setPicked] = useState<string[]>([]);
	const [days, setDays] = useState<number | undefined>(undefined);
	const create = useMutation({
		mutationFn: () => api.createKey({ name: name.trim(), groups: picked, ...(days ? { expiresDays: days } : {}) }),
		onSuccess: (made) => {
			setName("");
			setPicked([]);
			setDays(undefined);
			onMade(made);
			void client.invalidateQueries({ queryKey: KEYS_KEY });
			void client.invalidateQueries({ queryKey: GROUPS_KEY });
		},
	});
	const nameOk = /^[a-z0-9._-]{1,48}$/.test(name.trim());
	return (
		<Section title="New key" description="For a machine: a bot, a CI job, an agent, a script. Give it the smallest group that does the job.">
			<form
				className="space-y-3"
				onSubmit={(e) => {
					e.preventDefault();
					create.mutate();
				}}
			>
				<div className="space-y-1">
					<Label htmlFor="new-key-name">Name</Label>
					<Input id="new-key-name" className="h-8 max-w-sm" placeholder="standard-bot" value={name} onChange={(e) => setName(e.target.value)} autoComplete="off" spellCheck={false} />
					<p className="text-xs text-muted-foreground">a-z, 0-9, dot, dash or underscore; unique among keys that are not revoked.</p>
				</div>
				<GroupPicker groups={groups} value={picked} onChange={setPicked} held={held} label="Groups" />
				<div className="space-y-1">
					<span className="text-sm font-medium">Expires</span>
					<div className="flex flex-wrap gap-1" role="radiogroup" aria-label="Expires">
						{EXPIRY.map((o) => (
							<Button key={o.label} type="button" role="radio" aria-checked={days === o.days} variant={days === o.days ? "default" : "outline"} size="sm" onClick={() => setDays(o.days)}>
								{o.label}
							</Button>
						))}
					</div>
				</div>
				<ErrorLine error={create.error} />
				<Button type="submit" size="sm" disabled={!nameOk || !picked.length || create.isPending}>
					<Plus />
					{create.isPending ? "Creating" : "Create key"}
				</Button>
			</form>
		</Section>
	);
}

function EditGroups({ title, initial, groups, held, onSave, onCancel, pending, error }: { title: string; initial: string[]; groups: AccessGroup[]; held: Permission[]; onSave(next: string[]): void; onCancel(): void; pending: boolean; error: unknown }) {
	const [picked, setPicked] = useState(initial);
	return (
		<Section title={title} contentClassName="space-y-3">
			<GroupPicker groups={groups} value={picked} onChange={setPicked} held={held} label="Groups" />
			<ErrorLine error={error} />
			<div className="flex flex-wrap gap-2">
				<Button size="sm" disabled={!picked.length || pending} onClick={() => onSave(picked)}>
					{pending ? "Saving" : "Save groups"}
				</Button>
				<Button size="sm" variant="ghost" onClick={onCancel}>
					Cancel
				</Button>
			</div>
		</Section>
	);
}

/** A button that asks once more before it acts. */
function ConfirmButton({ label, confirm, onConfirm, disabled }: { label: string; confirm: string; onConfirm(): void; disabled?: boolean }) {
	const [asking, setAsking] = useState(false);
	if (asking)
		return (
			<span className="flex gap-1">
				<Button
					variant="destructive"
					size="xs"
					onClick={() => {
						setAsking(false);
						onConfirm();
					}}
				>
					{confirm}
				</Button>
				<Button variant="ghost" size="xs" onClick={() => setAsking(false)}>
					Cancel
				</Button>
			</span>
		);
	return (
		<Button variant="ghost" size="xs" disabled={disabled} onClick={() => setAsking(true)}>
			<Trash2 />
			{label}
		</Button>
	);
}

function KeysTab({ groupList }: { groupList: GroupList | undefined }) {
	const client = useQueryClient();
	const auth = useAuth();
	const keys = useQuery({ queryKey: KEYS_KEY, queryFn: ({ signal }) => api.accessKeys(false, signal) });
	const [made, setMade] = useState<CreatedKey | null>(null);
	const [editing, setEditing] = useState<AccessKey | null>(null);
	const held = useHeld(groupList?.permissions ?? []);
	const ownKey = auth?.user?.kind === "key" ? auth.user.id : undefined;
	const update = useMutation({
		mutationFn: ({ id, groups }: { id: string; groups: string[] }) => api.updateKey(id, groups),
		onSuccess: () => {
			setEditing(null);
			void client.invalidateQueries({ queryKey: KEYS_KEY });
			void client.invalidateQueries({ queryKey: GROUPS_KEY });
		},
	});
	const revoke = useMutation({
		mutationFn: (id: string) => api.revokeKey(id),
		onSettled: () => {
			void client.invalidateQueries({ queryKey: KEYS_KEY });
			void client.invalidateQueries({ queryKey: GROUPS_KEY });
		},
	});
	const columns: DataColumn<AccessKey>[] = [
		{
			id: "name",
			header: "Key",
			accessor: (k) => k.name,
			cell: (k) => (
				<span className="min-w-0">
					<span className="block font-medium">{k.name}</span>
					<span className="block font-mono text-[11px] text-muted-foreground">ttk_{k.id}_...</span>
				</span>
			),
		},
		{ id: "groups", header: "Groups", accessor: (k) => (k.groups ?? [k.role]).join(", "), cell: (k) => <GroupBadges names={k.groups ?? [k.role]} /> },
		{ id: "used", header: "Last used", type: "date", accessor: (k) => k.lastUsedAt ?? "", cell: (k) => (k.lastUsedAt ? <span title={fmtTime(k.lastUsedAt)}>{fmtAgo(k.lastUsedAt)}</span> : <span className="text-muted-foreground">never</span>), className: "text-xs" },
		{ id: "expires", header: "Expires", type: "date", accessor: (k) => k.expiresAt ?? "", cell: (k) => (k.expiresAt ? <span title={fmtTime(k.expiresAt)}>{fmtTime(k.expiresAt)}</span> : <span className="text-muted-foreground">never</span>), className: "text-xs" },
		{ id: "created", header: "Created", type: "date", accessor: (k) => k.createdAt, cell: (k) => <span title={`${fmtTime(k.createdAt)} by ${k.createdBy}`}>{fmtAgo(k.createdAt)}</span>, className: "text-xs", defaultHidden: true },
		{
			id: "actions",
			header: "",
			accessor: () => "",
			cell: (k) => {
				const mayTouch = holdsAll(held, k.permissions ?? []) && k.id !== ownKey;
				return (
					<span className="flex flex-wrap justify-end gap-1">
						<Button variant="ghost" size="xs" disabled={!mayTouch || !groupList} onClick={() => setEditing(k)}>
							Edit groups
						</Button>
						<ConfirmButton label="Revoke" confirm={`Revoke ${k.name}`} disabled={!mayTouch || revoke.isPending} onConfirm={() => revoke.mutate(k.id)} />
					</span>
				);
			},
		},
	];
	return (
		<QueryState query={keys}>
			{(list) => {
				const builtIn = list.filter((k) => k.builtIn);
				const named = list.filter((k) => !k.builtIn);
				return (
					<div className="space-y-4">
						{made ? <NewKeyShown made={made} onDone={() => setMade(null)} /> : null}
						<BuiltInKeys keys={builtIn} />
						<Section title="Keys" description="Named keys (ttk_...). A revoked key stops at its next request; so do the explorer sessions made by pasting it.">
							{named.length ? (
								<DataTable id="access-keys" label="Keys" columns={columns} data={named} defaultSort={[{ id: "name", desc: false }]} urlSync={false} />
							) : (
								<EmptyState>No named keys yet. Make one below for a bot or an agent.</EmptyState>
							)}
							<ErrorLine error={revoke.error} />
						</Section>
						{editing && groupList ? (
							<EditGroups
								key={editing.id}
								title={`Groups of ${editing.name}`}
								initial={editing.groups ?? []}
								groups={groupList.groups}
								held={held}
								pending={update.isPending}
								error={update.error}
								onCancel={() => setEditing(null)}
								onSave={(groups) => update.mutate({ id: editing.id, groups })}
							/>
						) : null}
						{groupList ? <CreateKey groups={groupList.groups} held={held} onMade={setMade} /> : null}
					</div>
				);
			}}
		</QueryState>
	);
}

// Groups --------------------------------------------------------------------------------------------------------------

function PermissionChecklist({ order, value, onChange, held }: { order: PermissionInfo[]; value: Permission[]; onChange(next: Permission[]): void; held: Permission[] }) {
	const id = useId();
	return (
		<fieldset className="space-y-1.5" aria-label="Permissions">
			<legend className="text-sm font-medium">Permissions</legend>
			<div className="grid gap-1.5 lg:grid-cols-2">
				{order.map((p) => {
					const allowed = held.includes(p.name);
					const checked = value.includes(p.name);
					return (
						<label key={p.name} htmlFor={`${id}-${p.name}`} className={`flex items-start gap-2 rounded-md border p-2 text-sm ${allowed ? "cursor-pointer" : "opacity-60"}`} title={allowed ? undefined : "You don't hold this permission"}>
							<input
								id={`${id}-${p.name}`}
								type="checkbox"
								className="mt-0.5 size-4 accent-primary"
								checked={checked}
								disabled={!allowed}
								onChange={(e) => onChange(e.target.checked ? order.map((o) => o.name).filter((n) => n === p.name || value.includes(n)) : value.filter((n) => n !== p.name))}
							/>
							<span className="min-w-0">
								<span className="block font-mono text-xs font-medium">{p.name}</span>
								<span className="block text-xs text-muted-foreground">{p.description}</span>
							</span>
						</label>
					);
				})}
			</div>
		</fieldset>
	);
}

function GroupForm({ order, held, editing, onDone }: { order: PermissionInfo[]; held: Permission[]; editing: AccessGroup | null; onDone(): void }) {
	const client = useQueryClient();
	const [name, setName] = useState(editing?.name ?? "");
	const [description, setDescription] = useState(editing?.description ?? "");
	const [permissions, setPermissions] = useState<Permission[]>(editing?.permissions ?? []);
	const save = useMutation({
		mutationFn: () => (editing ? api.updateGroup(editing.name, { description, permissions }) : api.createGroup({ name: name.trim(), description, permissions })),
		onSuccess: () => {
			void client.invalidateQueries({ queryKey: GROUPS_KEY });
			void client.invalidateQueries({ queryKey: KEYS_KEY });
			void client.invalidateQueries({ queryKey: MEMBERS_KEY });
			onDone();
		},
	});
	const nameOk = editing !== null || /^[a-z0-9][a-z0-9._-]{0,31}$/.test(name.trim());
	return (
		<Section title={editing ? `Edit group ${editing.name}` : "New group"} description={editing ? "Every key and member in it gets the change on their next request." : "A custom set of permissions. Built-in group names are taken."}>
			<form
				className="space-y-3"
				onSubmit={(e) => {
					e.preventDefault();
					save.mutate();
				}}
			>
				{editing ? null : (
					<div className="space-y-1">
						<Label htmlFor="new-group-name">Name</Label>
						<Input id="new-group-name" className="h-8 max-w-sm" placeholder="deployers" value={name} onChange={(e) => setName(e.target.value)} autoComplete="off" spellCheck={false} />
					</div>
				)}
				<div className="space-y-1">
					<Label htmlFor="group-description">Description</Label>
					<Input id="group-description" className="h-8 max-w-xl" placeholder="What it is for" value={description} onChange={(e) => setDescription(e.target.value)} maxLength={200} />
				</div>
				<PermissionChecklist order={order} value={permissions} onChange={setPermissions} held={held} />
				<ErrorLine error={save.error} />
				<div className="flex flex-wrap gap-2">
					<Button type="submit" size="sm" disabled={!nameOk || save.isPending}>
						{save.isPending ? "Saving" : editing ? "Save group" : "Create group"}
					</Button>
					{editing ? (
						<Button type="button" size="sm" variant="ghost" onClick={onDone}>
							Cancel
						</Button>
					) : null}
				</div>
			</form>
		</Section>
	);
}

function GroupsTab({ groupList, error }: { groupList: GroupList | undefined; error: unknown }) {
	const client = useQueryClient();
	const [editing, setEditing] = useState<AccessGroup | null>(null);
	const held = useHeld(groupList?.permissions ?? []);
	const remove = useMutation({
		mutationFn: (name: string) => api.deleteGroup(name),
		onSettled: () => void client.invalidateQueries({ queryKey: GROUPS_KEY }),
	});
	if (!groupList) return error ? <OlderBackend error={error} /> : <EmptyState>Loading the groups...</EmptyState>;
	return (
		<div className="space-y-4">
			<Section title="Groups" description="A key or a member holds every permission of every group it is in. Built-in groups are the same on every backend and can't change.">
				<ul className="divide-y">
					{groupList.groups.map((g) => {
						const mayTouch = !g.builtIn && holdsAll(held, g.permissions);
						return (
							<li key={g.name} className="space-y-1.5 py-3 first:pt-0 last:pb-0" data-group={g.name}>
								<div className="flex flex-wrap items-center gap-2">
									<span className="font-medium">{g.name}</span>
									{g.builtIn ? <Badge variant="outline">built-in</Badge> : <Badge variant="secondary">custom</Badge>}
									<span className="text-xs text-muted-foreground">
										{g.keys} key{g.keys === 1 ? "" : "s"}, {g.members} member{g.members === 1 ? "" : "s"} added here
									</span>
									{g.builtIn ? null : (
										<span className="ml-auto flex gap-1">
											<Button variant="ghost" size="xs" disabled={!mayTouch} onClick={() => setEditing(g)}>
												Edit
											</Button>
											<ConfirmButton label="Delete" confirm={`Delete ${g.name}`} disabled={!mayTouch || g.keys + g.members > 0 || remove.isPending} onConfirm={() => remove.mutate(g.name)} />
										</span>
									)}
								</div>
								{g.description ? <p className="text-sm text-muted-foreground">{g.description}</p> : null}
								<div className="flex flex-wrap gap-1">
									{g.permissions.length ? (
										g.permissions.map((p) => (
											<Badge key={p} variant="outline" className="font-mono" title={groupList.permissions.find((i) => i.name === p)?.description}>
												{p}
											</Badge>
										))
									) : (
										<span className="text-xs text-muted-foreground">No permissions</span>
									)}
								</div>
							</li>
						);
					})}
				</ul>
				<ErrorLine error={remove.error} />
			</Section>
			<GroupForm key={editing?.name ?? "new"} order={groupList.permissions} held={held} editing={editing} onDone={() => setEditing(null)} />
		</div>
	);
}

// Members -------------------------------------------------------------------------------------------------------------

/** A plain avatar: the backend has no avatar lookup by UserId yet, so the UserId links to the Roblox profile instead. */
function MemberAvatar() {
	return (
		<span aria-hidden className="flex size-7 shrink-0 items-center justify-center rounded-full bg-muted text-muted-foreground">
			<Users className="size-3.5" />
		</span>
	);
}

function AddMember({ groups, held }: { groups: AccessGroup[]; held: Permission[] }) {
	const client = useQueryClient();
	const [userId, setUserId] = useState("");
	const [picked, setPicked] = useState<string[]>([]);
	const [note, setNote] = useState("");
	const add = useMutation({
		mutationFn: () => api.addMember({ userId: Number(userId.trim()), groups: picked, ...(note.trim() ? { note: note.trim() } : {}) }),
		onSuccess: () => {
			setUserId("");
			setPicked([]);
			setNote("");
			void client.invalidateQueries({ queryKey: MEMBERS_KEY });
			void client.invalidateQueries({ queryKey: GROUPS_KEY });
		},
	});
	const idOk = /^\d{1,16}$/.test(userId.trim()) && Number(userId.trim()) > 0;
	return (
		<Section title="Add a member" description="A Roblox user who may sign in to the explorer and the TypeTorch app with these groups' permissions.">
			<form
				className="space-y-3"
				onSubmit={(e) => {
					e.preventDefault();
					add.mutate();
				}}
			>
				<div className="grid gap-3 sm:grid-cols-2">
					<div className="space-y-1">
						<Label htmlFor="new-member-id">Roblox UserId</Label>
						<Input id="new-member-id" inputMode="numeric" className="h-8 max-w-xs tabular-nums" placeholder="123456789" value={userId} onChange={(e) => setUserId(e.target.value)} />
					</div>
					<div className="space-y-1">
						<Label htmlFor="new-member-note">Note</Label>
						<Input id="new-member-note" className="h-8" placeholder="Who this is (optional)" value={note} onChange={(e) => setNote(e.target.value)} maxLength={200} />
					</div>
				</div>
				<GroupPicker groups={groups} value={picked} onChange={setPicked} held={held} label="Groups" />
				<ErrorLine error={add.error} />
				<Button type="submit" size="sm" disabled={!idOk || !picked.length || add.isPending}>
					<Plus />
					{add.isPending ? "Adding" : "Add member"}
				</Button>
			</form>
		</Section>
	);
}

function MembersTab({ groupList }: { groupList: GroupList | undefined }) {
	const client = useQueryClient();
	const auth = useAuth();
	const members = useQuery({ queryKey: MEMBERS_KEY, queryFn: ({ signal }) => api.accessMembers(signal) });
	const [editing, setEditing] = useState<AccessMember | null>(null);
	const held = useHeld(groupList?.permissions ?? []);
	const me = auth?.user?.kind === "roblox" ? auth.user.userId : undefined;
	const update = useMutation({
		mutationFn: ({ userId, groups }: { userId: number; groups: string[] }) => api.updateMember(userId, { groups }),
		onSuccess: () => {
			setEditing(null);
			void client.invalidateQueries({ queryKey: MEMBERS_KEY });
		},
	});
	const remove = useMutation({
		mutationFn: (userId: number) => api.removeMember(userId),
		onSettled: () => {
			void client.invalidateQueries({ queryKey: MEMBERS_KEY });
			void client.invalidateQueries({ queryKey: GROUPS_KEY });
		},
	});
	const columns: DataColumn<AccessMember>[] = [
		{
			id: "user",
			header: "Roblox user",
			accessor: (m) => String(m.userId),
			cell: (m) => (
				<span className="flex items-center gap-2">
					<MemberAvatar />
					<span className="min-w-0">
						<a className="font-mono text-xs underline underline-offset-2" href={`https://www.roblox.com/users/${m.userId}/profile`} target="_blank" rel="noreferrer noopener">
							{m.userId}
						</a>
						{m.userId === me ? <span className="ml-1.5 text-xs text-muted-foreground">(you)</span> : null}
						{m.note ? <span className="block max-w-56 truncate text-xs text-muted-foreground">{m.note}</span> : null}
					</span>
				</span>
			),
		},
		{ id: "groups", header: "Groups", accessor: (m) => m.groups.join(", "), cell: (m) => <GroupBadges names={m.groups} /> },
		{ id: "source", header: "From", type: "enum", accessor: (m) => SOURCE_TEXT[m.source], cell: (m) => <Badge variant={m.readOnly ? "outline" : "secondary"}>{SOURCE_TEXT[m.source]}</Badge>, className: "text-xs" },
		{ id: "added", header: "Added", type: "date", accessor: (m) => m.addedAt ?? "", cell: (m) => (m.addedAt ? <span title={`${fmtTime(m.addedAt)} by ${m.addedBy ?? ""}`}>{fmtAgo(m.addedAt)}</span> : <span className="text-muted-foreground">–</span>), className: "text-xs" },
		{
			id: "actions",
			header: "",
			accessor: () => "",
			cell: (m) => {
				if (m.readOnly) return <span className="text-xs text-muted-foreground">{m.source === "settings" ? "typetorch settings" : "General tab"}</span>;
				const mayTouch = holdsAll(held, m.permissions);
				return (
					<span className="flex flex-wrap justify-end gap-1">
						<Button variant="ghost" size="xs" disabled={!mayTouch || !groupList} onClick={() => setEditing(m)}>
							Edit groups
						</Button>
						<ConfirmButton label="Remove" confirm={`Remove ${m.userId}`} disabled={!mayTouch || m.userId === me || remove.isPending} onConfirm={() => remove.mutate(m.userId)} />
					</span>
				);
			},
		},
	];
	return (
		<QueryState query={members}>
			{(list) => (
				<div className="space-y-4">
					<Section
						title="Members"
						description="Roblox users who sign in, and their groups. Owners come from the CLI's owner list (typetorch settings) and viewers from the Viewers setting on the General tab: change them there. Removing someone ends their access on their next request."
					>
						{list.length ? <DataTable id="access-members" label="Members" columns={columns} data={list} urlSync={false} /> : <EmptyState>No members yet.</EmptyState>}
						<ErrorLine error={remove.error} />
					</Section>
					{editing && groupList ? (
						<EditGroups
							key={editing.userId}
							title={`Groups of ${editing.userId}`}
							initial={editing.groups}
							groups={groupList.groups}
							held={held}
							pending={update.isPending}
							error={update.error}
							onCancel={() => setEditing(null)}
							onSave={(groups) => update.mutate({ userId: editing.userId, groups })}
						/>
					) : null}
					{groupList ? <AddMember groups={groupList.groups} held={held} /> : null}
				</div>
			)}
		</QueryState>
	);
}

// The panel -----------------------------------------------------------------------------------------------------------

function OlderBackend({ error }: { error: unknown }) {
	return (
		<Alert>
			<CircleAlert />
			<AlertTitle>Groups need a newer backend</AlertTitle>
			<AlertDescription>{error instanceof ApiError && error.status === 404 ? "This backend has no groups yet (it predates them): update it, then keys and members get groups here." : message(error)}</AlertDescription>
		</Alert>
	);
}

export function AccessPanel({ centralLogin }: { centralLogin?: CentralLoginInfo | undefined }) {
	const [params, setParams] = useSearchParams();
	const raw = params.get("access") as AccessTab | null;
	const tab: AccessTab = raw && ACCESS_TABS.includes(raw) ? raw : "keys";
	const groups = useQuery({ queryKey: GROUPS_KEY, queryFn: ({ signal }) => api.accessGroups(signal), retry: false });
	const go = (next: string) =>
		setParams(
			(p) => {
				const copy = new URLSearchParams(p);
				if (next === "keys") copy.delete("access");
				else copy.set("access", next);
				return copy;
			},
			{ replace: true },
		);
	const content: Record<AccessTab, ReactNode> = {
		keys: <KeysTab groupList={groups.data} />,
		groups: <GroupsTab groupList={groups.data} error={groups.error} />,
		members: <MembersTab groupList={groups.data} />,
		devices: (
			<div className="space-y-4">
				{centralLogin ? <CentralLoginSection info={centralLogin} /> : null}
				<MobileSessionsCard />
			</div>
		),
	};
	return (
		<Tabs value={tab} onValueChange={go}>
			<div className="overflow-x-auto">
				<TabsList aria-label="Access sections">
					{ACCESS_TABS.map((id) => (
						<TabsTrigger key={id} value={id} className="flex-none px-2.5">
							{TAB_TITLES[id]}
						</TabsTrigger>
					))}
				</TabsList>
			</div>
			{groups.isError && tab !== "groups" ? <OlderBackend error={groups.error} /> : null}
			{ACCESS_TABS.map((id) => (
				<TabsContent key={id} value={id} className="mt-2 space-y-4">
					{content[id]}
				</TabsContent>
			))}
		</Tabs>
	);
}
