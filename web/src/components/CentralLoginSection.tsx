/**
 * The Settings page's Sign in with typetorch.dev section: a read-only line saying whether it is on (it is set in the
 * environment only) and this backend's fingerprint. A Roblox user's roles decide what they get, whichever browser they
 * use. access:manage only (the Access tab is).
 */
import { Section } from "@/components/common";
import { Badge } from "@/components/ui/badge";
import type { CentralLoginInfo } from "@/lib/types";

export function CentralLoginSection({ info }: { info: CentralLoginInfo | undefined }) {
	const on = Boolean(info?.on);
	return (
		<Section title="Sign in with typetorch.dev" description="One Roblox sign-in on typetorch.dev for every backend. On by default with an https TYPETORCH_PUBLIC_URL; TYPETORCH_CENTRAL_LOGIN=off turns it off (environment only).">
			<div className="space-y-3" data-central-login={on ? "on" : "off"}>
				<div className="flex flex-wrap items-center gap-2 text-sm">
					<Badge variant={on ? "default" : "outline"}>{on ? "On" : "Off"}</Badge>
					{on && info?.issuer ? <span className="text-muted-foreground">through {info.issuer}</span> : null}
				</div>
				{on && info?.fingerprint ? (
					<div className="space-y-1">
						<div className="text-xs text-muted-foreground">This backend's fingerprint (paste it into Add project on dash.typetorch.dev)</div>
						<code className="block overflow-x-auto rounded bg-muted px-2 py-1 font-mono text-xs">{info.fingerprint}</code>
					</div>
				) : null}
				{on ? <p className="text-xs text-muted-foreground">Users get what their roles give them (Settings, Access); owners are users with the admin role.</p> : null}
			</div>
		</Section>
	);
}
