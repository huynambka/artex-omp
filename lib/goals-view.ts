// The Goals tab of /artex show for terminals that do not draw natively: main goal, verdict, then each goal with its
// result and evidence.
import type { Fit, ShowStyle } from "./agents-view";
import { goalResults } from "./results";
import type { Snapshot } from "./store";
import { wrap } from "./transcript";

export const NO_GOALS = "This task ran before goals were split.";

export interface GoalsTabInput {
	snapshot: Snapshot | undefined;
	/** Index of the selected goal; clamped. */
	cursor: number;
	scroll: number;
	/** Scroll so that the selected goal is on screen. */
	reveal: boolean;
	width: number;
	height: number;
}

export interface GoalsTabOutput {
	rows: string[];
	cursor: number;
	/** Number of the selected goal. */
	selected: number | undefined;
	scroll: number;
	page: number;
}

export const GOALS_FOOTER = " ↑↓/jk goal · PgUp/PgDn scroll · a add goal · x remove goal · Tab next view · q/esc close";

export function renderGoalsTab(input: GoalsTabInput, style: ShowStyle, fit: Fit): GoalsTabOutput {
	const { snapshot, width, height } = input;
	const page = Math.max(1, height - 2);
	const footer = fit(style.muted(GOALS_FOOTER), width);
	const screen = (title: string, body: string[]) => {
		const rows = [title, ...body].map(r => fit(r, width));
		while (rows.length < height - 1) rows.push(fit("", width));
		return [...rows.slice(0, height - 1), footer];
	};
	if (!snapshot) {
		return { rows: screen(style.bold(" Goals"), [" ARTEX: this task was deleted."]), cursor: 0, selected: undefined, scroll: 0, page };
	}
	const { goal: task } = snapshot;
	const results = goalResults(snapshot);
	const cursor = Math.max(0, Math.min(input.cursor, results.length - 1));
	const textWidth = Math.max(10, width - 8);
	const lines: string[] = [];
	const put = (text: string, pad: string, paint: (s: string) => string = s => s) => {
		for (const l of wrap(text, textWidth)) lines.push(paint(pad + l));
	};
	lines.push(style.bold(" Main goal"));
	put(task.prompt, "   ");
	if (task.summary) {
		lines.push("", style.bold(" Result"));
		put(task.summary, "   ");
	}
	const met = results.filter(r => r.goal.status === "met").length;
	lines.push("", style.bold(` Goals · ${met}/${results.length} met`));
	if (results.length === 0) lines.push(style.muted(task.decomposed_at === null ? "   The main goal is not split into goals yet." : `   ${NO_GOALS}`));
	let from = 0;
	let to = 0;
	results.forEach(({ goal, evidence }, i) => {
		const start = lines.length;
		const head = ` ${goal.status === "met" ? "✓" : "○"} #${goal.number} `;
		const [first = "", ...rest] = wrap(goal.content, textWidth);
		const paint = i === cursor ? (s: string) => style.select(fit(s, width)) : style.bold;
		lines.push(paint(head + first), ...rest.map(l => paint(" ".repeat(head.length) + l)));
		if (goal.result) put(goal.result, "      ");
		else lines.push(style.muted("      Not met yet."));
		for (const { fact, agentId } of evidence) put(`Evidence${agentId ? ` · ${agentId}` : ""}: ${fact.content}`, "      ", style.muted);
		lines.push("");
		if (i === cursor) [from, to] = [start, lines.length];
	});
	let scroll = input.scroll;
	if (input.reveal) {
		// The first goal brings the main goal and the verdict above it back into view.
		if (cursor === 0) scroll = Math.max(0, to - page);
		else scroll = Math.min(Math.max(scroll, to - page), from);
	}
	scroll = Math.max(0, Math.min(scroll, lines.length - page));
	const title = `${style.bold(` Task #${task.number}`)}${style.muted(` · ${task.status}`)}`;
	return { rows: screen(title, lines.slice(scroll, scroll + page)), cursor, selected: results[cursor]?.goal.number ?? undefined, scroll, page };
}
