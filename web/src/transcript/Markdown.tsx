// Port of v4f's features/chat/Markdown.tsx: GitHub-flavoured Markdown, fenced code in code blocks, only
// http(s) links, raw HTML skipped.
import { Children, isValidElement, memo, type ReactNode } from "react";
import ReactMarkdown, { type Components, defaultUrlTransform } from "react-markdown";
import remarkGfm from "remark-gfm";
import { CodeBlock } from "./CodeBlock";

function textContent(children: ReactNode): string {
	let text = "";
	Children.forEach(children, child => {
		if (typeof child === "string" || typeof child === "number") text += child;
		else if (isValidElement<{ children?: ReactNode }>(child)) text += textContent(child.props.children);
	});
	return text;
}

function FencedCode({ children }: { children: ReactNode }) {
	const child = Children.toArray(children).find(isValidElement);
	const language = isValidElement<{ className?: string }>(child) ? (/language-([\w-]+)/.exec(child.props.className ?? "")?.[1] ?? "") : "";
	const source = textContent(children).replace(/\n$/, "");
	return (
		<CodeBlock title={<span className="mono muted">{language || "text"}</span>} copy={{ value: source, label: "Copy code" }}>
			{source}
		</CodeBlock>
	);
}

function SafeLink({ href, children }: { href?: string; children: ReactNode }) {
	let safe: string | undefined;
	try {
		if (href && /^https?:\/\//i.test(href)) {
			const url = new URL(href);
			if (!url.username && !url.password) safe = url.href;
		}
	} catch {
		// Malformed links fall back to plain text.
	}
	if (!safe) return <span>{children}</span>;
	return (
		<a href={safe} target="_blank" rel="noopener noreferrer">
			{children}
		</a>
	);
}

const components: Components = {
	p: ({ children }) => <div className="md-p">{children}</div>,
	a: ({ href, children }) => <SafeLink href={href}>{children}</SafeLink>,
	pre: ({ children }) => <FencedCode>{children}</FencedCode>,
	code: ({ children, className }) => <code className={`md-code ${className ?? ""}`}>{children}</code>,
	table: ({ children }) => (
		<div className="md-table">
			<table>{children}</table>
		</div>
	),
};

const plugins = [remarkGfm];

export const Markdown = memo(function Markdown({ text }: { text: string }) {
	return (
		<div className="md">
			<ReactMarkdown remarkPlugins={plugins} components={components} urlTransform={url => defaultUrlTransform(url)} skipHtml>
				{text}
			</ReactMarkdown>
		</div>
	);
});
