/**
 * Scrolls to the element the address's `#hash` names after every navigation (the command palette's sections,
 * lib/sections.ts), and outlines it for a moment. Pages render their sections when their data arrives, so it waits for
 * the element (up to WAIT_MS), then scrolls again as the sections above it fill in (until SETTLE_MS, or the user scrolls).
 */
import { useEffect } from "react";
import { useLocation } from "react-router";

export const WAIT_MS = 10_000;
export const SETTLE_MS = 2_500;
const FLASH_MS = 1_600;

/** Scrolls to `id` once it exists; returns a function that stops waiting. */
export function scrollToId(id: string, doc: Document = document): () => void {
	let element: HTMLElement | null = null;
	let observer: MutationObserver | undefined;
	const timers: ReturnType<typeof setTimeout>[] = [];
	let userMoved = false;
	const onUser = () => {
		userMoved = true;
	};
	const stop = () => {
		observer?.disconnect();
		observer = undefined;
		for (const t of timers) clearTimeout(t);
		element?.removeAttribute("data-flash");
		for (const type of ["wheel", "touchstart", "keydown", "mousedown"]) doc.removeEventListener(type, onUser, true);
	};
	const calm = typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
	const scroll = () => element?.scrollIntoView?.({ behavior: calm ? "auto" : "smooth", block: "start" });
	const found = (el: HTMLElement) => {
		element = el;
		observer?.disconnect();
		scroll();
		el.setAttribute("data-flash", "");
		timers.push(setTimeout(() => el.removeAttribute("data-flash"), FLASH_MS));
		// Content above it still loading moves it down: follow it a while, unless the user took over.
		for (const type of ["wheel", "touchstart", "keydown", "mousedown"]) doc.addEventListener(type, onUser, { capture: true, passive: true });
		observer = new MutationObserver(() => {
			if (!userMoved) scroll();
		});
		observer.observe(doc.body, { childList: true, subtree: true });
		timers.push(setTimeout(stop, SETTLE_MS));
	};
	const now = doc.getElementById(id);
	if (now) found(now);
	else {
		observer = new MutationObserver(() => {
			const el = doc.getElementById(id);
			if (el) found(el);
		});
		observer.observe(doc.body, { childList: true, subtree: true });
		timers.push(setTimeout(stop, WAIT_MS));
	}
	return stop;
}

export function ScrollToHash() {
	const { hash, key } = useLocation();
	useEffect(() => {
		let id = "";
		try {
			id = decodeURIComponent(hash.slice(1));
		} catch {
			return;
		}
		if (!id) return;
		return scrollToId(id);
	}, [hash, key]);
	return null;
}
