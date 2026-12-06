// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api, ApiError } from "@/lib/api";
import { AuthProvider } from "@/lib/auth";
import type { AccessKey, AccessRole, AccessUser, AuthInfo, Permission, RoleList } from "@/lib/types";
import { AccessPanel, accessWhatFor, holdsAll, permissionsOfRoles } from "./AccessPanel";

afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
});

const ALL: Permission[] = [
	"ingest:write",
	"identity:resolve",
	"players:read",
	"players:ban",
	"explorer:read",
	"analytics:sql",
	"sensitive:read",
	"settings:write",
	"experiments:write",
	"notify:manage",
	"maps:manage",
	"queries:write",
	"fleet:debug",
	"data:manage",
	"access:manage",
];

const roles: RoleList = {
	permissions: ALL.map((name) => ({ name, description: `what ${name} allows` })),
	roles: [
		{ name: "admin", description: "Everything.", permissions: ALL, builtIn: true, editable: false, keys: 1, users: 0, createdAt: null, createdBy: null, updatedAt: null },
		{ name: "fleet", description: "Game servers.", permissions: ["ingest:write"], builtIn: true, editable: false, keys: 0, users: 0, createdAt: null, createdBy: null, updatedAt: null },
		{ name: "viewer", description: "Read-only.", permissions: ["explorer:read", "analytics:sql"], builtIn: true, editable: true, keys: 1, users: 2, createdAt: null, createdBy: null, updatedAt: null },
		{ name: "deployers", description: "CI.", permissions: ["explorer:read", "settings:write"], builtIn: false, editable: true, keys: 0, users: 0, createdAt: "2026-10-01T00:00:00.000Z", createdBy: "admin token", updatedAt: "2026-10-01T00:00:00.000Z" },
	],
};

const key = (over: Partial<AccessKey>): AccessKey => ({
	id: "abcdefghij",
	name: "standard-bot",
	roles: ["viewer"],
	permissions: ["explorer:read", "analytics:sql"],
	role: "none",
	createdAt: "2026-10-01T00:00:00.000Z",
	createdBy: "admin token",
	expiresAt: null,
	lastUsedAt: null,
	revokedAt: null,
	builtIn: false,
	...over,
});

const keys: AccessKey[] = [
	key({ id: "envadmin01", name: "admin (from env)", roles: ["admin"], permissions: ALL, origin: "env:admin", about: "Admin key: everything, including who gets in. The owner's CLI holds it." }),
	key({ id: "envfleet01", name: "fleet (from env)", roles: ["fleet"], permissions: ["ingest:write"], origin: "env:fleet", about: "Fleet key: game servers use it to send data. It reads nothing." }),
	key({}),
	key({ id: "zzzzzzzzzz", name: "root-bot", roles: ["admin"], permissions: ALL }),
];

const users: AccessUser[] = [
	{ userId: 7007, roles: ["viewer"], permissions: ["explorer:read", "analytics:sql"], source: "explorer", note: "data person", addedAt: "2026-10-01T00:00:00.000Z", addedBy: "admin token" },
	{ userId: 1001, roles: ["admin"], permissions: ALL, source: "cli", note: "", addedAt: null, addedBy: null },
	{ userId: 4004, roles: ["viewer"], permissions: ["explorer:read", "analytics:sql"], source: "migrated", note: "", addedAt: null, addedBy: null },
];

const admin: AuthInfo = { ok: true, role: "admin", via: "cookie", user: { kind: "roblox", userId: 1001, name: "Owner" }, permissions: ALL, roles: ["admin"] };
/** A key manager: access:manage and the viewer's reads only. */
const manager: AuthInfo = { ok: true, role: "web", via: "cookie", user: { kind: "roblox", userId: 5005, name: "Manager" }, permissions: ["explorer:read", "analytics:sql", "access:manage"], roles: ["managers"] };

function mount(o: { auth?: AuthInfo; url?: string; rolesError?: unknown } = {}) {
	if (o.rolesError) vi.spyOn(api, "accessRoles").mockRejectedValue(o.rolesError);
	else vi.spyOn(api, "accessRoles").mockResolvedValue(roles);
	vi.spyOn(api, "accessKeys").mockResolvedValue(keys);
	vi.spyOn(api, "accessUsers").mockResolvedValue(users);
	vi.spyOn(api, "mobileTokens").mockResolvedValue({ tokens: [], lifetimeDays: 60 });
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	return render(
		<QueryClientProvider client={client}>
			<AuthProvider value={o.auth ?? admin}>
				<MemoryRouter initialEntries={[o.url ?? "/settings?tab=access"]}>
					<AccessPanel />
				</MemoryRouter>
			</AuthProvider>
		</QueryClientProvider>,
	);
}
const tab = (name: string) => fireEvent.mouseDown(screen.getByRole("tab", { name }), { button: 0, ctrlKey: false });

describe("Access panel", { timeout: 20_000 }, () => {
	it("API keys: env keys inline with a from env badge and their plain words, named keys with their roles, all revocable", async () => {
		mount();
		expect(await screen.findByText("standard-bot")).toBeTruthy();
		expect(screen.queryByText("Built-in keys")).toBeNull();
		const fleetRow = screen.getByText("fleet (from env)").closest("tr") as HTMLElement;
		expect(within(fleetRow).getByText("from env")).toBeTruthy();
		expect(within(fleetRow).getByText(/game servers use it to send data/)).toBeTruthy();
		expect(within(fleetRow).queryByText(/^ttk_/)).toBeNull();
		expect(screen.getAllByText("from env").length).toBe(2);
		expect(screen.getByText("ttk_abcdefghij_...")).toBeTruthy();
		expect(screen.getAllByRole("button", { name: /^Revoke$/ }).length).toBe(4);
	});

	it("API keys: revoking an env key warns that it locks the env value out", async () => {
		const revoke = vi.spyOn(api, "revokeKey").mockResolvedValue({ ok: true, id: "envfleet01", revokedAt: "2026-10-09T12:00:00.000Z" });
		mount();
		const fleetRow = (await screen.findByText("fleet (from env)")).closest("tr") as HTMLElement;
		fireEvent.click(within(fleetRow).getByRole("button", { name: /^Revoke$/ }));
		expect(within(fleetRow).getByText(/Locks this env value out/)).toBeTruthy();
		fireEvent.click(within(fleetRow).getByRole("button", { name: "Revoke fleet (from env)" }));
		await waitFor(() => expect(revoke).toHaveBeenCalledWith("envfleet01"));
	});

	it("API keys: create shows the key once; revoke asks first", async () => {
		const created = { id: "newkeyid01", key: "ttk_newkeyid01_made-up-secret-for-the-test-0000000000000000", name: "ci-bot", roles: ["viewer"], permissions: ["explorer:read", "analytics:sql"] as Permission[], createdAt: "2026-10-09T12:00:00.000Z", expiresAt: null };
		const create = vi.spyOn(api, "createKey").mockResolvedValue(created);
		const revoke = vi.spyOn(api, "revokeKey").mockResolvedValue({ ok: true, id: "abcdefghij", revokedAt: "2026-10-09T12:00:00.000Z" });
		mount();
		const name = (await screen.findByLabelText("Name")) as HTMLInputElement;
		const submit = screen.getByRole("button", { name: /Create key/ }) as HTMLButtonElement;
		expect(submit.disabled).toBe(true);
		fireEvent.change(name, { target: { value: "ci-bot" } });
		const picker = screen.getByRole("group", { name: "Roles" });
		fireEvent.click(within(picker).getByLabelText(/viewer/));
		fireEvent.click(screen.getByRole("radio", { name: "90 days" }));
		expect(submit.disabled).toBe(false);
		fireEvent.click(submit);
		await waitFor(() => expect(create).toHaveBeenCalledWith({ name: "ci-bot", roles: ["viewer"], expiresDays: 90 }));
		const shown = (await screen.findByLabelText("The new key")) as HTMLInputElement;
		expect(shown.value).toBe(created.key);
		expect(screen.getByText(/shown only this once/)).toBeTruthy();
		fireEvent.click(screen.getByRole("button", { name: "Done" }));
		expect(screen.queryByLabelText("The new key")).toBeNull();
		// Revoke: a second click confirms.
		const botRow = screen.getByText("standard-bot").closest("tr") as HTMLElement;
		fireEvent.click(within(botRow).getByRole("button", { name: /^Revoke$/ }));
		expect(revoke).not.toHaveBeenCalled();
		fireEvent.click(within(botRow).getByRole("button", { name: "Revoke standard-bot" }));
		await waitFor(() => expect(revoke).toHaveBeenCalledWith("abcdefghij"));
	});

	it("no granting up: a key manager can't pick admin or fleet, nor touch an admin key", async () => {
		mount({ auth: manager });
		await screen.findByText("standard-bot");
		const picker = await screen.findByRole("group", { name: "Roles" });
		expect((within(picker).getByLabelText(/admin/) as HTMLInputElement).disabled).toBe(true);
		expect((within(picker).getByLabelText(/fleet/) as HTMLInputElement).disabled).toBe(true);
		expect((within(picker).getByLabelText(/viewer/) as HTMLInputElement).disabled).toBe(false);
		// The admin key's row: no edit, no revoke for this session.
		const rootRow = screen.getByText("root-bot").closest("tr") as HTMLElement;
		expect((within(rootRow).getByRole("button", { name: /Edit roles/ }) as HTMLButtonElement).disabled).toBe(true);
		expect((within(rootRow).getByRole("button", { name: /Revoke/ }) as HTMLButtonElement).disabled).toBe(true);
		expect(holdsAll(manager.permissions, ["explorer:read"])).toBe(true);
		expect(holdsAll(manager.permissions, ["data:manage"])).toBe(false);
	});

	it("Roles: admin and fleet fixed; built-in viewer edits its permissions only; custom roles edit and delete", async () => {
		const update = vi.spyOn(api, "updateRole").mockResolvedValue({ ...(roles.roles[3] as AccessRole), permissions: ["explorer:read"] });
		mount({ url: "/settings?tab=access&access=roles" });
		const fixed = await waitFor(() => {
			const el = document.querySelector('[data-role="admin"]');
			if (!el) throw new Error("no roles yet");
			return el as HTMLElement;
		});
		expect(within(fixed).getByText("built-in")).toBeTruthy();
		expect(within(fixed).getByText("fixed")).toBeTruthy();
		expect(within(fixed).queryByRole("button", { name: "Edit" })).toBeNull();
		const viewer = document.querySelector('[data-role="viewer"]') as HTMLElement;
		expect(within(viewer).getByText("1 key, 2 users")).toBeTruthy();
		expect(within(viewer).queryByRole("button", { name: /Delete/ })).toBeNull();
		fireEvent.click(within(viewer).getByRole("button", { name: "Edit" }));
		expect(await screen.findByText("Edit role viewer")).toBeTruthy();
		// A built-in role's description is fixed: no field for it, and the save sends the permissions alone.
		expect(screen.queryByLabelText("Description")).toBeNull();
		fireEvent.click(within(screen.getByRole("group", { name: "Permissions" })).getByLabelText(/identity:resolve/));
		fireEvent.click(screen.getByRole("button", { name: "Save role" }));
		await waitFor(() => expect(update).toHaveBeenCalledWith("viewer", { permissions: ["identity:resolve", "explorer:read", "analytics:sql"] }));
		const custom = document.querySelector('[data-role="deployers"]') as HTMLElement;
		expect(within(custom).getByRole("button", { name: /Delete/ })).toBeTruthy();
		fireEvent.click(within(custom).getByRole("button", { name: "Edit" }));
		expect(await screen.findByText("Edit role deployers")).toBeTruthy();
		expect(screen.getAllByText("what settings:write allows").length).toBeGreaterThan(0);
		fireEvent.click(within(screen.getByRole("group", { name: "Permissions" })).getByLabelText(/settings:write/));
		fireEvent.click(screen.getByRole("button", { name: "Save role" }));
		await waitFor(() => expect(update).toHaveBeenCalledWith("deployers", { description: "CI.", permissions: ["explorer:read"] }));
	});

	it("Users: every row editable with its source; removing says it ends sessions at once; add one with roles", async () => {
		const add = vi.spyOn(api, "addUser").mockResolvedValue(users[0] as AccessUser);
		const remove = vi.spyOn(api, "removeUser").mockResolvedValue({ ok: true, userId: 4004, sessionsEnded: 1 });
		mount({ url: "/settings?tab=access&access=users" });
		expect(await screen.findByText("CLI (owner)")).toBeTruthy();
		expect(screen.getByText("migrated")).toBeTruthy();
		expect(screen.getByText("explorer")).toBeTruthy();
		expect(screen.getByText("(you)")).toBeTruthy();
		// Rows from the CLI or migrated are as editable as any other.
		const cliRow = screen.getByText("1001").closest("tr") as HTMLElement;
		expect((within(cliRow).getByRole("button", { name: /Edit roles/ }) as HTMLButtonElement).disabled).toBe(false);
		// You can't remove yourself.
		expect((within(cliRow).getByRole("button", { name: /Remove/ }) as HTMLButtonElement).disabled).toBe(true);
		const migratedRow = screen.getByText("4004").closest("tr") as HTMLElement;
		fireEvent.click(within(migratedRow).getByRole("button", { name: /Remove/ }));
		expect(within(migratedRow).getByText(/Ends their explorer sessions, app tokens and pushes at once/)).toBeTruthy();
		fireEvent.click(within(migratedRow).getByRole("button", { name: "Remove 4004" }));
		await waitFor(() => expect(remove).toHaveBeenCalledWith(4004));
		fireEvent.change(screen.getByLabelText("Roblox UserId"), { target: { value: "9009" } });
		fireEvent.change(screen.getByLabelText("Note"), { target: { value: "new analyst" } });
		fireEvent.click(within(screen.getByRole("group", { name: "Roles" })).getByLabelText(/viewer/));
		fireEvent.click(screen.getByRole("button", { name: /Add user/ }));
		await waitFor(() => expect(add).toHaveBeenCalledWith({ userId: 9009, roles: ["viewer"], note: "new analyst" }));
	});

	it("Users: editing roles can't save an empty set (remove the user instead)", async () => {
		const update = vi.spyOn(api, "updateUser").mockResolvedValue(users[0] as AccessUser);
		mount({ url: "/settings?tab=access&access=users" });
		const row = (await screen.findByText("7007")).closest("tr") as HTMLElement;
		fireEvent.click(within(row).getByRole("button", { name: /Edit roles/ }));
		expect(await screen.findByText(/to take all access away, remove the user/)).toBeTruthy();
		const editor = screen.getAllByRole("group", { name: "Roles" })[0] as HTMLElement;
		fireEvent.click(within(editor).getByLabelText(/viewer/));
		const save = screen.getByRole("button", { name: "Save roles" }) as HTMLButtonElement;
		expect(save.disabled).toBe(true);
		fireEvent.click(within(editor).getByLabelText(/deployers/));
		fireEvent.click(save);
		await waitFor(() => expect(update).toHaveBeenCalledWith(7007, { roles: ["deployers"] }));
	});

	it("tabs follow the URL; an older backend without roles says so; no old wording", async () => {
		mount({ rolesError: new ApiError(404, "not found", "/v1/admin/roles") });
		expect(await screen.findByText("Roles need a newer backend")).toBeTruthy();
		expect(screen.getByRole("tab", { name: "API keys" })).toBeTruthy();
		expect(screen.getByRole("tab", { name: "Roles" })).toBeTruthy();
		expect(screen.getByRole("tab", { name: "Users" })).toBeTruthy();
		expect(document.body.textContent ?? "").not.toMatch(/\b(members?|groups?|owner list|viewers list)\b/i);
		tab("Devices");
		expect(await screen.findByText(/Mobile app sessions/)).toBeTruthy();
	});

	it("helpers: permissions of roles in the list's order; the audit line of a change", () => {
		expect(permissionsOfRoles(roles.roles, ["viewer", "fleet"], roles.permissions)).toEqual(["ingest:write", "explorer:read", "analytics:sql"]);
		expect(accessWhatFor({ action: "keys.update", details: { id: "abcdefghij", name: "bot", before: ["viewer"], after: ["analyst"] } })).toBe("bot viewer -> analyst");
		expect(accessWhatFor({ action: "users.add", details: { userId: 9009, roles: ["viewer", "support"] } })).toBe("9009 viewer, support");
	});
});
