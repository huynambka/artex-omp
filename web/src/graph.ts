import { type Edge, MarkerType, type Node, Position } from "@xyflow/react";
import type { EdgeKind, GraphNode, Snapshot } from "../../lib/store";

/** Same grid as ARTEX's exploration graph: one column per layer, read left to right. */
export const NODE_W = 240;
export const COL_W = 360;
export const ROW_H = 140;

export interface GraphNodeData extends Record<string, unknown> {
	node: GraphNode;
	live: boolean;
}

export type FlowNode = Node<GraphNodeData, "artex">;

export interface DrawnEdge {
	id: string;
	source: string;
	target: string;
	kind: EdgeKind;
}

export const REL_LABEL: Record<EdgeKind, string> = {
	spawns: "spawns",
	yields: "yields",
	derived_from: "intent chain",
	informs: "informs",
	summarizes: "summarizes",
};

/**
 * Edges in reading order (cause → effect), so layers run origin → goal → intent → fact → next intent.
 * Stored `derived_from` points from the new intent back to its evidence and `summarizes` from the digest to
 * the goal; both are drawn the other way round.
 */
export function drawnEdges(snapshot: Snapshot, visible: Set<string>): DrawnEdge[] {
	const out: DrawnEdge[] = [];
	const seen = new Set<string>();
	// An intent derived from evidence is drawn on its chain; its goal→intent spawns edge would only cross the canvas.
	const chained = new Set(snapshot.edges.filter(e => e.kind === "derived_from" && visible.has(e.to_id)).map(e => e.from_id));
	for (const e of snapshot.edges) {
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

/**
 * Port of ARTEX `computeLayout`: break cycles with a DFS, put each node on its longest-path layer, order every
 * column by barycenter sweeps, then centre the columns on a shared midline.
 */
export function computeLayout(ids: string[], edges: Array<{ source: string; target: string }>): Map<string, { x: number; y: number }> {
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
	const midline = ((maxCount - 1) * ROW_H) / 2;
	const pos = new Map<string, { x: number; y: number }>();
	columns.forEach((col, c) => {
		const startY = midline - ((col.length - 1) * ROW_H) / 2;
		col.forEach((id, i) => pos.set(id, { x: c * COL_W, y: startY + i * ROW_H }));
	});
	return pos;
}

export function toFlow(snapshot: Snapshot): { nodes: FlowNode[]; edges: Edge[] } {
	const shown = visibleNodes(snapshot);
	const edges = drawnEdges(snapshot, new Set(shown.map(n => n.id)));
	const layout = computeLayout(
		shown.map(n => n.id),
		edges,
	);
	const live = new Set(shown.filter(n => n.kind === "intent" && n.status === "running").map(n => n.id));
	return {
		nodes: shown.map(n => ({
			id: n.id,
			type: "artex",
			position: layout.get(n.id) ?? { x: 0, y: 0 },
			data: { node: n, live: live.has(n.id) },
			sourcePosition: Position.Right,
			targetPosition: Position.Left,
			draggable: false,
			connectable: false,
		})),
		edges: edges.map(e => {
			const color = `var(--rel-${e.kind})`;
			const animated = live.has(e.target);
			return {
				id: e.id,
				source: e.source,
				target: e.target,
				label: REL_LABEL[e.kind],
				type: "default",
				animated,
				className: `edge-${e.kind}`,
				labelShowBg: false,
				labelStyle: { fontSize: 10, fontWeight: 600, fill: color },
				style: { stroke: color, strokeWidth: 2, strokeOpacity: animated ? 0.9 : 0.55 },
				markerEnd: { type: MarkerType.ArrowClosed, color, width: 14, height: 14 },
			};
		}),
	};
}

/** Depth-first order from the goal (used by the narrow-screen list instead of the canvas). */
export function treeOrder(snapshot: Snapshot): Array<{ node: GraphNode; depth: number }> {
	const shown = visibleNodes(snapshot);
	const byId = new Map(shown.map(n => [n.id, n]));
	const kids = new Map<string, GraphNode[]>();
	for (const e of drawnEdges(snapshot, new Set(byId.keys()))) {
		if (e.kind === "informs") continue;
		const child = byId.get(e.target);
		if (child) kids.set(e.source, [...(kids.get(e.source) ?? []), child]);
	}
	const out: Array<{ node: GraphNode; depth: number }> = [];
	const seen = new Set<string>();
	const walk = (node: GraphNode, depth: number) => {
		if (seen.has(node.id)) return;
		seen.add(node.id);
		out.push({ node, depth });
		for (const k of kids.get(node.id) ?? []) walk(k, depth + 1);
	};
	for (const hint of shown.filter(n => n.kind === "hint")) walk(hint, 0);
	const root = shown.find(n => n.kind === "goal");
	if (root) walk(root, 0);
	for (const n of shown) walk(n, 0);
	return out;
}

export type BadgeTone = "info" | "success" | "warning" | "destructive" | "outline";

export function statusTone(status: string | null | undefined): BadgeTone | undefined {
	switch (status) {
		case "running":
			return "info";
		case "done":
		case "achieved":
			return "success";
		case "stopped":
		case "interrupted":
			return "warning";
		case "failed":
		case "blocked":
			return "destructive";
		case "pending":
			return "outline";
		default:
			return undefined;
	}
}
