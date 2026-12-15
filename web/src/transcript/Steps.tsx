// Port of v4f's features/transcript/TranscriptSteps.tsx and steps.ts helpers: a stretch of reasoning, a tool
// call (a shell command drawn as a terminal) and the mark of an agent that is working right now.
import { Brain, Terminal, Wrench } from "lucide-react";
import { useState } from "react";
import type { ToolStatus } from "../../../lib/transcript-model";
import { CodeBlock } from "./CodeBlock";
import { TraceCollapsible, TraceDescription, TraceIcon, TraceLine, TraceTitle } from "./Trace";

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** JSON text indented for reading; anything else unchanged. */
export function prettyJson(text: string): string {
	try {
		return JSON.stringify(JSON.parse(text), null, 2);
	} catch {
		return text;
	}
}

/** What a call was about: omp's `i` intent, else the first text argument (ARTEX's run token says nothing). */
export function toolSubject(input: unknown): string {
	if (!isObject(input)) return "";
	if (typeof input.i === "string" && input.i) return input.i;
	const first = Object.entries(input).find(([key, v]) => key !== "run_token" && typeof v === "string" && v !== "")?.[1];
	return typeof first === "string" ? first : "";
}

export function shellCommand(input: unknown): string | null {
	return isObject(input) && typeof input.command === "string" && input.command !== "" ? input.command : null;
}

/** omp appends notices such as `[exit code 1]` or `[took 4.1s]` to shell output; split them off. */
export function shellResult(output: string): { text: string; exitCode: number | null; notes: string[] } {
	const lines = output.replace(/\s+$/, "").split("\n");
	const notes: string[] = [];
	let exitCode: number | null = null;
	while (lines.length > 0 && /^\[[^\]]+\]$/.test(lines.at(-1)!.trim())) {
		const note = lines.pop()!.trim().slice(1, -1);
		const code = /^exit code (-?\d+)$/.exec(note);
		if (code) exitCode = Number(code[1]);
		else notes.unshift(note);
	}
	return { text: lines.join("\n").replace(/\s+$/, ""), exitCode, notes };
}

export function WorkingIndicator() {
	return (
		<span className="working" role="status">
			<span className="working-spinner" aria-hidden="true" />
			<span className="shimmer">Working</span>
		</span>
	);
}

/** One stretch of reasoning: a collapsed line that opens to the text. */
export function ReasoningStep({ text }: { text: string }) {
	const [open, setOpen] = useState(false);
	const body = text.trim();
	return (
		<TraceCollapsible
			open={open}
			onOpenChange={setOpen}
			line={
				<TraceLine>
					<TraceIcon>
						<Brain size={16} />
					</TraceIcon>
					<TraceTitle className="no-shrink">Thought</TraceTitle>
					{!open && <span className="trace-preview truncate">{body.split("\n", 1)[0]!.slice(0, 200)}</span>}
				</TraceLine>
			}
		>
			<div className="prose">{body}</div>
		</TraceCollapsible>
	);
}

function ToolDetail({ input, output, status }: { input: unknown; output: string | null; status: ToolStatus }) {
	const hasInput = isObject(input) && Object.keys(input).length > 0;
	const inputText = JSON.stringify(input, null, 2);
	const outputText = output === null ? "" : prettyJson(output);
	return (
		<div className="tool-detail">
			{hasInput && (
				<CodeBlock title="Input" copy={{ value: inputText, label: "Copy input" }}>
					{inputText}
				</CodeBlock>
			)}
			{output !== null ? (
				<CodeBlock title="Output" failed={status === "failed"} copy={{ value: outputText, label: "Copy output" }}>
					{outputText || "(empty)"}
				</CodeBlock>
			) : (
				<p className="muted small">{status === "running" ? "No result yet." : "The call returned no text."}</p>
			)}
		</div>
	);
}

function TerminalDetail({ name, input, command, output, status }: { name: string; input: Record<string, unknown>; command: string; output: string | null; status: ToolStatus }) {
	const options = Object.entries(input)
		.filter(([key]) => key !== "command" && key !== "i")
		.map(([key, value]) => `${key}=${typeof value === "string" ? value : JSON.stringify(value)}`)
		.join(" ");
	const result = output !== null ? shellResult(output) : null;
	const footer = result && (result.exitCode !== null || result.notes.length > 0) ? [result.exitCode !== null ? `Exit code ${result.exitCode}` : "", ...result.notes].filter(Boolean).join(" · ") : undefined;
	return (
		<CodeBlock
			terminal
			failed={status === "failed"}
			title={
				<>
					<Terminal size={14} aria-hidden="true" /> {name || "shell"}
				</>
			}
			options={options || undefined}
			copy={{ value: command, label: "Copy command" }}
			footer={footer}
		>
			<span className="term-command">
				<span className="term-prompt" aria-hidden="true">
					${" "}
				</span>
				{command}
			</span>
			{result && result.text !== "" && <span className={status === "failed" ? "term-error" : "term-output"}>{result.text}</span>}
			{(!result || result.text === "") && <span className="term-empty">{status === "running" ? "No result yet." : "The command printed nothing."}</span>}
		</CodeBlock>
	);
}

/** One tool call: the tool name and what it was about, opening to its input and output. */
export function ToolStep({ name, input, output, status }: { name: string; input: unknown; output: string | null; status: ToolStatus }) {
	const command = shellCommand(input);
	const summary = toolSubject(input);
	const failed = status === "failed";
	return (
		<TraceCollapsible
			line={
				<TraceLine status={status === "running" ? "running" : failed ? "error" : undefined}>
					<TraceIcon>{command !== null ? <Terminal size={16} /> : <Wrench size={16} />}</TraceIcon>
					{command !== null ? (
						<TraceTitle className="mono strong">
							<span className="term-prompt" aria-hidden="true">
								${" "}
							</span>
							{command.split("\n", 1)[0]}
						</TraceTitle>
					) : (
						<>
							<TraceTitle className="mono strong no-shrink">{name || "tool"}</TraceTitle>
							{summary !== "" && <span className="trace-preview mono truncate">{summary.slice(0, 200)}</span>}
						</>
					)}
					{status === "running" && <TraceDescription>Running</TraceDescription>}
					{failed && <TraceDescription className="danger">Failed</TraceDescription>}
				</TraceLine>
			}
		>
			{command !== null && isObject(input) ? <TerminalDetail name={name} input={input} command={command} output={output} status={status} /> : <ToolDetail input={input} output={output} status={status} />}
		</TraceCollapsible>
	);
}
