/**
 * Settings, Access (plans/38): who gets in. API keys (machines: game servers, the CLI, bots and agents), Roles (sets of
 * permissions), Users (Roblox accounts that sign in) and Devices (trusted browsers, the mobile app's sessions).
 *
 * Built-in keys are the backend's environment tokens, explained in plain words; they are rotated on Coolify, never here.
 * Built-in roles can't be deleted; admin and fleet are fixed, the others have an editable permission set. Custom roles
 * are editable and deletable. Every user row is editable here. A control is off when the session may not give what it
 * would give: the backend refuses granting up either way. A new key is shown once and never again.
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
import type { AccessKey, AccessRole, AccessUser, AccessUserSource, AuditEntry, CentralLoginInfo, CreatedKey, Permission, PermissionInfo, RoleList } from "@/lib/types";

export const KEYS_KEY = ["access-keys"] as const;
export const ROLES_KEY = ["access-roles"] as const;
export const USERS_KEY = ["access-users"] as const;

export const ACCESS_TABS = ["keys", "roles", "users", "devices"] as const;
export type AccessTab = (typeof ACCESS_TABS)[number];
const TAB_TITLES: Record<AccessTab, string> = { keys: "API keys", roles: "Roles", users: "Users", devices: "Devices" };

/** Where a user row came from, in plain words. */
export const SOURCE_TEXT: Record<AccessUserSource, string> = { explorer: "explorer", cli: "CLI owner sync", migrated: "migrated" };
const SOURCE_TITLE: Record<AccessUserSource, string> = {
	explorer: "Added in the explorer (or the CLI's users add)",
	cli: "Added by the CLI's owner sync (typetorch settings)",
	migrated: "Carried over once from the old sign-in lists",
};

/** Whether the session holds every permission of a set (it can only give what it holds). */
export function holdsAll(held: readonly Permission[] | undefined, wanted: readonly Permission[]): boolean {
	return wanted.every((p) => held?.includes(p));
}

/** The permissions of some roles, in the list's order. */
export function permissionsOfRoles(roles: readonly AccessRole[], names: readonly string[], order: readonly PermissionInfo[]): Permission[] {
	const held = new Set(roles.filter((r) => names.includes(r.name)).flatMap((r) => r.permissions));
	return order.map((p) => p.name).filter((p) => held.has(p));
}

/** What an access change did, in a few words. */
export function accessWhatFor(e: Pick<AuditEntry, "action" | "details">): string {
	const d = (e.details ?? {}) as Record<string, unknown>;
	const list = (v: unknown) => (Array.isArray(v) ? v.join(", ") : "");
	const subject = typeof d.name === "string" ? d.name : typeof d.userId === "number" ? String(d.userId) : typeof d.id === "string" ? d.id : "";
	const change = d.before !== undefined || d.after !== undefined ? `${list(d.before) || "none"} -> ${list(d.after) || "none"}` : list(d.roles) || list(d.permissions);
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

/** Role checkboxes: each with its description; a role the session can't give is off. */
function RolePicker({ roles, value, onChange, held, label }: { roles: AccessRole[]; value: string[]; onChange(next: string[]): void; held: Permission[]; label: string }) {
	const id = useId();
	return (
		<fieldset className="space-y-1.5" aria-label={label}>
			<legend className="text-sm font-medium">{label}</legend>
			<div className="grid gap-1.5 sm:grid-cols-2">
				{roles.map((r) => {
					const allowed = holdsAll(held, r.permissions);
					const checked = value.includes(r.name);
					return (
						<label key={r.name} htmlFor={`${id}-${r.name}`} className={`flex items-start gap-2 rounded-md border p-2 text-sm ${allowed ? "cursor-pointer" : "opacity-60"}`} title={allowed ? undefined : "You don't hold every permission of this role"}>
							<input
								id={`${id}-${r.name}`}
								type="checkbox"
								className="mt-0.5 size-4 accent-primary"
								checked={checked}
								disabled={!allowed && !checked}
								onChange={(e) => onChange(e.target.checked ? [...value, r.name] : value.filter((n) => n !== r.name))}
							/>
							<span className="min-w-0">
								<span className="flex flex-wrap items-center gap-1.5 font-medium">
									{r.name}
									{r.builtIn ? <Badge variant="outline">built-in</Badge> : null}
								</span>
								<span className="block text-xs text-muted-foreground">{r.description || r.permissions.join(", ")}</span>
							</span>
						</label>
					);
				})}
			</div>
		</fieldset>
	);
}

function RoleBadges({ names }: { names: readonly string[] }) {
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

// API keys ------------------------------------------------------------------------------------------------------------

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
								<RoleBadges names={k.roles} />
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

function CreateKey({ roles, held, onMade }: { roles: AccessRole[]; held: Permission[]; onMade(made: CreatedKey): void }) {
	const client = useQueryClient();
	const [name, setName] = useState("");
	const [picked, setPicked] = useState<string[]>([]);
	const [days, setDays] = useState<number | undefined>(undefined);
	const create = useMutation({
		mutationFn: () => api.createKey({ name: name.trim(), roles: picked, ...(days ? { expiresDays: days } : {}) }),
		onSuccess: (made) => {
			setName("");
			setPicked([]);
			setDays(undefined);
			onMade(made);
			void client.invalidateQueries({ queryKey: KEYS_KEY });
			void client.invalidateQueries({ queryKey: ROLES_KEY });
		},
	});
	const nameOk = /^[a-z0-9._-]{1,48}$/.test(name.trim());
	return (
		<Section title="New API key" description="For a machine: a bot, a CI job, an agent, a script. Give it the smallest role that does the job.">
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
				<RolePicker roles={roles} value={picked} onChange={setPicked} held={held} label="Roles" />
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

function EditRoles({
	title,
	hint,
	initial,
	roles,
	held,
	onSave,
	onCancel,
	pending,
	error,
}: {
	title: string;
	hint?: string;
	initial: string[];
	roles: AccessRole[];
	held: Permission[];
	onSave(next: string[]): void;
	onCancel(): void;
	pending: boolean;
	error: unknown;
}) {
	const [picked, setPicked] = useState(initial);
	return (
		<Section title={title} description={hint} contentClassName="space-y-3">
			<RolePicker roles={roles} value={picked} onChange={setPicked} held={held} label="Roles" />
			<ErrorLine error={error} />
			<div className="flex flex-wrap gap-2">
				<Button size="sm" disabled={!picked.length || pending} onClick={() => onSave(picked)}>
					{pending ? "Saving" : "Save roles"}
				</Button>
				<Button size="sm" variant="ghost" onClick={onCancel}>
					Cancel
				</Button>
			</div>
		</Section>
	);
}

/** A button that asks once more before it acts (with what it will do, when that needs saying). */
function ConfirmButton({ label, confirm, warning, onConfirm, disabled }: { label: string; confirm: string; warning?: string; onConfirm(): void; disabled?: boolean }) {
	const [asking, setAsking] = useState(false);
	if (asking)
		return (
			<span className="flex flex-wrap items-center justify-end gap-1">
				{warning ? <span className="text-xs text-muted-foreground">{warning}</span> : null}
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

function KeysTab({ roleList }: { roleList: RoleList | undefined }) {
	const client = useQueryClient();
	const auth = useAuth();
	const keys = useQuery({ queryKey: KEYS_KEY, queryFn: ({ signal }) => api.accessKeys(false, signal) });
	const [made, setMade] = useState<CreatedKey | null>(null);
	const [editing, setEditing] = useState<AccessKey | null>(null);
	const held = useHeld(roleList?.permissions ?? []);
	const ownKey = auth?.user?.kind === "key" ? auth.user.id : undefined;
	const update = useMutation({
		mutationFn: ({ id, roles }: { id: string; roles: string[] }) => api.updateKey(id, roles),
		onSuccess: () => {
			setEditing(null);
			void client.invalidateQueries({ queryKey: KEYS_KEY });
			void client.invalidateQueries({ queryKey: ROLES_KEY });
		},
	});
	const revoke = useMutation({
		mutationFn: (id: string) => api.revokeKey(id),
		onSettled: () => {
			void client.invalidateQueries({ queryKey: KEYS_KEY });
			void client.invalidateQueries({ queryKey: ROLES_KEY });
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
		{ id: "roles", header: "Roles", accessor: (k) => (k.roles ?? [k.role]).join(", "), cell: (k) => <RoleBadges names={k.roles ?? [k.role]} /> },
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
						<Button variant="ghost" size="xs" disabled={!mayTouch || !roleList} onClick={() => setEditing(k)}>
							Edit roles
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
						<Section title="API keys" description="Named keys (ttk_...). A revoked key stops at its next request; so do the explorer sessions made by pasting it.">
							{named.length ? (
								<DataTable id="access-keys" label="API keys" columns={columns} data={named} defaultSort={[{ id: "name", desc: false }]} urlSync={false} />
							) : (
								<EmptyState>No named keys yet. Make one below for a bot or an agent.</EmptyState>
							)}
							<ErrorLine error={revoke.error} />
						</Section>
						{editing && roleList ? (
							<EditRoles
								key={editing.id}
								title={`Roles of ${editing.name}`}
								initial={editing.roles ?? []}
								roles={roleList.roles}
								held={held}
								pending={update.isPending}
								error={update.error}
								onCancel={() => setEditing(null)}
								onSave={(roles) => update.mutate({ id: editing.id, roles })}
							/>
						) : null}
						{roleList ? <CreateKey roles={roleList.roles} held={held} onMade={setMade} /> : null}
					</div>
				);
			}}
		</QueryState>
	);
}

// Roles ---------------------------------------------------------------------------------------------------------------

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

function RoleForm({ order, held, editing, onDone }: { order: PermissionInfo[]; held: Permission[]; editing: AccessRole | null; onDone(): void }) {
	const client = useQueryClient();
	const [name, setName] = useState(editing?.name ?? "");
	const [description, setDescription] = useState(editing?.description ?? "");
	const [permissions, setPermissions] = useState<Permission[]>(editing?.permissions ?? []);
	// A built-in role keeps its name and description: only its permission set changes.
	const builtIn = editing?.builtIn === true;
	const save = useMutation({
		mutationFn: () =>
			editing ? api.updateRole(editing.name, builtIn ? { permissions } : { description, permissions }) : api.createRole({ name: name.trim(), description, permissions }),
		onSuccess: () => {
			void client.invalidateQueries({ queryKey: ROLES_KEY });
			void client.invalidateQueries({ queryKey: KEYS_KEY });
			void client.invalidateQueries({ queryKey: USERS_KEY });
			onDone();
		},
	});
	const nameOk = editing !== null || /^[a-z0-9][a-z0-9._-]{0,31}$/.test(name.trim());
	return (
		<Section
			title={editing ? `Edit role ${editing.name}` : "New role"}
			description={editing ? "Every key and user in it gets the change on their next request." : "A custom set of permissions. Built-in role names are taken."}
		>
			<form
				className="space-y-3"
				onSubmit={(e) => {
					e.preventDefault();
					save.mutate();
				}}
			>
				{editing ? null : (
					<div className="space-y-1">
						<Label htmlFor="new-role-name">Name</Label>
						<Input id="new-role-name" className="h-8 max-w-sm" placeholder="deployers" value={name} onChange={(e) => setName(e.target.value)} autoComplete="off" spellCheck={false} />
					</div>
				)}
				{builtIn ? (
					<p className="text-sm text-muted-foreground">{editing?.description} (a built-in role: its name and description stay.)</p>
				) : (
					<div className="space-y-1">
						<Label htmlFor="role-description">Description</Label>
						<Input id="role-description" className="h-8 max-w-xl" placeholder="What it is for" value={description} onChange={(e) => setDescription(e.target.value)} maxLength={200} />
					</div>
				)}
				<PermissionChecklist order={order} value={permissions} onChange={setPermissions} held={held} />
				<ErrorLine error={save.error} />
				<div className="flex flex-wrap gap-2">
					<Button type="submit" size="sm" disabled={!nameOk || save.isPending}>
						{save.isPending ? "Saving" : editing ? "Save role" : "Create role"}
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

function RolesTab({ roleList, error }: { roleList: RoleList | undefined; error: unknown }) {
	const client = useQueryClient();
	const [editing, setEditing] = useState<AccessRole | null>(null);
	const held = useHeld(roleList?.permissions ?? []);
	const remove = useMutation({
		mutationFn: (name: string) => api.deleteRole(name),
		onSettled: () => void client.invalidateQueries({ queryKey: ROLES_KEY }),
	});
	if (!roleList) return error ? <OlderBackend error={error} /> : <EmptyState>Loading the roles...</EmptyState>;
	return (
		<div className="space-y-4">
			<Section
				title="Roles"
				description="A key or a user holds every permission of every role it is in. admin and fleet are fixed; the other built-in roles keep their name but their permissions can change. Custom roles can be edited and deleted."
			>
				<ul className="divide-y">
					{roleList.roles.map((r) => {
						const mayTouch = r.editable && holdsAll(held, r.permissions);
						return (
							<li key={r.name} className="space-y-1.5 py-3 first:pt-0 last:pb-0" data-role={r.name}>
								<div className="flex flex-wrap items-center gap-2">
									<span className="font-medium">{r.name}</span>
									{r.builtIn ? <Badge variant="outline">built-in</Badge> : <Badge variant="secondary">custom</Badge>}
									{r.editable ? null : <Badge variant="outline">fixed</Badge>}
									<span className="text-xs text-muted-foreground">
										{r.keys} key{r.keys === 1 ? "" : "s"}, {r.users} user{r.users === 1 ? "" : "s"}
									</span>
									{r.editable ? (
										<span className="ml-auto flex gap-1">
											<Button variant="ghost" size="xs" disabled={!mayTouch} onClick={() => setEditing(r)}>
												Edit
											</Button>
											{r.builtIn ? null : (
												<ConfirmButton
													label="Delete"
													confirm={`Delete ${r.name}`}
													disabled={!mayTouch || r.keys + r.users > 0 || remove.isPending}
													onConfirm={() => remove.mutate(r.name)}
												/>
											)}
										</span>
									) : null}
								</div>
								{r.description ? <p className="text-sm text-muted-foreground">{r.description}</p> : null}
								<div className="flex flex-wrap gap-1">
									{r.permissions.length ? (
										r.permissions.map((p) => (
											<Badge key={p} variant="outline" className="font-mono" title={roleList.permissions.find((i) => i.name === p)?.description}>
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
			<RoleForm key={editing?.name ?? "new"} order={roleList.permissions} held={held} editing={editing} onDone={() => setEditing(null)} />
		</div>
	);
}

// Users ---------------------------------------------------------------------------------------------------------------

/** A plain avatar: the backend has no avatar lookup by UserId yet, so the UserId links to the Roblox profile instead. */
function UserAvatar() {
	return (
		<span aria-hidden className="flex size-7 shrink-0 items-center justify-center rounded-full bg-muted text-muted-foreground">
			<Users className="size-3.5" />
		</span>
	);
}

function AddUser({ roles, held }: { roles: AccessRole[]; held: Permission[] }) {
	const client = useQueryClient();
	const [userId, setUserId] = useState("");
	const [picked, setPicked] = useState<string[]>([]);
	const [note, setNote] = useState("");
	const add = useMutation({
		mutationFn: () => api.addUser({ userId: Number(userId.trim()), roles: picked, ...(note.trim() ? { note: note.trim() } : {}) }),
		onSuccess: () => {
			setUserId("");
			setPicked([]);
			setNote("");
			void client.invalidateQueries({ queryKey: USERS_KEY });
			void client.invalidateQueries({ queryKey: ROLES_KEY });
		},
	});
	const idOk = /^\d{1,16}$/.test(userId.trim()) && Number(userId.trim()) > 0;
	return (
		<Section title="Add a user" description="A Roblox account that may sign in to the explorer and the TypeTorch app with these roles' permissions.">
			<form
				className="space-y-3"
				onSubmit={(e) => {
					e.preventDefault();
					add.mutate();
				}}
			>
				<div className="grid gap-3 sm:grid-cols-2">
					<div className="space-y-1">
						<Label htmlFor="new-user-id">Roblox UserId</Label>
						<Input id="new-user-id" inputMode="numeric" className="h-8 max-w-xs tabular-nums" placeholder="123456789" value={userId} onChange={(e) => setUserId(e.target.value)} />
					</div>
					<div className="space-y-1">
						<Label htmlFor="new-user-note">Note</Label>
						<Input id="new-user-note" className="h-8" placeholder="Who this is (optional)" value={note} onChange={(e) => setNote(e.target.value)} maxLength={200} />
					</div>
				</div>
				<RolePicker roles={roles} value={picked} onChange={setPicked} held={held} label="Roles" />
				<ErrorLine error={add.error} />
				<Button type="submit" size="sm" disabled={!idOk || !picked.length || add.isPending}>
					<Plus />
					{add.isPending ? "Adding" : "Add user"}
				</Button>
			</form>
		</Section>
	);
}

const ENDS_AT_ONCE = "Ends their explorer sessions, app tokens and pushes at once.";

function UsersTab({ roleList }: { roleList: RoleList | undefined }) {
	const client = useQueryClient();
	const auth = useAuth();
	const users = useQuery({ queryKey: USERS_KEY, queryFn: ({ signal }) => api.accessUsers(signal) });
	const [editing, setEditing] = useState<AccessUser | null>(null);
	const held = useHeld(roleList?.permissions ?? []);
	const me = auth?.user?.kind === "roblox" ? auth.user.userId : undefined;
	const update = useMutation({
		mutationFn: ({ userId, roles }: { userId: number; roles: string[] }) => api.updateUser(userId, { roles }),
		onSuccess: () => {
			setEditing(null);
			void client.invalidateQueries({ queryKey: USERS_KEY });
			void client.invalidateQueries({ queryKey: ROLES_KEY });
		},
	});
	const remove = useMutation({
		mutationFn: (userId: number) => api.removeUser(userId),
		onSettled: () => {
			void client.invalidateQueries({ queryKey: USERS_KEY });
			void client.invalidateQueries({ queryKey: ROLES_KEY });
		},
	});
	const columns: DataColumn<AccessUser>[] = [
		{
			id: "user",
			header: "Roblox user",
			accessor: (u) => String(u.userId),
			cell: (u) => (
				<span className="flex items-center gap-2">
					<UserAvatar />
					<span className="min-w-0">
						<a className="font-mono text-xs underline underline-offset-2" href={`https://www.roblox.com/users/${u.userId}/profile`} target="_blank" rel="noreferrer noopener">
							{u.userId}
						</a>
						{u.userId === me ? <span className="ml-1.5 text-xs text-muted-foreground">(you)</span> : null}
						{u.note ? <span className="block max-w-56 truncate text-xs text-muted-foreground">{u.note}</span> : null}
					</span>
				</span>
			),
		},
		{ id: "roles", header: "Roles", accessor: (u) => u.roles.join(", "), cell: (u) => <RoleBadges names={u.roles} /> },
		{
			id: "source",
			header: "Source",
			type: "enum",
			accessor: (u) => SOURCE_TEXT[u.source] ?? u.source,
			cell: (u) => (
				<Badge variant="outline" className="text-[11px]" title={SOURCE_TITLE[u.source]}>
					{SOURCE_TEXT[u.source] ?? u.source}
				</Badge>
			),
			className: "text-xs",
		},
		{ id: "added", header: "Added", type: "date", accessor: (u) => u.addedAt ?? "", cell: (u) => (u.addedAt ? <span title={`${fmtTime(u.addedAt)} by ${u.addedBy ?? ""}`}>{fmtAgo(u.addedAt)}</span> : <span className="text-muted-foreground">–</span>), className: "text-xs" },
		{
			id: "actions",
			header: "",
			accessor: () => "",
			cell: (u) => {
				const mayTouch = holdsAll(held, u.permissions);
				return (
					<span className="flex flex-wrap justify-end gap-1">
						<Button variant="ghost" size="xs" disabled={!mayTouch || !roleList} onClick={() => setEditing(u)}>
							Edit roles
						</Button>
						<ConfirmButton label="Remove" confirm={`Remove ${u.userId}`} warning={ENDS_AT_ONCE} disabled={!mayTouch || u.userId === me || remove.isPending} onConfirm={() => remove.mutate(u.userId)} />
					</span>
				);
			},
		},
	];
	return (
		<QueryState query={users}>
			{(list) => (
				<div className="space-y-4">
					<Section title="Users" description={`Roblox accounts that sign in (explorer and app), and their roles. Removing a user takes all their access away: ${ENDS_AT_ONCE.toLowerCase()}`}>
						{list.length ? <DataTable id="access-users" label="Users" columns={columns} data={list} urlSync={false} /> : <EmptyState>No users yet.</EmptyState>}
						<ErrorLine error={remove.error} />
					</Section>
					{editing && roleList ? (
						<EditRoles
							key={editing.userId}
							title={`Roles of ${editing.userId}`}
							hint="A user keeps at least one role: to take all access away, remove the user."
							initial={editing.roles}
							roles={roleList.roles}
							held={held}
							pending={update.isPending}
							error={update.error}
							onCancel={() => setEditing(null)}
							onSave={(roles) => update.mutate({ userId: editing.userId, roles })}
						/>
					) : null}
					{roleList ? <AddUser roles={roleList.roles} held={held} /> : null}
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
			<AlertTitle>Roles need a newer backend</AlertTitle>
			<AlertDescription>{error instanceof ApiError && error.status === 404 ? "This backend has no roles yet (it predates them): update it, then API keys and users get roles here." : message(error)}</AlertDescription>
		</Alert>
	);
}

export function AccessPanel({ centralLogin }: { centralLogin?: CentralLoginInfo | undefined }) {
	const [params, setParams] = useSearchParams();
	const raw = params.get("access") as AccessTab | null;
	const tab: AccessTab = raw && ACCESS_TABS.includes(raw) ? raw : "keys";
	const roles = useQuery({ queryKey: ROLES_KEY, queryFn: ({ signal }) => api.accessRoles(signal), retry: false });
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
		keys: <KeysTab roleList={roles.data} />,
		roles: <RolesTab roleList={roles.data} error={roles.error} />,
		users: <UsersTab roleList={roles.data} />,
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
			{roles.isError && tab !== "roles" ? <OlderBackend error={roles.error} /> : null}
			{ACCESS_TABS.map((id) => (
				<TabsContent key={id} value={id} className="mt-2 space-y-4">
					{content[id]}
				</TabsContent>
			))}
		</Tabs>
	);
}
