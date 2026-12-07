/**
 * Settings, in tabs (URL `?tab=`): people and access (Users, Roles, API keys, Sign-in), the server (Server config, Alerts,
 * Notifications, Backups) and the history (Activity). A tab shows when the session may use it; one that only manages
 * access (no sensitive:read) gets the first group alone and never reads the server's settings.
 *
 * The unsaved settings and a key shown once live here, above the tabs, so switching tabs loses neither. A bar at the
 * bottom lists what isn't saved.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CircleAlert, Search } from "lucide-react";
import { Tabs } from "radix-ui";
import { useEffect, useState, type ReactNode } from "react";
import { useSearchParams } from "react-router";
import { KeysTab, type MadeKey } from "@/components/access/KeysTab";
import { RolesTab } from "@/components/access/RolesTab";
import { UsersTab } from "@/components/access/UsersTab";
import { PageHeader, QueryState } from "@/components/common";
import { ActivityTab } from "@/components/settings/ActivityTab";
import { AlertsTab } from "@/components/settings/AlertsTab";
import { BackupsTab } from "@/components/settings/BackupsTab";
import { buildChanges, labelOf, placeOf, sameAsSaved, settingPermission, valueText, type Draft, type SettingsForm } from "@/components/settings/form";
import { NotifyTab } from "@/components/settings/NotifyTab";
import { ServerTab } from "@/components/settings/ServerTab";
import { SignInTab } from "@/components/settings/SignInTab";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { api } from "@/lib/api";
import { allows, useAuth } from "@/lib/auth";
import { plural } from "@/lib/format";
import type { AuthInfo, RuntimeSetting, SettingsView } from "@/lib/types";

export const SETTINGS_KEY = ["admin-settings"] as const;

const NAV_GROUPS = [
	{
		title: "People and access",
		tabs: [
			{ id: "users", title: "Users" },
			{ id: "roles", title: "Roles" },
			{ id: "keys", title: "API keys" },
			{ id: "signin", title: "Sign-in" },
		],
	},
	{
		title: "Server",
		tabs: [
			{ id: "server", title: "Server config" },
			{ id: "alerts", title: "Alerts" },
			{ id: "notify", title: "Notifications" },
			{ id: "backups", title: "Backups" },
		],
	},
	{ title: "History", tabs: [{ id: "activity", title: "Activity" }] },
] as const;
type Tab = (typeof NAV_GROUPS)[number]["tabs"][number]["id"];

/** Other things "Find a setting" knows. */
const FIND: { tab: Tab; title: string }[] = [
	{ tab: "users", title: "Add a user" },
	{ tab: "roles", title: "Permissions" },
	{ tab: "keys", title: "Create an API key" },
	{ tab: "keys", title: "Regenerate an API key" },
	{ tab: "signin", title: "Signed-in phones" },
	{ tab: "alerts", title: "Send a test alert" },
	{ tab: "backups", title: "Back up now" },
	{ tab: "backups", title: "Move from another server" },
	{ tab: "server", title: "Environment variables" },
	{ tab: "activity", title: "Who changed what" },
];

function tabVisible(tab: Tab, auth: AuthInfo | null, hasSettings: boolean): boolean {
	if (tab === "users" || tab === "roles" || tab === "keys") return allows(auth, "access:manage");
	if (tab === "signin") return hasSettings || allows(auth, "access:manage");
	return hasSettings && (tab !== "backups" || allows(auth, "data:manage"));
}

/** The tab the address names, the old addresses too (?tab=access&access=roles, ?tab=general, ?tab=audit). */
export function tabOf(params: URLSearchParams): string | null {
	const tab = params.get("tab");
	if (tab === "general") return "server";
	if (tab === "audit") return "activity";
	if (tab !== "access" && (tab !== null || !params.has("access"))) return tab;
	const sub = params.get("access");
	return sub === "devices" ? "signin" : sub === "users" || sub === "roles" ? sub : "keys";
}

interface Hit {
	tab: Tab;
	title: string;
	/** What to scroll to on the tab. */
	selector?: string;
}

function hitsFor(query: string, visible: readonly Tab[], settings: readonly RuntimeSetting[]): Hit[] {
	const q = query.trim().toLowerCase();
	if (!q) return [];
	const all: (Hit & { words: string })[] = [
		...NAV_GROUPS.flatMap((g) => g.tabs.map((t) => ({ tab: t.id as Tab, title: t.title as string, words: "" }))),
		...FIND.map((f) => ({ ...f, words: "" })),
		...settings.map((s) => ({ tab: placeOf(s).tab, title: labelOf(s), selector: `[data-setting="${s.key}"]`, words: `${s.label} ${s.env} ${s.help}` })),
		...settings.flatMap((s) => (s.rules?.rules ?? []).map((r) => ({ tab: "alerts" as const, title: r.label, selector: `[data-rule="${r.id}"]`, words: `alert ${r.env}` }))),
	];
	const open = all.filter((h) => visible.includes(h.tab));
	const byTitle = open.filter((h) => h.title.toLowerCase().includes(q));
	return [...byTitle, ...open.filter((h) => !byTitle.includes(h) && h.words.toLowerCase().includes(q))].slice(0, 7);
}

const TAB_TITLE = Object.fromEntries(NAV_GROUPS.flatMap((g) => g.tabs.map((t) => [t.id, t.title]))) as Record<Tab, string>;

function FindSetting({ visible, settings, onPick }: { visible: readonly Tab[]; settings: readonly RuntimeSetting[]; onPick(hit: Hit): void }) {
	const [query, setQuery] = useState("");
	const hits = hitsFor(query, visible, settings);
	const pick = (hit: Hit) => {
		setQuery("");
		onPick(hit);
	};
	return (
		<div
			className="relative w-full sm:w-64"
			onBlur={(e) => {
				if (!e.currentTarget.contains(e.relatedTarget)) setQuery("");
			}}
		>
			<Search aria-hidden className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
			<Input
				type="search"
				className="h-8 pl-8"
				placeholder="Find a setting"
				aria-label="Find a setting"
				value={query}
				onChange={(e) => setQuery(e.target.value)}
				onKeyDown={(e) => {
					if (e.key === "Escape") setQuery("");
					if (e.key === "Enter" && hits[0]) pick(hits[0]);
				}}
			/>
			{query.trim() ? (
				<div className="absolute inset-x-0 top-full z-30 mt-1 rounded-lg border bg-popover p-1 text-sm text-popover-foreground shadow-md">
					{hits.map((h) => (
						<button key={`${h.tab}-${h.title}`} type="button" className="flex w-full cursor-pointer justify-between gap-3 rounded-md px-2 py-1.5 text-left hover:bg-muted focus-visible:bg-muted" onMouseDown={(e) => e.preventDefault()} onClick={() => pick(h)}>
							{h.title}
							<span className="text-xs leading-5 text-muted-foreground">{TAB_TITLE[h.tab]}</span>
						</button>
					))}
					{hits.length ? null : <p className="px-2 py-1.5 text-muted-foreground">No setting matches.</p>}
				</div>
			) : null}
		</div>
	);
}

/** Opens the folds around an element and brings it into view. */
function reveal(selector: string): boolean {
	const el = document.querySelector<HTMLElement>(selector);
	if (!el) return false;
	const fold = el.closest("details");
	if (fold) fold.open = true;
	el.scrollIntoView?.({ block: "center" });
	el.querySelector<HTMLElement>("input, textarea, button[role=switch]")?.focus({ preventScroll: true });
	return true;
}

function SettingsTabs({ data }: { data: SettingsView | null }) {
	const auth = useAuth();
	const client = useQueryClient();
	const [params, setParams] = useSearchParams();
	const visible = NAV_GROUPS.flatMap((g) => g.tabs.map((t) => t.id as Tab)).filter((t) => tabVisible(t, auth, data !== null));
	const wanted = tabOf(params) as Tab | null;
	const tab = wanted && visible.includes(wanted) ? wanted : (visible[0] ?? "users");

	const [made, setMade] = useState<MadeKey | null>(null);
	const [draft, setDraft] = useState<Draft>({});
	const [secret, setSecretText] = useState("");
	const [version, setVersion] = useState(0);
	const [notice, setNotice] = useState<string | null>(null);
	const [review, setReview] = useState(false);
	const [jump, setJump] = useState<{ selector: string } | null>(null);

	useEffect(() => {
		// The tab may render a moment after the jump: wait for its row.
		if (jump && reveal(jump.selector)) setJump(null);
	}, [jump, tab]);

	const goTab = (next: string) => {
		setNotice(null);
		setParams(
			(p) => {
				const copy = new URLSearchParams(p);
				copy.delete("access");
				copy.set("tab", next);
				return copy;
			},
			{ replace: true },
		);
	};

	const settings = data?.settings ?? [];
	const { changes, problems } = buildChanges(settings, draft, secret);
	const pendingKeys = [...new Set([...Object.keys(changes), ...Object.keys(problems)])];
	const pending = settings.filter((s) => pendingKeys.includes(s.key));
	const blocked = Object.keys(problems).length > 0;

	const clear = () => {
		setDraft({});
		setSecretText("");
		setReview(false);
		setVersion((v) => v + 1);
	};
	const save = useMutation({
		mutationFn: (body: Record<string, unknown>) => api.saveSettings(body),
		onSuccess: (view) => {
			// A caller without sensitive:read gets only what changed: read the settings again instead.
			if (view.settings) client.setQueryData(SETTINGS_KEY, view);
			else void client.invalidateQueries({ queryKey: SETTINGS_KEY });
			clear();
			const n = view.changed?.length ?? 0;
			setNotice(`${n ? `Saved ${plural(n, "setting")}; in effect now.` : "Nothing changed."}${view.sessionsEnded ? ` ${plural(view.sessionsEnded, "browser session")} made with an API key signed out.` : ""}`);
		},
	});

	const undo = (key: string) =>
		setDraft((d) => {
			const next = { ...d };
			delete next[key];
			return next;
		});
	const touched = () => {
		setNotice(null);
		if (save.isError) save.reset();
	};
	const form: SettingsForm | null = data && {
		data,
		draft,
		secret,
		problems,
		version,
		webhookPending: settings.some((s) => s.kind === "secret" && pendingKeys.includes(s.key)),
		set(key, value) {
			touched();
			const setting = settings.find((s) => s.key === key);
			if (setting?.kind === "secret") setSecretText("");
			if (setting && sameAsSaved(setting, value)) undo(key);
			else setDraft((d) => ({ ...d, [key]: value }));
		},
		undo,
		setSecret(text) {
			touched();
			setSecretText(text);
			const webhook = settings.find((s) => s.kind === "secret");
			if (text && webhook) undo(webhook.key);
		},
		// PATCH /v1/admin/settings itself needs settings:write; then each setting its own permission.
		needs(setting) {
			if (!allows(auth, "settings:write")) return "settings:write";
			const permission = settingPermission(setting);
			return allows(auth, permission) ? null : permission;
		},
	};

	const content: Record<Tab, () => ReactNode> = {
		users: () => <UsersTab />,
		roles: () => <RolesTab />,
		keys: () => <KeysTab made={made} setMade={setMade} />,
		signin: () => <SignInTab form={form} />,
		server: () => form && <ServerTab form={form} />,
		alerts: () => form && <AlertsTab form={form} settingsKey={SETTINGS_KEY} />,
		notify: () => form && <NotifyTab form={form} />,
		backups: () => <BackupsTab />,
		activity: () => form && <ActivityTab form={form} />,
	};

	return (
		<div className="space-y-5">
			<PageHeader
				title="Settings"
				actions={
					<FindSetting
						visible={visible}
						settings={settings}
						onPick={(hit) => {
							goTab(hit.tab);
							if (hit.selector) setJump({ selector: hit.selector });
						}}
					/>
				}
			/>
			<Tabs.Root value={tab} onValueChange={goTab} orientation="vertical" className="flex flex-col gap-x-10 gap-y-5 md:flex-row">
				<Tabs.List aria-label="Settings sections" className="-mx-1 flex shrink-0 gap-x-1 overflow-x-auto px-1 md:sticky md:top-16 md:w-37 md:flex-col md:self-start md:overflow-visible">
					{NAV_GROUPS.map((g) => {
						const tabs = g.tabs.filter((t) => visible.includes(t.id));
						if (!tabs.length) return null;
						return (
							<div key={g.title} role="presentation" className="flex shrink-0 gap-x-1 md:mb-4 md:flex-col">
								<div aria-hidden className="hidden px-2 pb-1 text-xs text-muted-foreground md:block">
									{g.title}
								</div>
								{tabs.map((t) => (
									<Tabs.Trigger
										key={t.id}
										value={t.id}
										className="flex cursor-pointer items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-sm whitespace-nowrap text-muted-foreground outline-none hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 data-[state=active]:bg-muted data-[state=active]:font-medium data-[state=active]:text-foreground"
									>
										{t.title}
										{pending.some((s) => placeOf(s).tab === t.id) ? (
											<>
												<span aria-hidden title="Unsaved changes" className="size-1.5 rounded-full bg-status-warning" />
												<span className="sr-only"> (unsaved)</span>
											</>
										) : null}
									</Tabs.Trigger>
								))}
							</div>
						);
					})}
				</Tabs.List>
				<Tabs.Content value={tab} className="min-w-0 max-w-3xl flex-1 outline-none">
					{data && !data.enabled && ["signin", "server", "alerts", "notify"].includes(tab) ? (
						<Alert className="mb-4">
							<CircleAlert />
							<AlertTitle>Read only</AlertTitle>
							<AlertDescription>TYPETORCH_RUNTIME_SETTINGS=off on this backend: the environment's values apply and nothing here can be changed.</AlertDescription>
						</Alert>
					) : null}
					{content[tab]()}
				</Tabs.Content>
			</Tabs.Root>
			{pending.length ? (
				<div role="region" aria-label="Unsaved changes" className="sticky bottom-3 z-20 rounded-lg border bg-popover p-3 text-popover-foreground shadow-md">
					{save.isError ? (
						<Alert variant="destructive" className="mb-3">
							<CircleAlert />
							<AlertTitle>Not saved</AlertTitle>
							<AlertDescription>
								<p className="break-words">{save.error.message}</p>
							</AlertDescription>
						</Alert>
					) : null}
					<div className="flex flex-wrap items-center gap-2">
						<span className="mr-auto text-sm font-medium">{plural(pending.length, "unsaved change")}</span>
						<Button variant="ghost" size="sm" aria-expanded={review} onClick={() => setReview(!review)}>
							{review ? "Hide" : "Review"}
						</Button>
						<Button
							variant="ghost"
							size="sm"
							disabled={save.isPending}
							onClick={() => {
								touched();
								clear();
							}}
						>
							Discard
						</Button>
						<Button size="sm" onClick={() => save.mutate(changes)} disabled={!data?.enabled || blocked || save.isPending}>
							{save.isPending ? "Saving" : "Save changes"}
						</Button>
					</div>
					{review ? (
						<ul className="mt-2 max-h-56 space-y-1 overflow-y-auto border-t pt-2 text-sm">
							{pending.map((s) => (
								<li key={s.key} className="flex flex-wrap justify-between gap-x-4">
									<span>{labelOf(s)}</span>
									<span className="break-all">
										{s.kind === "secret" ? (
											<>
												<span className="text-muted-foreground">{s.set ? "Connected" : "Not connected"}</span> → {draft[s.key] === null ? "The environment's" : valueText(s, draft[s.key])}
											</>
										) : s.kind === "alertRules" ? (
											valueText(s, null)
										) : (
											<>
												<span className="text-muted-foreground">{valueText(s, s.value)}</span> → {valueText(s, draft[s.key] === null ? s.fallback : draft[s.key])}
											</>
										)}
										{problems[s.key] ? <span className="text-destructive"> (can't be saved)</span> : null}
									</span>
								</li>
							))}
						</ul>
					) : null}
				</div>
			) : notice ? (
				<p role="status" className="sticky bottom-3 z-20 rounded-lg border bg-popover p-3 text-sm text-popover-foreground shadow-md">
					{notice}
				</p>
			) : null}
		</div>
	);
}

export default function Settings() {
	const auth = useAuth();
	// Plans/38: a session that manages access but can't read the server's settings gets the access tabs alone.
	const accessOnly = auth !== null && !allows(auth, "sensitive:read") && allows(auth, "access:manage");
	const query = useQuery({ queryKey: SETTINGS_KEY, queryFn: ({ signal }) => api.settings(signal), staleTime: 0, enabled: !accessOnly });
	if (accessOnly) return <SettingsTabs data={null} />;
	if (query.data) return <SettingsTabs data={query.data} />;
	return (
		<div className="space-y-4">
			<PageHeader title="Settings" />
			<QueryState query={query}>{() => null}</QueryState>
		</div>
	);
}
