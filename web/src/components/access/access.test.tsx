// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api, ApiError } from "@/lib/api";
import { AuthProvider } from "@/lib/auth";
import type { AccessKey, AccessRole, AccessUser, AuthInfo, Permission, RoleList } from "@/lib/types";
import { useState } from "react";
import { KeysTab, type MadeKey } from "./KeysTab";
import { RolesTab } from "./RolesTab";
import { accessWhatFor, holdsAll } from "./shared";
import { parseWho, UsersTab } from "./UsersTab";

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
	{ userId: 7007, name: "DataPerson", roles: ["viewer"], permissions: ["explorer:read", "analytics:sql"], source: "explorer", note: "data person", addedAt: "2026-10-01T00:00:00.000Z", addedBy: "admin token" },
	{ userId: 1001, roles: ["admin"], permissions: ALL, source: "cli", note: "", addedAt: null, addedBy: null },
	{ userId: 4004, roles: ["viewer"], permissions: ["explorer:read", "analytics:sql"], source: "migrated", note: "", addedAt: null, addedBy: null },
];

const admin: AuthInfo = { ok: true, role: "admin", via: "cookie", user: { kind: "roblox", userId: 1001, name: "Owner" }, permissions: ALL, roles: ["admin"] };
/** A key manager: access:manage and the viewer's reads only. */
const manager: AuthInfo = { ok: true, role: "web", via: "cookie", user: { kind: "roblox", userId: 5005, name: "Manager" }, permissions: ["explorer:read", "analytics:sql", "access:manage"], roles: ["managers"] };

function Keys() {
	const [made, setMade] = useState<MadeKey | null>(null);
	return <KeysTab made={made} setMade={setMade} />;
}

function mount(tab: "users" | "roles" | "keys", o: { auth?: AuthInfo; rolesError?: unknown } = {}) {
	if (o.rolesError) vi.spyOn(api, "accessRoles").mockRejectedValue(o.rolesError);
	else vi.spyOn(api, "accessRoles").mockResolvedValue(roles);
	vi.spyOn(api, "accessKeys").mockResolvedValue(keys);
	vi.spyOn(api, "accessUsers").mockResolvedValue(users);
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	return render(
		<QueryClientProvider client={client}>
			<AuthProvider value={o.auth ?? admin}>
				<MemoryRouter>
					{tab === "users" ? <UsersTab /> : tab === "roles" ? <RolesTab /> : <Keys />}
				</MemoryRouter>
			</AuthProvider>
		</QueryClientProvider>,
	);
}
/** The row of a user, role or key, once it is there. */
const find = (kind: "user" | "role" | "key", id: string | number) =>
	waitFor(() => {
		const el = document.querySelector<HTMLElement>(`[data-${kind}="${id}"]`);
		if (!el) throw new Error(`no ${kind} ${id} yet`);
		return el;
	});
const open = (el: HTMLElement) => fireEvent.click(el.querySelector("button[aria-expanded]") as HTMLElement);
const press = (el: HTMLElement, name: string | RegExp) => fireEvent.click(within(el).getByRole("button", { name }));
/** Once the roles are read too, the buttons work. */
const ready = async (name: string) => {
	const button = (await screen.findByRole("button", { name })) as HTMLButtonElement;
	await waitFor(() => expect(button.disabled).toBe(false));
	return button;
};

describe("API keys tab", { timeout: 20_000 }, () => {
	it("lists every key the same way; revoking an env key warns that it locks the env value out", async () => {
		const revoke = vi.spyOn(api, "revokeKey").mockResolvedValue({ ok: true, id: "envfleet01", revokedAt: "2026-10-09T12:00:00.000Z" });
		mount("keys");
		const fleet = await find("key", "envfleet01");
		await ready("New API key");
		expect(screen.getAllByRole("button", { name: "Regenerate" }).length).toBe(4);
		press(fleet, "Edit");
		expect(within(fleet).getByText(/game servers use it to send data/)).toBeTruthy();
		press(fleet, "Revoke key");
		expect(within(fleet).getByText(/Locks this env value out/)).toBeTruthy();
		expect(revoke).not.toHaveBeenCalled();
		press(fleet, "Revoke fleet (from env)");
		await waitFor(() => expect(revoke).toHaveBeenCalledWith("envfleet01"));
	});

	it("a new key is shown once", async () => {
		const created = { id: "newkeyid01", key: "ttk_newkeyid01_made-up-secret-for-the-test-0000000000000000", name: "ci-bot", roles: ["viewer"], permissions: ["explorer:read", "analytics:sql"] as Permission[], createdAt: "2026-10-09T12:00:00.000Z", expiresAt: null };
		const create = vi.spyOn(api, "createKey").mockResolvedValue(created);
		mount("keys");
		fireEvent.click(await ready("New API key"));
		const submit = screen.getByRole("button", { name: "Create key" }) as HTMLButtonElement;
		expect(submit.disabled).toBe(true);
		fireEvent.change(screen.getByLabelText("Name"), { target: { value: "ci-bot" } });
		fireEvent.click(within(screen.getByRole("group", { name: "Roles" })).getByLabelText(/viewer/));
		fireEvent.click(screen.getByRole("radio", { name: "90 days" }));
		fireEvent.click(submit);
		await waitFor(() => expect(create).toHaveBeenCalledWith({ name: "ci-bot", roles: ["viewer"], expiresDays: 90 }));
		expect(((await screen.findByLabelText("The new key")) as HTMLInputElement).value).toBe(created.key);
		fireEvent.click(screen.getByRole("button", { name: "I've saved it" }));
		expect(document.body.innerHTML).not.toContain("made-up-secret");
	});

	it("regenerates: an ordinary key stops now, a game server's keeps working a day; the new one is shown", async () => {
		const made = { id: "newkeyid02", key: "ttk_newkeyid02_made-up", name: "fleet", roles: ["fleet"], permissions: ["ingest:write"] as Permission[], createdAt: "2026-10-09T12:00:00.000Z", expiresAt: null, replaced: { id: "envfleet01", name: "fleet (from env)", stopsAt: new Date(Date.now() + 86_400_000).toISOString(), origin: "env:fleet", env: "TYPETORCH_API_KEY" } };
		const regenerate = vi.spyOn(api, "regenerateKey").mockResolvedValue(made as never);
		mount("keys");
		await ready("New API key");
		const bot = await find("key", "abcdefghij");
		press(bot, "Regenerate");
		expect((within(bot).getByLabelText(/Stops now/) as HTMLInputElement).checked).toBe(true);
		const fleet = await find("key", "envfleet01");
		press(fleet, "Regenerate");
		expect((within(fleet).getByLabelText(/24 more hours/) as HTMLInputElement).checked).toBe(true);
		press(fleet, "Regenerate key");
		await waitFor(() => expect(regenerate).toHaveBeenCalledWith("envfleet01", { keepOldHours: 24 }));
		expect(((await screen.findByLabelText("The new key")) as HTMLInputElement).value).toBe(made.key);
		expect(screen.getByText(/TYPETORCH_API_KEY still holds the old one/)).toBeTruthy();
	});

	it("no granting up: a key manager can't pick admin or fleet, nor touch an admin key", async () => {
		mount("keys", { auth: manager });
		fireEvent.click(await ready("New API key"));
		const picker = screen.getByRole("group", { name: "Roles" });
		expect((within(picker).getByLabelText(/admin/) as HTMLInputElement).disabled).toBe(true);
		expect((within(picker).getByLabelText(/fleet/) as HTMLInputElement).disabled).toBe(true);
		expect((within(picker).getByLabelText(/viewer/) as HTMLInputElement).disabled).toBe(false);
		const root = await find("key", "zzzzzzzzzz");
		for (const b of within(root).getAllByRole("button")) expect((b as HTMLButtonElement).disabled).toBe(true);
		expect(holdsAll(manager.permissions, ["explorer:read"])).toBe(true);
		expect(holdsAll(manager.permissions, ["data:manage"])).toBe(false);
	});

	it("you can't revoke the key you're signed in with, nor regenerate it without a grace period", async () => {
		mount("keys", { auth: { ...admin, user: { kind: "key", id: "zzzzzzzzzz", name: "root-bot" } } as AuthInfo });
		await ready("New API key");
		const own = await find("key", "zzzzzzzzzz");
		expect((within(own).getByRole("button", { name: "Edit" }) as HTMLButtonElement).disabled).toBe(true);
		press(own, "Regenerate");
		expect((within(own).getByLabelText(/Stops now/) as HTMLInputElement).disabled).toBe(true);
	});

	it("an older backend without roles says so", async () => {
		mount("keys", { rolesError: new ApiError(404, "not found", "/v1/admin/roles") });
		expect(await screen.findByText("Roles need a newer backend")).toBeTruthy();
	});
});

describe("Roles tab", { timeout: 20_000 }, () => {
	it("admin is fixed; built-in viewer edits its permissions only; your own roles edit and delete", async () => {
		const update = vi.spyOn(api, "updateRole").mockResolvedValue(roles.roles[3] as AccessRole);
		mount("roles");
		const fixed = await find("role", "admin");
		open(fixed);
		expect(within(fixed).getByText("This built-in role can't be changed.")).toBeTruthy();
		expect(within(fixed).queryByRole("button", { name: "Save role" })).toBeNull();
		const viewer = await find("role", "viewer");
		expect(within(viewer).getByText("2 users, 1 key")).toBeTruthy();
		open(viewer);
		expect(within(viewer).queryByLabelText("What it's for")).toBeNull();
		expect(within(viewer).queryByRole("button", { name: /Delete/ })).toBeNull();
		fireEvent.click(within(viewer).getByLabelText("Match player ids to Roblox users"));
		press(viewer, "Save role");
		await waitFor(() => expect(update).toHaveBeenCalledWith("viewer", { permissions: ["identity:resolve", "explorer:read", "analytics:sql"] }));
		const own = await find("role", "deployers");
		open(own);
		expect((within(own).getByRole("button", { name: "Delete role" }) as HTMLButtonElement).disabled).toBe(false);
		fireEvent.click(within(own).getByLabelText("Change server settings and alerts"));
		press(own, "Save role");
		await waitFor(() => expect(update).toHaveBeenCalledWith("deployers", { description: "CI.", permissions: ["explorer:read"] }));
	});
});

describe("Users tab", { timeout: 20_000 }, () => {
	it("adds by username or ID; removing says what it does; you can't change yourself", async () => {
		const add = vi.spyOn(api, "addUser").mockResolvedValue(users[0] as AccessUser);
		const remove = vi.spyOn(api, "removeUser").mockResolvedValue({ ok: true, userId: 4004, sessionsEnded: 1 });
		mount("users");
		await ready("Add user");
		expect(within(await find("user", 7007)).getByText("DataPerson")).toBeTruthy();
		const me = await find("user", 1001);
		expect(within(me).getByText("You")).toBeTruthy();
		open(me);
		expect(within(me).getByText(/can't change your own roles/)).toBeTruthy();
		const other = await find("user", 4004);
		open(other);
		press(other, "Remove user");
		expect(within(other).getByText("They're signed out everywhere.")).toBeTruthy();
		press(other, "Remove 4004");
		await waitFor(() => expect(remove).toHaveBeenCalledWith(4004));
		fireEvent.click(screen.getByRole("button", { name: "Add user" }));
		fireEvent.change(screen.getByLabelText("Roblox username or ID"), { target: { value: "@New_Analyst" } });
		fireEvent.change(screen.getByLabelText("Note (optional)"), { target: { value: "new analyst" } });
		const form = screen.getByLabelText("Roblox username or ID").closest("form") as HTMLElement;
		fireEvent.click(within(form).getByLabelText(/viewer/));
		press(form, "Add user");
		await waitFor(() => expect(add).toHaveBeenCalledWith({ username: "New_Analyst", roles: ["viewer"], note: "new analyst" }));
		expect([parseWho(" 9009 "), parseWho("0"), parseWho("ab"), parseWho("a b c")]).toEqual([{ userId: 9009 }, null, null, null]);
	});

	it("editing roles can't save an empty set", async () => {
		const update = vi.spyOn(api, "updateUser").mockResolvedValue(users[0] as AccessUser);
		mount("users");
		await ready("Add user");
		const row = await find("user", 7007);
		open(row);
		fireEvent.click(within(row).getByLabelText(/viewer/));
		expect((within(row).getByRole("button", { name: "Save roles" }) as HTMLButtonElement).disabled).toBe(true);
		fireEvent.click(within(row).getByLabelText(/deployers/));
		press(row, "Save roles");
		await waitFor(() => expect(update).toHaveBeenCalledWith(7007, { roles: ["deployers"] }));
	});
});

describe("accessWhatFor", () => {
	it("says an access change in words", () => {
		expect(accessWhatFor({ action: "keys.update", details: { id: "abcdefghij", name: "bot", before: ["viewer"], after: ["analyst"] } })).toBe("changed the roles of the API key bot (viewer → analyst)");
		expect(accessWhatFor({ action: "users.add", details: { userId: 9009, roles: ["viewer", "support"] } })).toBe("added user 9009 (viewer, support)");
	});
});
