// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api, ApiError } from "@/lib/api";
import { AuthProvider } from "@/lib/auth";
import type { AccessKey, AccessMember, AuthInfo, GroupList, Permission } from "@/lib/types";
import { AccessPanel, accessWhatFor, holdsAll, permissionsOfGroups } from "./AccessPanel";

afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
});

const ALL: Permission[] = [
	"ingest:write",
	"identity:resolve",
	"players:read",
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

const groups: GroupList = {
	permissions: ALL.map((name) => ({ name, description: `what ${name} allows` })),
	groups: [
		{ name: "admin", description: "Everything.", permissions: ALL, builtIn: true, keys: 1, members: 0, createdAt: null, createdBy: null, updatedAt: null },
		{ name: "fleet", description: "Game servers.", permissions: ["ingest:write"], builtIn: true, keys: 0, members: 0, createdAt: null, createdBy: null, updatedAt: null },
		{ name: "viewer", description: "Read-only.", permissions: ["explorer:read", "analytics:sql"], builtIn: true, keys: 1, members: 0, createdAt: null, createdBy: null, updatedAt: null },
		{ name: "deployers", description: "CI.", permissions: ["explorer:read", "settings:write"], builtIn: false, keys: 0, members: 0, createdAt: "2026-10-01T00:00:00.000Z", createdBy: "admin token", updatedAt: "2026-10-01T00:00:00.000Z" },
	],
};

const key = (over: Partial<AccessKey>): AccessKey => ({
	id: "abcdefghij",
	name: "standard-bot",
	groups: ["viewer"],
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
	key({ id: "env:admin", name: "TYPETORCH_ADMIN_TOKEN", groups: ["admin"], permissions: ALL, builtIn: true, about: "Admin key: everything, including who gets in. The owner's CLI holds it." }),
	key({ id: "env:fleet", name: "TYPETORCH_FLEET_KEY", groups: ["fleet"], permissions: ["ingest:write"], builtIn: true, about: "Fleet key: game servers use it to send data. It reads nothing." }),
	key({}),
	key({ id: "zzzzzzzzzz", name: "root-bot", groups: ["admin"], permissions: ALL }),
];

const members: AccessMember[] = [
	{ userId: 7007, groups: ["viewer"], permissions: ["explorer:read", "analytics:sql"], source: "explorer", note: "data person", addedAt: "2026-10-01T00:00:00.000Z", addedBy: "admin token", readOnly: false },
	{ userId: 1001, groups: ["admin"], permissions: ALL, source: "settings", note: "", addedAt: null, addedBy: null, readOnly: true },
	{ userId: 4004, groups: ["viewer"], permissions: ["explorer:read", "analytics:sql"], source: "env", note: "", addedAt: null, addedBy: null, readOnly: true },
];

const admin: AuthInfo = { ok: true, role: "admin", via: "cookie", user: { kind: "roblox", userId: 1001, name: "Owner" }, permissions: ALL, groups: ["admin"] };
/** A key manager: access:manage and the viewer's reads only. */
const manager: AuthInfo = { ok: true, role: "web", via: "cookie", user: { kind: "roblox", userId: 5005, name: "Manager" }, permissions: ["explorer:read", "analytics:sql", "access:manage"], groups: ["managers"] };

function mount(o: { auth?: AuthInfo; url?: string; groupsError?: unknown } = {}) {
	if (o.groupsError) vi.spyOn(api, "accessGroups").mockRejectedValue(o.groupsError);
	else vi.spyOn(api, "accessGroups").mockResolvedValue(groups);
	vi.spyOn(api, "accessKeys").mockResolvedValue(keys);
	vi.spyOn(api, "accessMembers").mockResolvedValue(members);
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
	it("Keys: the built-in keys in plain words, named keys with their groups", async () => {
		mount();
		expect(await screen.findByText("Built-in keys")).toBeTruthy();
		expect(screen.getByText("Fleet key")).toBeTruthy();
		expect(screen.getByText("Admin key")).toBeTruthy();
		expect(screen.getByText(/game servers use it to send data/)).toBeTruthy();
		expect(screen.getByText("TYPETORCH_FLEET_KEY")).toBeTruthy();
		expect(await screen.findByText("standard-bot")).toBeTruthy();
		expect(screen.getByText("ttk_abcdefghij_...")).toBeTruthy();
		// The built-in keys have no Revoke.
		expect(screen.getAllByRole("button", { name: /^Revoke$/ }).length).toBe(2);
	});

	it("Keys: create shows the key once; revoke asks first", async () => {
		const created = { id: "newkeyid01", key: "ttk_newkeyid01_made-up-secret-for-the-test-0000000000000000", name: "ci-bot", groups: ["viewer"], permissions: ["explorer:read", "analytics:sql"] as Permission[], createdAt: "2026-10-09T12:00:00.000Z", expiresAt: null };
		const create = vi.spyOn(api, "createKey").mockResolvedValue(created);
		const revoke = vi.spyOn(api, "revokeKey").mockResolvedValue({ ok: true, id: "abcdefghij", revokedAt: "2026-10-09T12:00:00.000Z" });
		mount();
		const name = (await screen.findByLabelText("Name")) as HTMLInputElement;
		const submit = screen.getByRole("button", { name: /Create key/ }) as HTMLButtonElement;
		expect(submit.disabled).toBe(true);
		fireEvent.change(name, { target: { value: "ci-bot" } });
		const picker = screen.getByRole("group", { name: "Groups" });
		fireEvent.click(within(picker).getByLabelText(/viewer/));
		fireEvent.click(screen.getByRole("radio", { name: "90 days" }));
		expect(submit.disabled).toBe(false);
		fireEvent.click(submit);
		await waitFor(() => expect(create).toHaveBeenCalledWith({ name: "ci-bot", groups: ["viewer"], expiresDays: 90 }));
		const shown = (await screen.findByLabelText("The new key")) as HTMLInputElement;
		expect(shown.value).toBe(created.key);
		expect(screen.getByText(/shown only this once/)).toBeTruthy();
		fireEvent.click(screen.getByRole("button", { name: "Done" }));
		expect(screen.queryByLabelText("The new key")).toBeNull();
		// Revoke: a second click confirms.
		fireEvent.click(screen.getAllByRole("button", { name: /^Revoke$/ })[0] as HTMLElement);
		expect(revoke).not.toHaveBeenCalled();
		fireEvent.click(screen.getByRole("button", { name: /^Revoke (standard-bot|root-bot)$/ }));
		await waitFor(() => expect(revoke).toHaveBeenCalled());
	});

	it("no granting up: a key manager can't pick admin or fleet, nor touch an admin key", async () => {
		mount({ auth: manager });
		await screen.findByText("standard-bot");
		const picker = await screen.findByRole("group", { name: "Groups" });
		expect((within(picker).getByLabelText(/admin/) as HTMLInputElement).disabled).toBe(true);
		expect((within(picker).getByLabelText(/fleet/) as HTMLInputElement).disabled).toBe(true);
		expect((within(picker).getByLabelText(/viewer/) as HTMLInputElement).disabled).toBe(false);
		// The admin key's row: no edit, no revoke for this session.
		const rootRow = screen.getByText("root-bot").closest("tr") as HTMLElement;
		expect((within(rootRow).getByRole("button", { name: /Edit groups/ }) as HTMLButtonElement).disabled).toBe(true);
		expect((within(rootRow).getByRole("button", { name: /Revoke/ }) as HTMLButtonElement).disabled).toBe(true);
		expect(holdsAll(manager.permissions, ["explorer:read"])).toBe(true);
		expect(holdsAll(manager.permissions, ["data:manage"])).toBe(false);
	});

	it("Groups: built-in groups are read-only, custom ones editable; the checklist explains each permission", async () => {
		const update = vi.spyOn(api, "updateGroup").mockResolvedValue({ ...(groups.groups[3] as GroupList["groups"][number]), permissions: ["explorer:read"] });
		mount({ url: "/settings?tab=access&access=groups" });
		const builtIn = await waitFor(() => {
			const el = document.querySelector('[data-group="admin"]');
			if (!el) throw new Error("no groups yet");
			return el as HTMLElement;
		});
		expect(within(builtIn).getByText("built-in")).toBeTruthy();
		expect(within(builtIn).queryByRole("button", { name: "Edit" })).toBeNull();
		const custom = document.querySelector('[data-group="deployers"]') as HTMLElement;
		fireEvent.click(within(custom).getByRole("button", { name: "Edit" }));
		expect(await screen.findByText("Edit group deployers")).toBeTruthy();
		expect(screen.getAllByText("what settings:write allows").length).toBeGreaterThan(0);
		const checklist = screen.getByRole("group", { name: "Permissions" });
		fireEvent.click(within(checklist).getByLabelText(/settings:write/));
		fireEvent.click(screen.getByRole("button", { name: "Save group" }));
		await waitFor(() => expect(update).toHaveBeenCalledWith("deployers", { description: "CI.", permissions: ["explorer:read"] }));
	});

	it("Members: owners and viewers read-only from their sources; add one with groups", async () => {
		const add = vi.spyOn(api, "addMember").mockResolvedValue(members[0] as AccessMember);
		mount({ url: "/settings?tab=access&access=members" });
		expect(await screen.findByText("Owner list (CLI)")).toBeTruthy();
		expect(screen.getByText("Viewers setting")).toBeTruthy();
		expect(screen.getByText("Added here")).toBeTruthy();
		expect(screen.getByText("(you)")).toBeTruthy();
		const ownerRow = screen.getByText("1001").closest("tr") as HTMLElement;
		expect(within(ownerRow).queryByRole("button", { name: /Remove/ })).toBeNull();
		expect(within(ownerRow).getByText("typetorch settings")).toBeTruthy();
		fireEvent.change(screen.getByLabelText("Roblox UserId"), { target: { value: "9009" } });
		fireEvent.change(screen.getByLabelText("Note"), { target: { value: "new analyst" } });
		fireEvent.click(within(screen.getByRole("group", { name: "Groups" })).getByLabelText(/viewer/));
		fireEvent.click(screen.getByRole("button", { name: /Add member/ }));
		await waitFor(() => expect(add).toHaveBeenCalledWith({ userId: 9009, groups: ["viewer"], note: "new analyst" }));
	});

	it("tabs follow the URL; an older backend without groups says so", async () => {
		mount({ groupsError: new ApiError(404, "not found", "/v1/admin/groups") });
		expect(await screen.findByText("Groups need a newer backend")).toBeTruthy();
		tab("Devices");
		expect(await screen.findByText(/Mobile app sessions/)).toBeTruthy();
	});

	it("helpers: permissions of groups in the list's order; the audit line of a change", () => {
		expect(permissionsOfGroups(groups.groups, ["viewer", "fleet"], groups.permissions)).toEqual(["ingest:write", "explorer:read", "analytics:sql"]);
		expect(accessWhatFor({ action: "keys.update", details: { id: "abcdefghij", name: "bot", before: ["viewer"], after: ["analyst"] } })).toBe("bot viewer -> analyst");
	});
});
