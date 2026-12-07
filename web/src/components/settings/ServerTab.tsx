/** Settings, Server config: traffic limits, retention, and what only the environment can change. */
import { Fold, Group, TabHead } from "./parts";
import { SettingRows, settingsIn, type SettingsForm } from "./form";

const SECTIONS = ["Traffic limits", "How long data is kept"] as const;

export function ServerTab({ form }: { form: SettingsForm }) {
	const { settings, envOnly } = form.data;
	const advanced = settingsIn(settings, "server", "Advanced limits");
	return (
		<>
			<TabHead title="Server config" description="Limits and data retention. Saved changes apply right away." />
			{SECTIONS.filter((s) => settingsIn(settings, "server", s).length).map((s) => (
				<Group key={s} title={s}>
					<SettingRows form={form} tab="server" section={s} />
				</Group>
			))}
			<Group title="More">
				{advanced.length ? (
					<Fold title="Advanced limits" open={advanced.some((s) => form.problems[s.key])}>
						<SettingRows form={form} tab="server" section="Advanced limits" />
					</Fold>
				) : null}
				<Fold title="Environment variables">
					<p className="text-sm text-muted-foreground">These can only be changed on Coolify, followed by a redeploy.</p>
					<ul className="mt-2 grid gap-1 font-mono text-xs sm:grid-cols-2">
						{envOnly.map((name) => (
							<li key={name} className="break-all">
								{name}
							</li>
						))}
					</ul>
				</Fold>
			</Group>
		</>
	);
}
