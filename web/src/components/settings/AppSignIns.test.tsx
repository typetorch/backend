// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "@/lib/api";
import type { MobileTokenList } from "@/lib/types";
import { fmtIn } from "@/lib/format";
import { AppSignIns, tokenUser } from "./AppSignIns";

afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
});

const list: MobileTokenList = {
	lifetimeDays: 60,
	tokens: [
		{ id: "abcdefghij", device: "Pixel 9", user: { kind: "roblox", userId: 1001, name: "OwnerName" }, role: "admin", createdAt: "2026-11-01T10:00:00.000Z", expiresAt: "2026-12-31T10:00:00.000Z", lastUsedAt: null },
		{ id: "klmnopqrst", device: "iPhone", user: { kind: "key", id: "abc", name: "admin (from env)" }, role: "admin", createdAt: "2026-11-02T10:00:00.000Z", expiresAt: "2027-01-01T10:00:00.000Z", lastUsedAt: "2026-11-03T10:00:00.000Z", current: true },
	],
};

function mount() {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	return render(
		<QueryClientProvider client={client}>
			<AppSignIns />
		</QueryClientProvider>,
	);
}

describe("App sign-ins", () => {
	it("lists the tokens (device, who) and signs one out", async () => {
		vi.spyOn(api, "mobileTokens").mockResolvedValue(list);
		const revoke = vi.spyOn(api, "revokeMobileToken").mockResolvedValue({ ok: true, lifetimeDays: 60, tokens: [list.tokens[1] as MobileTokenList["tokens"][number]] });
		mount();
		expect(await screen.findByText("Pixel 9")).toBeTruthy();
		expect(screen.getByText("iPhone")).toBeTruthy();
		expect(screen.getByText("OwnerName, never used")).toBeTruthy();
		expect(screen.getByText(/^API key admin \(from env\), last used/)).toBeTruthy();
		expect(screen.getByText("This app")).toBeTruthy();
		fireEvent.click(screen.getByRole("button", { name: "Sign out Pixel 9" }));
		await waitFor(() => expect(revoke).toHaveBeenCalledWith("abcdefghij"));
		await waitFor(() => expect(screen.queryByText("Pixel 9")).toBeNull());
	});

	it("signs every phone out after a confirmation, and only then", async () => {
		vi.spyOn(api, "mobileTokens").mockResolvedValue(list);
		const all = vi.spyOn(api, "revokeAllMobileTokens").mockResolvedValue({ ok: true, revoked: 2, lifetimeDays: 60, tokens: [] });
		mount();
		expect(await screen.findByText("Pixel 9")).toBeTruthy();
		fireEvent.click(screen.getByRole("button", { name: "Sign out all" }));
		const dialog = screen.getByRole("alertdialog", { name: "Sign out all 2 phones?" });
		expect(dialog.textContent).toContain("has to sign in again");
		expect(all).not.toHaveBeenCalled();
		// Cancel closes it without revoking.
		fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
		expect(screen.queryByRole("alertdialog")).toBeNull();
		expect(all).not.toHaveBeenCalled();
		fireEvent.click(screen.getByRole("button", { name: "Sign out all" }));
		const confirm = screen.getAllByRole("button", { name: "Sign out all" }).find((b) => screen.getByRole("alertdialog").contains(b)) as HTMLElement;
		fireEvent.click(confirm);
		await waitFor(() => expect(all).toHaveBeenCalledTimes(1));
		expect(await screen.findByText("Signed out 2 phones.")).toBeTruthy();
		await waitFor(() => expect(screen.queryByText("Pixel 9")).toBeNull());
		expect(screen.queryByRole("alertdialog")).toBeNull();
		expect(screen.getByText(/No phone is signed in/)).toBeTruthy();
	});

	it("says so when no phone is signed in (and offers no Sign out all)", async () => {
		vi.spyOn(api, "mobileTokens").mockResolvedValue({ tokens: [], lifetimeDays: 45 });
		mount();
		expect(await screen.findByText(/No phone is signed in/)).toBeTruthy();
		expect(screen.queryByRole("button", { name: "Sign out all" })).toBeNull();
	});

	it("formats who and when", () => {
		expect(tokenUser({ ...(list.tokens[0] as MobileTokenList["tokens"][number]), user: { kind: "roblox", userId: 7, name: "A", login: "typetorch.dev" } })).toBe("A via typetorch.dev");
		const now = Date.UTC(2026, 10, 1);
		expect(fmtIn(new Date(now + 3 * 86_400_000).toISOString(), now)).toBe("in 3 d");
		expect(fmtIn(new Date(now + 2 * 3_600_000).toISOString(), now)).toBe("in 2 h");
		expect(fmtIn(new Date(now - 1000).toISOString(), now)).toBe("expired");
	});
});
