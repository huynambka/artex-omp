// Port of v4f's components/ui/code-block.tsx to plain CSS: a bordered box with a title, a copy button and
// scrolling content.
import { Check, Copy } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";

export function CopyButton({ value, label }: { value: string; label: string }) {
	const [copied, setCopied] = useState(false);
	useEffect(() => {
		if (!copied) return;
		const id = setTimeout(() => setCopied(false), 1500);
		return () => clearTimeout(id);
	}, [copied]);
	return (
		<button
			type="button"
			className="code-copy"
			aria-label={label}
			title={copied ? "Copied" : label}
			onClick={() => void navigator.clipboard?.writeText(value).then(() => setCopied(true))}
		>
			{copied ? <Check size={14} /> : <Copy size={14} />}
		</button>
	);
}

export function CodeBlock({
	title,
	copy,
	failed = false,
	terminal = false,
	options,
	footer,
	children,
}: {
	title: ReactNode;
	/** Text the copy button copies; no button when omitted. */
	copy?: { value: string; label: string };
	failed?: boolean;
	terminal?: boolean;
	options?: string;
	footer?: ReactNode;
	children: ReactNode;
}) {
	return (
		<div className="code-block" data-variant={failed ? "destructive" : undefined} data-terminal={terminal || undefined}>
			<div className="code-header">
				<span className="code-title">{title}</span>
				{options && <span className="code-options mono truncate">{options}</span>}
				{copy && <CopyButton value={copy.value} label={copy.label} />}
			</div>
			<pre className="code-content">{children}</pre>
			{footer && <div className="code-footer">{footer}</div>}
		</div>
	);
}
