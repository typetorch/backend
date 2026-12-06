/** What the Users, Roles and API keys tabs share: the queries, the rules of who may give what, the role checkboxes. */
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { CircleAlert } from "lucide-react";
import { useId } from "react";
import { CHECKBOX } from "@/components/settings/parts";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { api, ApiError } from "@/lib/api";
import { allows, useAuth } from "@/lib/auth";
import type { AccessRole, AuditEntry, Permission, PermissionInfo } from "@/lib/types";

export const KEYS_KEY = ["access-keys"] as const;
export const ROLES_KEY = ["access-roles"] as const;
export const USERS_KEY = ["access-users"] as const;

export function useRoles() {
	return useQuery({ queryKey: ROLES_KEY, queryFn: ({ signal }) => api.accessRoles(signal), retry: false });
}

/** Reads users, roles and keys again after any change (each one's counts depend on the others). */
export function useRefreshAccess(): () => void {
	const client = useQueryClient();
	return () => {
		for (const queryKey of [KEYS_KEY, ROLES_KEY, USERS_KEY]) void client.invalidateQueries({ queryKey });
	};
}

/** Whether the session holds every permission of a set (it can only give what it holds). */
export function holdsAll(held: readonly Permission[] | undefined, wanted: readonly Permission[]): boolean {
	return wanted.every((p) => held?.includes(p));
}

/** The permissions the session holds (the backend's answer, or every one for an older backend's admin). */
export function useHeld(order: readonly PermissionInfo[]): Permission[] {
	const auth = useAuth();
	return order.map((p) => p.name).filter((p) => allows(auth, p));
}

/** An access change as the end of a sentence that starts with who did it. */
export function accessWhatFor(e: Pick<AuditEntry, "action" | "details">): string {
	const d = (e.details ?? {}) as Record<string, unknown>;
	const list = (v: unknown) => (Array.isArray(v) ? v.join(", ") : "");
	const subject = typeof d.name === "string" ? d.name : typeof d.userId === "number" ? `user ${d.userId}` : typeof d.id === "string" ? d.id : "";
	const change = d.before !== undefined || d.after !== undefined ? `${list(d.before) || "none"} → ${list(d.after) || "none"}` : list(d.roles) || list(d.permissions);
	const VERBS: Record<string, string> = {
		"keys.create": "created the API key",
		"keys.update": "changed the roles of the API key",
		"keys.revoke": "revoked the API key",
		"keys.regenerate": "regenerated the API key",
		"roles.create": "created the role",
		"roles.update": "changed the role",
		"roles.delete": "deleted the role",
		"users.add": "added",
		"users.update": "changed the roles of",
		"users.remove": "removed",
	};
	const error = typeof d.error === "string" ? `(${d.error})` : "";
	return [VERBS[e.action] ?? e.action, subject, change ? `(${change})` : "", error].filter(Boolean).join(" ");
}

/** Role checkboxes; a role the session can't give is off. */
export function RolePicker({ roles, value, onChange, held }: { roles: AccessRole[]; value: string[]; onChange(next: string[]): void; held: Permission[] }) {
	const id = useId();
	return (
		<fieldset aria-label="Roles">
			<legend className="mb-1 text-xs font-medium">Roles</legend>
			{roles.map((r) => {
				const allowed = holdsAll(held, r.permissions);
				const checked = value.includes(r.name);
				return (
					<label key={r.name} htmlFor={`${id}-${r.name}`} className={`flex items-start gap-2 py-1 text-sm ${allowed ? "cursor-pointer" : "opacity-60"}`} title={allowed ? undefined : "You can't give a role that can do more than you"}>
						<input
							id={`${id}-${r.name}`}
							type="checkbox"
							className={CHECKBOX}
							checked={checked}
							disabled={!allowed && !checked}
							onChange={(e) => onChange(e.target.checked ? [...value, r.name] : value.filter((n) => n !== r.name))}
						/>
						<span className="min-w-0">
							{r.name} <span className="text-muted-foreground">{r.description}</span>
						</span>
					</label>
				);
			})}
		</fieldset>
	);
}

export function OlderBackend({ error }: { error: unknown }) {
	return (
		<Alert className="mb-4">
			<CircleAlert />
			<AlertTitle>{error instanceof ApiError && error.status === 404 ? "Roles need a newer backend" : "Could not load the roles"}</AlertTitle>
			<AlertDescription>
				{error instanceof ApiError && error.status === 404 ? "Update this backend, then users and API keys get roles here." : error instanceof Error ? error.message : String(error)}
			</AlertDescription>
		</Alert>
	);
}
