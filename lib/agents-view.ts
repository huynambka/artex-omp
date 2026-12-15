import { type AgentRow, type AgentState, agentState, agentTask } from "./agent-state";
import type { Goal, Run } from "./store";
import { type TranscriptItem, type TranscriptStyle, transcriptLines, wrap } from "./transcript";

export { type AgentRow, agentState } from "./agent-state";

export interface ShowStyle extends TranscriptStyle {
	select(s: string): string;
}
export type Fit = (text: string, width: number) => string;

export interface ShowInput {
	goal: Goal | undefined;
	agents: AgentRow[];
	/** Index into `agents`; the caller keeps it in range. */
	cursor: number;
	transcript: TranscriptItem[];
	/** First transcript row shown; ignored while `follow` is on. */
	scroll: number;
	follow: boolean;
	width: number;
	height: number;
	now: number;
}

export interface ShowOutput {
	rows: string[];
	/** Scroll actually used, clamped to the transcript. */
	scroll: number;
	/** Transcript rows that fit on screen, for paging. */
	page: number;
}

const FOOTER = " ↑↓/jk agent · PgUp/PgDn transcript · G follow · Tab graph · q/esc close";

export type ShowTab = "agents" | "graph";

const TABS: Array<[ShowTab, string]> = [
	["agents", "1 Agents"],
	["graph", "2 Graph"],
];

/** Top row of /artex show: the tabs, the active one highlighted. */
export function renderTabBar(active: ShowTab, width: number, style: ShowStyle, fit: Fit): string {
	const tabs = TABS.map(([tab, label]) => (tab === active ? style.select(` ${label} `) : style.muted(` ${label} `))).join(" ");
	return fit(` ${tabs}  ${style.muted("Tab switch")}`, width);
}

function oneLine(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

function seconds(run: Run, now: number): string {
	const s = Math.max(0, Math.round(((run.ended_at ?? now) - run.started_at) / 1000));
	return s >= 60 ? `${Math.floor(s / 60)}m${String(s % 60).padStart(2, "0")}s` : `${s}s`;
}

const MARK: Record<AgentState, string> = { running: "◉", done: "✓", failed: "✗", interrupted: "◌", stopped: "■" };

function paintState(state: AgentState, text: string, style: ShowStyle): string {
	if (state === "running") return style.accent(text);
	if (state === "failed") return style.error(text);
	if (state === "interrupted" || state === "stopped") return style.muted(text);
	return text;
}

function detailLines(row: AgentRow, width: number, style: ShowStyle, now: number): string[] {
	const state = agentState(row);
	const lines = [
		style.bold("Details"),
		`${style.muted("id     ")}${row.run.agent_id ?? "(not recorded)"}`,
		`${style.muted("status ")}${paintState(state, state, style)} · ${seconds(row.run, now)}`,
		`${style.muted("start  ")}${new Date(row.run.started_at).toLocaleTimeString()}`,
	];
	if (row.live) lines.push(`${style.muted("now    ")}${oneLine(row.live.lastLine)}`);
	if (row.intent) lines.push("", style.muted("intent"), ...wrap(oneLine(row.intent.content), width));
	return lines;
}

export function renderShow(input: ShowInput, style: ShowStyle, fit: Fit): ShowOutput {
	const { width, height } = input;
	const bodyH = Math.max(1, height - 2);
	const rows: string[] = [];
	const done = (page: number, scroll: number): ShowOutput => {
		while (rows.length < height - 1) rows.push(fit("", width));
		rows.push(fit(style.muted(FOOTER), width));
		return { rows: rows.slice(0, height), scroll, page };
	};
	if (!input.goal) {
		rows.push(fit(style.bold(" ARTEX"), width), fit(" ARTEX: no goal. Use /artex <prompt>", width));
		return done(0, 0);
	}

	const leftW = Math.min(56, Math.max(30, Math.floor(width * 0.32)));
	const rightW = Math.max(10, width - leftW - 1);
	const sep = style.muted("│");
	const selected = input.agents[input.cursor];

	// Left top: the agent list (two rows per agent), scrolled to keep the cursor visible.
	const listH = input.agents.length === 0 ? 1 : Math.max(4, Math.min(input.agents.length * 2, Math.floor(bodyH * 0.6)));
	const list: string[] = [];
	if (input.agents.length === 0) list.push(style.muted(" No agents have run yet."));
	input.agents.forEach((row, i) => {
		const state = agentState(row);
		const head = ` ${MARK[state]} ${row.run.role.padEnd(7)} ${seconds(row.run, input.now)}`;
		const sub = `   ${agentTask(row)}`;
		if (i === input.cursor) {
			list.push(style.select(fit(head, leftW)), style.select(fit(sub, leftW)));
		} else {
			list.push(paintState(state, head, style), style.muted(sub));
		}
	});
	const listTop = Math.max(0, Math.min(input.cursor * 2 - Math.floor(listH / 2), list.length - listH));
	const left = [
		style.bold(` Agents (${input.agents.length})`),
		...list.slice(listTop, listTop + listH),
		style.muted("─".repeat(leftW)),
		...(selected ? detailLines(selected, leftW - 2, style, input.now).map(l => ` ${l}`) : []),
	];

	// Right: the selected agent's transcript.
	const lines = selected ? transcriptLines(input.transcript, rightW - 2, style) : [];
	const pageH = bodyH - 1;
	const maxScroll = Math.max(0, lines.length - pageH);
	const scroll = input.follow ? maxScroll : Math.max(0, Math.min(input.scroll, maxScroll));
	const title = selected
		? ` Transcript · ${selected.run.agent_id ?? selected.run.role}${input.follow ? " · follow" : ` · ${scroll + 1}/${lines.length}`}`
		: " Transcript";
	const right = [style.bold(title)];
	if (selected && lines.length === 0) {
		right.push(style.muted(selected.run.agent_id ? " (no transcript yet)" : " (agent ran before ARTEX stored transcripts)"));
	}
	right.push(...lines.slice(scroll, scroll + pageH).map(l => ` ${l}`));

	rows.push(fit(style.bold(` ARTEX · ${oneLine(input.goal.prompt)}`), leftW) + sep + fit(style.muted(` goal ${input.goal.status}`), rightW));
	for (let i = 0; i < bodyH - 1; i++) rows.push(fit(left[i] ?? "", leftW) + sep + fit(right[i] ?? "", rightW));
	return done(pageH, scroll);
}
