// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { scrollToId, SETTLE_MS, WAIT_MS } from "./ScrollToHash";

afterEach(() => {
	document.body.innerHTML = "";
	vi.useRealTimers();
});

describe("scrollToId", () => {
	it("scrolls to an element that is already there and outlines it for a moment", () => {
		vi.useFakeTimers();
		const el = document.createElement("div");
		el.id = "first-play-bounce";
		el.scrollIntoView = vi.fn();
		document.body.append(el);
		const stop = scrollToId("first-play-bounce");
		expect(el.scrollIntoView).toHaveBeenCalledTimes(1);
		expect(el.hasAttribute("data-flash")).toBe(true);
		vi.advanceTimersByTime(SETTLE_MS);
		expect(el.hasAttribute("data-flash")).toBe(false);
		stop();
	});

	it("waits for the element to render", async () => {
		const stop = scrollToId("later");
		const el = document.createElement("div");
		el.id = "later";
		el.scrollIntoView = vi.fn();
		document.body.append(el);
		await new Promise((r) => setTimeout(r, 0));
		expect(el.scrollIntoView).toHaveBeenCalled();
		stop();
	});

	it("follows it while content above fills in, but not after the user scrolled", async () => {
		const el = document.createElement("div");
		el.id = "x";
		el.scrollIntoView = vi.fn();
		document.body.append(el);
		const stop = scrollToId("x");
		document.body.prepend(document.createElement("p"));
		await new Promise((r) => setTimeout(r, 0));
		expect(el.scrollIntoView).toHaveBeenCalledTimes(2);
		document.dispatchEvent(new Event("wheel"));
		document.body.prepend(document.createElement("p"));
		await new Promise((r) => setTimeout(r, 0));
		expect(el.scrollIntoView).toHaveBeenCalledTimes(2);
		stop();
	});

	it("gives up after WAIT_MS when it never shows", () => {
		vi.useFakeTimers();
		scrollToId("never");
		vi.advanceTimersByTime(WAIT_MS + 1);
		const el = document.createElement("div");
		el.id = "never";
		el.scrollIntoView = vi.fn();
		document.body.append(el);
		expect(el.scrollIntoView).not.toHaveBeenCalled();
	});
});
