/**
 * Settings, Alerts: where alerts go and what raises one. The webhook is a secret: the page only knows whether one is set;
 * a new one goes into a password field that empties after the save.
 */
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Send } from "lucide-react";
import { useState } from "react";
import { BackendAlertRules, type AlertRulesDraft } from "@/components/BackendAlertRules";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { api, ApiError } from "@/lib/api";
import type { SecretSetting } from "@/lib/types";
import { SettingFrame, SettingMarks, SettingProblem, SettingRow, settingsIn, shownValue, type SettingsForm } from "./form";
import { Group, TabHead } from "./parts";

function Webhook({ form, setting }: { form: SettingsForm; setting: SecretSetting }) {
	const [replacing, setReplacing] = useState(false);
	const off = !form.data.enabled || form.needs(setting) !== null;
	const pending = Object.hasOwn(form.draft, setting.key) ? form.draft[setting.key] : undefined;
	const typing = !setting.set || replacing || form.secret !== "";
	return (
		<SettingFrame
			form={form}
			setting={setting}
			note={
				pending === "" ? (
					<p className="text-xs text-muted-foreground">Disconnected when you save: no alerts go out.</p>
				) : pending === null ? (
					<p className="text-xs text-muted-foreground">{setting.fallbackSet ? "The environment's webhook again when you save." : "None when you save (the environment has none)."}</p>
				) : null
			}
		>
			<div className="flex flex-wrap items-center gap-2">
				{typing ? (
					<Input
						id={`setting-${setting.key}`}
						type="password"
						autoComplete="off"
						spellCheck={false}
						className="h-8 w-64"
						placeholder="https://discord.com/api/webhooks/..."
						value={form.secret}
						disabled={off}
						onChange={(e) => form.setSecret(e.target.value)}
					/>
				) : (
					<span className="text-sm text-status-good">Connected</span>
				)}
				{setting.set && !typing ? (
					<>
						<Button variant="outline" size="sm" disabled={off} onClick={() => setReplacing(true)}>
							Replace
						</Button>
						{pending === "" ? (
							<Button variant="ghost" size="sm" disabled={off} onClick={() => form.undo(setting.key)}>
								Keep
							</Button>
						) : (
							<Button variant="ghost" size="sm" disabled={off} onClick={() => form.set(setting.key, "")}>
								Disconnect
							</Button>
						)}
					</>
				) : null}
				{setting.set && typing ? (
					<Button
						variant="ghost"
						size="sm"
						onClick={() => {
							form.setSecret("");
							setReplacing(false);
						}}
					>
						Cancel
					</Button>
				) : null}
			</div>
		</SettingFrame>
	);
}

export function AlertsTab({ form, settingsKey }: { form: SettingsForm; settingsKey: readonly string[] }) {
	const client = useQueryClient();
	const test = useMutation({ mutationFn: () => api.testAlert(), onSettled: () => void client.invalidateQueries({ queryKey: settingsKey }) });
	const { settings } = form.data;
	const webhook = settings.find((s): s is SecretSetting => s.kind === "secret");
	return (
		<>
			<TabHead
				title="Alerts"
				description="What to tell you about, and where."
				actions={
					<Button
						variant="outline"
						size="sm"
						disabled={!webhook?.set || form.webhookPending || test.isPending}
						title={form.webhookPending ? "Save first: the test uses the saved webhook" : webhook?.set ? undefined : "Connect a webhook first"}
						onClick={() => test.mutate()}
					>
						<Send />
						Send test
					</Button>
				}
			/>
			{test.isSuccess ? (
				<p role="status" className="mb-3 text-sm">
					Test alert sent{test.data.status ? ` (HTTP ${test.data.status})` : ""}.
				</p>
			) : null}
			{test.isError ? (
				<p role="alert" className="mb-3 text-sm text-destructive">
					{test.error instanceof ApiError && test.error.status === 429 ? "Too many test alerts: wait a minute." : test.error.message}
				</p>
			) : null}
			<Group title="Where alerts go">
				{settingsIn(settings, "alerts", "Where alerts go").map((s) =>
					// Remounted after a save or a discard, so the field closes again.
					s.kind === "secret" ? <Webhook key={`${s.key}-${form.version}`} form={form} setting={s} /> : <SettingRow key={s.key} form={form} setting={s} />,
				)}
			</Group>
			{settingsIn(settings, "alerts", "Alert me about").map((s) =>
				s.kind === "alertRules" && s.rules ? (
					<div key={s.key} data-setting={s.key}>
						<Group title="Alert me about" actions={<SettingMarks form={form} setting={s} />}>
							<SettingProblem form={form} setting={s} />
							<BackendAlertRules meta={s.rules} value={shownValue(form, s) as AlertRulesDraft} disabled={!form.data.enabled || form.needs(s) !== null} onChange={(v) => form.set(s.key, v)} />
						</Group>
					</div>
				) : null,
			)}
		</>
	);
}
