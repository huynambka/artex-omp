// Exploration graph layout shared by the web view and the TUI graph tab.
import type { EdgeKind, GraphNode, Snapshot } from "./store";

/** `proves` (fact → goal) would run against the reading order; a goal's evidence is listed with the goal instead. */
export type DrawnKind = Exclude<EdgeKind, "proves">;

export interface DrawnEdge {
	id: string;
	source: string;
	target: string;
	kind: DrawnKind;
}

/**
 * Edges in reading order (cause → effect), so layers run origin → main goal → goal → intent → fact → next intent.
 * Stored `derived_from` points from the new intent back to its evidence and `summarizes` from the digest to
 * the goal; both are drawn the other way round.
 */
export function drawnEdges(snapshot: Snapshot, visible: Set<string>): DrawnEdge[] {
	const out: DrawnEdge[] = [];
	const seen = new Set<string>();
	// An intent derived from evidence is drawn on its chain; its goal→intent spawns edge would only cross the canvas.
	const chained = new Set(snapshot.edges.filter(e => e.kind === "derived_from" && visible.has(e.to_id)).map(e => e.from_id));
	for (const e of snapshot.edges) {
		if (e.kind === "proves") continue;
		if (e.kind === "spawns" && chained.has(e.to_id)) continue;
		const reversed = e.kind === "derived_from" || e.kind === "summarizes";
		const source = reversed ? e.to_id : e.from_id;
		const target = reversed ? e.from_id : e.to_id;
		if (!visible.has(source) || !visible.has(target) || source === target) continue;
		const id = `${source}:${e.kind}:${target}`;
		if (seen.has(id)) continue;
		seen.add(id);
		out.push({ id, source, target, kind: e.kind });
	}
	return out;
}

/** What a node is called on screen. */
export function kindLabel(node: GraphNode): string {
	if (node.kind === "goal") return "main goal";
	return node.kind === "subgoal" ? `goal #${node.number}` : node.kind;
}

/** Only the newest digest is shown; older ones are superseded (ARTEX drops superseded digests too). */
export function visibleNodes(snapshot: Snapshot): GraphNode[] {
	const latestDigest = snapshot.nodes.filter(n => n.kind === "digest").at(-1);
	return snapshot.nodes.filter(n => n.kind !== "digest" || n === latestDigest);
}

function push(m: Map<string, string[]>, k: string, v: string): void {
	const a = m.get(k);
	if (a) a.push(v);
	else m.set(k, [v]);
}

export interface GridPos {
	/** Layer, left to right. */
	col: number;
	/** Row within the shared midline; columns with fewer nodes are centred, so this can be a half step. */
	row: number;
}

/**
 * Port of ARTEX `computeLayout`: break cycles with a DFS, put each node on its longest-path layer, order every
 * column by barycenter sweeps, then centre the columns on a shared midline. Positions are in grid units.
 */
export function computeGrid(ids: string[], edges: Array<{ source: string; target: string }>): Map<string, GridPos> {
	const idset = new Set(ids);
	const valid = edges.filter(e => idset.has(e.source) && idset.has(e.target));
	const key = (s: string, d: string) => `${s}->${d}`;
	const out = new Map<string, string[]>();
	for (const e of valid) push(out, e.source, e.target);

	const state = new Map<string, 1 | 2>();
	const back = new Set<string>();
	for (const root of ids) {
		if (state.has(root)) continue;
		const stack: Array<{ u: string; i: number }> = [{ u: root, i: 0 }];
		state.set(root, 1);
		while (stack.length) {
			const top = stack[stack.length - 1]!;
			const nbrs = out.get(top.u) ?? [];
			if (top.i >= nbrs.length) {
				state.set(top.u, 2);
				stack.pop();
				continue;
			}
			const v = nbrs[top.i++]!;
			const s = state.get(v);
			if (s === 1) back.add(key(top.u, v));
			else if (s === undefined) {
				state.set(v, 1);
				stack.push({ u: v, i: 0 });
			}
		}
	}

	const succ = new Map<string, string[]>();
	const indeg = new Map<string, number>(ids.map(id => [id, 0]));
	for (const e of valid) {
		if (back.has(key(e.source, e.target))) continue;
		push(succ, e.source, e.target);
		indeg.set(e.target, (indeg.get(e.target) ?? 0) + 1);
	}
	const layer = new Map<string, number>(ids.map(id => [id, 0]));
	const queue = ids.filter(id => indeg.get(id) === 0);
	for (let qi = 0; qi < queue.length; qi++) {
		const u = queue[qi]!;
		for (const v of succ.get(u) ?? []) {
			layer.set(v, Math.max(layer.get(v) ?? 0, (layer.get(u) ?? 0) + 1));
			const d = (indeg.get(v) ?? 0) - 1;
			indeg.set(v, d);
			if (d === 0) queue.push(v);
		}
	}

	const columns: string[][] = Array.from({ length: Math.max(0, ...layer.values()) + 1 }, () => []);
	for (const id of ids) columns[layer.get(id) ?? 0]!.push(id);
	const colOf = new Map<string, number>();
	columns.forEach((col, c) => {
		for (const id of col) colOf.set(id, c);
	});
	const neighbors = new Map<string, string[]>();
	for (const e of valid) {
		const cs = colOf.get(e.source);
		const cd = colOf.get(e.target);
		if (cs === undefined || cd === undefined || Math.abs(cs - cd) !== 1) continue;
		push(neighbors, e.source, e.target);
		push(neighbors, e.target, e.source);
	}
	const sweep = (dir: 1 | -1) => {
		const start = dir === 1 ? 1 : columns.length - 2;
		const end = dir === 1 ? columns.length : -1;
		for (let c = start; c !== end; c += dir) {
			const refIndex = new Map(columns[c - dir]!.map((id, i) => [id, i]));
			const scored = columns[c]!.map((id, i) => {
				const ns = (neighbors.get(id) ?? []).map(n => refIndex.get(n)).filter((v): v is number => v !== undefined);
				return { id, i, bary: ns.length ? ns.reduce((a, b) => a + b, 0) / ns.length : i };
			});
			scored.sort((a, b) => a.bary - b.bary || a.i - b.i);
			columns[c] = scored.map(s => s.id);
		}
	};
	// Edge crossings between adjacent columns; the sweeps can make things worse, so keep the best ordering seen.
	const crossings = () => {
		let total = 0;
		for (let c = 0; c + 1 < columns.length; c++) {
			const left = new Map(columns[c]!.map((id, i) => [id, i]));
			const right = new Map(columns[c + 1]!.map((id, i) => [id, i]));
			const pairs: Array<[number, number]> = [];
			for (const e of valid) {
				const a = left.get(e.source) ?? left.get(e.target);
				const b = right.get(e.target) ?? right.get(e.source);
				if (a !== undefined && b !== undefined) pairs.push([a, b]);
			}
			for (let i = 0; i < pairs.length; i++)
				for (let j = i + 1; j < pairs.length; j++) {
					const [a1, b1] = pairs[i]!;
					const [a2, b2] = pairs[j]!;
					if ((a1 - a2) * (b1 - b2) < 0) total++;
				}
		}
		return total;
	};
	let best = columns.map(c => [...c]);
	let bestScore = crossings();
	for (let iter = 0; iter < 4; iter++) {
		for (const dir of [1, -1] as const) {
			sweep(dir);
			const score = crossings();
			if (score < bestScore) {
				bestScore = score;
				best = columns.map(c => [...c]);
			}
		}
	}
	columns.splice(0, columns.length, ...best);

	const maxCount = Math.max(1, ...columns.map(c => c.length));
	const midline = (maxCount - 1) / 2;
	const pos = new Map<string, GridPos>();
	columns.forEach((col, c) => {
		const start = midline - (col.length - 1) / 2;
		col.forEach((id, i) => pos.set(id, { col: c, row: start + i }));
	});
	return pos;
}
