import { describe, expect, test } from "bun:test";
import { BOX_W, buildGraphCanvas, charWidth, renderGraphTab, viewport, wrapBox } from "./graph-ascii";
import type { Snapshot } from "./store";

type Kind = Snapshot["nodes"][number]["kind"];
type Status = Snapshot["nodes"][number]["status"];

const plain = { accent: (s: string) => s, muted: (s: string) => s, bold: (s: string) => s, error: (s: string) => s };
const fit = (s: string, w: number) => (s.length > w ? s.slice(0, w) : s.padEnd(w));
const width = (s: string) => [...s].reduce((w, ch) => w + charWidth(ch), 0);

function snap(content: Partial<Record<string, string>> = {}): Snapshot {
	const node = (id: string, kind: Kind, status: Status = null, at = 0) => ({
		id,
		goal_id: "g",
		kind,
		content: content[id] ?? `${id} content`,
		status,
		author: "worker" as const,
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
			node("i3", "intent", "pending", 5),
			node("d1", "digest", null, 6),
		],
		edges: [
			{ goal_id: "g", from_id: "goal", to_id: "i1", kind: "spawns" },
			{ goal_id: "g", from_id: "i1", to_id: "f1", kind: "yields" },
			{ goal_id: "g", from_id: "h1", to_id: "goal", kind: "informs" },
			{ goal_id: "g", from_id: "goal", to_id: "i2", kind: "spawns" },
			{ goal_id: "g", from_id: "i2", to_id: "f1", kind: "derived_from" },
			{ goal_id: "g", from_id: "goal", to_id: "i3", kind: "spawns" },
			{ goal_id: "g", from_id: "d1", to_id: "goal", kind: "summarizes" },
		],
		runs: [],
	};
}

const text = (s: Snapshot) => {
	const c = buildGraphCanvas(s);
	return viewport(c, 0, 0, c.width, c.height, plain);
};

describe("wrapBox", () => {
	test("wraps on words, hard-breaks long words, ends a cut text with …", () => {
		expect(wrapBox("alpha beta gamma", 10, 3)).toEqual(["alpha beta", "gamma"]);
		expect(wrapBox("abcdefghijkl", 5, 3)).toEqual(["abcde", "fghij", "kl"]);
		const cut = wrapBox("one two three four five six seven", 9, 2);
		expect(cut).toHaveLength(2);
		expect(cut[1]?.endsWith("…")).toBe(true);
		expect(cut.every(l => width(l) <= 9)).toBe(true);
	});

	test("wide characters count two columns; Vietnamese stays one per letter", () => {
		expect(wrapBox("漢字漢字漢字", 5, 3)).toEqual(["漢字", "漢字", "漢字"]);
		expect(width(wrapBox("Tiếng Việt có dấu", 40, 1)[0]!)).toBe(17);
	});
});

describe("buildGraphCanvas", () => {
	test("one box per visible node, left to right: hint → goal → intents → fact", () => {
		const rows = text(snap());
		const all = rows.join("\n");
		for (const label of ["hint", "main goal · running", "intent · done", "intent · running", "intent · pending", "fact · worker", "digest"]) {
			expect(all).toContain(label);
		}
		const col = (label: string) => rows.find(r => r.includes(label))!.indexOf(label);
		expect(col(" hint ")).toBeLessThan(col("main goal · running"));
		expect(col("main goal · running")).toBeLessThan(col("intent · done"));
		expect(col("intent · done")).toBeLessThan(col("fact · worker"));
	});

	test("goals sit between the main goal and their intents; the evidence edge back to a goal is not drawn", () => {
		const s = snap();
		s.nodes.push({ ...s.nodes[0]!, id: "s1", kind: "subgoal", content: "best month", status: "met", number: 1, result: "May" });
		s.edges = s.edges.filter(e => !(e.from_id === "goal" && e.to_id === "i1"));
		s.edges.push(
			{ goal_id: "g", from_id: "goal", to_id: "s1", kind: "spawns" },
			{ goal_id: "g", from_id: "s1", to_id: "i1", kind: "spawns" },
			{ goal_id: "g", from_id: "f1", to_id: "s1", kind: "proves" },
		);
		const rows = text(s);
		const col = (label: string) => rows.find(r => r.includes(label))!.indexOf(label);
		expect(col("main goal · running")).toBeLessThan(col("goal #1 · met"));
		expect(col("goal #1 · met")).toBeLessThan(col("intent · done"));
		expect(rows.join("").split("▶").length - 1).toBe(7);
	});

	test("every drawn edge ends in an arrow at its target, and boxes keep their width", () => {
		const s = snap();
		const rows = text(s);
		// goal→i1, goal→i3, i1→f1, h1→goal, goal→d1, and f1→i2 (the derived chain replaces goal→i2).
		const arrows = rows.join("").split("▶").length - 1;
		expect(arrows).toBe(6);
		const top = rows.find(r => r.includes("intent · done"))!;
		const start = top.lastIndexOf("┌", top.indexOf("intent · done"));
		expect(top.indexOf("┐", start) - start + 1).toBe(BOX_W);
	});

	test("rows are exactly the requested width, even with wide characters at the window edge", () => {
		const s = snap({ goal: "漢字漢字漢字漢字漢字漢字漢字漢字", i1: "emoji 🚀 inside" });
		const c = buildGraphCanvas(s);
		for (let x = 0; x < 12; x++) {
			for (const row of viewport(c, x, 0, 23, c.height, plain)) expect(width(row)).toBe(23);
		}
	});
});

describe("renderGraphTab", () => {
	test("scroll is clamped to the graph and reported in the title", () => {
		const out = renderGraphTab({ snapshot: snap(), scrollX: 10_000, scrollY: 10_000, width: 60, height: 12 }, plain, fit);
		expect(out.rows).toHaveLength(12);
		const c = buildGraphCanvas(snap());
		expect(out.scrollX).toBe(c.width - 60);
		expect(out.scrollY).toBe(c.height - 10);
		expect(out.rows[0]).toContain(`/${c.width}`);
		expect(out.rows.at(-1)).toContain("scroll");
	});

	test("a deleted task says so", () => {
		const out = renderGraphTab({ snapshot: undefined, scrollX: 0, scrollY: 0, width: 50, height: 6 }, plain, fit);
		expect(out.rows.join("\n")).toContain("this task was deleted");
		expect(out.rows).toHaveLength(6);
	});
});
