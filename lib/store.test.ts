import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { liveOwner, OWNER_LEASE_MS, openStore } from "./store";

const dirs: string[] = [];
function tmpDb(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "artex-store-"));
	dirs.push(dir);
	return path.join(dir, "nested", "graph.sqlite");
}
afterEach(() => {
	for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("GraphStore", () => {
	test("tasks are numbered across connections and never see each other's rows", () => {
		const file = tmpDb();
		const a = openStore(file);
		const b = openStore(file);
		const one = a.createTask("first");
		const two = b.createTask("second");
		expect(a.tasks().map(t => [t.number, t.prompt])).toEqual([[2, "second"], [1, "first"]]);
		one.setSubgoals(["g1", "g2"]);
		const intent = one.addNode({ kind: "intent", content: "i", author: "planner", status: "running" });
		const run = one.beginRun("worker", 0, intent.id, "W1");
		const question = one.addQuestion(intent.id, "W1", "code?");
		one.addCommand("kill", intent.id, "x", "main");
		one.applyCold({ stamp: [[intent.id, 1]], unstamp: [], unfold: [], dissolve: [], blocks: [{ summary: "s", members: [intent.id] }] });

		expect(two.listNodes().map(n => n.kind)).toEqual(["goal"]);
		expect(two.getNode(intent.id)).toBeUndefined();
		expect(two.activeRun(run.token)).toBeUndefined();
		expect(two.getQuestion(question.id)).toBeUndefined();
		expect([two.listRuns(), two.openQuestions(), two.pendingCommands(), two.coldBlocks(), two.runsForIntent(intent.id)]).toEqual([[], [], [], [], []]);
		expect(two.coldSince().size).toBe(0);
		expect(two.snapshot()?.edges).toEqual([]);
		two.endAllRuns();
		two.setIntentStatusWhere("running", "interrupted");
		expect(one.activeRun(run.token)).toBeDefined();
		expect(one.getNode(intent.id)?.status).toBe("running");

		expect(b.ofAgent("W1")?.taskId).toBe(one.taskId);
		expect(b.ofQuestion(question.id)?.taskId).toBe(one.taskId);
		expect(b.ofBlock(one.coldBlocks()[0]!.id)?.taskId).toBe(one.taskId);
		two.drop();
		expect(one.listNodes()).toHaveLength(4);
		expect(a.tasks()).toMatchObject([{ number: 1, goals_total: 2, goals_met: 0, intents: 1, facts: 0 }]);
		a.close();
		b.close();
	});

	test("removing a goal hangs its intents off the main goal", () => {
		const s = openStore(tmpDb());
		const task = s.createTask("p");
		const [goal, other] = task.setSubgoals(["a", "b"]);
		const intent = task.addNode({ kind: "intent", content: "i", author: "planner", status: "done" }, [{ from: goal!.id, to: "$self", kind: "spawns" }]);
		task.removeSubgoal(goal!.id);
		expect(task.subgoals().map(g => g.id)).toEqual([other!.id]);
		expect(task.edgesOf(intent.id)).toMatchObject([{ from_id: task.goalNode()!.id, to_id: intent.id, kind: "spawns" }]);
		s.close();
	});

	test("graph survives close and reopen", () => {
		const file = tmpDb();
		const s = openStore(file);
		const task = s.createTask("persist me");
		const goalNode = task.goalNode()!;
		const intent = task.addNode({ kind: "intent", content: "i1", author: "planner", status: "pending" }, [
			{ from: goalNode.id, to: "$self", kind: "spawns" },
		]);
		s.close();
		const r = openStore(file);
		const snap = r.task(task.taskId)!.snapshot()!;
		expect(snap.goal.prompt).toBe("persist me");
		expect(snap.nodes.map(n => n.kind)).toEqual(["goal", "intent"]);
		expect(snap.edges).toEqual([{ goal_id: snap.goal.id, from_id: goalNode.id, to_id: intent.id, kind: "spawns" }]);
		r.close();
	});

	test("recoverInterrupted marks running goal and intents, ends runs", () => {
		const s = openStore(tmpDb());
		const task = s.createTask("g");
		const intent = task.addNode({ kind: "intent", content: "i", author: "planner", status: "running" });
		const run = task.beginRun("worker", 0, intent.id);
		expect(s.recoverInterrupted()).toMatchObject([{ number: 1, status: "interrupted" }]);
		expect(task.getGoal()?.status).toBe("interrupted");
		expect(task.getNode(intent.id)?.status).toBe("interrupted");
		expect(task.activeRun(run.token)).toBeUndefined();
		expect(s.recoverInterrupted()).toEqual([]);
		s.close();
	});

	test("recoverInterrupted leaves a goal another live process owns, takes it once the lease lapses", () => {
		const s = openStore(tmpDb());
		const task = s.createTask("g");
		const goal = task.getGoal()!;
		expect(goal.owner_pid).toBe(process.pid);
		expect(s.recoverInterrupted(() => true)).toEqual([]);
		expect(task.getGoal()?.status).toBe("running");
		expect(liveOwner(task.getGoal()!, () => true)).toBe(process.pid);
		expect(liveOwner(task.getGoal()!, () => true, Date.now() + OWNER_LEASE_MS)).toBeUndefined();
		expect(s.recoverInterrupted(() => false)).toHaveLength(1);
		expect(task.getGoal()?.status).toBe("interrupted");
		s.close();
	});

	test("drop removes goal, nodes, edges and runs", () => {
		const file = tmpDb();
		const s = openStore(file);
		const task = s.createTask("g");
		const goalNode = task.goalNode()!;
		task.addNode({ kind: "hint", content: "h", author: "user" }, [{ from: "$self", to: goalNode.id, kind: "informs" }]);
		task.beginRun("planner", 0);
		task.drop();
		expect(task.getGoal()).toBeUndefined();
		expect(task.snapshot()).toBeUndefined();
		s.close();
		const raw = new Database(file);
		for (const table of ["nodes", "edges", "runs"]) {
			const row = raw.query<{ n: number }, []>(`SELECT COUNT(*) AS n FROM ${table}`).get();
			expect(row?.n).toBe(0);
		}
		raw.close();
	});

	test("runs record their agent id; old databases get the column on open", () => {
		const file = tmpDb();
		fs.mkdirSync(path.dirname(file), { recursive: true });
		const old = new Database(file);
		old.exec(
			"CREATE TABLE runs(token TEXT PRIMARY KEY, goal_id TEXT NOT NULL, generation INTEGER NOT NULL, role TEXT NOT NULL, intent_id TEXT, status TEXT NOT NULL, started_at INTEGER NOT NULL, ended_at INTEGER)",
		);
		old.close();
		const s = openStore(file);
		const task = s.createTask("g");
		task.beginRun("planner", 0, undefined, "ArtexPlannerG0N1");
		task.beginRun("worker", 0, undefined, "ArtexWorkerG0N2");
		expect(task.listRuns().map(r => [r.role, r.agent_id])).toEqual([
			["planner", "ArtexPlannerG0N1"],
			["worker", "ArtexWorkerG0N2"],
		]);
		s.close();
	});

	test("activeRun invalid after bumpGeneration", () => {
		const s = openStore(tmpDb());
		const task = s.createTask("g");
		const run = task.beginRun("planner", 0);
		expect(task.activeRun(run.token)?.role).toBe("planner");
		task.bumpGeneration();
		expect(task.activeRun(run.token)).toBeUndefined();
		s.close();
	});
});
