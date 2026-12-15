// Port of v4f's features/transcript/AgentTimeline.tsx: what one subagent did, in order. Consecutive activity
// lines share one trace; messages stand alone.
import { FileText } from "lucide-react";
import { useMemo } from "react";
import { type AgentRow, agentState } from "../../../lib/agent-state";
import { buildSteps, type Step, type TranscriptItem } from "../../../lib/transcript-model";
import { Markdown } from "./Markdown";
import { ReasoningStep, ToolStep, WorkingIndicator } from "./Steps";
import { Trace, TraceCollapsible, TraceIcon, TraceLine, TraceTitle } from "./Trace";

type Block = { kind: "trace"; steps: Array<{ step: Step; index: number }> } | { kind: "message"; step: Step; index: number };

const STATE_TONE = { running: "info", done: "success", failed: "destructive", interrupted: "warning", stopped: "warning" } as const;

export function duration(ms: number): string {
	const s = Math.max(0, Math.round(ms / 1000));
	if (s < 60) return `${s}s`;
	const m = Math.floor(s / 60);
	return m < 60 ? `${m}m ${s % 60}s` : `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`;
}

function draw(step: Step, index: number) {
	if (step.kind === "tool") return <ToolStep key={index} name={step.name} input={step.input} output={step.output} status={step.status} />;
	if (step.kind === "thinking") return <ReasoningStep key={index} text={step.text} />;
	if (step.kind === "incoming") {
		return (
			<div key={index} className="incoming">
				<div className="incoming-from">Message from {step.from}</div>
				<Markdown text={step.text} />
			</div>
		);
	}
	return <Markdown key={index} text={step.text} />;
}

export function AgentTimeline({ row, items, now }: { row: AgentRow; items: TranscriptItem[]; now: number }) {
	const { assignment, steps } = useMemo(() => buildSteps(items), [items]);
	const blocks: Block[] = [];
	steps.forEach((step, index) => {
		const last = blocks.at(-1);
		if (step.kind === "message" || step.kind === "incoming") blocks.push({ kind: "message", step, index });
		else if (last?.kind === "trace") last.steps.push({ step, index });
		else blocks.push({ kind: "trace", steps: [{ step, index }] });
	});
	const state = agentState(row);
	const tools = steps.filter(s => s.kind === "tool").length;
	const running = state === "running";
	return (
		<section className="timeline" aria-label={`Transcript of ${row.run.agent_id ?? row.run.role}`}>
			<header className="timeline-head">
				<h3>{row.run.role === "planner" ? "Planner" : "Worker"}</h3>
				<span className={`badge badge-${STATE_TONE[state]}`}>{state}</span>
				<span>Started {new Date(row.run.started_at).toLocaleTimeString()}</span>
				{row.run.ended_at !== null && (
					<span>
						Ended {new Date(row.run.ended_at).toLocaleTimeString()} ({duration(row.run.ended_at - row.run.started_at)})
					</span>
				)}
				{running && <span>{duration(now - row.run.started_at)}</span>}
				<span className="tabular">{tools === 1 ? "1 tool call" : `${tools} tool calls`}</span>
			</header>
			{assignment !== null && (
				<Trace>
					<TraceCollapsible
						line={
							<TraceLine>
								<TraceIcon>
									<FileText size={16} />
								</TraceIcon>
								<TraceTitle className="no-shrink">Assignment</TraceTitle>
								<span className="trace-preview truncate">{assignment.split("\n").find(l => l.startsWith("Intent") || l.startsWith("Round")) ?? ""}</span>
							</TraceLine>
						}
					>
						<div className="prose">{assignment}</div>
					</TraceCollapsible>
				</Trace>
			)}
			{steps.length === 0 && running && <p className="muted">The agent has started; nothing to show yet.</p>}
			{steps.length === 0 && !running && items.length === 0 && (
				<p className="muted">{row.run.agent_id ? "No transcript was recorded for this agent." : "This agent ran before ARTEX recorded transcripts."}</p>
			)}
			{blocks.map(block => (block.kind === "trace" ? <Trace key={block.steps[0]!.index}>{block.steps.map(({ step, index }) => draw(step, index))}</Trace> : draw(block.step, block.index)))}
			{running && <WorkingIndicator />}
		</section>
	);
}
