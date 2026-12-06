/**
 * The phones signed in to this backend with the TypeTorch app: sign one out, or all of them after a confirmation.
 * Revoking an API key ends only the sign-ins made with it, not the Roblox users'. The backend never sends a token back.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { LogOut } from "lucide-react";
import { useId, useState } from "react";
import { Button } from "@/components/ui/button";
import { api, ApiError } from "@/lib/api";
import { fmtAgo, fmtTime, plural } from "@/lib/format";
import type { MobileTokenList, MobileTokenView } from "@/lib/types";
import { ErrorLine, Group, Panel, Row } from "./parts";

export const MOBILE_TOKENS_KEY = ["mobile-tokens"] as const;

/** Who a sign-in belongs to. */
export function tokenUser(t: MobileTokenView): string {
	if (t.user.kind === "key") return `API key ${t.user.name}`;
	return `${t.user.name}${t.user.login === "typetorch.dev" ? " via typetorch.dev" : ""}`;
}

export function AppSignIns() {
	const title = useId();
	const client = useQueryClient();
	const list = useQuery({ queryKey: MOBILE_TOKENS_KEY, queryFn: ({ signal }) => api.mobileTokens(signal), staleTime: 0 });
	const put = (next: MobileTokenList) => client.setQueryData<MobileTokenList>(MOBILE_TOKENS_KEY, { tokens: next.tokens, lifetimeDays: next.lifetimeDays });
	const revoke = useMutation({ mutationFn: (id: string) => api.revokeMobileToken(id), onSuccess: put });
	const [asking, setAsking] = useState(false);
	const revokeAll = useMutation({
		mutationFn: () => api.revokeAllMobileTokens(),
		onSuccess: (next) => {
			setAsking(false);
			put(next);
		},
	});
	const tokens = list.data?.tokens ?? [];
	const busy = revoke.isPending || revokeAll.isPending;
	const error = revoke.error instanceof ApiError && revoke.error.status === 404 ? new Error("That phone is signed out already.") : (revoke.error ?? revokeAll.error);
	return (
		<Group
			title="App sign-ins"
			actions={
				tokens.length > 1 && !asking ? (
					<Button type="button" variant="ghost" size="xs" onClick={() => setAsking(true)} disabled={busy}>
						Sign out all
					</Button>
				) : null
			}
		>
			{asking && tokens.length ? (
				<div role="alertdialog" aria-labelledby={title}>
					<Panel>
						<div>
							<p id={title} className="text-sm font-medium">
								Sign out all {tokens.length} phones?
							</p>
							<p className="text-sm text-muted-foreground">Yours too. Everyone has to sign in again.</p>
						</div>
						<div className="flex gap-2">
							<Button type="button" variant="destructive" size="sm" onClick={() => revokeAll.mutate()} disabled={busy}>
								<LogOut />
								{revokeAll.isPending ? "Signing out" : "Sign out all"}
							</Button>
							<Button type="button" variant="ghost" size="sm" onClick={() => setAsking(false)} disabled={busy}>
								Cancel
							</Button>
						</div>
					</Panel>
				</div>
			) : null}
			{revokeAll.isSuccess ? (
				<p role="status" className="py-2 text-sm text-muted-foreground">
					Signed out {plural(revokeAll.data.revoked, "phone")}.
				</p>
			) : null}
			<ErrorLine error={error} />
			{list.isError ? <p className="py-3 text-sm text-destructive">Could not load the app sign-ins.</p> : null}
			{list.isPending ? <p className="py-3 text-sm text-muted-foreground">Loading</p> : null}
			{tokens.map((t) => (
				<Row
					key={t.id}
					title={
						<>
							{t.device}
							{t.current ? <span className="ml-2 text-xs font-normal text-muted-foreground">This app</span> : null}
						</>
					}
					sub={<span title={`Signed in ${fmtTime(t.createdAt)}, until ${fmtTime(t.expiresAt)}`}>{`${tokenUser(t)}, ${t.lastUsedAt ? `last used ${fmtAgo(t.lastUsedAt)}` : "never used"}`}</span>}
				>
					<Button type="button" variant="outline" size="sm" onClick={() => revoke.mutate(t.id)} disabled={busy} aria-label={`Sign out ${t.device}`}>
						Sign out
					</Button>
				</Row>
			))}
			{list.data && !tokens.length ? <p className="py-3 text-sm text-muted-foreground">No phone is signed in to the TypeTorch app.</p> : null}
		</Group>
	);
}
