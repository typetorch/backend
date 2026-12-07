/** Settings, Notifications: how push notifications are sent. The per-kind switches are on the Notifications page. */
import { Link } from "react-router";
import { Button } from "@/components/ui/button";
import { SettingRows, settingsIn, type SettingsForm } from "./form";
import { Group, TabHead } from "./parts";

const SECTIONS = ["Sending", "Limits per player"] as const;

export function NotifyTab({ form }: { form: SettingsForm }) {
	return (
		<>
			<TabHead
				title="Notifications"
				description="How push notifications are sent. Each kind has its own switch on the Notifications page."
				actions={
					<Button asChild size="sm" variant="outline">
						<Link to="/notifications">Open page</Link>
					</Button>
				}
			/>
			{SECTIONS.filter((s) => settingsIn(form.data.settings, "notify", s).length).map((s) => (
				<Group key={s} title={s}>
					<SettingRows form={form} tab="notify" section={s} />
				</Group>
			))}
		</>
	);
}
