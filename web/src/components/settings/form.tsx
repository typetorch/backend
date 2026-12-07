/**
 * The runtime settings' form: what each one is called and where it sits, the unsaved changes, and one row per setting.
 * Saved values win over the environment and apply at once; "Reset" goes back to the environment's value. Each setting
 * needs its own permission to change (the backend checks; here its control is off and says which).
 */
import type { ReactNode } from "react";
import { alertRulesChange, type AlertRulesDraft } from "@/components/BackendAlertRules";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { fmtBytes, fmtInt } from "@/lib/format";
import type { Permission, RuntimeSetting, SettingsView, ValueSetting } from "@/lib/types";
import { Switch } from "./parts";

/** The picked option of a toggle stands out. */
export const PICKED = "data-[state=on]:bg-primary data-[state=on]:text-primary-foreground";

/** Unsaved changes per key: null = back to the environment; numbers and lists as typed text; the rest as values. */
export type Draft = Record<string, unknown>;

/** The tabs that hold runtime settings. */
export type SettingTab = "signin" | "server" | "alerts" | "notify";

/** Where each setting sits; one this list doesn't know goes by its group. */
const PLACES: { tab: SettingTab; section: string; keys: string[] }[] = [
	{ tab: "signin", section: "Ways to sign in", keys: ["tokenLogin"] },
	{ tab: "signin", section: "Where from", keys: ["adminAllowIps"] },
	{ tab: "server", section: "Traffic limits", keys: ["ipPerMinute", "jobPerMinute", "errorsIpPerMinute", "keys.ratePerMinute"] },
	{ tab: "server", section: "How long data is kept", keys: ["keepDays", "rawKeepDays", "extKeepDays", "errorKeepDays", "auditKeepDays", "deployKeepDays"] },
	{ tab: "server", section: "Advanced limits", keys: ["fleetNewJobsPerMinute", "busyBytes", "busyRequests", "errorMaxKinds", "errorRowsPerDay", "errorDropRules", "players.supportEvents"] },
	{ tab: "alerts", section: "Where alerts go", keys: ["alertWebhookUrl", "alertWebhookFormat", "alertWebhookLevels"] },
	{ tab: "alerts", section: "Alert me about", keys: ["backendAlerts"] },
	{ tab: "notify", section: "Sending", keys: ["notify.enabled", "notify.dryRun", "notify.rate", "notify.kinds"] },
	{ tab: "notify", section: "Limits per player", keys: ["notify.clock", "notify.presenceStaleHours"] },
];
const BY_GROUP: Record<RuntimeSetting["group"], { tab: SettingTab; section: string }> = {
	access: { tab: "signin", section: "Ways to sign in" },
	limits: { tab: "server", section: "Advanced limits" },
	retention: { tab: "server", section: "Advanced limits" },
	keys: { tab: "server", section: "Advanced limits" },
	alerts: { tab: "alerts", section: "Where alerts go" },
	backendAlerts: { tab: "alerts", section: "Alert me about" },
	notify: { tab: "notify", section: "Sending" },
};

export function placeOf(setting: Pick<RuntimeSetting, "key" | "group">): { tab: SettingTab; section: string } {
	return PLACES.find((p) => p.keys.includes(setting.key)) ?? BY_GROUP[setting.group] ?? { tab: "server", section: "Advanced limits" };
}

/** A section's settings, in the order listed above (the backend's for the rest). */
export function settingsIn(settings: readonly RuntimeSetting[], tab: SettingTab, section: string): RuntimeSetting[] {
	const order = PLACES.find((p) => p.tab === tab && p.section === section)?.keys ?? [];
	const at = (s: RuntimeSetting) => (order.includes(s.key) ? order.indexOf(s.key) : order.length);
	return settings
		.filter((s) => {
			const place = placeOf(s);
			return place.tab === tab && place.section === section;
		})
		.sort((a, b) => at(a) - at(b));
}

/** Shorter words than the backend's for the settings people meet most. "" = no help line. */
const COPY: Record<string, { label?: string; help?: string }> = {
	tokenLogin: { label: "API key", help: "Paste a key to open the explorer or the app. The CLI and scripts work either way." },
	adminAllowIps: { label: "Allowed addresses", help: "One address or range per line. Empty means anywhere. Game servers are never blocked." },
	alertWebhookUrl: { label: "Webhook", help: "A Discord, Slack or JSON link. Hidden once saved." },
	alertWebhookFormat: { label: "Format", help: "Auto picks Discord or Slack from the link." },
	alertWebhookLevels: { label: "Send these levels", help: "" },
	backendAlerts: { label: "Alert rules" },
	ipPerMinute: { label: "Requests per address", help: "" },
	jobPerMinute: { label: "Batches per game server", help: "" },
	errorsIpPerMinute: { label: "Error logs per address", help: "" },
	"keys.ratePerMinute": { label: "Requests per API key" },
	keepDays: { label: "Analytics", help: "" },
	rawKeepDays: { label: "Raw archives", help: "" },
	extKeepDays: { label: "Extended recordings", help: "" },
	errorKeepDays: { label: "Error logs", help: "" },
	auditKeepDays: { label: "Activity log", help: "" },
	deployKeepDays: { label: "Deploy history", help: "" },
	fleetNewJobsPerMinute: { label: "New game servers" },
	busyBytes: { label: "Busy above this backlog", help: "Game servers hold their data and retry." },
	busyRequests: { label: "Busy above this many requests", help: "Game servers hold their data and retry." },
	"notify.enabled": { label: "Notifications", help: "Off pauses sending. New ones still queue." },
	"notify.dryRun": { label: "Dry run", help: "Plan everything, send nothing to Roblox." },
	"notify.rate": { label: "Top speed", help: "Roblox allows 4000 a second." },
	"notify.clock": { label: "Once a day means", help: "" },
	"notify.presenceStaleHours": { label: "Count as in game for", help: "After a server's last ping." },
	"notify.kinds": { label: "Kinds", help: "Each kind has its switch on the Notifications page." },
};
const UNITS: Record<string, string> = { "requests / min": "per minute", "servers / min": "per minute", "sends / s": "per second", "rows / day": "per day" };
const OPTIONS: Record<string, string> = { rolling24: "24 hours apart", utc_day: "once per UTC date" };

export const labelOf = (setting: Pick<RuntimeSetting, "key" | "label">): string => COPY[setting.key]?.label ?? setting.label;

function helpOf(setting: RuntimeSetting): string {
	const help = COPY[setting.key]?.help ?? setting.help;
	return setting.zero ? `${help} 0 means ${setting.zero}.`.trim() : help;
}

/**
 * The permission that changing a setting needs (the backend's settingPermission, src/server/runtime-settings.ts): the
 * sign-in settings and the API key limits are access:manage, notifications notify:manage, retention data:manage (the
 * error drop rules aside), the rest settings:write.
 */
export function settingPermission(setting: Pick<RuntimeSetting, "key" | "group">): Permission {
	if (setting.group === "access" || setting.group === "keys") return "access:manage";
	if (setting.group === "notify") return "notify:manage";
	if (setting.group === "retention" && setting.key !== "errorDropRules") return "data:manage";
	return "settings:write";
}

/** Why a typed number can't be saved, or null. */
export function numberProblem(setting: Pick<ValueSetting, "min" | "max" | "zero">, text: string): string | null {
	const t = text.trim();
	const range = `${fmtInt(setting.min ?? 0)} to ${fmtInt(setting.max ?? 0)}${setting.zero ? ` (or 0 = ${setting.zero})` : ""}`;
	if (!/^-?\d+$/.test(t)) return `a whole number from ${range}`;
	const n = Number(t);
	if (setting.zero && n === 0) return null;
	if (n < (setting.min ?? -Infinity) || n > (setting.max ?? Infinity)) return `from ${range}`;
	return null;
}

/** A number of bytes as typed, readable ("= 64 MB"); empty for 0 or a typo. */
export function bytesHint(text: string): string {
	const t = text.trim();
	if (!/^\d+$/.test(t) || Number(t) === 0) return "";
	return `= ${fmtBytes(Number(t))}`;
}

/** "10.0.0.0/8, 203.0.113.7" or one per line -> the list the backend takes. */
export function splitList(text: string): string[] {
	return text
		.split(/[\s,]+/)
		.map((t) => t.trim())
		.filter(Boolean);
}

/** Whether a drafted value is what is saved already (changed, then changed back). A list counts as typed: its new last line is a change. */
export function sameAsSaved(setting: RuntimeSetting, value: unknown): boolean {
	if (value === null) return setting.source !== "dashboard";
	if (setting.kind === "secret") return value === "" && !setting.set;
	if (setting.kind === "number") return String(value).trim() === String(setting.value);
	if (setting.kind === "ips" || setting.kind === "names") return String(value) === ((setting.value as string[]) ?? []).join("\n");
	if (setting.kind === "alertRules" && setting.rules) {
		const next = alertRulesChange(setting.rules, value as AlertRulesDraft);
		return "value" in next && JSON.stringify(next) === JSON.stringify(alertRulesChange(setting.rules, setting.value as AlertRulesDraft));
	}
	return JSON.stringify(value) === JSON.stringify(setting.value);
}

/** The PATCH body for a draft (plus a newly typed webhook URL), and what blocks saving. */
export function buildChanges(settings: RuntimeSetting[], draft: Draft, newSecret: string): { changes: Record<string, unknown>; problems: Record<string, string> } {
	const changes: Record<string, unknown> = {};
	const problems: Record<string, string> = {};
	for (const [key, value] of Object.entries(draft)) {
		const setting = settings.find((s) => s.key === key);
		if (!setting) continue;
		if (value === null) {
			changes[key] = null;
			continue;
		}
		if (setting.kind === "number") {
			const problem = numberProblem(setting, String(value));
			if (problem) problems[key] = problem;
			else changes[key] = Number(String(value).trim());
		} else if (setting.kind === "alertRules" && setting.rules) {
			const result = alertRulesChange(setting.rules, value as AlertRulesDraft);
			if ("problem" in result) problems[key] = `a valid value (${result.problem})`;
			else changes[key] = result.value;
		} else if (setting.kind === "ips" || setting.kind === "names") changes[key] = splitList(String(value));
		else changes[key] = value;
	}
	const secret = newSecret.trim();
	const webhook = settings.find((s) => s.kind === "secret");
	if (secret && webhook) {
		if (!/^https:\/\/\S+$/i.test(secret)) problems[webhook.key] = "an https:// URL";
		else changes[webhook.key] = secret;
	}
	return { changes, problems };
}

/** A value in a few words, for the list of unsaved changes. A secret is never shown. */
export function valueText(setting: RuntimeSetting, value: unknown): string {
	if (setting.kind === "secret") return value === "" ? "Disconnected" : "New link";
	if (setting.kind === "alertRules") return "Edited";
	if (typeof value === "boolean") return value ? "On" : "Off";
	if (setting.kind === "ips" || setting.kind === "names") return (Array.isArray(value) ? value : splitList(String(value ?? ""))).join(", ") || "Empty";
	if (Array.isArray(value)) return value.join(", ") || "None";
	if (value !== null && typeof value === "object") return "Edited";
	const text = String(value ?? "");
	return OPTIONS[text] ?? (text || "Empty");
}

/** The settings and their unsaved changes, as the tabs get them. */
export interface SettingsForm {
	data: SettingsView;
	draft: Draft;
	/** A newly typed webhook URL (never comes back from the backend). */
	secret: string;
	problems: Record<string, string>;
	/** Goes up with every save and discard. */
	version: number;
	/** A change to the webhook is waiting to be saved. */
	webhookPending: boolean;
	set(key: string, value: unknown): void;
	undo(key: string): void;
	setSecret(text: string): void;
	/** The permission this session lacks to change it, or null. */
	needs(setting: RuntimeSetting): Permission | null;
}

/** The value the page shows: the unsaved one, else the saved one. */
export function shownValue(form: SettingsForm, setting: ValueSetting): unknown {
	if (!Object.hasOwn(form.draft, setting.key)) return setting.value;
	return form.draft[setting.key] === null ? setting.fallback : form.draft[setting.key];
}

/** "Not saved" and "Reset" beside a setting's name. */
export function SettingMarks({ form, setting }: { form: SettingsForm; setting: RuntimeSetting }) {
	const pending = Object.hasOwn(form.draft, setting.key) || (setting.kind === "secret" && form.secret.trim() !== "");
	const off = !form.data.enabled || form.needs(setting) !== null;
	return (
		<>
			{pending ? <span className="ml-2 text-xs font-normal text-muted-foreground">Not saved</span> : null}
			{setting.source === "dashboard" && !pending ? (
				<button
					type="button"
					className="ml-2 cursor-pointer text-xs font-normal text-muted-foreground underline underline-offset-2 disabled:opacity-50"
					disabled={off}
					aria-label={`Reset ${labelOf(setting)}`}
					title={`Saved here. Go back to the server's own value (${setting.env}).`}
					onClick={() => form.set(setting.key, null)}
				>
					Reset
				</button>
			) : null}
		</>
	);
}

/** What is wrong with a setting, or which permission it needs. */
export function SettingProblem({ form, setting }: { form: SettingsForm; setting: RuntimeSetting }) {
	const problem = form.problems[setting.key];
	const needs = form.needs(setting);
	return (
		<>
			{needs ? (
				<p className="text-xs text-muted-foreground">
					Changing it needs <span className="font-mono">{needs}</span>.
				</p>
			) : null}
			{problem ? (
				<p role="alert" className="text-xs text-destructive">
					Must be {problem}.
				</p>
			) : null}
		</>
	);
}

/** A row's frame: name, marks and help on the left, the control on the right (below on a phone). */
export function SettingFrame({ form, setting, children, note, beside = false }: { form: SettingsForm; setting: RuntimeSetting; children: ReactNode; note?: ReactNode; beside?: boolean }) {
	const help = helpOf(setting);
	return (
		<div className={`flex gap-x-6 gap-y-2 border-b py-3 ${beside ? "items-center justify-between" : "flex-col sm:flex-row sm:items-center sm:justify-between"}`} data-setting={setting.key}>
			<div className="min-w-0 flex-1">
				<label htmlFor={`setting-${setting.key}`} className="text-sm font-medium" title={setting.env}>
					{labelOf(setting)}
				</label>
				<SettingMarks form={form} setting={setting} />
				{help ? <p className="text-xs text-muted-foreground">{help}</p> : null}
				{note}
				<SettingProblem form={form} setting={setting} />
			</div>
			<div className="min-w-0 shrink-0">{children}</div>
		</div>
	);
}

function Control({ form, setting, blocked }: { form: SettingsForm; setting: ValueSetting; blocked: boolean }) {
	const id = `setting-${setting.key}`;
	const label = labelOf(setting);
	const off = !form.data.enabled || form.needs(setting) !== null;
	const shown = shownValue(form, setting);
	switch (setting.kind) {
		case "switch":
			return <Switch id={id} on={shown === true} label={label} disabled={off || blocked} onChange={(on) => form.set(setting.key, on)} />;
		case "number": {
			const hint = setting.unit === "bytes" ? bytesHint(String(shown ?? "")) : "";
			return (
				<div className="flex items-center gap-2 text-xs text-muted-foreground">
					<Input
						id={id}
						inputMode="numeric"
						className="h-8 w-28 text-right text-foreground tabular-nums"
						title={`${fmtInt(setting.min ?? 0)} to ${fmtInt(setting.max ?? 0)}`}
						aria-invalid={form.problems[setting.key] ? true : undefined}
						value={String(shown ?? "")}
						disabled={off}
						onChange={(e) => form.set(setting.key, e.target.value)}
					/>
					<span className="min-w-18">{UNITS[setting.unit ?? ""] ?? setting.unit}</span>
					{hint ? <span className="tabular-nums">{hint}</span> : null}
				</div>
			);
		}
		case "ips":
		case "names":
			return (
				<Textarea
					id={id}
					className="w-full font-mono text-xs sm:w-72"
					rows={3}
					placeholder={setting.kind === "names" ? "One event name per line" : "Anywhere"}
					spellCheck={false}
					value={Array.isArray(shown) ? shown.join("\n") : String(shown ?? "")}
					disabled={off}
					onChange={(e) => form.set(setting.key, e.target.value)}
				/>
			);
		case "choice":
			return (
				<ToggleGroup id={id} type="single" variant="outline" size="sm" spacing={0} value={String(shown)} disabled={off} onValueChange={(v) => v && form.set(setting.key, v)} aria-label={label}>
					{(setting.options ?? []).map((o) => (
						<ToggleGroupItem key={o} value={o} className={PICKED}>
							{OPTIONS[o] ?? o}
						</ToggleGroupItem>
					))}
				</ToggleGroup>
			);
		case "levels": {
			const order = setting.options ?? [];
			return (
				<ToggleGroup id={id} type="multiple" variant="outline" size="sm" spacing={0} value={(shown as string[]) ?? []} disabled={off} onValueChange={(v) => v.length && form.set(setting.key, order.filter((o) => v.includes(o)))} aria-label={label}>
					{order.map((o) => (
						<ToggleGroupItem key={o} value={o} className={PICKED}>
							{o}
						</ToggleGroupItem>
					))}
				</ToggleGroup>
			);
		}
		case "dropRules": {
			const rules = Array.isArray(shown) ? (shown as { on: boolean }[]) : [];
			return (
				<span className="text-sm text-muted-foreground">
					{rules.length ? `${rules.filter((r) => r.on).length} on, ${rules.length} in all` : "None"}.{" "}
					<a href="/errors?drop=1" className="underline underline-offset-2">
						Edit on the Errors page
					</a>
				</span>
			);
		}
		case "kindSwitches": {
			const kindsOff = Object.entries((shown ?? {}) as Record<string, boolean>)
				.filter(([, v]) => v === false)
				.map(([k]) => k);
			return <span className="text-sm text-muted-foreground">{kindsOff.length ? `Off: ${kindsOff.join(", ")}` : "All on"}</span>;
		}
		default:
			return null;
	}
}

/** One ordinary setting. */
export function SettingRow({ form, setting, note, blocked = false }: { form: SettingsForm; setting: RuntimeSetting; note?: ReactNode; blocked?: boolean }) {
	if (setting.kind === "secret" || setting.kind === "alertRules") return null;
	return (
		<SettingFrame form={form} setting={setting} note={note} beside={setting.kind === "switch"}>
			<Control form={form} setting={setting} blocked={blocked} />
		</SettingFrame>
	);
}

export function SettingRows({ form, tab, section }: { form: SettingsForm; tab: SettingTab; section: string }) {
	return settingsIn(form.data.settings, tab, section).map((s) => <SettingRow key={s.key} form={form} setting={s} />);
}
