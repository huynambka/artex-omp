import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { blockSummary, COLD, hotSet, maintainCold, planCold } from "./coldgraph";
import type { GraphEdge, GraphNode, GraphStore } from "./store";
import { openStore } from "./store";
import { expandBlock, overview } from "./tools";

type Status = GraphNode["status"];
const node = (id: string, kind: GraphNode["kind"], status: Status = null): GraphNode => ({
	id,
	goal_id: "g",
	kind,
	content: `${id} content`,
	status,
	author: kind === "fact" ? "worker" : "planner",
	created_at: 0,
});
const edge = (from_id: string, to_id: string, kind: GraphEdge["kind"]): GraphEdge => ({ goal_id: "g", from_id, to_id, kind });

// goal → i1 (done) → f1 → i2 (derived from f1)   ;   goal → i3 (done) → f3
function graph(i2: Status) {
	const nodes = [node("goal", "goal"), node("i1", "intent", "done"), node("f1", "fact"), node("i2", "intent", i2), node("i3", "intent", "done"), node("f3", "fact")];
	const edges = [
		edge("goal", "i1", "spawns"),
		edge("i1", "f1", "yields"),
		edge("i2", "f1", "derived_from"),
		edge("goal", "i3", "spawns"),
		edge("i3", "f3", "yields"),
	];
	return { nodes, edges };
}

describe("hot / cold", () => {
	test("a live intent keeps its whole upstream chain hot; unrelated settled work is cold", () => {
		const { nodes, edges } = graph("running");
		expect([...hotSet(nodes, edges)].sort()).toEqual(["f1", "goal", "i1", "i2"]);
		expect([...hotSet(graph("done").nodes, graph("done").edges)]).toEqual([]);
	});

	test("cold nodes fold only after R rounds, connected ones together", () => {
		const { nodes, edges } = graph("running");
		const first = planCold({ nodes, edges, coldSince: new Map(), blocks: [], round: 1 });
		expect(first.stamp).toEqual([
			["i3", 1],
			["f3", 1],
		]);
		expect(first.blocks).toEqual([]);
		const since = new Map(first.stamp);
		expect(planCold({ nodes, edges, coldSince: since, blocks: [], round: COLD.rounds }).blocks).toEqual([]);
		expect(planCold({ nodes, edges, coldSince: since, blocks: [], round: 1 + COLD.rounds }).blocks).toEqual([["i3", "f3"]]);
	});

	test("a folded node that turns hot again leaves its block; a block below 2 members dissolves", () => {
		const { nodes, edges } = graph("done");
		const blocks = [{ id: "b1", summary: "", created_at: 0, members: ["i1", "f1"] }];
		// A new live intent derived from f1 revives f1 and i1.
		const revived = { nodes: [...nodes, node("i9", "intent", "pending")], edges: [...edges, edge("i9", "f1", "derived_from")] };
		const plan = planCold({ ...revived, coldSince: new Map([["i1", 1], ["f1", 1]]), blocks, round: 20 });
		expect(plan.unfold.sort()).toEqual(["f1", "i1"]);
		expect(plan.dissolve).toEqual(["b1"]);
		expect(plan.unstamp.sort()).toEqual(["f1", "i1"]);
	});

	test("lone settled intents with the same parent fold together; big groups split at the cap", () => {
		const many = Array.from({ length: COLD.maxBlock + 3 }, (_, i) => node(`i${i}`, "intent", "done"));
		const nodes = [node("goal", "goal"), ...many];
		const edges = many.map(n => edge("goal", n.id, "spawns"));
		const coldSince = new Map(many.map(n => [n.id, 0] as const));
		const plan = planCold({ nodes, edges, coldSince, blocks: [], round: 100 });
		expect(plan.blocks.map(b => b.length)).toEqual([COLD.maxBlock, 3]);
	});

	test("block summary counts statuses and names a few intents", () => {
		const s = blockSummary([node("a", "intent", "done"), node("b", "intent", "failed"), node("c", "fact")]);
		expect(s).toBe('2 settled intents (done 1, failed 1), 1 fact: "a content" [done]; "b content" [failed]');
	});
});

describe("maintainCold with the store", () => {
	const dirs: string[] = [];
	afterEach(() => {
		for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
	});

	test("the overview hides folded intents and shows their block; expand lists the members", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "artex-cold-"));
		dirs.push(dir);
		const project = openStore(path.join(dir, "graph.sqlite"));
		const store: GraphStore = project.createTask("g");
		const goal = store.goalNode()!;
		const old = store.addNode({ kind: "intent", author: "planner", content: "old settled work", status: "done" }, [{ from: goal.id, to: "$self", kind: "spawns" }]);
		const fact = store.addNode({ kind: "fact", author: "worker", content: "old fact" }, [{ from: old.id, to: "$self", kind: "yields" }]);
		store.addNode({ kind: "intent", author: "planner", content: "live work", status: "running" }, [{ from: goal.id, to: "$self", kind: "spawns" }]);
		maintainCold(store, 1);
		expect(store.coldBlocks()).toHaveLength(0);
		maintainCold(store, 1 + COLD.rounds);
		const [block] = store.coldBlocks();
		expect(block?.members).toEqual([old.id, fact.id]);
		const text = overview(store);
		expect(text).not.toContain(`- [done] ${old.id}`);
		expect(text).toContain("live work");
		expect(text).toContain(`- ${block!.id}: 1 settled intent (done 1), 1 fact: "old settled work" [done]`);
		expect(expandBlock(store, block!.id)).toContain("old fact");
		project.close();
	});
});
