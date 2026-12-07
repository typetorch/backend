// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api, ApiError } from "@/lib/api";
import { AuthProvider } from "@/lib/auth";
import type { AuthInfo, RuntimeSetting, SettingsView } from "@/lib/types";
import { buildChanges, bytesHint, numberProblem, sameAsSaved, settingPermission, splitList } from "@/components/settings/form";
import Settings, { tabOf } from "./Settings";

afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
});

const NEW_HOOK = "https://discord.com/api/webhooks/123/made-up-secret-token-for-the-test";

const settings: RuntimeSetting[] = [
	{ key: "alertWebhookUrl", env: "TYPETORCH_ALERT_WEBHOOK_URL", group: "alerts", kind: "secret", label: "Alert webhook", help: "A Discord, Slack or JSON webhook (https).", source: "dashboard", set: true, fallbackSet: false },
	{ key: "alertWebhookFormat", env: "TYPETORCH_ALERT_WEBHOOK_FORMAT", group: "alerts", kind: "choice", label: "Webhook format", help: "auto picks from the URL.", source: "default", options: ["auto", "discord", "slack", "json"], value: "auto", fallback: "auto", fallbackSource: "default" },
	{ key: "alertWebhookLevels", env: "TYPETORCH_ALERT_WEBHOOK_LEVELS", group: "alerts", kind: "levels", label: "Alert levels sent", help: "Which levels.", source: "default", options: ["critical", "warning", "info"], value: ["critical"], fallback: ["critical"], fallbackSource: "default" },
	{ key: "adminAllowIps", env: "TYPETORCH_ADMIN_ALLOW_IPS", group: "access", kind: "ips", label: "Admin allow list", help: "Empty = any address.", source: "env", maxEntries: 64, value: ["203.0.113.7"], fallback: ["203.0.113.7"], fallbackSource: "env" },
	{ key: "tokenLogin", env: "TYPETORCH_TOKEN_LOGIN", group: "access", kind: "switch", label: "API key login", help: "Sign in with a pasted API key.", source: "default", value: true, fallback: true, fallbackSource: "default" },
	{ key: "ipPerMinute", env: "TYPETORCH_IP_PER_MINUTE", group: "limits", kind: "number", label: "Ingest per address", help: "Per address.", source: "dashboard", min: 100, max: 1_000_000, unit: "requests / min", value: 8000, fallback: 6000, fallbackSource: "default" },
	{ key: "jobPerMinute", env: "TYPETORCH_JOB_PER_MINUTE", group: "limits", kind: "number", label: "Ingest per server", help: "Per JobId.", source: "env", min: 10, max: 100_000, unit: "requests / min", value: 90, fallback: 90, fallbackSource: "env" },
	{ key: "keepDays", env: "TYPETORCH_KEEP_DAYS", group: "retention", kind: "number", label: "Analytics history", help: "Days kept.", source: "default", min: 7, max: 36_500, zero: "forever", unit: "days", value: 400, fallback: 400, fallbackSource: "default" },
];

const view: SettingsView = {
	enabled: true,
	settings,
	envOnly: ["TYPETORCH_API_KEY", "TYPETORCH_ADMIN_TOKEN", "TYPETORCH_PUBLIC_URL"],
	audit: [
		{ at: "2026-10-09T11:00:00.000Z", who: "roblox user 1001 (OwnerName)", via: "session", action: "change", set: ["ipPerMinute"], reset: ["keepDays"] },
		{ at: "2026-10-09T10:00:00.000Z", who: "admin token", via: "bearer", action: "test-alert", result: "sent (HTTP 204)" },
	],
	you: { ip: "203.0.113.7", roblox: false },
	robloxSignIn: true,
};

function mount(tab: string, data: SettingsView = view, auth?: AuthInfo) {
	vi.spyOn(api, "mobileTokens").mockResolvedValue({ tokens: [], lifetimeDays: 60 });
	vi.spyOn(api, "accessRoles").mockResolvedValue({ roles: [], permissions: [] });
	vi.spyOn(api, "accessUsers").mockResolvedValue([]);
	vi.spyOn(api, "settings").mockResolvedValue(data);
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const page = (
		<MemoryRouter initialEntries={[`/settings${tab ? `?tab=${tab}` : ""}`]}>
			<Settings />
		</MemoryRouter>
	);
	return render(<QueryClientProvider client={client}>{auth ? <AuthProvider value={auth}>{page}</AuthProvider> : page}</QueryClientProvider>);
}
const row = (key: string) => document.querySelector(`[data-setting="${key}"]`) as HTMLElement;
const findRow = (key: string) =>
	waitFor(() => {
		const el = row(key);
		if (!el) throw new Error(`no row ${key} yet`);
		return el;
	});
const openTab = (name: string | RegExp) => fireEvent.mouseDown(screen.getByRole("tab", { name }), { button: 0, ctrlKey: false });
const saveButton = () => screen.getByRole("button", { name: "Save changes" }) as HTMLButtonElement;

describe("Settings page", () => {
	it("opens on Users; every tab shows its settings in plain words", async () => {
		mount("");
		expect((await screen.findByRole("tab", { name: "Users" })).getAttribute("aria-selected")).toBe("true");
		expect(screen.getAllByRole("tab").map((t) => t.textContent)).toEqual(["Users", "Roles", "API keys", "Sign-in", "Server config", "Alerts", "Notifications", "Backups", "Activity"]);
		openTab("Server config");
		expect(within(await findRow("ipPerMinute")).getByText("Requests per address")).toBeTruthy();
		expect(screen.getByText("How long data is kept")).toBeTruthy();
		expect(within(row("keepDays")).getByText("0 means forever.")).toBeTruthy();
		// Only a value saved here can be reset.
		expect(within(row("ipPerMinute")).getByRole("button", { name: /Reset/ })).toBeTruthy();
		expect(within(row("jobPerMinute")).queryByRole("button")).toBeNull();
		expect(screen.getByText("TYPETORCH_PUBLIC_URL")).toBeTruthy();
		expect(screen.queryByRole("region", { name: "Unsaved changes" })).toBeNull();
		openTab("Sign-in");
		expect(within(await findRow("adminAllowIps")).getByText("203.0.113.7", { selector: "span" })).toBeTruthy();
		// The webhook: connected, never a value.
		openTab("Alerts");
		const hook = await findRow("alertWebhookUrl");
		expect(within(hook).getByText("Connected")).toBeTruthy();
		expect(within(hook).queryByLabelText("Webhook")).toBeNull();
	});

	it("Activity tells settings and access changes as sentences, newest first", async () => {
		vi.spyOn(api, "audit").mockImplementation(async (q) => ({ entries: q?.action === "keys.*" ? [{ id: 1, at: "2026-10-09T12:00:00.000Z", actor: "key cli (abcdefghij)", action: "keys.revoke", outcome: "ok", details: { name: "old-bot" } }] : [], next: null }) as never);
		mount("activity");
		await waitFor(() =>
			expect([...document.querySelectorAll("li")].map((li) => li.firstElementChild?.textContent)).toEqual(["key cli revoked the API key old-bot", "OwnerName changed Requests per address and reset Analytics", "admin token sent a test alert"]),
		);
		expect(screen.getByText("OwnerName").title).toBe("roblox user 1001 (OwnerName)");
		fireEvent.click(screen.getByRole("radio", { name: "Access" }));
		expect(document.querySelectorAll("li").length).toBe(1);
	});

	it("checks numbers against the bounds and saves only what changed", async () => {
		const save = vi.spyOn(api, "saveSettings").mockResolvedValue({ ...view, changed: ["jobPerMinute"] });
		mount("server");
		const input = within(await findRow("jobPerMinute")).getByLabelText("Batches per game server") as HTMLInputElement;
		expect(input.value).toBe("90");
		fireEvent.change(input, { target: { value: "5" } });
		expect(within(row("jobPerMinute")).getByText("Must be from 10 to 100,000.")).toBeTruthy();
		expect(saveButton().disabled).toBe(true);
		// Back to what is saved: nothing is pending.
		fireEvent.change(input, { target: { value: "90" } });
		expect(screen.queryByRole("region", { name: "Unsaved changes" })).toBeNull();
		fireEvent.change(input, { target: { value: "120" } });
		expect(saveButton().disabled).toBe(false);
		fireEvent.click(saveButton());
		await waitFor(() => expect(save).toHaveBeenCalledWith({ jobPerMinute: 120 }));
		expect(await screen.findByText("Saved 1 setting; in effect now.")).toBeTruthy();
	});

	it("unsaved changes outlive a tab switch, are marked and listed, and can be dropped", async () => {
		mount("server");
		fireEvent.change(within(await findRow("jobPerMinute")).getByLabelText("Batches per game server"), { target: { value: "120" } });
		openTab("Alerts");
		await findRow("alertWebhookFormat");
		expect(screen.getByRole("tab", { name: /Server config ?\(unsaved\)/ })).toBeTruthy();
		fireEvent.click(screen.getByRole("button", { name: "Review" }));
		const bar = screen.getByRole("region", { name: "Unsaved changes" });
		expect(within(bar).getByText("1 unsaved change")).toBeTruthy();
		expect(bar.textContent).toContain("Batches per game server90 → 120");
		openTab(/Server config/);
		expect(((await findRow("jobPerMinute")).querySelector("input") as HTMLInputElement).value).toBe("120");
		fireEvent.click(screen.getByRole("button", { name: "Discard" }));
		expect((row("jobPerMinute").querySelector("input") as HTMLInputElement).value).toBe("90");
		expect(screen.queryByRole("region", { name: "Unsaved changes" })).toBeNull();
	});

	it("a new webhook goes in a password field that is gone after the save; Disconnect and Reset", async () => {
		const save = vi.spyOn(api, "saveSettings").mockResolvedValue({ ...view, changed: ["alertWebhookUrl"] });
		mount("alerts");
		fireEvent.click(within(await findRow("alertWebhookUrl")).getByRole("button", { name: "Replace" }));
		const input = within(row("alertWebhookUrl")).getByLabelText("Webhook") as HTMLInputElement;
		expect(input.type).toBe("password");
		expect(input.value).toBe("");
		fireEvent.change(input, { target: { value: `  ${NEW_HOOK}  ` } });
		// The same field, so typing goes on.
		expect(within(row("alertWebhookUrl")).getByLabelText("Webhook")).toBe(input);
		expect(within(row("alertWebhookUrl")).getByText("Not saved")).toBeTruthy();
		fireEvent.click(screen.getByRole("button", { name: "Review" }));
		expect(screen.getByRole("region", { name: "Unsaved changes" }).textContent).not.toContain("made-up-secret-token");
		// The test alert waits for the save (it uses the saved webhook).
		expect((screen.getByRole("button", { name: "Send test" }) as HTMLButtonElement).disabled).toBe(true);
		fireEvent.click(saveButton());
		await waitFor(() => expect(save).toHaveBeenCalledWith({ alertWebhookUrl: NEW_HOOK }));
		expect(await within(row("alertWebhookUrl")).findByText("Connected")).toBeTruthy();
		expect(within(row("alertWebhookUrl")).queryByLabelText("Webhook")).toBeNull();
		expect(document.body.innerHTML).not.toContain("made-up-secret-token");
		// Disconnect: "" (no webhook); Reset on a value saved here: null.
		fireEvent.click(within(row("alertWebhookUrl")).getByRole("button", { name: "Disconnect" }));
		expect(within(row("alertWebhookUrl")).getByText(/Disconnected when you save/)).toBeTruthy();
		openTab("Server config");
		fireEvent.click(within(await findRow("ipPerMinute")).getByRole("button", { name: /Reset/ }));
		expect((within(row("ipPerMinute")).getByLabelText("Requests per address") as HTMLInputElement).value).toBe("6000");
		fireEvent.click(saveButton());
		await waitFor(() => expect(save).toHaveBeenLastCalledWith({ alertWebhookUrl: "", ipPerMinute: null }));
	});

	it("shows the backend's refusal in its own words (the allow-list lockout guard)", async () => {
		const save = vi.spyOn(api, "saveSettings").mockRejectedValue(
			new ApiError(409, "refused: that admin allow list does not include your address (203.0.113.7), so it would lock you out", "/v1/admin/settings"),
		);
		mount("signin");
		const area = within(await findRow("adminAllowIps")).getByLabelText("Allowed addresses") as HTMLTextAreaElement;
		expect(area.value).toBe("203.0.113.7");
		fireEvent.change(area, { target: { value: "10.0.0.0/8\n198.51.100.1, 198.51.100.2" } });
		fireEvent.click(saveButton());
		await waitFor(() => expect(save).toHaveBeenCalledWith({ adminAllowIps: ["10.0.0.0/8", "198.51.100.1", "198.51.100.2"] }));
		expect((await screen.findByRole("alert")).textContent).toContain("Not saved");
		expect(screen.getByText(/would lock you out/)).toBeTruthy();
		// Nothing was lost: the typed list is still there to fix.
		expect((within(row("adminAllowIps")).getByLabelText("Allowed addresses") as HTMLTextAreaElement).value).toContain("198.51.100.2");
	});

	it("API key login can only be turned off from a Roblox session", async () => {
		mount("signin");
		expect((within(await findRow("tokenLogin")).getByRole("switch") as HTMLButtonElement).disabled).toBe(true);
		expect(within(row("tokenLogin")).getByText("To turn it off, sign in with Roblox first.")).toBeTruthy();
		cleanup();
		const save = vi.spyOn(api, "saveSettings").mockResolvedValue({ ...view, changed: ["tokenLogin"], sessionsEnded: 2 });
		mount("signin", { ...view, you: { ip: "203.0.113.7", roblox: true } });
		const toggle = within(await findRow("tokenLogin")).getByRole("switch") as HTMLButtonElement;
		expect(toggle.disabled).toBe(false);
		fireEvent.click(toggle);
		// Levels and format are toggles too.
		openTab("Alerts");
		fireEvent.click(within(await findRow("alertWebhookLevels")).getByRole("button", { name: "warning" }));
		fireEvent.click(within(row("alertWebhookFormat")).getByRole("radio", { name: "slack" }));
		fireEvent.click(saveButton());
		await waitFor(() => expect(save).toHaveBeenCalledWith({ tokenLogin: false, alertWebhookLevels: ["critical", "warning"], alertWebhookFormat: "slack" }));
		expect(await screen.findByText(/2 browser sessions made with an API key signed out/)).toBeTruthy();
	});

	it("sends a test alert through the saved webhook and says how it went", async () => {
		const testAlert = vi.spyOn(api, "testAlert").mockResolvedValueOnce({ ok: true, status: 204 });
		mount("alerts");
		const button = await screen.findByRole("button", { name: "Send test" });
		fireEvent.click(button);
		expect(await screen.findByText("Test alert sent (HTTP 204).")).toBeTruthy();
		testAlert.mockRejectedValueOnce(new ApiError(429, "rate limited", "/v1/admin/settings/test-alert"));
		fireEvent.click(button);
		expect(await screen.findByText("Too many test alerts: wait a minute.")).toBeTruthy();
		testAlert.mockRejectedValueOnce(new ApiError(502, "the webhook answered HTTP 404", "/v1/admin/settings/test-alert"));
		fireEvent.click(button);
		expect(await screen.findByText("the webhook answered HTTP 404")).toBeTruthy();
	});

	it("is read only when the backend runs with TYPETORCH_RUNTIME_SETTINGS=off", async () => {
		mount("server", { ...view, enabled: false });
		expect(await screen.findByText("Read only")).toBeTruthy();
		expect((within(row("jobPerMinute")).getByLabelText("Batches per game server") as HTMLInputElement).disabled).toBe(true);
		openTab("Alerts");
		expect((within(await findRow("alertWebhookUrl")).getByRole("button", { name: "Replace" }) as HTMLButtonElement).disabled).toBe(true);
	});

	it("Find a setting opens its tab, also by the environment variable's name", async () => {
		mount("");
		const find = (await screen.findByRole("searchbox", { name: "Find a setting" })) as HTMLInputElement;
		fireEvent.change(find, { target: { value: "TYPETORCH_JOB_PER" } });
		fireEvent.keyDown(find, { key: "Enter" });
		await findRow("jobPerMinute");
		expect(screen.getByRole("tab", { name: "Server config" }).getAttribute("aria-selected")).toBe("true");
		await waitFor(() => expect(document.activeElement?.id).toBe("setting-jobPerMinute"));
		fireEvent.change(find, { target: { value: "zzzz" } });
		expect(screen.getByText("No setting matches.")).toBeTruthy();
		fireEvent.keyDown(find, { key: "Escape" });
		expect(find.value).toBe("");
	});

	it("the addresses of the old page still open the right tab", () => {
		const of = (q: string) => tabOf(new URLSearchParams(q));
		expect([of("tab=general"), of("tab=audit"), of("tab=access"), of("tab=access&access=roles"), of("tab=access&access=devices"), of("tab=alerts"), of("")]).toEqual(["server", "activity", "keys", "roles", "signin", "alerts", null]);
	});

	it("names a failure to load", async () => {
		vi.spyOn(api, "settings").mockRejectedValue(new ApiError(404, "not found", "/v1/admin/settings"));
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		render(
			<QueryClientProvider client={client}>
				<MemoryRouter>
					<Settings />
				</MemoryRouter>
			</QueryClientProvider>,
		);
		expect(await screen.findByText("not found")).toBeTruthy();
	});
});

describe("settings helpers", () => {
	it("numberProblem: whole numbers inside the bounds, and 0 where it means forever", () => {
		const b = { min: 7, max: 100, zero: "forever" };
		expect(numberProblem(b, "7")).toBeNull();
		expect(numberProblem(b, " 100 ")).toBeNull();
		expect(numberProblem(b, "0")).toBeNull();
		expect(numberProblem(b, "6")).toBe("from 7 to 100 (or 0 = forever)");
		expect(numberProblem(b, "7.5")).toContain("a whole number");
		expect(numberProblem(b, "")).toContain("a whole number");
		expect(numberProblem({ min: 1, max: 10 }, "0")).toBe("from 1 to 10");
	});

	it("the busy limits (bytes and requests, 0 = off) sit in Advanced limits; bytes get a readable size", async () => {
		const busyBytes: RuntimeSetting = { key: "busyBytes", env: "TYPETORCH_BUSY_BYTES", group: "limits", kind: "number", label: "Busy above bytes in flight", help: "Ingest bytes in flight before 503.", source: "default", min: 1_048_576, max: 4_294_967_296, zero: "off", unit: "bytes", value: 67_108_864, fallback: 67_108_864, fallbackSource: "default" };
		const busyRequests: RuntimeSetting = { key: "busyRequests", env: "TYPETORCH_BUSY_REQUESTS", group: "limits", kind: "number", label: "Busy above requests in flight", help: "Ingest requests in flight before 503.", source: "default", min: 1, max: 10_000, zero: "off", unit: "requests", value: 0, fallback: 0, fallbackSource: "default" };
		mount("server", { ...view, settings: [...settings, busyBytes, busyRequests] });
		const bytes = (await screen.findByLabelText("Busy above this backlog")).closest("[data-setting]") as HTMLElement;
		expect(within(bytes).getByText("= 64.0 MB")).toBeTruthy();
		expect(within(bytes).getByText(/0 means off/)).toBeTruthy();
		fireEvent.change(screen.getByLabelText("Busy above this backlog"), { target: { value: "2097152" } });
		expect(within(bytes).getByText("= 2.0 MB")).toBeTruthy();
		const requests = screen.getByLabelText("Busy above this many requests").closest("[data-setting]") as HTMLElement;
		expect(within(requests).getByText(/0 means off/)).toBeTruthy();
		expect(bytesHint("0")).toBe("");
		expect(bytesHint("abc")).toBe("");
		expect(bytesHint("1536")).toBe("= 1.5 KB");
	});

	it("the support events list (plans/31) is edited as names, one per line, and saved as a list", async () => {
		const names: RuntimeSetting = { key: "players.supportEvents", env: "TYPETORCH_PLAYERS_SUPPORT_EVENTS", group: "keys", kind: "names", label: "Support events", help: "Event names a support key may read.", source: "default", maxEntries: 64, value: ["ac_flag", "join"], fallback: ["ac_flag", "join"], fallbackSource: "default" };
		const save = vi.spyOn(api, "saveSettings").mockResolvedValue({ ...view, changed: ["players.supportEvents"] });
		mount("server", { ...view, settings: [...settings, names] });
		const field = within(await findRow("players.supportEvents")).getByRole("textbox") as HTMLTextAreaElement;
		expect(field.value).toBe("ac_flag\njoin");
		fireEvent.change(field, { target: { value: "ac_flag\nac_action, leave" } });
		fireEvent.click(saveButton());
		await waitFor(() => expect(save).toHaveBeenCalledWith({ "players.supportEvents": ["ac_flag", "ac_action", "leave"] }));
	});

	it("sameAsSaved: a change back to the saved value is no change", () => {
		const of = (key: string) => settings.find((x) => x.key === key) as RuntimeSetting;
		expect(sameAsSaved(of("jobPerMinute"), " 90 ")).toBe(true);
		expect(sameAsSaved(of("jobPerMinute"), "91")).toBe(false);
		expect(sameAsSaved(of("ipPerMinute"), null)).toBe(false);
		expect(sameAsSaved(of("jobPerMinute"), null)).toBe(true);
		expect(sameAsSaved(of("adminAllowIps"), "203.0.113.7")).toBe(true);
		expect(sameAsSaved(of("adminAllowIps"), "203.0.113.7\n")).toBe(false);
		expect(sameAsSaved(of("alertWebhookLevels"), ["critical"])).toBe(true);
		expect(sameAsSaved(of("alertWebhookUrl"), "")).toBe(false);
	});

	it("splitList and buildChanges", () => {
		expect(splitList(" 10.0.0.0/8,\n203.0.113.7  2001:db8::/32 ")).toEqual(["10.0.0.0/8", "203.0.113.7", "2001:db8::/32"]);
		expect(splitList("")).toEqual([]);
		const { changes, problems } = buildChanges(settings, { ipPerMinute: "9000", keepDays: null, adminAllowIps: "", tokenLogin: true, nope: 1 }, "");
		expect(changes).toEqual({ ipPerMinute: 9000, keepDays: null, adminAllowIps: [], tokenLogin: true });
		expect(problems).toEqual({});
		expect(buildChanges(settings, { jobPerMinute: "1" }, "http://insecure.example").problems).toEqual({ jobPerMinute: "from 10 to 100,000", alertWebhookUrl: "an https:// URL" });
	});

	it("a session that manages access but can't read the server's settings gets the access tabs alone", async () => {
		const settingsCall = vi.spyOn(api, "settings").mockResolvedValue(view);
		vi.spyOn(api, "accessRoles").mockResolvedValue({ roles: [], permissions: [] });
		vi.spyOn(api, "accessUsers").mockResolvedValue([]);
		vi.spyOn(api, "mobileTokens").mockResolvedValue({ tokens: [], lifetimeDays: 60 });
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		render(
			<QueryClientProvider client={client}>
				<AuthProvider value={{ ok: true, role: "web", via: "cookie", permissions: ["explorer:read", "access:manage"], roles: ["managers"] }}>
					<MemoryRouter initialEntries={["/settings"]}>
						<Settings />
					</MemoryRouter>
				</AuthProvider>
			</QueryClientProvider>,
		);
		expect(await screen.findByRole("tab", { name: "API keys" })).toBeTruthy();
		expect(screen.getAllByRole("tab").map((t) => t.textContent)).toEqual(["Users", "Roles", "API keys", "Sign-in"]);
		openTab("Sign-in");
		expect(await screen.findByText(/No phone is signed in/)).toBeTruthy();
		expect(screen.queryByText("Ways to sign in")).toBeNull();
		expect(settingsCall).not.toHaveBeenCalled();
	});

	it("settingPermission mirrors the backend: sign-in and key limits access:manage, notify, retention, the rest settings:write", () => {
		expect(settingPermission({ key: "tokenLogin", group: "access" })).toBe("access:manage");
		expect(settingPermission({ key: "adminAllowIps", group: "access" })).toBe("access:manage");
		expect(settingPermission({ key: "players.supportEvents", group: "keys" })).toBe("access:manage");
		expect(settingPermission({ key: "notify.enabled", group: "notify" })).toBe("notify:manage");
		expect(settingPermission({ key: "keepDays", group: "retention" })).toBe("data:manage");
		expect(settingPermission({ key: "errorDropRules", group: "retention" })).toBe("settings:write");
		expect(settingPermission({ key: "ipPerMinute", group: "limits" })).toBe("settings:write");
	});

	it("a field the session can't change is off and names the permission; a save answered without settings keeps the page", async () => {
		const editor: AuthInfo = { ok: true, role: "web", via: "cookie", permissions: ["explorer:read", "sensitive:read", "settings:write"], roles: ["editors"] };
		const save = vi.spyOn(api, "saveSettings").mockResolvedValue({ changed: ["jobPerMinute"] });
		mount("signin", view, editor);
		const allow = await findRow("adminAllowIps");
		expect((within(allow).getByRole("textbox") as HTMLTextAreaElement).disabled).toBe(true);
		expect(within(allow).getByText("access:manage")).toBeTruthy();
		openTab("Server config");
		await findRow("keepDays");
		expect(within(row("keepDays")).getByText("data:manage")).toBeTruthy();
		const field = within(row("jobPerMinute")).getByRole("textbox") as HTMLInputElement;
		expect(field.disabled).toBe(false);
		fireEvent.change(field, { target: { value: "120" } });
		fireEvent.click(saveButton());
		await waitFor(() => expect(save).toHaveBeenCalledWith({ jobPerMinute: 120 }));
		expect(await screen.findByText(/Saved 1 setting/)).toBeTruthy();
		expect(row("jobPerMinute")).toBeTruthy();
	});
});
