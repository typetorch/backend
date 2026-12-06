// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { CentralLoginSection } from "@/components/CentralLoginSection";
import { LoginPage } from "@/components/LoginPage";
import { loginErrorText, loginOptionsOf } from "@/lib/auth";

afterEach(() => {
	cleanup();
});

const FP = `tt1-${"a".repeat(32)}`;

describe("Sign in with typetorch.dev on the login page", () => {
	it("shows the button only when the backend offers it, linking to the backend's start route", () => {
		render(<LoginPage options={{ roblox: false, token: true, typetorch: true }} onSignedIn={() => {}} />);
		const link = screen.getByRole("link", { name: /sign in with typetorch\.dev/i });
		expect(link.getAttribute("href")).toBe("/auth/typetorch/start");
		expect(screen.getByText("or")).toBeTruthy();
		cleanup();
		render(<LoginPage options={{ roblox: true, token: true }} onSignedIn={() => {}} />);
		expect(screen.queryByRole("link", { name: /typetorch\.dev/i })).toBeNull();
		cleanup();
		render(<LoginPage options={{ roblox: false, token: false, typetorch: true }} onSignedIn={() => {}} />);
		expect(screen.queryByText(/no login is turned on/i)).toBeNull();
	});

	it("reads the offer from the 401 body; the old trust codes are gone", () => {
		expect(loginOptionsOf({ login: { token: true, roblox: false, typetorch: true } })).toEqual({ token: true, roblox: false, typetorch: true });
		expect(loginOptionsOf({ login: { token: true, roblox: false } })).toEqual({ token: true, roblox: false });
		expect(loginErrorText("not_owner")).toMatch(/not a user/);
		expect(loginErrorText("not_blessed")).toBe("Sign-in did not work. Try again.");
	});
});

describe("the Settings section", () => {
	it("off: one read-only line", () => {
		render(<CentralLoginSection info={{ on: false }} />);
		expect(screen.getByText("Off")).toBeTruthy();
		expect(document.querySelector('[data-central-login="off"]')).toBeTruthy();
	});

	it("on: the issuer, the fingerprint and how access is decided; no trusted browsers", () => {
		render(<CentralLoginSection info={{ on: true, issuer: "https://dash.typetorch.dev", fingerprint: FP }} />);
		expect(screen.getByText(FP)).toBeTruthy();
		expect(screen.getByText(/through https:\/\/dash\.typetorch\.dev/)).toBeTruthy();
		expect(screen.getByText(/what their roles give them/)).toBeTruthy();
		expect(screen.queryByText(/trust/i)).toBeNull();
	});
});
