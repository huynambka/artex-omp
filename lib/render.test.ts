import { describe, expect, test } from "bun:test";
import { renderRows, type ViewStyle } from "./render";
import type { Snapshot } from "./store";

const style: ViewStyle = { accent: s => s, muted: s => s, bold: s => s, select: s => `>${s.slice(1)}` };
const fit = (s: string, w: number) => (s.length > w ? s.slice(0, w) : s.padEnd(w));

function snap(): Snapshot {
	const goal = { id: "g", prompt: "the goal", status: "stopped" as const, generation: 1, summary: null, created_at: 0, updated_at: 0 };
	const node = (id: string, kind: Snapshot["nodes"][number]["kind"], content: string, status: Snapshot["nodes"][number]["status"] = null, at = 0) => ({
		id,
		goal_id: "g",
		kind,
		content,
		status,
		author: "planner" as const,
		created_at: at,
	});
	return {
		goal,
		nodes: [
			node("n0", "goal", "the goal"),
			node("i1", "intent", "first intent", "interrupted", 1),
			node("f1", "fact", "x".repeat(500), null, 2),
			node("i2", "intent", "second intent", "pending", 3),
			node("h1", "hint", "be careful", null, 4),
		],
		edges: [
			{ goal_id: "g", from_id: "n0", to_id: "i1", kind: "spawns" },
			{ goal_id: "g", from_id: "i1", to_id: "f1", kind: "yields" },
			{ goal_id: "g", from_id: "n0", to_id: "i2", kind: "spawns" },
			{ goal_id: "g", from_id: "i2", to_id: "f1", kind: "derived_from" },
			{ goal_id: "g", from_id: "h1", to_id: "n0", kind: "informs" },
		],
		runs: [],
	};
}

describe("renderRows", () => {
	test("no goal fills exactly height rows with the empty message", () => {
		const { rows } = renderRows(undefined, [], 80, 10, 0, style, fit);
		expect(rows).toHaveLength(10);
		expect(rows.join("\n")).toContain("chưa có goal");
		expect(rows.every(r => r.length === 80)).toBe(true);
	});

	test("draws the graph as a tree with branches and derived_from links", () => {
		const { rows } = renderRows(snap(), [], 120, 20, 0, style, fit);
		// width 120 → right column 42, separator 1, left column 77.
		const text = rows.map(r => r.slice(0, 77).trimEnd());
		expect(text).toContain(">◎ the goal");
		expect(text).toContain(" ├─ ▸ [interrupted] first intent");
		expect(text.some(t => t.startsWith(" │  └─ • xxx"))).toBe(true);
		expect(text).toContain(" ├─ ▸ [pending] second intent");
		expect(text.some(t => t.startsWith(" │    ↳ từ fact: xxx"))).toBe(true);
		expect(text).toContain(" └─ ✎ be careful");
		expect(rows.every(r => r.length <= 120)).toBe(true);
	});

	test("cursor selects nodes, clamps, and shows details with edges", () => {
		const out = renderRows(snap(), [{ id: "W1", role: "worker", startedAt: 0, lastLine: "reading" }], 120, 30, 99, style, fit, 12_000);
		expect(out.cursor).toBe(4);
		const joined = out.rows.join("\n");
		expect(joined).toContain(">└─ ✎ be careful");
		expect(joined).toContain("worker W1 12s");
		expect(joined).toContain("✎ hint");
		expect(joined).toContain("→ informs goal: the goal");

		const intent = renderRows(snap(), [], 120, 30, 3, style, fit).rows.join("\n");
		expect(intent).toContain("▸ intent [pending]");
		expect(intent).toContain("← spawns goal: the goal");
		expect(intent).toContain("→ derived_from fact: xxx");
	});
});
