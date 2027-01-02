import { type Edge, MarkerType, type Node, Position } from "@xyflow/react";
import { computeGrid, type DrawnKind, drawnEdges, visibleNodes } from "../../lib/graph-layout";
import type { GraphNode, Snapshot } from "../../lib/store";

/** Same grid as ARTEX's exploration graph: one column per layer, read left to right. */
export const NODE_W = 240;
export const COL_W = 360;
export const ROW_H = 140;

export interface GraphNodeData extends Record<string, unknown> {
	node: GraphNode;
	live: boolean;
}

export type FlowNode = Node<GraphNodeData, "artex">;

export const REL_LABEL: Record<DrawnKind, string> = {
	spawns: "spawns",
	yields: "yields",
	derived_from: "intent chain",
	informs: "informs",
	summarizes: "summarizes",
};

/** Pixel positions on the ARTEX grid (layout in lib/graph-layout). */
export function computeLayout(ids: string[], edges: Array<{ source: string; target: string }>): Map<string, { x: number; y: number }> {
	const pos = new Map<string, { x: number; y: number }>();
	for (const [id, p] of computeGrid(ids, edges)) pos.set(id, { x: p.col * COL_W, y: p.row * ROW_H });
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
		case "met":
			return "success";
		case "stopped":
		case "interrupted":
			return "warning";
		case "failed":
		case "blocked":
			return "destructive";
		case "pending":
		case "open":
			return "outline";
		default:
			return undefined;
	}
}
