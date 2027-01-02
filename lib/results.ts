// What a task came to: its goals with their evidence, and how tasks are listed. Shared by the TUI, the tools and the
// web page. No Node APIs.
import type { GoalStatus, GraphNode, Snapshot, TaskSummary } from "./store";

export interface GoalResult {
	goal: GraphNode;
	/** The facts that prove the goal, and the worker that found each. */
	evidence: Array<{ fact: GraphNode; agentId: string | null }>;
}

export function goalResults(snapshot: Snapshot): GoalResult[] {
	const byId = new Map(snapshot.nodes.map(n => [n.id, n]));
	const intentOf = new Map(snapshot.edges.filter(e => e.kind === "yields").map(e => [e.to_id, e.from_id]));
	const proves = Map.groupBy(
		snapshot.edges.filter(e => e.kind === "proves"),
		e => e.to_id,
	);
	return snapshot.nodes
		.filter(n => n.kind === "subgoal")
		.map(goal => ({
			goal,
			evidence: (proves.get(goal.id) ?? []).flatMap(e => {
				const fact = byId.get(e.from_id);
				if (!fact) return [];
				const intent = intentOf.get(fact.id);
				const run = intent === undefined ? undefined : snapshot.runs.findLast(r => r.role === "worker" && r.intent_id === intent);
				return [{ fact, agentId: run?.agent_id ?? null }];
			}),
		}));
}

/** The verdict of a task whose goals are all met. */
export function goalSummary(goals: GraphNode[]): string {
	const head = goals.length === 1 ? "The goal is met." : `All ${goals.length} goals met.`;
	return [head, ...goals.map(g => `${g.number}. ${g.content}: ${g.result ?? ""}`.trimEnd())].join("\n");
}

export const TASK_GROUPS = ["Running", "Paused", "Finished"] as const;
export type TaskGroup = (typeof TASK_GROUPS)[number];

export function taskGroup(status: GoalStatus): TaskGroup {
	if (status === "running") return "Running";
	return status === "stopped" || status === "interrupted" ? "Paused" : "Finished";
}

/** Tasks that contain every word of the query in their number, status, prompt or result. */
export function filterTasks(tasks: TaskSummary[], query: string): TaskSummary[] {
	const words = query.toLowerCase().split(/\s+/).filter(Boolean);
	return tasks.filter(t => {
		const text = `#${t.number} ${t.status} ${t.prompt} ${t.summary ?? ""}`.toLowerCase();
		return words.every(w => text.includes(w));
	});
}
