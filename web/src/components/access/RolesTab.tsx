/**
 * Settings, Roles: named sets of permissions. admin and fleet can't change; the other built-in roles keep their name and
 * description but not their permissions; your own roles can also be deleted once nothing uses them.
 */
import { useMutation } from "@tanstack/react-query";
import { Plus } from "lucide-react";
import { useId, useState } from "react";
import { LoadingBlock } from "@/components/common";
import { CHECKBOX, ConfirmButton, ErrorLine, Panel, TabHead } from "@/components/settings/parts";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { api } from "@/lib/api";
import { plural } from "@/lib/format";
import type { AccessRole, Permission, PermissionInfo } from "@/lib/types";
import { holdsAll, OlderBackend, useHeld, useRefreshAccess, useRoles } from "./shared";

/** The permissions in plain words, in three groups. One the backend has and this list lacks goes under "Other". */
const GROUPS: { title: string; permissions: Partial<Record<Permission, string>> }[] = [
	{
		title: "See",
		permissions: {
			"explorer:read": "See the explorer",
			"analytics:sql": "Run read-only SQL",
			"players:read": "Read one player's support rows",
			"identity:resolve": "Match player ids to Roblox users",
			"sensitive:read": "See IPs, private ban reasons and the audit log",
		},
	},
	{
		title: "Change",
		permissions: {
			"settings:write": "Change server settings and alerts",
			"experiments:write": "Run experiments and live events",
			"notify:manage": "Send push notifications",
			"queries:write": "Edit saved queries",
			"maps:manage": "Manage maps",
			"fleet:debug": "Debug live game servers",
			"players:ban": "Ban and unban players",
		},
	},
	{
		title: "Full control",
		permissions: {
			"data:manage": "Erase, export and back up data",
			"access:manage": "Manage users, roles and API keys",
			"ingest:write": "Send game data (game servers)",
		},
	},
];

function grouped(order: readonly PermissionInfo[]): { title: string; items: { name: Permission; text: string; about: string }[] }[] {
	const known = new Set(GROUPS.flatMap((g) => Object.keys(g.permissions)));
	const out = GROUPS.map((g) => ({
		title: g.title,
		items: order.filter((p) => g.permissions[p.name]).map((p) => ({ name: p.name, text: g.permissions[p.name] ?? p.name, about: `${p.name}: ${p.description}` })),
	}));
	out.push({ title: "Other", items: order.filter((p) => !known.has(p.name)).map((p) => ({ name: p.name, text: p.description || p.name, about: p.name })) });
	return out.filter((g) => g.items.length);
}

function RoleForm({ role, order, held, onDone }: { role: AccessRole | null; order: PermissionInfo[]; held: Permission[]; onDone(): void }) {
	const id = useId();
	const refresh = useRefreshAccess();
	const [name, setName] = useState("");
	const [description, setDescription] = useState(role?.description ?? "");
	const [permissions, setPermissions] = useState<Permission[]>(role?.permissions ?? (held.includes("explorer:read") ? ["explorer:read"] : []));
	const done = () => {
		refresh();
		onDone();
	};
	const save = useMutation({
		mutationFn: () => (role ? api.updateRole(role.name, role.builtIn ? { permissions } : { description, permissions }) : api.createRole({ name: name.trim(), description, permissions })),
		onSuccess: done,
	});
	const remove = useMutation({ mutationFn: (gone: string) => api.deleteRole(gone), onSuccess: done });
	const fixed = role !== null && !role.editable;
	const locked = fixed || (role !== null && !holdsAll(held, role.permissions));
	const nameOk = role !== null || /^[a-z0-9][a-z0-9._-]{0,31}$/.test(name.trim());
	const inUse = role ? role.keys + role.users > 0 : false;
	return (
		<Panel>
			<form
				className="space-y-4"
				onSubmit={(e) => {
					e.preventDefault();
					if (!locked && nameOk && !save.isPending) save.mutate();
				}}
			>
				{locked ? <p className="text-sm text-muted-foreground">{fixed ? "This built-in role can't be changed." : "You can't change a role that can do more than you."}</p> : null}
				{role === null || !role.builtIn ? (
					<div className="grid gap-3 sm:grid-cols-2">
						{role === null ? (
							<div className="space-y-1">
								<Label htmlFor={`${id}-name`}>Name</Label>
								<Input id={`${id}-name`} autoFocus placeholder="moderator" autoComplete="off" spellCheck={false} value={name} aria-invalid={(name.trim() !== "" && !nameOk) || undefined} onChange={(e) => setName(e.target.value)} />
								{name.trim() !== "" && !nameOk ? <p className="text-xs text-destructive">Use a-z, 0-9, dots, dashes or underscores.</p> : null}
							</div>
						) : null}
						<div className="space-y-1">
							<Label htmlFor={`${id}-about`}>What it's for</Label>
							<Input id={`${id}-about`} maxLength={200} disabled={locked} value={description} onChange={(e) => setDescription(e.target.value)} />
						</div>
					</div>
				) : null}
				<fieldset aria-label="Permissions" className="gap-x-8 sm:columns-2">
					{grouped(order).map((g) => (
						<div key={g.title} className="mb-3 break-inside-avoid">
							<div className="text-xs font-medium">{g.title}</div>
							{g.items.map((p) => {
								const off = locked || !held.includes(p.name);
								return (
									<label key={p.name} htmlFor={`${id}-${p.name}`} title={off && !locked ? `You don't have this permission yourself. ${p.about}` : p.about} className={`flex items-start gap-2 py-1 text-sm ${off ? "opacity-60" : "cursor-pointer"}`}>
										<input
											id={`${id}-${p.name}`}
											type="checkbox"
											className={CHECKBOX}
											checked={permissions.includes(p.name)}
											disabled={off}
											onChange={(e) => setPermissions(order.map((o) => o.name).filter((n) => (n === p.name ? e.target.checked : permissions.includes(n))))}
										/>
										<span>{p.text}</span>
									</label>
								);
							})}
						</div>
					))}
				</fieldset>
				<ErrorLine error={save.error ?? remove.error} />
				<div className="flex flex-wrap items-center gap-2">
					{locked ? null : (
						<Button type="submit" size="sm" disabled={!nameOk || save.isPending}>
							{save.isPending ? "Saving" : role ? "Save role" : "Create role"}
						</Button>
					)}
					<Button type="button" size="sm" variant="ghost" onClick={onDone}>
						{locked ? "Close" : "Cancel"}
					</Button>
					{role && !role.builtIn && !locked ? (
						<span className="ml-auto">
							<ConfirmButton label="Delete role" confirm={`Delete ${role.name}`} warning="This can't be undone." title={inUse ? "Still in use" : undefined} disabled={inUse || remove.isPending} onConfirm={() => remove.mutate(role.name)} />
						</span>
					) : null}
				</div>
			</form>
		</Panel>
	);
}

export function RolesTab() {
	const roles = useRoles();
	const held = useHeld(roles.data?.permissions ?? []);
	const [adding, setAdding] = useState(false);
	const [open, setOpen] = useState<string | null>(null);
	const list = roles.data;
	return (
		<>
			<TabHead
				title="Roles"
				description="Named sets of permissions you give to users and API keys."
				actions={
					<Button size="sm" disabled={!list || adding} onClick={() => setAdding(true)}>
						<Plus />
						New role
					</Button>
				}
			/>
			{list ? (
				<>
					{adding ? <RoleForm role={null} order={list.permissions} held={held} onDone={() => setAdding(false)} /> : null}
					<ul className="border-t">
						{list.roles.map((r) => (
							<li key={r.name} className="border-b" data-role={r.name}>
								<button type="button" aria-expanded={open === r.name} onClick={() => setOpen(open === r.name ? null : r.name)} className="group flex w-full cursor-pointer items-center gap-3 py-3 text-left">
									<span className="min-w-0 flex-1">
										<span className="text-sm font-medium group-hover:underline">{r.name}</span>
										{r.builtIn ? null : <span className="ml-2 rounded bg-muted px-1.5 text-xs leading-5">Yours</span>}
										<span className="block text-xs text-muted-foreground">{r.description}</span>
									</span>
									<span className="text-xs text-muted-foreground">{[r.users ? plural(r.users, "user") : "", r.keys ? plural(r.keys, "key") : ""].filter(Boolean).join(", ") || "Unused"}</span>
								</button>
								{open === r.name ? <RoleForm role={r} order={list.permissions} held={held} onDone={() => setOpen(null)} /> : null}
							</li>
						))}
					</ul>
				</>
			) : roles.isError ? (
				<OlderBackend error={roles.error} />
			) : (
				<LoadingBlock />
			)}
		</>
	);
}
