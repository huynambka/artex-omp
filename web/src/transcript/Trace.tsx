// Port of v4f's components/ui/trace.tsx to plain CSS: activity lines, optionally opening to details.
import { ChevronRight } from "lucide-react";
import type { ReactNode } from "react";

export function Trace({ children }: { children: ReactNode }) {
	return <div className="trace">{children}</div>;
}

export function TraceLine({ status, children }: { status?: "running" | "error"; children: ReactNode }) {
	return (
		<span className="trace-line" data-status={status}>
			{children}
		</span>
	);
}

export function TraceIcon({ children }: { children: ReactNode }) {
	return (
		<span className="trace-icon" aria-hidden="true">
			{children}
		</span>
	);
}

export function TraceTitle({ className, children }: { className?: string; children: ReactNode }) {
	return <span className={`trace-title ${className ?? ""}`}>{children}</span>;
}

export function TraceDescription({ className, children }: { className?: string; children: ReactNode }) {
	return <span className={`trace-description ${className ?? ""}`}>{children}</span>;
}

/** A line that opens to its details. Uncontrolled unless `open` is given. */
export function TraceCollapsible({
	line,
	children,
	open,
	onOpenChange,
}: {
	line: ReactNode;
	children: ReactNode;
	open?: boolean;
	onOpenChange?: (open: boolean) => void;
}) {
	return (
		<details className="trace-collapsible" open={open} onToggle={e => onOpenChange?.(e.currentTarget.open)}>
			<summary className="trace-trigger">
				{line}
				<span className="trace-icon trace-chevron" aria-hidden="true">
					<ChevronRight size={16} />
				</span>
			</summary>
			<div className="trace-content">{children}</div>
		</details>
	);
}
