import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ArtexError, liveOwner, OWNER_LEASE_MS, openStore } from "./store";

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
	test("only one goal at a time, even across connections", () => {
		const file = tmpDb();
		const a = openStore(file);
		const b = openStore(file);
		a.createGoal("first");
		expect(() => a.createGoal("again")).toThrow(ArtexError);
		expect(() => b.createGoal("other connection")).toThrow(/a goal already exists/);
		expect(b.getGoal()?.prompt).toBe("first");
		a.close();
		b.close();
	});

	test("graph survives close and reopen", () => {
		const file = tmpDb();
		const s = openStore(file);
		s.createGoal("persist me");
		const goalNode = s.goalNode()!;
		const intent = s.addNode({ kind: "intent", content: "i1", author: "planner", status: "pending" }, [
			{ from: goalNode.id, to: "$self", kind: "spawns" },
		]);
		s.close();
		const r = openStore(file);
		const snap = r.snapshot()!;
		expect(snap.goal.prompt).toBe("persist me");
		expect(snap.nodes.map(n => n.kind)).toEqual(["goal", "intent"]);
		expect(snap.edges).toEqual([{ goal_id: snap.goal.id, from_id: goalNode.id, to_id: intent.id, kind: "spawns" }]);
		r.close();
	});

	test("recoverInterrupted marks running goal and intents, ends runs", () => {
		const s = openStore(tmpDb());
		s.createGoal("g");
		const intent = s.addNode({ kind: "intent", content: "i", author: "planner", status: "running" });
		const run = s.beginRun("worker", 0, intent.id);
		expect(s.recoverInterrupted()).toBe(true);
		expect(s.getGoal()?.status).toBe("interrupted");
		expect(s.getNode(intent.id)?.status).toBe("interrupted");
		expect(s.activeRun(run.token)).toBeUndefined();
		expect(s.recoverInterrupted()).toBe(false);
		s.close();
	});

	test("recoverInterrupted leaves a goal another live process owns, takes it once the lease lapses", () => {
		const s = openStore(tmpDb());
		const goal = s.createGoal("g");
		expect(goal.owner_pid).toBe(process.pid);
		expect(s.recoverInterrupted(() => true)).toBe(false);
		expect(s.getGoal()?.status).toBe("running");
		expect(liveOwner(s.getGoal()!, () => true)).toBe(process.pid);
		expect(liveOwner(s.getGoal()!, () => true, Date.now() + OWNER_LEASE_MS)).toBeUndefined();
		expect(s.recoverInterrupted(() => false)).toBe(true);
		expect(s.getGoal()?.status).toBe("interrupted");
		s.close();
	});

	test("drop removes goal, nodes, edges and runs", () => {
		const file = tmpDb();
		const s = openStore(file);
		s.createGoal("g");
		const goalNode = s.goalNode()!;
		s.addNode({ kind: "hint", content: "h", author: "user" }, [{ from: "$self", to: goalNode.id, kind: "informs" }]);
		s.beginRun("planner", 0);
		s.drop();
		expect(s.getGoal()).toBeUndefined();
		expect(s.snapshot()).toBeUndefined();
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
		s.createGoal("g");
		s.beginRun("planner", 0, undefined, "ArtexPlannerG0N1");
		s.beginRun("worker", 0, undefined, "ArtexWorkerG0N2");
		expect(s.listRuns().map(r => [r.role, r.agent_id])).toEqual([
			["planner", "ArtexPlannerG0N1"],
			["worker", "ArtexWorkerG0N2"],
		]);
		s.close();
	});

	test("activeRun invalid after bumpGeneration", () => {
		const s = openStore(tmpDb());
		s.createGoal("g");
		const run = s.beginRun("planner", 0);
		expect(s.activeRun(run.token)?.role).toBe("planner");
		s.bumpGeneration();
		expect(s.activeRun(run.token)).toBeUndefined();
		s.close();
	});
});
