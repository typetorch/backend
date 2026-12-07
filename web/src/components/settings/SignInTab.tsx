/**
 * Settings, Sign-in: the ways in, the addresses allowed, the phones signed in. Roblox and typetorch.dev sign-in are set
 * in the environment, so they only say On or Off. Without the server's settings (a session that only manages access) the
 * phones alone.
 */
import { allows, useAuth } from "@/lib/auth";
import type { CentralLoginInfo } from "@/lib/types";
import { AppSignIns } from "./AppSignIns";
import { SettingRow, settingsIn, type SettingsForm } from "./form";
import { Group, Row, TabHead } from "./parts";

function State({ on }: { on: boolean }) {
	return <span className={`text-sm ${on ? "text-status-good" : "text-muted-foreground"}`}>{on ? "On" : "Off"}</span>;
}

export function CentralLoginRow({ info }: { info: CentralLoginInfo | undefined }) {
	const on = Boolean(info?.on);
	return (
		<div data-central-login={on ? "on" : "off"}>
			<Row
				title="typetorch.dev"
				sub={
					on ? (
						<>
							Same users, through <span title={info?.issuer}>the dashboard</span>.
							{info?.fingerprint ? (
								<span className="block">
									Fingerprint, for Add project there: <code className="font-mono break-all select-all">{info.fingerprint}</code>
								</span>
							) : null}
						</>
					) : (
						"Set TYPETORCH_PUBLIC_URL to an https address to turn it on."
					)
				}
			>
				<State on={on} />
			</Row>
		</div>
	);
}

export function SignInTab({ form }: { form: SettingsForm | null }) {
	const auth = useAuth();
	return (
		<>
			<TabHead title="Sign-in" description="How people get in, and from where." />
			{form ? (
				<>
					<Group title="Ways to sign in">
						<Row title="Roblox" sub="Only people on the Users tab.">
							<State on={form.data.robloxSignIn} />
						</Row>
						<CentralLoginRow info={form.data.centralLogin} />
						{settingsIn(form.data.settings, "signin", "Ways to sign in").map((s) => {
							// The backend only turns API key login off from a Roblox session (so a way in still works).
							const blocked = s.key === "tokenLogin" && s.kind === "switch" && s.value === true && !(form.data.robloxSignIn && form.data.you.roblox);
							const note = blocked ? <p className="text-xs text-muted-foreground">{form.data.robloxSignIn ? "To turn it off, sign in with Roblox first." : "Turning it off needs Roblox sign-in on this backend."}</p> : null;
							return <SettingRow key={s.key} form={form} setting={s} blocked={blocked} note={note} />;
						})}
					</Group>
					<Group title="Where from">
						{settingsIn(form.data.settings, "signin", "Where from").map((s) => (
							<SettingRow
								key={s.key}
								form={form}
								setting={s}
								note={
									<p className="text-xs text-muted-foreground">
										You're on <span className="font-mono text-foreground">{form.data.you.ip || "an unknown address"}</span>. A list without it is refused.
									</p>
								}
							/>
						))}
					</Group>
				</>
			) : null}
			{allows(auth, "access:manage") ? <AppSignIns /> : null}
		</>
	);
}
