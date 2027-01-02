// What ARTEX's subagents are doing, shared by the TUI and the web page. No Node APIs.
// Like ARTEX, the planner is one agent: all its rounds form one row and one transcript.
import type { AgentView } from "./engine";
import type { GraphNode, Run } from "./store";

/** Row key (and transcript id) of the merged planner. */
export const PLANNER_KEY = "planner";

export interface AgentRow {
	/** `planner`, or the worker's subagent id (its run token for runs recorded before ids were stored). */
	key: string;
	role: Run["role"];
	/** Runs behind this row, oldest first: every planner round, or the one worker run. */
	runs: Run[];
	/** The latest run. */
	run: Run;
	intent?: GraphNode;
	live?: AgentView;
}

export type AgentState = "running" | "done" | "failed" | "interrupted" | "stopped";

export function agentState(row: AgentRow): AgentState {
	if (row.runs.some(r => r.status === "active")) return "running";
	if (row.role === "planner") return "done";
	const s = row.intent?.status;
	if (s === "failed" || s === "stopped") return s;
	return s === "interrupted" || s === "pending" || s === "running" ? "interrupted" : "done";
}

export function startedAt(row: AgentRow): number {
	return row.runs[0]?.started_at ?? row.run.started_at;
}

/** When the row's last run ended; null while it runs. */
export function endedAt(row: AgentRow): number | null {
	return agentState(row) === "running" ? null : row.run.ended_at;
}

/** Time spent working: the sum of the runs (planner rounds are separated by idle gaps). */
export function busyMs(row: AgentRow, now: number): number {
	return row.runs.reduce((ms, r) => ms + ((r.ended_at ?? now) - r.started_at), 0);
}

/** Whether a planner run is the goal decomposer's (round 0), told by the id the engine gave it. */
export function isDecomposition(run: Run): boolean {
	return run.agent_id?.startsWith("ArtexGoals") ?? false;
}

/** Planning rounds of a planner row; splitting the main goal is not one. */
export function roundCount(row: AgentRow): number {
	return row.runs.filter(r => !isDecomposition(r)).length;
}

export function roundsText(row: AgentRow): string {
	const n = roundCount(row);
	return `${n} round${n === 1 ? "" : "s"}`;
}

export function agentTask(row: AgentRow): string {
	if (row.role === "planner") return `${roundsText(row)} · plans intents, judges the goals`;
	return row.intent ? row.intent.content.replace(/\s+/g, " ").trim() : "Worker";
}

/** Join runs with their intent and live progress: one planner row, one row per worker; running rows first, then newest first. */
export function agentRows(runs: Run[], intents: GraphNode[], live: AgentView[]): AgentRow[] {
	const byIntent = new Map(intents.map(n => [n.id, n]));
	const byAgent = new Map(live.map(a => [a.id, a]));
	const liveOf = (run: Run) => (run.agent_id && run.status === "active" ? byAgent.get(run.agent_id) : undefined);
	const rows: AgentRow[] = [];
	const planner = runs.filter(r => r.role === "planner");
	const last = planner.at(-1);
	if (last) {
		const active = planner.find(r => r.status === "active");
		rows.push({ key: PLANNER_KEY, role: "planner", runs: planner, run: active ?? last, live: active ? liveOf(active) : undefined });
	}
	for (const run of runs) {
		if (run.role !== "worker") continue;
		rows.push({
			key: run.agent_id ?? run.token,
			role: "worker",
			runs: [run],
			run,
			intent: run.intent_id ? byIntent.get(run.intent_id) : undefined,
			live: liveOf(run),
		});
	}
	const latest = (row: AgentRow) => row.run.started_at;
	return rows.sort((a, b) => {
		const ra = agentState(a) === "running" ? 0 : 1;
		const rb = agentState(b) === "running" ? 0 : 1;
		return ra - rb || latest(b) - latest(a);
	});
}
