import { describe, expect, test } from "bun:test";
import { agentRows, agentTask, busyMs, PLANNER_KEY } from "./agent-state";
import { agentState, renderShow, type ShowInput } from "./agents-view";
import type { Goal, Run } from "./store";
import type { TranscriptItem } from "./transcript";
import { buildSteps, mergeRounds, roundTitle } from "./transcript-model";

const style = {
	accent: (s: string) => s,
	muted: (s: string) => s,
	bold: (s: string) => s,
	error: (s: string) => s,
	select: (s: string) => `>${s.slice(1)}`,
};
const fit = (s: string, w: number) => (s.length > w ? s.slice(0, w) : s.padEnd(w));

const goal: Goal = { id: "g", number: 1, decomposed_at: 0, owner_pid: null, owner_seen_at: null, prompt: "count files", status: "running", generation: 0, summary: null, created_at: 0, updated_at: 0 };

function run(token: string, role: Run["role"], start: number, end: number | null, agentId: string, intentId: string | null = null): Run {
	return { token, goal_id: "g", generation: 0, role, intent_id: intentId, agent_id: agentId, status: end === null ? "active" : "ended", started_at: start, ended_at: end, output: null };
}

const intent = (id: string, content: string, status: "done" | "failed" | "running") => ({ id, goal_id: "g", kind: "intent" as const, content, status, author: "planner" as const, created_at: 0, number: null, result: null });

// Two planner rounds (0-5s, 20-23s), a failed worker (5-10s) and a running worker (since 8s).
const runs = [
	run("p1", "planner", 0, 5000, "ArtexPlannerN1"),
	run("w1", "worker", 5000, 10_000, "ArtexWorkerN2", "i1"),
	run("w2", "worker", 8000, null, "ArtexWorkerN3", "i2"),
	run("p2", "planner", 20_000, 23_000, "ArtexPlannerN4"),
];
const intents = [intent("i1", "Count lib files", "failed"), intent("i2", "Count web files", "running")];
const agents = agentRows(runs, intents, [{ id: "ArtexWorkerN3", role: "worker", startedAt: 8000, lastLine: "Listing src" }]);

describe("agentRows", () => {
	test("one planner row for every round; running rows first, then newest first", () => {
		expect(agents.map(a => a.key)).toEqual(["ArtexWorkerN3", PLANNER_KEY, "ArtexWorkerN2"]);
		const planner = agents[1]!;
		expect(planner.runs.map(r => r.token)).toEqual(["p1", "p2"]);
		expect(agentTask(planner)).toContain("2 rounds");
		expect(busyMs(planner, 30_000)).toBe(8000);
		expect(agents.map(agentState)).toEqual(["running", "done", "failed"]);
	});

	test("splitting the main goal is not counted as a planning round and heads the transcript as its own step", () => {
		const split = { ...run("g0", "planner", 0, 1000, "ArtexGoalsabcG0N1") };
		const [planner] = agentRows([split, run("p1", "planner", 1000, 2000, "ArtexPlannerabcG0N2")], [], []);
		expect(agentTask(planner!)).toStartWith("1 round ·");
		const merged = mergeRounds([
			{ decomposition: true, startedAt: 0, endedAt: 1000, items: [] },
			{ decomposition: false, startedAt: 1000, endedAt: 2000, items: [] },
		]);
		expect(merged.map(i => i.kind === "round" && roundTitle(i.round))).toEqual(["Goal decomposition", "Round 1"]);
	});

	test("the planner row is running while any round is active", () => {
		const live = agentRows([...runs, run("p3", "planner", 30_000, null, "ArtexPlannerN5")], intents, []);
		expect(live[0]?.key).toBe(PLANNER_KEY);
		expect(live[0]?.run.token).toBe("p3");
	});
});

describe("merged planner transcript", () => {
	test("each round's assignment becomes a round header with what woke it", () => {
		const round = (n: number, woken: string): TranscriptItem[] => [
			{ kind: "user", text: `run_token: t\nGoal: g\nRound ${n}. Woken by: ${woken}.\nNo intent is running.` },
			{ kind: "text", text: `planned ${n}` },
		];
		const merged = mergeRounds([
			{ decomposition: false, startedAt: 0, endedAt: 5000, items: round(1, "goal started") },
			{ decomposition: false, startedAt: 20_000, endedAt: null, items: round(1, "worker finished: intent x (done); heartbeat") },
		]);
		expect(merged.map(i => i.kind)).toEqual(["round", "text", "round", "text"]);
		expect(merged[2]).toMatchObject({ kind: "round", round: 2, woken: "worker finished: intent x (done); heartbeat", endedAt: null });
		const ids = mergeRounds([{ decomposition: false, startedAt: 0, endedAt: 1, items: round(1, "worker finished: intent 272620fc-9214-48e5-8411-50e80c875382 (done)") }]);
		expect(ids[0]).toMatchObject({ woken: "worker finished: intent 272620fc (done)" });
		const { assignment, steps } = buildSteps(merged);
		expect(assignment).toBeNull();
		expect(steps.map(s => s.kind)).toEqual(["round", "message", "round", "message"]);
	});
});

const transcript: TranscriptItem[] = Array.from({ length: 40 }, (_, i) => ({ kind: "text", text: `step ${i}` }));

function input(over: Partial<ShowInput> = {}): ShowInput {
	return { goal, agents, cursor: 0, transcript, scroll: 0, follow: true, width: 120, height: 30, now: 12_000, ...over };
}

// width 120 → left column 38, separator, right column 81.
const left = (rows: string[]) => rows.map(r => r.slice(0, 38));
const right = (rows: string[]) => rows.map(r => r.slice(39));

describe("renderShow", () => {
	test("running agents are listed first under their own heading, with role, busy time and task", () => {
		const { rows } = renderShow(input(), style, fit);
		expect(rows).toHaveLength(30);
		const l = left(rows);
		expect(l[1]).toContain("Agents (3)");
		expect(l[2]).toContain("Running · 1");
		expect(l[3]).toStartWith(">◉ Worker       4s");
		expect(l[4]).toContain("Listing src");
		expect(l[5]).toContain("Finished · 2");
		expect(l[6]).toStartWith(" ✓ Planner      8s");
		expect(l[7]).toContain("2 rounds");
		expect(l[8]).toStartWith(" ✗ Worker       5s");
		expect(l[9]).toContain("Count lib files");
		expect(l.some(r => r.includes("now    Listing src"))).toBe(true);
	});

	test("the right side shows the selected agent's transcript, following the end", () => {
		const out = renderShow(input(), style, fit);
		const r = right(out.rows);
		expect(r[1]).toContain("Transcript · ArtexWorkerN3 · follow");
		expect(r.some(x => x.includes("step 39"))).toBe(true);
		expect(r.some(x => x.includes("step 0 "))).toBe(false);
		expect(out.scroll).toBeGreaterThan(0);
		expect(right(renderShow(input({ cursor: 1 }), style, fit).rows)[1]).toContain("Transcript · Planner · 2 rounds");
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

	test("a deleted task and no agents have their own messages", () => {
		expect(renderShow(input({ goal: undefined }), style, fit).rows.join("\n")).toContain("this task was deleted");
		expect(renderShow(input({ agents: [], transcript: [] }), style, fit).rows.join("\n")).toContain("No agents have run yet");
	});
});
