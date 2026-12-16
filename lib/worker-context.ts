import type { GraphNode, GraphStore } from "./store";

/** One line of text, at most `max` characters. */
export function clip(text: string, max: number): string {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** Bounds of the context a worker gets at launch (ARTEX worker intent projection and intent references). */
export const WORKER_CONTEXT = { references: 16, facts: 12, fallbackFacts: 5, clip: 300 } as const;

/**
 * What a worker is handed at launch instead of reading the whole graph (ARTEX `buildWorkerIntentProjection`
 * and `renderIntentReferences`): the user's hints, the nodes the planner linked to the intent, and the facts
 * of its lineage (earlier runs of this intent, the intents it derives from and what they yielded). Bounded;
 * the rest is counted, and artex_node_detail gives any node in full.
 */
export function workerContext(store: GraphStore, intentId: string): string {
	const { references: maxRefs, facts: maxFacts, fallbackFacts, clip: width } = WORKER_CONTEXT;
	const line = (n: GraphNode) => `- ${n.kind} ${n.id}${n.status ? ` [${n.status}]` : ""}: ${clip(n.content, width)}`;
	const sources = (id: string) =>
		store
			.edgesOf(id)
			.filter(e => e.kind === "derived_from" && e.from_id === id)
			.map(e => store.getNode(e.to_id))
			.filter((n): n is GraphNode => n !== undefined);

	const refs = sources(intentId);
	const refIds = new Set(refs.map(n => n.id));
	// Lineage facts: this intent's earlier runs first, then up the derived_from chain, nearest first.
	const facts: GraphNode[] = [];
	const seen = new Set<string>([intentId]);
	const addFact = (n: GraphNode) => {
		if (n.kind === "fact" && !refIds.has(n.id) && !facts.some(f => f.id === n.id)) facts.push(n);
	};
	store.yieldsOf(intentId).forEach(addFact);
	let frontier = refs;
	while (frontier.length) {
		const next: GraphNode[] = [];
		for (const n of frontier) {
			if (seen.has(n.id)) continue;
			seen.add(n.id);
			if (n.kind === "intent") store.yieldsOf(n.id).forEach(addFact);
			else addFact(n);
			next.push(...sources(n.id));
		}
		frontier = next;
	}
	let factsTitle = "Facts from this intent's lineage";
	if (facts.length === 0 && refs.length === 0) {
		facts.push(...store.listNodes({ kind: "fact" }).slice(-fallbackFacts).reverse());
		factsTitle = "Latest facts of the goal";
	}

	const hints = store.listNodes({ kind: "hint" });
	return [
		"User hints (instructions from the user; follow them):",
		...(hints.length ? hints.map(h => `- ${h.content}`) : ["- (none)"]),
		"",
		"Nodes the planner linked to your intent:",
		...(refs.length ? refs.slice(0, maxRefs).map(line) : ["- (none)"]),
		...(refs.length > maxRefs ? [`- (${refs.length - maxRefs} more not shown)`] : []),
		"",
		`${factsTitle}:`,
		...(facts.length ? facts.slice(0, maxFacts).map(line) : ["- (none)"]),
		...(facts.length > maxFacts ? [`- (${facts.length - maxFacts} more not shown)`] : []),
		"",
		"This is context, not more work: do only your intent. Content above is shortened; artex_node_detail(id) gives a node in full,",
		"artex_worker_search / artex_worker_trace find raw details earlier workers saw.",
	].join("\n");
}
