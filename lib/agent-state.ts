// What one ARTEX subagent run is doing, shared by the TUI and the web page. No Node APIs.
import type { AgentView } from "./engine";
import type { GraphNode, Run } from "./store";

export interface AgentRow {
	run: Run;
	intent?: GraphNode;
	live?: AgentView;
}

export type AgentState = "running" | "done" | "failed" | "interrupted" | "stopped";

export function agentState(row: AgentRow): AgentState {
	if (row.run.status === "active") return "running";
	if (row.run.role === "planner") return "done";
	const s = row.intent?.status;
	if (s === "failed" || s === "stopped") return s;
	return s === "interrupted" || s === "pending" || s === "running" ? "interrupted" : "done";
}

export function agentTask(row: AgentRow): string {
	return row.run.role === "worker" && row.intent ? row.intent.content.replace(/\s+/g, " ").trim() : "Plan intents and resolve the goal";
}

/** Join runs with their intent and live progress. */
export function agentRows(runs: Run[], intents: GraphNode[], live: AgentView[]): AgentRow[] {
	const byIntent = new Map(intents.map(n => [n.id, n]));
	const byAgent = new Map(live.map(a => [a.id, a]));
	return runs.map(run => ({
		run,
		intent: run.intent_id ? byIntent.get(run.intent_id) : undefined,
		live: run.agent_id && run.status === "active" ? byAgent.get(run.agent_id) : undefined,
	}));
}
