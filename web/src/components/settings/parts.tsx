/** The Settings page's building blocks: a tab's heading, groups, rows, switches and the inline forms. */
import { Trash2 } from "lucide-react";
import { useState, type ReactNode } from "react";
import { cn } from "cn";
import { Button } from "@/components/ui/button";
import { ApiError } from "@/lib/api";
import { sectionAnchor } from "@/lib/sections";

/** A tab's title, one line about it, and its main button. */
export function TabHead({ title, description, actions }: { title: string; description?: ReactNode; actions?: ReactNode }) {
	return (
		<div className="mb-4 flex flex-wrap items-start justify-between gap-3">
			<div className="min-w-0">
				<h2 className="text-base font-semibold tracking-tight">{title}</h2>
				{description ? <p className="max-w-prose text-sm text-muted-foreground">{description}</p> : null}
			</div>
			{actions ? <div className="flex flex-wrap items-center gap-2">{actions}</div> : null}
		</div>
	);
}

/** A titled group of rows (the command palette jumps to its id). */
export function Group({ title, actions, children }: { title: string; actions?: ReactNode; children: ReactNode }) {
	return (
		<section id={sectionAnchor(title)} className="mt-7 scroll-mt-16 first:mt-0">
			<div className="flex min-h-7 items-center justify-between gap-3 border-b pb-1.5">
				<h3 className="text-sm font-semibold">{title}</h3>
				{actions}
			</div>
			{children}
		</section>
	);
}

/** A row: a name and a muted line on the left, a control on the right (under it on a phone when `stack`). */
export function Row({ title, sub, children, stack = false, className, ...rest }: { title: ReactNode; sub?: ReactNode; children?: ReactNode; stack?: boolean; className?: string; [data: `data-${string}`]: string | undefined }) {
	return (
		<div {...rest} className={cn("flex gap-x-6 gap-y-2 border-b py-3", stack ? "flex-col sm:flex-row sm:items-center sm:justify-between" : "items-center justify-between", className)}>
			<div className="min-w-0 flex-1">
				<div className="text-sm font-medium break-words">{title}</div>
				{sub ? <div className="text-xs text-muted-foreground break-words">{sub}</div> : null}
			</div>
			{children ? <div className="flex shrink-0 flex-wrap items-center gap-2">{children}</div> : null}
		</div>
	);
}

export function Switch({ id, on, label, disabled = false, title, onChange }: { id?: string; on: boolean; label: string; disabled?: boolean; title?: string | undefined; onChange(on: boolean): void }) {
	return (
		<button
			id={id}
			type="button"
			role="switch"
			aria-checked={on}
			aria-label={label}
			title={title}
			disabled={disabled}
			onClick={() => onChange(!on)}
			className={cn(
				"relative h-5 w-9 shrink-0 cursor-pointer rounded-full transition-colors outline-none focus-visible:ring-3 focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50 motion-reduce:transition-none",
				on ? "bg-status-good" : "bg-muted-foreground/40",
			)}
		>
			<span aria-hidden className={cn("absolute top-0.5 left-0.5 size-4 rounded-full bg-white transition-transform motion-reduce:transition-none", on && "translate-x-4")} />
		</button>
	);
}

/** Where an inline form or a one-time message sits. */
export function Panel({ children, className, label }: { children: ReactNode; className?: string; label?: string }) {
	return (
		<div role={label ? "group" : undefined} aria-label={label} className={cn("my-3 space-y-4 rounded-lg bg-muted p-4 [&_input:not([type=checkbox]):not([type=radio])]:bg-background", className)}>
			{children}
		</div>
	);
}

/** Folded content (Advanced limits, Environment variables). */
export function Fold({ title, children, open = false }: { title: string; children: ReactNode; open?: boolean }) {
	return (
		<details id={sectionAnchor(title)} open={open || undefined} className="scroll-mt-16 border-b">
			<summary className="cursor-pointer py-3 text-sm font-medium">{title}</summary>
			<div className="pb-3">{children}</div>
		</details>
	);
}

/** A small outlined tag (a role's name). */
export function Tag({ children }: { children: ReactNode }) {
	return <span className="rounded border px-1.5 text-xs leading-5 whitespace-nowrap">{children}</span>;
}

export function Tags({ names }: { names: readonly string[] }) {
	return (
		<span className="flex flex-wrap gap-1">
			{names.map((n) => (
				<Tag key={n}>{n}</Tag>
			))}
		</span>
	);
}

export function ErrorLine({ error }: { error: unknown }) {
	if (!error) return null;
	return (
		<p role="alert" className="text-xs text-destructive break-words">
			{error instanceof ApiError || error instanceof Error ? error.message : String(error)}
		</p>
	);
}

export const CHECKBOX = "mt-0.5 size-4 shrink-0 accent-primary";

/** A red button that asks once more, saying what it will do. */
export function ConfirmButton({ label, confirm, warning, disabled, title, onConfirm }: { label: string; confirm: string; warning: string; disabled?: boolean; title?: string | undefined; onConfirm(): void }) {
	const [asking, setAsking] = useState(false);
	if (!asking)
		return (
			<Button type="button" variant="ghost" size="sm" className="text-destructive" disabled={disabled} title={title} onClick={() => setAsking(true)}>
				<Trash2 />
				{label}
			</Button>
		);
	return (
		<span className="flex flex-wrap items-center justify-end gap-2">
			<span className="text-xs text-muted-foreground">{warning}</span>
			<Button
				type="button"
				variant="destructive"
				size="sm"
				disabled={disabled}
				onClick={() => {
					setAsking(false);
					onConfirm();
				}}
			>
				{confirm}
			</Button>
			<Button type="button" variant="ghost" size="sm" onClick={() => setAsking(false)}>
				Keep
			</Button>
		</span>
	);
}
