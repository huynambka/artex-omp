import { describe, expect, test } from "bun:test";
import { type GoalsTabInput, renderGoalsTab } from "./goals-view";
import { filterTasks, goalResults } from "./results";
import type { GraphNode, Snapshot, TaskSummary } from "./store";

const node = (id: string, kind: GraphNode["kind"], content: string, extra: Partial<GraphNode> = {}): GraphNode => ({
	id, goal_id: "t", kind, content, status: null, author: "planner", created_at: 0, number: null, result: null, ...extra,
});
const edge = (from_id: string, to_id: string, kind: Snapshot["edges"][number]["kind"]) => ({ goal_id: "t", from_id, to_id, kind });
const run = (agent_id: string, started_at: number) => ({
	token: agent_id, goal_id: "t", generation: 0, role: "worker" as const, intent_id: "i1", agent_id, status: "ended" as const, started_at, ended_at: 1, output: null,
});

const snapshot: Snapshot = {
	goal: { id: "t", number: 4, prompt: "compare months", status: "stopped", generation: 0, summary: null, created_at: 0, updated_at: 0, owner_pid: null, owner_seen_at: null, decomposed_at: 1 },
	nodes: [
		node("g1", "subgoal", "best month", { status: "met", number: 1, result: "May, 420" }),
		node("g2", "subgoal", "worst month", { status: "open", number: 2 }),
		node("i1", "intent", "sum the sales", { status: "done" }),
		node("f1", "fact", "May sums to 420", { author: "worker" }),
	],
	edges: [edge("i1", "f1", "yields"), edge("f1", "g1", "proves")],
	runs: [run("W1", 1), run("W2", 2)],
};
const same = (s: string) => s;
const style = { accent: same, muted: same, bold: same, error: same, select: (s: string) => `>${s.slice(1)}` };
const fit = (s: string, w: number) => (s.length > w ? s.slice(0, w) : s.padEnd(w));
const render = (over: Partial<GoalsTabInput> = {}) => renderGoalsTab({ snapshot, cursor: 0, scroll: 0, reveal: true, width: 60, height: 30, ...over }, style, fit);

test("a goal's evidence names the worker of the latest run that found it", () => {
	expect(goalResults(snapshot).map(r => [r.goal.id, r.evidence.map(e => [e.fact.id, e.agentId])])).toEqual([["g1", [["f1", "W2"]]], ["g2", []]]);
});

test("tasks are searched by every word, in number, status, prompt and result", () => {
	const tasks = [
		{ number: 2, status: "blocked", prompt: "Count files", summary: "no access" },
		{ number: 1, status: "achieved", prompt: "Count rows", summary: null },
	] as TaskSummary[];
	const found = (q: string) => filterTasks(tasks, q).map(t => t.number);
	expect([found(""), found("count"), found("COUNT access"), found("#1"), found("blocked rows")]).toEqual([[2, 1], [2, 1], [2], [1], []]);
});

describe("renderGoalsTab", () => {
	test("shows each goal with its state, result and evidence, and reports the selected goal", () => {
		const out = render({ cursor: 1 });
		const text = out.rows.join("\n");
		expect(out.rows).toHaveLength(30);
		expect(text).toContain("Goals · 1/2 met");
		expect(text).toMatch(/ ✓ #1 best month\s+\n\s+May, 420\s+\n\s+Evidence · W2: May sums to 420/);
		expect(text).toMatch(/>○ #2 worst month\s+\n\s+Not met yet\./);
		expect([out.cursor, out.selected]).toEqual([1, 2]);
		expect(render({ cursor: 9 }).selected).toBe(2);
	});

	test("moving the selection scrolls it into view; scrolling stays inside the text", () => {
		const small = render({ cursor: 1, height: 8 });
		expect(small.rows.join("\n")).toContain("#2 worst month");
		expect(small.scroll).toBeGreaterThan(0);
		expect(render({ scroll: 999, reveal: false }).scroll).toBe(0);
	});

	test("tasks without goals and deleted tasks say so", () => {
		expect(render({ snapshot: { ...snapshot, nodes: [] } }).rows.join("\n")).toContain("before goals were split");
		expect(render({ snapshot: undefined }).rows.join("\n")).toContain("this task was deleted");
	});
});
