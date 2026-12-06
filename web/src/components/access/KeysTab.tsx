/**
 * Settings, API keys: for machines (the CLI, game servers, bots, agents). A new or regenerated key is shown once: the
 * Settings page holds it (`made`), so another tab doesn't lose it. Keys saved from the environment are ordinary keys.
 */
import { useMutation, useQuery } from "@tanstack/react-query";
import { Copy, Plus } from "lucide-react";
import { useId, useState } from "react";
import { EmptyState, QueryState } from "@/components/common";
import { CHECKBOX, ConfirmButton, ErrorLine, Panel, TabHead, Tags } from "@/components/settings/parts";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { api, ApiError } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { fmtAgo, fmtIn, fmtTime } from "@/lib/format";
import type { AccessKey, AccessRole, CreatedKey, Permission, RegeneratedKey } from "@/lib/types";
import { holdsAll, KEYS_KEY, OlderBackend, RolePicker, useHeld, useRefreshAccess, useRoles } from "./shared";

export type MadeKey = CreatedKey | RegeneratedKey;

/** When a regenerated key's old value stops, as a sentence. */
function oldKeyText(made: MadeKey): string | null {
	if (!("replaced" in made)) return null;
	const { stopsAt, env } = made.replaced;
	const stops = new Date(stopsAt).getTime() <= Date.now() ? "The old key has stopped working." : `The old key stops working ${fmtIn(stopsAt)}.`;
	return env ? `${stops} ${env} still holds the old one: put the new key wherever it was used.` : stops;
}

function NewKeyShown({ made, onDone }: { made: MadeKey; onDone(): void }) {
	const [copied, setCopied] = useState(false);
	const old = oldKeyText(made);
	return (
		<Panel className="space-y-3">
			<div role="status">
				<p className="text-sm font-medium">{old ? `${made.name} has a new key` : `${made.name} is ready`}</p>
				<p className="text-sm text-muted-foreground">Copy it now. It can't be shown again.</p>
			</div>
			<div className="flex flex-wrap items-center gap-2">
				<Input readOnly aria-label="The new key" className="min-w-0 flex-1 font-mono text-xs" value={made.key} onFocus={(e) => e.currentTarget.select()} />
				<Button
					size="sm"
					onClick={() =>
						void navigator.clipboard?.writeText(made.key).then(
							() => setCopied(true),
							() => setCopied(false),
						)
					}
				>
					<Copy />
					{copied ? "Copied" : "Copy"}
				</Button>
			</div>
			{old ? <p className="text-xs">{old}</p> : null}
			<Button variant="outline" size="sm" onClick={onDone}>
				I've saved it
			</Button>
		</Panel>
	);
}

const EXPIRY = [
	{ label: "Never", days: 0 },
	{ label: "30 days", days: 30 },
	{ label: "90 days", days: 90 },
	{ label: "1 year", days: 365 },
];

function NewKey({ roles, held, onMade, onDone }: { roles: AccessRole[]; held: Permission[]; onMade(made: MadeKey): void; onDone(): void }) {
	const refresh = useRefreshAccess();
	const [name, setName] = useState("");
	const [picked, setPicked] = useState<string[]>([]);
	const [days, setDays] = useState(0);
	const nameOk = /^[a-z0-9._-]{1,48}$/.test(name.trim());
	const create = useMutation({
		mutationFn: () => api.createKey({ name: name.trim(), roles: picked, ...(days ? { expiresDays: days } : {}) }),
		onSuccess: (made) => {
			onMade(made);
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
					if (nameOk && picked.length && !create.isPending) create.mutate();
				}}
			>
				<div className="grid gap-3 sm:grid-cols-2">
					<div className="space-y-1">
						<Label htmlFor="new-key-name">Name</Label>
						<Input id="new-key-name" autoFocus placeholder="discord-bot" autoComplete="off" spellCheck={false} value={name} aria-invalid={(name.trim() !== "" && !nameOk) || undefined} onChange={(e) => setName(e.target.value)} />
						{name.trim() !== "" && !nameOk ? <p className="text-xs text-destructive">Use a-z, 0-9, dots, dashes or underscores.</p> : null}
					</div>
					<div className="space-y-1">
						<span className="text-sm font-medium">Expires</span>
						<ToggleGroup type="single" variant="outline" size="sm" spacing={0} aria-label="Expires" className="bg-background" value={String(days)} onValueChange={(v) => v && setDays(Number(v))}>
							{EXPIRY.map((o) => (
								<ToggleGroupItem key={o.days} value={String(o.days)} className="data-[state=on]:bg-primary data-[state=on]:text-primary-foreground">
									{o.label}
								</ToggleGroupItem>
							))}
						</ToggleGroup>
					</div>
				</div>
				<RolePicker roles={roles} value={picked} onChange={setPicked} held={held} />
				<ErrorLine error={create.error} />
				<div className="flex gap-2">
					<Button type="submit" size="sm" disabled={!nameOk || !picked.length || create.isPending}>
						{create.isPending ? "Creating" : "Create key"}
					</Button>
					<Button type="button" size="sm" variant="ghost" onClick={onDone}>
						Cancel
					</Button>
				</div>
			</form>
		</Panel>
	);
}

function Regenerate({ apiKey, own, onMade, onDone }: { apiKey: AccessKey; own: boolean; onMade(made: MadeKey): void; onDone(): void }) {
	const id = useId();
	const refresh = useRefreshAccess();
	// Game servers pick the new key up over a while, and your own key has to outlive the answer.
	const [hours, setHours] = useState(own || apiKey.permissions.includes("ingest:write") ? 24 : 0);
	const regenerate = useMutation({
		mutationFn: () => api.regenerateKey(apiKey.id, { keepOldHours: hours }),
		onSuccess: (made) => {
			onMade(made);
			refresh();
			onDone();
		},
	});
	const error = regenerate.error instanceof ApiError && regenerate.error.status === 404 ? new Error("Not possible here: this backend is too old, or the key is gone.") : regenerate.error;
	return (
		<Panel label={`Regenerate ${apiKey.name}`}>
			<div>
				<p className="text-sm font-medium">Regenerate {apiKey.name}?</p>
				<p className="text-sm text-muted-foreground">
					You get a new key with the same {apiKey.origin ? "roles and expiry. The environment will still hold the old one, so update it too." : "name, roles and expiry."}
				</p>
			</div>
			<fieldset>
				<legend className="mb-1 text-xs font-medium">The old key</legend>
				{[
					{ value: 0, text: "Stops now", why: own ? "not possible: you're using this key" : "if it leaked" },
					{ value: 24, text: "Works for 24 more hours", why: "so nothing breaks while you swap it" },
				].map((o) => (
					<label key={o.value} htmlFor={`${id}-${o.value}`} className={`flex items-start gap-2 py-1 text-sm ${own && !o.value ? "opacity-60" : "cursor-pointer"}`}>
						<input id={`${id}-${o.value}`} type="radio" name={id} className={CHECKBOX} checked={hours === o.value} disabled={own && !o.value} onChange={() => setHours(o.value)} />
						<span>
							{o.text} <span className="text-muted-foreground">{o.why}</span>
						</span>
					</label>
				))}
			</fieldset>
			<ErrorLine error={error} />
			<div className="flex gap-2">
				<Button size="sm" disabled={regenerate.isPending} onClick={() => regenerate.mutate()}>
					{regenerate.isPending ? "Regenerating" : "Regenerate key"}
				</Button>
				<Button size="sm" variant="ghost" onClick={onDone}>
					Cancel
				</Button>
			</div>
		</Panel>
	);
}

function EditKey({ apiKey, roles, held, onDone }: { apiKey: AccessKey; roles: AccessRole[]; held: Permission[]; onDone(): void }) {
	const refresh = useRefreshAccess();
	const [picked, setPicked] = useState(apiKey.roles);
	const done = () => {
		refresh();
		onDone();
	};
	const save = useMutation({ mutationFn: () => api.updateKey(apiKey.id, picked), onSuccess: done });
	const revoke = useMutation({ mutationFn: () => api.revokeKey(apiKey.id), onSuccess: done });
	return (
		<Panel>
			{apiKey.origin ? null : <p className="font-mono text-xs text-muted-foreground">ttk_{apiKey.id}_…</p>}
			<p className="text-xs text-muted-foreground">
				{apiKey.about ?? `Created ${fmtTime(apiKey.createdAt)} by ${apiKey.createdBy}.`}
			</p>
			{apiKey.replacedBy ? null : <RolePicker roles={roles} value={picked} onChange={setPicked} held={held} />}
			<ErrorLine error={save.error ?? revoke.error} />
			<div className="flex flex-wrap items-center gap-2">
				{apiKey.replacedBy ? null : (
					<Button size="sm" disabled={!picked.length || save.isPending} onClick={() => save.mutate()}>
						{save.isPending ? "Saving" : "Save roles"}
					</Button>
				)}
				<Button size="sm" variant="ghost" onClick={onDone}>
					Cancel
				</Button>
				<span className="ml-auto">
					<ConfirmButton
						label="Revoke key"
						confirm={`Revoke ${apiKey.name}`}
						warning={apiKey.origin ? "Locks this env value out until it is changed on Coolify." : "This can't be undone."}
						disabled={revoke.isPending}
						onConfirm={() => revoke.mutate()}
					/>
				</span>
			</div>
		</Panel>
	);
}

export function KeysTab({ made, setMade }: { made: MadeKey | null; setMade(made: MadeKey | null): void }) {
	const auth = useAuth();
	const roles = useRoles();
	const keys = useQuery({ queryKey: KEYS_KEY, queryFn: ({ signal }) => api.accessKeys(false, signal) });
	const [open, setOpen] = useState<{ id: string; form: "edit" | "regenerate" } | "new" | null>(null);
	const held = useHeld(roles.data?.permissions ?? []);
	const ownKey = auth?.user?.kind === "key" ? auth.user.id : undefined;
	const close = () => setOpen(null);
	const toggle = (id: string, form: "edit" | "regenerate") => setOpen(open && open !== "new" && open.id === id && open.form === form ? null : { id, form });
	return (
		<>
			<TabHead
				title="API keys"
				description="For machines: the CLI, game servers, bots and agents."
				actions={
					<Button size="sm" disabled={!roles.data || open === "new"} onClick={() => setOpen("new")}>
						<Plus />
						New API key
					</Button>
				}
			/>
			{roles.isError ? <OlderBackend error={roles.error} /> : null}
			{made ? <NewKeyShown key={made.id} made={made} onDone={() => setMade(null)} /> : null}
			{open === "new" && roles.data ? <NewKey roles={roles.data.roles} held={held} onMade={setMade} onDone={close} /> : null}
			<QueryState query={keys}>
				{(list) =>
					list.length ? (
						<ul className="border-t">
							{list.map((k) => {
								const may = Boolean(roles.data) && holdsAll(held, k.permissions ?? []);
								const why = may ? undefined : "You can't change a key that can do more than you";
								const form = open && open !== "new" && open.id === k.id ? open.form : null;
								return (
									<li key={k.id} className="border-b" data-key={k.id}>
										<div className="flex flex-wrap items-center gap-x-3 gap-y-2 py-3">
											<div className="min-w-0 flex-1 basis-48">
												<span className="text-sm font-medium break-words">{k.name}</span>
												{k.id === ownKey ? <span className="ml-2 text-xs text-muted-foreground">You</span> : null}
												<p className="text-xs text-muted-foreground" title={k.expiresAt ? fmtTime(k.expiresAt) : undefined}>
													{k.replacedBy
														? `Replaced by a new key. Stops working ${k.expiresAt ? fmtIn(k.expiresAt) : "soon"}.`
														: `${k.lastUsedAt ? `Used ${fmtAgo(k.lastUsedAt)}` : "Never used"}. ${k.expiresAt ? (new Date(k.expiresAt).getTime() <= Date.now() ? "Expired" : `Expires ${fmtIn(k.expiresAt)}`) : "Never expires"}.`}
												</p>
											</div>
											<Tags names={k.roles ?? [k.role]} />
											<div className="flex gap-1">
												{k.replacedBy ? null : (
													<Button variant="outline" size="sm" disabled={!may} title={why} onClick={() => toggle(k.id, "regenerate")}>
														Regenerate
													</Button>
												)}
												<Button variant="ghost" size="sm" disabled={!may || k.id === ownKey} title={k.id === ownKey ? "You're signed in with this key" : why} onClick={() => toggle(k.id, "edit")}>
													Edit
												</Button>
											</div>
										</div>
										{form === "regenerate" ? <Regenerate apiKey={k} own={k.id === ownKey} onMade={setMade} onDone={close} /> : null}
										{form === "edit" && roles.data ? <EditKey apiKey={k} roles={roles.data.roles} held={held} onDone={close} /> : null}
									</li>
								);
							})}
						</ul>
					) : (
						<EmptyState>No API keys yet.</EmptyState>
					)
				}
			</QueryState>
		</>
	);
}
