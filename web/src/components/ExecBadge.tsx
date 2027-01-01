/**
 * Plans/37 v2: the "exec'd" badge. A server that ran a remote exec snippet (heartbeat `xr` > 0, the row's `execRuns`)
 * ran code outside any deploy, with full trust: treat it as untrusted until it closes (a prod one should be
 * soft-shut-down when done). Nothing shows for a server without execs (or from an older backend / kernel).
 */
import { Badge } from "@/components/ui/badge";
import type { FleetServer } from "@/lib/types";

/** Whether the server ran a remote exec. */
export function isExecd(server: Pick<FleetServer, "execRuns">): boolean {
	return typeof server.execRuns === "number" && server.execRuns > 0;
}

export function execdTitle(server: Pick<FleetServer, "execRuns" | "rules">): string {
	const runs = server.execRuns ?? 0;
	return `${runs} remote exec run${runs === 1 ? "" : "s"} on this server${server.rules ? ` (${server.rules} rules)` : ""}: it ran code outside a deploy, so treat it as untrusted until it closes${server.rules === "prod" ? " (soft-shut-down a prod server when done)" : ""}.`;
}

export function ExecBadge({ server }: { server: Pick<FleetServer, "execRuns" | "rules"> }) {
	if (!isExecd(server)) return null;
	return (
		<Badge variant="destructive" title={execdTitle(server)} aria-label={execdTitle(server)}>
			exec'd
		</Badge>
	);
}
