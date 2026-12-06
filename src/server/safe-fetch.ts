/**
 * Server-side requests to URLs an operator typed (the alert webhook; migrate's old server): only to public addresses.
 *
 *   isPrivateAddress(ip)        loopback, private, link-local (169.254.169.254, the cloud metadata address), CGNAT,
 *                               multicast, reserved, unspecified; IPv6 ::1, fc00::/7, fe80::/10, and IPv4-mapped /
 *                               NAT64 / 6to4 forms checked by their IPv4 address
 *   checkPublicUrl(url, o)      https only (http only if `allowHttp`), no user:password, and the host (a literal or
 *                               every address its name resolves to) public; throws UnsafeUrl
 *   safeFetch(url, init, o)     checkPublicUrl, then fetch with redirects handled here (each hop checked again, at most
 *                               3), a timeout, and the response body cut at `maxBytes`
 *
 * What it can't close: the name is resolved here and again by fetch when it connects, so a DNS answer that changes in
 * between (rebinding with a zero TTL) can still reach a private address. Bun's fetch caches answers (30 s by default),
 * which narrows that window; a literal address and a redirect to one are always checked.
 */
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

export class UnsafeUrl extends Error {
	/** Refused before anything was sent. */
	readonly code = "UnsafeUrl";
}

/** IPv4 dotted quad -> 32-bit number, or null. */
function v4(ip: string): number | null {
	const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
	if (!m) return null;
	const parts = m.slice(1).map(Number);
	if (parts.some((p) => p > 255)) return null;
	return (((parts[0] as number) << 24) >>> 0) + ((parts[1] as number) << 16) + ((parts[2] as number) << 8) + (parts[3] as number);
}

/** [network, prefix length] of the IPv4 ranges that are not the public internet. */
const V4_BLOCKED: [string, number][] = [
	["0.0.0.0", 8],
	["10.0.0.0", 8],
	["100.64.0.0", 10],
	["127.0.0.0", 8],
	["169.254.0.0", 16],
	["172.16.0.0", 12],
	["192.0.0.0", 24],
	["192.0.2.0", 24],
	["192.88.99.0", 24],
	["192.168.0.0", 16],
	["198.18.0.0", 15],
	["198.51.100.0", 24],
	["203.0.113.0", 24],
	["224.0.0.0", 4],
	["240.0.0.0", 4],
];
const V4_RANGES = V4_BLOCKED.map(([net, bits]) => {
	const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
	return { net: ((v4(net) as number) & mask) >>> 0, mask };
});

function privateV4(n: number): boolean {
	return V4_RANGES.some((r) => ((n & r.mask) >>> 0) === r.net);
}

/** IPv6 text -> 8 groups of 16 bits, or null (handles ::, and a trailing dotted IPv4). */
function v6(ip: string): number[] | null {
	let s = ip.toLowerCase();
	const zone = s.indexOf("%");
	if (zone >= 0) s = s.slice(0, zone);
	let tail: number[] = [];
	const dotted = /(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(s);
	if (dotted) {
		const n = v4(dotted[1] as string);
		if (n === null) return null;
		tail = [n >>> 16, n & 0xffff];
		s = s.slice(0, s.length - (dotted[1] as string).length);
		if (s.endsWith(":") && !s.endsWith("::")) s = s.slice(0, -1);
	}
	const halves = s.split("::");
	if (halves.length > 2) return null;
	const parse = (part: string) => (part === "" ? [] : part.split(":").map((g) => (/^[0-9a-f]{1,4}$/.test(g) ? Number.parseInt(g, 16) : Number.NaN)));
	const head = parse(halves[0] as string);
	const rest = halves.length === 2 ? parse(halves[1] as string) : [];
	const known = head.length + rest.length + tail.length;
	if (head.some(Number.isNaN) || rest.some(Number.isNaN)) return null;
	if (halves.length === 1 && known !== 8) return null;
	if (known > 8) return null;
	const groups = [...head, ...new Array(8 - known).fill(0), ...rest, ...tail];
	return groups.length === 8 ? groups : null;
}

/** Whether an address (v4 or v6 text) is anything but the public internet. Unparseable counts as private. */
export function isPrivateAddress(ip: string): boolean {
	const bare = ip.startsWith("[") && ip.endsWith("]") ? ip.slice(1, -1) : ip;
	const n4 = v4(bare);
	if (n4 !== null) return privateV4(n4);
	const g = v6(bare);
	if (!g) return true;
	const [a, b, c, d, e, f, g6, h] = g as [number, number, number, number, number, number, number, number];
	const embedded = (hi: number, lo: number) => privateV4(((hi << 16) >>> 0) + lo);
	// :: and ::1, and the deprecated IPv4-compatible ::a.b.c.d
	if (a === 0 && b === 0 && c === 0 && d === 0 && e === 0 && f === 0) return true;
	// IPv4-mapped ::ffff:a.b.c.d and IPv4-translated ::ffff:0:a.b.c.d
	if (a === 0 && b === 0 && c === 0 && d === 0 && ((e === 0 && f === 0xffff) || (e === 0xffff && f === 0))) return embedded(g6, h);
	// NAT64 64:ff9b::/96 and 64:ff9b:1::/48
	if (a === 0x64 && b === 0xff9b) return c === 0 && d === 0 && e === 0 && f === 0 ? embedded(g6, h) : c === 1 ? true : false;
	// 6to4 2002::/16: the IPv4 address in the next 32 bits
	if (a === 0x2002) return embedded(b, c);
	// Teredo 2001::/32, documentation 2001:db8::/32, ORCHIDv2 and other IETF 2001:0-1ff::/23 blocks
	if (a === 0x2001 && (b < 0x200 || b === 0xdb8)) return true;
	// discard 100::/64
	if (a === 0x100 && b === 0 && c === 0 && d === 0) return true;
	if ((a & 0xfe00) === 0xfc00) return true; // unique local fc00::/7
	if ((a & 0xffc0) === 0xfe80) return true; // link-local fe80::/10
	if ((a & 0xffc0) === 0xfec0) return true; // site-local fec0::/10 (deprecated)
	if ((a & 0xff00) === 0xff00) return true; // multicast
	return false;
}

/**
 * The checks that need no DNS (for a settings form): https, no user:password, and not a literal private address or a
 * local name. Says why not, or null when it passes (the full check still runs at send time).
 */
export function staticUrlProblem(raw: string): string | null {
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		return "not a URL";
	}
	if (url.protocol !== "https:") return "only https URLs";
	if (url.username || url.password) return "no user or password in the URL";
	const host = (url.hostname.startsWith("[") ? url.hostname.slice(1, -1) : url.hostname).toLowerCase().replace(/\.$/, "");
	if (!host) return "no host";
	if (isIP(host)) return isPrivateAddress(host) ? "a private, loopback or link-local address" : null;
	if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".internal") || host.endsWith(".local")) return "a local host name";
	return null;
}

export interface PublicUrlOptions {
	/** Plain http too (default: https only). */
	allowHttp?: boolean;
	/** Name -> addresses (default: the system resolver, every address). */
	resolve?: (host: string) => Promise<string[]>;
}

const systemResolve = async (host: string): Promise<string[]> => (await lookup(host, { all: true, verbatim: true })).map((a) => a.address);

/** The URL, parsed, when it may be requested; throws UnsafeUrl with a reason that never holds the URL itself. */
export async function checkPublicUrl(raw: string | URL, o: PublicUrlOptions = {}): Promise<URL> {
	let url: URL;
	try {
		url = new URL(String(raw));
	} catch {
		throw new UnsafeUrl("not a URL");
	}
	if (url.protocol !== "https:" && !(o.allowHttp && url.protocol === "http:")) throw new UnsafeUrl(o.allowHttp ? "only http(s) URLs" : "only https URLs");
	if (url.username || url.password) throw new UnsafeUrl("no user or password in the URL");
	// URL normalises decimal, octal and hex IPv4 forms (https://2130706433/ is 127.0.0.1), and brackets IPv6.
	const host = url.hostname.startsWith("[") ? url.hostname.slice(1, -1) : url.hostname;
	if (!host) throw new UnsafeUrl("no host");
	if (isIP(host)) {
		if (isPrivateAddress(host)) throw new UnsafeUrl("a private, loopback or link-local address");
		return url;
	}
	const lower = host.toLowerCase().replace(/\.$/, "");
	if (lower === "localhost" || lower.endsWith(".localhost") || lower.endsWith(".internal") || lower.endsWith(".local")) throw new UnsafeUrl("a local host name");
	let addresses: string[];
	try {
		addresses = await (o.resolve ?? systemResolve)(lower);
	} catch {
		throw new UnsafeUrl("the host name does not resolve");
	}
	if (!addresses.length) throw new UnsafeUrl("the host name does not resolve");
	if (addresses.some(isPrivateAddress)) throw new UnsafeUrl("the host name resolves to a private, loopback or link-local address");
	return url;
}

export interface SafeFetchOptions extends PublicUrlOptions {
	fetch?: typeof fetch;
	/** Redirects followed, each checked again (default 3). */
	maxRedirects?: number;
	/** The whole request, redirects included (default 5 s). */
	timeoutMs?: number;
	/** Response body bytes kept (default 64 KB); the rest is cancelled. */
	maxBytes?: number;
}

export interface SafeResponse {
	status: number;
	ok: boolean;
	body: Uint8Array;
	/** The body was longer than maxBytes and was cut. */
	cut: boolean;
}

/** A request to an operator's URL: public addresses only, every redirect hop checked, bounded in time and size. */
export async function safeFetch(raw: string, init: RequestInit, o: SafeFetchOptions = {}): Promise<SafeResponse> {
	const doFetch = o.fetch ?? fetch;
	const maxRedirects = o.maxRedirects ?? 3;
	const maxBytes = o.maxBytes ?? 64 * 1024;
	const signal = AbortSignal.timeout(o.timeoutMs ?? 5000);
	let url = await checkPublicUrl(raw, o);
	let method = (init.method ?? "GET").toUpperCase();
	let body = init.body;
	for (let hop = 0; ; hop++) {
		const res = await doFetch(url.href, { ...init, method, body, redirect: "manual", signal });
		if (res.status >= 300 && res.status < 400 && res.headers.has("location")) {
			await res.body?.cancel().catch(() => {});
			if (hop >= maxRedirects) throw new UnsafeUrl(`more than ${maxRedirects} redirects`);
			let next: URL;
			try {
				next = new URL(res.headers.get("location") as string, url);
			} catch {
				throw new UnsafeUrl("a redirect to something that is not a URL");
			}
			url = await checkPublicUrl(next, o);
			// 307 / 308 keep the method and body; the others turn a POST into a GET without one (as fetch would)
			if (res.status !== 307 && res.status !== 308 && method !== "GET" && method !== "HEAD") {
				method = "GET";
				body = undefined;
			}
			continue;
		}
		return { status: res.status, ok: res.ok, ...(await readUpTo(res, maxBytes)) };
	}
}

async function readUpTo(res: Response, max: number): Promise<{ body: Uint8Array; cut: boolean }> {
	if (!res.body) return { body: new Uint8Array(0), cut: false };
	const reader = res.body.getReader();
	const parts: Uint8Array[] = [];
	let size = 0;
	let cut = false;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		const room = max - size;
		if (value.length > room) {
			if (room > 0) parts.push(value.subarray(0, room));
			size = max;
			cut = true;
			await reader.cancel().catch(() => {});
			break;
		}
		parts.push(value);
		size += value.length;
	}
	const out = new Uint8Array(size);
	let at = 0;
	for (const p of parts) {
		out.set(p, at);
		at += p.length;
	}
	return { body: out, cut };
}
