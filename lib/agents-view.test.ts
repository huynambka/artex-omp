import { describe, expect, test } from "bun:test";
import { type AgentRow, agentState, renderShow, type ShowInput } from "./agents-view";
import type { Goal, Run } from "./store";
import type { TranscriptItem } from "./transcript";

const style = {
	accent: (s: string) => s,
	muted: (s: string) => s,
	bold: (s: string) => s,
	error: (s: string) => s,
	select: (s: string) => `>${s.slice(1)}`,
};
const fit = (s: string, w: number) => (s.length > w ? s.slice(0, w) : s.padEnd(w));

const goal: Goal = { id: "g", prompt: "count files", status: "running", generation: 0, summary: null, created_at: 0, updated_at: 0 };

function run(token: string, role: Run["role"], status: Run["status"], agentId: string, intentId: string | null = null): Run {
	return { token, goal_id: "g", generation: 0, role, intent_id: intentId, agent_id: agentId, status, started_at: 0, ended_at: status === "ended" ? 5000 : null };
}

const intent = (id: string, content: string, status: "done" | "failed" | "running") => ({
	id,
	goal_id: "g",
	kind: "intent" as const,
	content,
	status,
	author: "planner" as const,
	created_at: 0,
});

const agents: AgentRow[] = [
	{ run: run("t1", "planner", "ended", "ArtexPlannerG0N1") },
	{ run: run("t2", "worker", "ended", "ArtexWorkerG0N2", "i1"), intent: intent("i1", "Count lib files", "failed") },
	{ run: run("t3", "worker", "active", "ArtexWorkerG0N3", "i2"), intent: intent("i2", "Count web files", "running"), live: { id: "ArtexWorkerG0N3", role: "worker", startedAt: 0, lastLine: "Listing src" } },
];

const transcript: TranscriptItem[] = Array.from({ length: 40 }, (_, i) => ({ kind: "text", text: `step ${i}` }));

function input(over: Partial<ShowInput> = {}): ShowInput {
	return { goal, agents, cursor: 2, transcript, scroll: 0, follow: true, width: 120, height: 30, now: 12_000, ...over };
}

// width 120 → left column 38, separator, right column 81.
const left = (rows: string[]) => rows.map(r => r.slice(0, 38));
const right = (rows: string[]) => rows.map(r => r.slice(39));

describe("renderShow", () => {
	test("agents are listed top-left with state, role, duration and task", () => {
		const { rows } = renderShow(input(), style, fit);
		expect(rows).toHaveLength(30);
		const l = left(rows);
		expect(l[1]).toContain("Agents (3)");
		expect(l[2]).toStartWith(" ✓ planner 5s");
		expect(l[4]).toStartWith(" ✗ worker  5s");
		expect(l[5]).toContain("Count lib files");
		expect(l[6]).toStartWith(">◉ worker  12s");
		expect(l.some(r => r.includes("now    Listing src"))).toBe(true);
	});

	test("the right side shows the selected agent's transcript, following the end", () => {
		const out = renderShow(input(), style, fit);
		const r = right(out.rows);
		expect(r[1]).toContain("Transcript · ArtexWorkerG0N3 · follow");
		expect(r.some(x => x.includes("step 39"))).toBe(true);
		expect(r.some(x => x.includes("step 0 "))).toBe(false);
		expect(out.scroll).toBeGreaterThan(0);
	});

	test("manual scroll is clamped and shows the position", () => {
		const out = renderShow(input({ follow: false, scroll: 0 }), style, fit);
		const r = right(out.rows);
		expect(r[1]).toContain("1/");
		expect(r[2]).toContain("step 0");
		const past = renderShow(input({ follow: false, scroll: 10_000 }), style, fit);
		expect(past.scroll).toBeLessThan(10_000);
		expect(past.page).toBeGreaterThan(0);
	});

	test("no goal and no agents have their own messages", () => {
		expect(renderShow(input({ goal: undefined }), style, fit).rows.join("\n")).toContain("chưa có goal");
		expect(renderShow(input({ agents: [], transcript: [] }), style, fit).rows.join("\n")).toContain("Chưa có agent nào chạy");
	});

	test("agent state comes from the run and its intent", () => {
		expect(agents.map(agentState)).toEqual(["done", "failed", "running"]);
	});
});
