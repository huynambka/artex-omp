import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { ArtexError, type GraphNode, type GraphStore, type IntentStatus, type NewEdge, type NodeKind, type Role, type Run } from "./store";

export const NODE_KINDS = ["goal", "intent", "fact", "hint", "digest"] as const;
export const INTENT_STATUSES = ["pending", "running", "done", "failed", "interrupted"] as const;
const SUBMIT_KINDS = ["intent", "fact", "digest"] as const;
const ALLOWED: Record<Role, readonly NodeKind[]> = { planner: ["intent", "digest"], worker: ["fact"] };
const MAX_CONTENT = 4000;

export function roleOf(agentName: string | undefined): Role | "other" {
	if (agentName === "artex-planner") return "planner";
	if (agentName === "artex-worker") return "worker";
	return "other";
}

function clip(text: string, max: number): string {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function nodeLine(n: GraphNode): string {
	return `${n.kind}${n.status ? ` [${n.status}]` : ""} ${n.id}: ${clip(n.content, 500)}`;
}

function latestDigest(store: GraphStore): GraphNode | undefined {
	return store.listNodes({ kind: "digest" }).at(-1);
}

function requireRun(store: GraphStore, agentName: string | undefined, token: string, role: Role): Run {
	const run = store.activeRun(token);
	if (!run) throw new ArtexError("run is no longer valid");
	const actual = roleOf(agentName);
	if (actual !== role || run.role !== role) {
		throw new ArtexError(`only the ${role} may use this tool (agent: ${agentName ?? "unknown"})`);
	}
	return run;
}

export function overview(store: GraphStore): string {
	const snap = store.snapshot();
	if (!snap) return "ARTEX: no active goal.";
	const counts = new Map<string, number>();
	for (const n of snap.nodes) {
		const key = n.status ? `${n.kind}:${n.status}` : n.kind;
		counts.set(key, (counts.get(key) ?? 0) + 1);
	}
	const lines = [
		`Goal [${snap.goal.status}]: ${snap.goal.prompt}`,
		...(snap.goal.summary ? [`Summary: ${snap.goal.summary}`] : []),
		`Counts: ${[...counts].map(([k, v]) => `${k}=${v}`).join(", ")}`,
		"",
		"Intents:",
		...snap.nodes.filter(n => n.kind === "intent").map(n => `- [${n.status}] ${n.id}: ${clip(n.content, 300)}`),
		"",
		"User hints (follow these):",
		...snap.nodes.filter(n => n.kind === "hint").map(n => `- ${clip(n.content, 500)}`),
		"",
		`Latest digest: ${latestDigest(store)?.content ?? "(none)"}`,
	];
	return lines.join("\n");
}

export function query(store: GraphStore, params: { kind?: NodeKind; status?: IntentStatus; limit?: number }): string {
	if (!store.getGoal()) return "ARTEX: no active goal.";
	const limit = Math.min(Math.max(params.limit ?? 50, 1), 200);
	const nodes = store.listNodes({ kind: params.kind, status: params.status }).reverse().slice(0, limit);
	return nodes.length ? nodes.map(nodeLine).join("\n") : "(no nodes)";
}

export function digest(store: GraphStore): string {
	if (!store.getGoal()) return "ARTEX: no active goal.";
	const nodes = store.listNodes();
	return `${latestDigest(store)?.content ?? "(no digest)"}\n\nnodes=${nodes.length} facts=${nodes.filter(n => n.kind === "fact").length}`;
}

export function submit(
	store: GraphStore,
	agentName: string | undefined,
	params: { run_token: string; kind: string; content: string; derived_from?: string[] },
): string {
	const run = store.activeRun(params.run_token);
	if (!run) throw new ArtexError("run is no longer valid");
	const role = roleOf(agentName);
	if (role === "other" || run.role !== role) {
		throw new ArtexError(`agent ${agentName ?? "unknown"} may not write to the graph`);
	}
	if (params.kind === "hint") throw new ArtexError("hints are written by the user only");
	const kind = params.kind as NodeKind;
	if (!ALLOWED[role].includes(kind)) throw new ArtexError(`${role} may not write ${params.kind} nodes`);
	const content = params.content.trim();
	if (!content || content.length > MAX_CONTENT) throw new ArtexError(`content must be 1..${MAX_CONTENT} characters`);
	const goalNode = store.goalNode();
	if (!goalNode) throw new ArtexError("no goal.");
	const edges: NewEdge[] = [];
	if (kind === "intent") edges.push({ from: goalNode.id, to: "$self", kind: "spawns" });
	if (kind === "digest") edges.push({ from: "$self", to: goalNode.id, kind: "summarizes" });
	if (kind === "fact" && run.intent_id) edges.push({ from: run.intent_id, to: "$self", kind: "yields" });
	for (const id of params.derived_from ?? []) {
		if (store.getNode(id)?.goal_id !== run.goal_id) throw new ArtexError(`invalid derived_from: ${id}`);
		edges.push({ from: "$self", to: id, kind: "derived_from" });
	}
	const node = store.addNode({ kind, content, author: role, status: kind === "intent" ? "pending" : undefined }, edges);
	return `ok: ${kind} ${node.id}`;
}

export function finishIntent(
	store: GraphStore,
	agentName: string | undefined,
	params: { run_token: string; status: "done" | "failed"; summary: string },
): string {
	const run = requireRun(store, agentName, params.run_token, "worker");
	if (!run.intent_id) throw new ArtexError("run is not tied to an intent");
	store.setIntentStatus(run.intent_id, params.status);
	store.addNode({ kind: "fact", content: `[${params.status}] ${params.summary.trim()}`, author: "worker" }, [
		{ from: run.intent_id, to: "$self", kind: "yields" },
	]);
	return `ok: intent ${run.intent_id} ${params.status}`;
}

export function resolveGoal(
	store: GraphStore,
	agentName: string | undefined,
	params: { run_token: string; status: "achieved" | "blocked"; summary: string },
): string {
	requireRun(store, agentName, params.run_token, "planner");
	store.setGoalStatus(params.status, params.summary.trim());
	return `ok: goal ${params.status}`;
}

export function registerGraphTools(pi: ExtensionAPI, getStore: (cwd: string) => GraphStore): void {
	const z = pi.zod;
	const text = (out: string) => ({ content: [{ type: "text" as const, text: out }] });

	pi.registerTool({
		name: "artex_graph_overview",
		label: "ARTEX overview",
		description: "Show the ARTEX goal, intents with status, user hints and latest digest.",
		parameters: z.object({}),
		loadMode: "essential",
		approval: "read",
		async execute(_id, _params, _signal, _onUpdate, ctx) {
			return text(overview(getStore(ctx.cwd)));
		},
	});

	pi.registerTool({
		name: "artex_graph_query",
		label: "ARTEX query",
		description: "List ARTEX graph nodes, newest first, optionally filtered by kind and status.",
		parameters: z.object({
			kind: z.enum(NODE_KINDS).optional(),
			status: z.enum(INTENT_STATUSES).optional(),
			limit: z.number().int().min(1).max(200).optional(),
		}),
		loadMode: "essential",
		approval: "read",
		async execute(_id, params, _signal, _onUpdate, ctx) {
			return text(query(getStore(ctx.cwd), params));
		},
	});

	pi.registerTool({
		name: "artex_graph_digest",
		label: "ARTEX digest",
		description: "Show the latest ARTEX progress digest and node counts.",
		parameters: z.object({}),
		loadMode: "essential",
		approval: "read",
		async execute(_id, _params, _signal, _onUpdate, ctx) {
			return text(digest(getStore(ctx.cwd)));
		},
	});

	pi.registerTool({
		name: "artex_graph_submit",
		label: "ARTEX submit",
		description:
			"Add a node to the ARTEX graph. Planner: intent or digest. Worker: fact. Requires the run_token from your assignment.",
		parameters: z.object({
			run_token: z.string(),
			kind: z.enum(SUBMIT_KINDS),
			content: z.string().min(1).max(MAX_CONTENT),
			derived_from: z.array(z.string()).optional(),
		}),
		loadMode: "essential",
		approval: "write",
		async execute(_id, params, _signal, _onUpdate, ctx) {
			return text(submit(getStore(ctx.cwd), ctx.agent?.name, params));
		},
	});

	pi.registerTool({
		name: "artex_intent_finish",
		label: "ARTEX finish intent",
		description: "Worker only: mark your assigned intent done or failed with a summary. Call exactly once at the end.",
		parameters: z.object({
			run_token: z.string(),
			status: z.enum(["done", "failed"] as const),
			summary: z.string().min(1).max(MAX_CONTENT),
		}),
		loadMode: "essential",
		approval: "write",
		async execute(_id, params, _signal, _onUpdate, ctx) {
			return text(finishIntent(getStore(ctx.cwd), ctx.agent?.name, params));
		},
	});

	pi.registerTool({
		name: "artex_goal_resolve",
		label: "ARTEX resolve goal",
		description: "Planner only: close the goal as achieved (facts prove it) or blocked (no viable direction).",
		parameters: z.object({
			run_token: z.string(),
			status: z.enum(["achieved", "blocked"] as const),
			summary: z.string().min(1).max(MAX_CONTENT),
		}),
		loadMode: "essential",
		approval: "write",
		async execute(_id, params, _signal, _onUpdate, ctx) {
			return text(resolveGoal(getStore(ctx.cwd), ctx.agent?.name, params));
		},
	});
}
