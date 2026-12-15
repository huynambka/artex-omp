// Cold-node folding, after ARTEX agent/coldgraph.go: settled work that no live intent depends on is folded into
// blocks so the planner's overview stays small on long goals. Pure planning plus one store-applying entry point.
import type { ColdBlock, GraphEdge, GraphNode, GraphStore } from "./store";

/** ARTEX defaults (cold-digest §7): R=6 rounds of inactivity, blocks of 2..32 members. */
export const COLD = { rounds: 6, minBlock: 2, maxBlock: 32 } as const;

const LIVE = new Set(["pending", "running", "interrupted"]);

/** Edge in reading order (upstream → downstream), as the graph is drawn: derived_from is stored new → source. */
export function downstream(edge: GraphEdge): { from: string; to: string } | undefined {
	if (edge.kind === "spawns" || edge.kind === "yields") return { from: edge.from_id, to: edge.to_id };
	if (edge.kind === "derived_from") return { from: edge.to_id, to: edge.from_id };
	return undefined; // informs (hint → goal) and summarizes (digest → goal) carry no work lineage
}

function isLive(n: GraphNode): boolean {
	return n.kind === "intent" && n.status !== null && LIVE.has(n.status);
}

function foldable(n: GraphNode): boolean {
	return n.kind === "fact" || (n.kind === "intent" && !isLive(n));
}

/** Hot: live intents, every ancestor of one, and the direct children of one (its fresh facts). */
export function hotSet(nodes: GraphNode[], edges: GraphEdge[]): Set<string> {
	const parents = new Map<string, string[]>();
	const children = new Map<string, string[]>();
	for (const e of edges) {
		const d = downstream(e);
		if (!d) continue;
		parents.set(d.to, [...(parents.get(d.to) ?? []), d.from]);
		children.set(d.from, [...(children.get(d.from) ?? []), d.to]);
	}
	const hot = new Set<string>();
	const stack: string[] = [];
	for (const n of nodes) {
		if (!isLive(n)) continue;
		hot.add(n.id);
		stack.push(n.id);
		for (const c of children.get(n.id) ?? []) hot.add(c);
	}
	// Walk upstream from every live intent; `visited` keeps cycles finite.
	const visited = new Set(stack);
	while (stack.length) {
		for (const p of parents.get(stack.pop() as string) ?? []) {
			hot.add(p);
			if (!visited.has(p)) {
				visited.add(p);
				stack.push(p);
			}
		}
	}
	return hot;
}

export interface ColdInput {
	nodes: GraphNode[];
	edges: GraphEdge[];
	coldSince: Map<string, number>;
	blocks: ColdBlock[];
	round: number;
}

export interface ColdPlan {
	stamp: Array<[string, number]>;
	unstamp: string[];
	/** Members that turned hot again leave their block. */
	unfold: string[];
	/** Blocks left with fewer than `minBlock` members are dissolved. */
	dissolve: string[];
	/** New blocks, members oldest first. */
	blocks: string[][];
}

export function planCold(input: ColdInput): ColdPlan {
	const { nodes, edges, round } = input;
	const hot = hotSet(nodes, edges);
	const cold = new Set(nodes.filter(n => foldable(n) && !hot.has(n.id)).map(n => n.id));
	const stamp: Array<[string, number]> = [];
	const unstamp: string[] = [];
	const since = new Map(input.coldSince);
	for (const id of cold) {
		if (!since.has(id)) {
			stamp.push([id, round]);
			since.set(id, round);
		}
	}
	for (const id of input.coldSince.keys()) {
		if (!cold.has(id)) {
			unstamp.push(id);
			since.delete(id);
		}
	}

	const unfold: string[] = [];
	const dissolve: string[] = [];
	const folded = new Set<string>();
	for (const block of input.blocks) {
		const keep = block.members.filter(m => cold.has(m));
		unfold.push(...block.members.filter(m => !cold.has(m)));
		if (keep.length < COLD.minBlock) {
			dissolve.push(block.id);
			unfold.push(...keep);
		} else for (const m of keep) folded.add(m);
	}

	const eligible = new Set([...cold].filter(id => !folded.has(id) && round - (since.get(id) ?? round) >= COLD.rounds));
	const order = new Map(nodes.map((n, i) => [n.id, i]));
	const neighbours = new Map<string, string[]>();
	const parentOf = new Map<string, string[]>();
	for (const e of edges) {
		const d = downstream(e);
		if (!d) continue;
		if (eligible.has(d.to)) parentOf.set(d.to, [...(parentOf.get(d.to) ?? []), d.from]);
		if (!eligible.has(d.from) || !eligible.has(d.to)) continue;
		neighbours.set(d.from, [...(neighbours.get(d.from) ?? []), d.to]);
		neighbours.set(d.to, [...(neighbours.get(d.to) ?? []), d.from]);
	}
	// Connected components among eligible nodes.
	const seen = new Set<string>();
	const components: string[][] = [];
	for (const id of [...eligible].sort((a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0))) {
		if (seen.has(id)) continue;
		const component: string[] = [];
		const queue = [id];
		seen.add(id);
		while (queue.length) {
			const cur = queue.shift() as string;
			component.push(cur);
			for (const next of neighbours.get(cur) ?? []) {
				if (!seen.has(next)) {
					seen.add(next);
					queue.push(next);
				}
			}
		}
		components.push(component);
	}
	// Singleton rescue (§3.1): lone nodes with the same parent fold together.
	const singles = new Map<string, string[]>();
	const groups: string[][] = [];
	for (const c of components) {
		if (c.length > 1) {
			groups.push(c);
			continue;
		}
		const key = parentOf.get(c[0] as string)?.[0] ?? "";
		singles.set(key, [...(singles.get(key) ?? []), c[0] as string]);
	}
	groups.push(...singles.values());

	const blocks: string[][] = [];
	for (const group of groups) {
		const sorted = group.sort((a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0));
		for (let i = 0; i < sorted.length; i += COLD.maxBlock) {
			const chunk = sorted.slice(i, i + COLD.maxBlock);
			if (chunk.length >= COLD.minBlock) blocks.push(chunk);
		}
	}
	return { stamp, unstamp, unfold, dissolve, blocks };
}

function clip(text: string, max: number): string {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** Deterministic block summary (ARTEX asks an LLM; this needs no extra model call). */
export function blockSummary(members: GraphNode[]): string {
	const intents = members.filter(m => m.kind === "intent");
	const facts = members.length - intents.length;
	const byStatus = new Map<string, number>();
	for (const i of intents) byStatus.set(i.status ?? "?", (byStatus.get(i.status ?? "?") ?? 0) + 1);
	const counts = [...byStatus].map(([s, n]) => `${s} ${n}`).join(", ");
	const head = [
		intents.length ? `${intents.length} settled intent${intents.length === 1 ? "" : "s"}${counts ? ` (${counts})` : ""}` : "",
		facts ? `${facts} fact${facts === 1 ? "" : "s"}` : "",
	]
		.filter(Boolean)
		.join(", ");
	const shown = (intents.length ? intents : members).slice(0, 4).map(n => `"${clip(n.content, 70)}"${n.status ? ` [${n.status}]` : ""}`);
	const more = (intents.length || members.length) - shown.length;
	return `${head}: ${shown.join("; ")}${more > 0 ? `; +${more} more` : ""}`;
}

/** Once per planner round: recompute hot/cold, stamp, unfold revived nodes, fold eligible blocks. */
export function maintainCold(store: GraphStore, round: number): void {
	const snap = store.snapshot();
	if (!snap) return;
	const plan = planCold({ nodes: snap.nodes, edges: snap.edges, coldSince: store.coldSince(), blocks: store.coldBlocks(), round });
	if (!plan.stamp.length && !plan.unstamp.length && !plan.unfold.length && !plan.dissolve.length && !plan.blocks.length) return;
	const byId = new Map(snap.nodes.map(n => [n.id, n]));
	store.applyCold({
		stamp: plan.stamp,
		unstamp: plan.unstamp,
		unfold: plan.unfold,
		dissolve: plan.dissolve,
		blocks: plan.blocks.map(members => ({ summary: blockSummary(members.map(id => byId.get(id) as GraphNode)), members })),
	});
}
