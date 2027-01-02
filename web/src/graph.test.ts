import { describe, expect, test } from "bun:test";
import type { Snapshot } from "../../lib/store";
import { COL_W, ROW_H, computeLayout, statusTone, toFlow, treeOrder } from "./graph";

type Kind = Snapshot["nodes"][number]["kind"];
type Status = Snapshot["nodes"][number]["status"];

function snap(): Snapshot {
	const node = (id: string, kind: Kind, status: Status = null, at = 0) => ({
		id,
		goal_id: "g",
		kind,
		content: id,
		status,
		author: "planner" as const,
		created_at: at,
		number: null,
		result: null,
	});
	return {
		goal: { id: "g", number: 1, decomposed_at: 0, owner_pid: null, owner_seen_at: null, prompt: "p", status: "running", generation: 0, summary: null, created_at: 0, updated_at: 0 },
		nodes: [
			node("goal", "goal"),
			node("i1", "intent", "done", 1),
			node("f1", "fact", null, 2),
			node("h1", "hint", null, 3),
			node("i2", "intent", "running", 4),
			node("d-old", "digest", null, 5),
			node("d-new", "digest", null, 6),
		],
		edges: [
			{ goal_id: "g", from_id: "goal", to_id: "i1", kind: "spawns" },
			{ goal_id: "g", from_id: "i1", to_id: "f1", kind: "yields" },
			{ goal_id: "g", from_id: "h1", to_id: "goal", kind: "informs" },
			{ goal_id: "g", from_id: "goal", to_id: "i2", kind: "spawns" },
			{ goal_id: "g", from_id: "i2", to_id: "f1", kind: "derived_from" },
			{ goal_id: "g", from_id: "d-old", to_id: "goal", kind: "summarizes" },
			{ goal_id: "g", from_id: "d-new", to_id: "goal", kind: "summarizes" },
		],
		runs: [],
	};
}

describe("toFlow (left to right, like ARTEX)", () => {
	test("columns follow the chain hint → goal → intent → fact → derived intent", () => {
		const { nodes } = toFlow(snap());
		const x = (id: string) => nodes.find(n => n.id === id)!.position.x;
		expect(x("h1")).toBe(0);
		expect(x("goal")).toBe(COL_W);
		expect(x("i1")).toBe(2 * COL_W);
		expect(x("f1")).toBe(3 * COL_W);
		// i2 derives from f1, so it sits one column after its evidence.
		expect(x("i2")).toBe(4 * COL_W);
	});

	test("a goal sits between the main goal and its intent, and its evidence edge is not drawn", () => {
		const s = snap();
		s.nodes.push({ ...s.nodes[0]!, id: "s1", kind: "subgoal", status: "met", number: 1, result: "42" });
		s.edges = s.edges.map(e => (e.to_id === "i1" ? { ...e, from_id: "s1" } : e));
		s.edges.push({ goal_id: "g", from_id: "goal", to_id: "s1", kind: "spawns" }, { goal_id: "g", from_id: "f1", to_id: "s1", kind: "proves" });
		const { nodes, edges } = toFlow(s);
		const x = (id: string) => nodes.find(n => n.id === id)!.position.x;
		expect([x("goal"), x("s1"), x("i1"), x("f1")]).toEqual([1, 2, 3, 4].map(c => c * COL_W));
		expect(edges.some(e => e.source === "f1" && e.target === "s1")).toBe(false);
	});

	test("only the newest digest is drawn, after the goal", () => {
		const { nodes, edges } = toFlow(snap());
		expect(nodes.some(n => n.id === "d-old")).toBe(false);
		const summarize = edges.find(e => e.label === "summarizes")!;
		expect([summarize.source, summarize.target]).toEqual(["goal", "d-new"]);
	});

	test("derived_from is drawn evidence → intent and labelled intent chain; edges into running intents animate", () => {
		const { edges } = toFlow(snap());
		const chain = edges.find(e => e.label === "intent chain")!;
		expect([chain.source, chain.target]).toEqual(["f1", "i2"]);
		expect(chain.animated).toBe(true);
		// The chained intent's goal→intent spawns edge is not drawn; the chain already shows its lineage.
		expect(edges.some(e => e.source === "goal" && e.target === "i2")).toBe(false);
		expect(edges.find(e => e.source === "goal" && e.target === "i1")!.animated).toBe(false);
	});

	test("nodes in the same column never overlap", () => {
		const { nodes } = toFlow(snap());
		for (const a of nodes)
			for (const b of nodes) {
				if (a === b || a.position.x !== b.position.x) continue;
				expect(Math.abs(a.position.y - b.position.y)).toBeGreaterThanOrEqual(ROW_H);
			}
	});

	test("facts stay next to their intent, so yields edges do not cross", () => {
		const e = (source: string, target: string) => ({ source, target });
		const pos = computeLayout(
			["g", "i1", "i2", "f1", "f3", "f2", "f4", "i5", "i6"],
			[e("g", "i1"), e("g", "i2"), e("i1", "f1"), e("i1", "f2"), e("i2", "f3"), e("i2", "f4"), e("f3", "i5"), e("f4", "i6")],
		);
		const y = (id: string) => pos.get(id)!.y;
		expect(y("i1")).toBeLessThan(y("i2"));
		expect(Math.max(y("f1"), y("f2"))).toBeLessThan(Math.min(y("f3"), y("f4")));
		expect(y("i5")).toBeLessThan(y("i6"));
	});

	test("cycles do not hang the layout", () => {
		const pos = computeLayout(
			["a", "b", "c"],
			[
				{ source: "a", target: "b" },
				{ source: "b", target: "c" },
				{ source: "c", target: "a" },
			],
		);
		expect(pos.size).toBe(3);
		expect(new Set([...pos.values()].map(p => p.x)).size).toBe(3);
	});
});

describe("treeOrder", () => {
	test("hints first, then the goal tree with chained intents under their evidence; each node once", () => {
		const order = treeOrder(snap()).map(o => `${o.node.id}@${o.depth}`);
		expect(order).toEqual(["h1@0", "goal@0", "i1@1", "f1@2", "i2@3", "d-new@1"]);
	});
});

test("status tones follow the house rules", () => {
	expect(statusTone("running")).toBe("info");
	expect(statusTone("achieved")).toBe("success");
	expect(statusTone("met")).toBe("success");
	expect(statusTone("open")).toBe("outline");
	expect(statusTone("interrupted")).toBe("warning");
	expect(statusTone("blocked")).toBe("destructive");
	expect(statusTone("pending")).toBe("outline");
	expect(statusTone(null)).toBeUndefined();
});
