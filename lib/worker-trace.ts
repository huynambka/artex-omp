// What ARTEX's get_worker_output / get_worker_trace / search_all_worker_traces return, built from the omp
// session transcripts the engine records for every subagent run.
import { argSummary, buildSteps, type TranscriptItem } from "./transcript-model";

export interface TraceStep {
	/** 1-based, stable for a given transcript. */
	id: number;
	/** At most 100 characters. */
	summary: string;
	detail: string;
}

const SUMMARY_MAX = 100;
const INPUT_MAX = 4000;
const OUTPUT_MAX = 8000;
export const MAX_DETAIL_STEPS = 5;

function oneLine(text: string, max: number): string {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function cap(text: string, max: number): string {
	return text.length > max ? `${text.slice(0, max)}\n… [${text.length - max} more characters]` : text;
}

/** The run's steps without thinking: messages and tool calls with their results. */
export function traceSteps(items: TranscriptItem[]): TraceStep[] {
	const out: TraceStep[] = [];
	for (const step of buildSteps(items).steps) {
		if (step.kind === "thinking" || step.kind === "round") continue;
		const id = out.length + 1;
		if (step.kind === "message") {
			out.push({ id, summary: oneLine(`said: ${step.text}`, SUMMARY_MAX), detail: step.text });
			continue;
		}
		if (step.kind === "incoming") {
			out.push({ id, summary: oneLine(`message from ${step.from}: ${step.text}`, SUMMARY_MAX), detail: `message from ${step.from}:\n${step.text}` });
			continue;
		}
		const args = argSummary(step.input);
		out.push({
			id,
			summary: oneLine(`${step.name}${args ? `: ${args}` : ""} [${step.status}]`, SUMMARY_MAX),
			detail: [
				`tool: ${step.name} (${step.status})`,
				`input: ${cap(JSON.stringify(step.input ?? {}, null, 2), INPUT_MAX)}`,
				`output:\n${step.output === null ? "(no result yet)" : cap(step.output, OUTPUT_MAX)}`,
			].join("\n"),
		});
	}
	return out;
}

export function matches(step: TraceStep, q: string): boolean {
	const needle = q.toLowerCase();
	return step.summary.toLowerCase().includes(needle) || step.detail.toLowerCase().includes(needle);
}

/** The final reply of a run: the last message step, if any. */
export function lastMessage(items: TranscriptItem[]): string | undefined {
	return traceSteps(items)
		.filter(s => s.summary.startsWith("said: "))
		.at(-1)?.detail;
}

export interface TraceQuery {
	q?: string;
	step_ids?: number[];
	limit?: number;
}

/** ARTEX get_worker_trace: ① summaries, ② summaries matching `q`, ③ full detail of up to 5 `step_ids`. */
export function renderTrace(steps: TraceStep[], query: TraceQuery): string {
	if (steps.length === 0) return "(no steps recorded yet)";
	if (query.step_ids?.length) {
		const wanted = [...new Set(query.step_ids)];
		const taken = wanted.slice(0, MAX_DETAIL_STEPS);
		const omitted = wanted.slice(MAX_DETAIL_STEPS);
		const parts = taken.map(id => {
			const step = steps.find(s => s.id === id);
			return step ? `── step ${id}\n${step.detail}` : `── step ${id}\n(no such step; this run has ${steps.length})`;
		});
		if (omitted.length) parts.push(`notice: at most ${MAX_DETAIL_STEPS} steps per call; omitted_step_ids: ${omitted.join(", ")}`);
		return parts.join("\n\n");
	}
	const limit = Math.min(Math.max(query.limit ?? 100, 1), 500);
	const picked = query.q ? steps.filter(s => matches(s, query.q as string)) : steps;
	if (picked.length === 0) return `(no step matches "${query.q}")`;
	const shown = picked.slice(-limit);
	const head = picked.length > shown.length ? `(${picked.length - shown.length} earlier steps not shown; raise limit)\n` : "";
	return head + shown.map(s => `${s.id}. ${s.summary}`).join("\n");
}
