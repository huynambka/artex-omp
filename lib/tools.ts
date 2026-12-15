import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import {
	ArtexError,
	type CommandKind,
	type GraphNode,
	type GraphStore,
	type IntentStatus,
	type NewEdge,
	type NodeKind,
	type Role,
	type Run,
} from "./store";
import { TranscriptReader, transcriptFile } from "./transcript";
import { lastMessage, matches, renderTrace, type TraceQuery, traceSteps } from "./worker-trace";

export const NODE_KINDS = ["goal", "intent", "fact", "hint", "digest"] as const;
export const INTENT_STATUSES = ["pending", "running", "done", "failed", "interrupted", "stopped"] as const;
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

/** The calling agent as the tools see it: omp's `ctx.agent`. */
export interface Caller {
	kind?: string;
	name?: string;
}

function intentOf(store: GraphStore, intentId: string): GraphNode {
	const node = store.getNode(intentId);
	if (!node || node.kind !== "intent" || node.goal_id !== store.getGoal()?.id) throw new ArtexError(`no intent ${intentId} in the current goal`);
	return node;
}

function latestWorkerRun(store: GraphStore, intentId: string): Run | undefined {
	return store.runsForIntent(intentId).filter(r => r.role === "worker").at(-1);
}

/** ARTEX get_worker_output: the intent's final conclusion, or its latest message while it still runs. */
export function workerOutput(store: GraphStore, cwd: string, reader: TranscriptReader, intentId: string): string {
	const intent = intentOf(store, intentId);
	const run = latestWorkerRun(store, intentId);
	const lines = [`intent ${intent.id} [${intent.status}]: ${intent.content}`];
	if (!run) return [...lines, "(no worker has run this intent yet)"].join("\n");
	const items = run.agent_id ? reader.read(transcriptFile(cwd, run.goal_id, run.agent_id)) : [];
	const runs = store.runsForIntent(intentId).length;
	lines.push(`worker ${run.agent_id ?? "(unknown)"} · ${run.status}${runs > 1 ? ` · run ${runs} of this intent` : ""}`);
	if (run.status === "active") lines.push("", "Latest message (still running):", lastMessage(items) ?? "(none yet)");
	else lines.push("", "Final output:", run.output?.trim() || lastMessage(items) || "(empty)");
	const facts = store.yieldsOf(intent.id);
	if (facts.length) lines.push("", "Facts written:", ...facts.map(f => `- ${f.id}: ${clip(f.content, 300)}`));
	return lines.join("\n");
}

/** ARTEX get_worker_trace over the intent's latest worker run. */
export function workerTrace(store: GraphStore, cwd: string, reader: TranscriptReader, intentId: string, query: TraceQuery): string {
	intentOf(store, intentId);
	const run = latestWorkerRun(store, intentId);
	if (!run?.agent_id) return "(no worker transcript for this intent yet)";
	return renderTrace(traceSteps(reader.read(transcriptFile(cwd, run.goal_id, run.agent_id))), query);
}

/** ARTEX search_all_worker_traces: matching step summaries across every worker run of the goal. */
export function workerSearch(store: GraphStore, cwd: string, reader: TranscriptReader, q: string, limit = 100): string {
	const goal = store.getGoal();
	if (!goal) return "ARTEX: no active goal.";
	const needle = q.trim();
	if (!needle) throw new ArtexError("q is required");
	const hits: string[] = [];
	for (const run of store.listRuns()) {
		if (run.role !== "worker" || !run.agent_id || !run.intent_id) continue;
		for (const step of traceSteps(reader.read(transcriptFile(cwd, goal.id, run.agent_id)))) {
			if (matches(step, needle)) hits.push(`intent ${run.intent_id} step ${step.id}: ${step.summary}`);
		}
	}
	const max = Math.min(Math.max(limit, 1), 500);
	if (hits.length === 0) return `(no worker step matches "${needle}")`;
	return [...hits.slice(0, max), ...(hits.length > max ? [`(${hits.length - max} more; raise limit)`] : [])].join("\n");
}

const COMMAND_TIMEOUT_MS = 10_000;
const COMMAND_POLL_MS = 150;

/**
 * Queue a kill/steer for the engine (it owns the workers; a tool may run in another session) and wait for
 * the outcome. Planner: needs its run_token. Main session: allowed directly. Workers and others: refused.
 */
export async function requestCommand(
	store: GraphStore,
	caller: Caller,
	kind: CommandKind,
	params: { intent_id: string; text: string; run_token?: string },
	signal?: AbortSignal,
): Promise<string> {
	let author: string;
	if (caller.kind === "main") author = "main";
	else if (roleOf(caller.name) === "planner") {
		if (!params.run_token) throw new ArtexError("run_token is required");
		requireRun(store, caller.name, params.run_token, "planner");
		author = "planner";
	} else throw new ArtexError(`only the planner or the main session may ${kind} work (agent: ${caller.name ?? "unknown"})`);
	if (store.getGoal()?.status !== "running") throw new ArtexError(`the goal is ${store.getGoal()?.status ?? "missing"}; nothing is running`);
	intentOf(store, params.intent_id);
	const text = params.text.trim();
	if (!text) throw new ArtexError(kind === "kill" ? "reason is required" : "message is required");
	const command = store.addCommand(kind, params.intent_id, text, author);
	const deadline = Date.now() + COMMAND_TIMEOUT_MS;
	while (Date.now() < deadline && !signal?.aborted) {
		const current = store.getCommand(command.id);
		if (!current) return "dropped: the goal was removed";
		if (current.done_at !== null && current.result !== "processing") return current.result ?? "done";
		await Bun.sleep(COMMAND_POLL_MS);
	}
	return "queued: the engine has not carried it out yet";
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

	const reader = new TranscriptReader();

	pi.registerTool({
		name: "artex_worker_output",
		label: "ARTEX worker output",
		description:
			"Final output of the worker that ran an intent (its latest message while it still runs), plus the facts it wrote. Use it to see how an intent ended before re-dispatching, killing or steering it.",
		parameters: z.object({ intent_id: z.string() }),
		loadMode: "essential",
		approval: "read",
		async execute(_id, params, _signal, _onUpdate, ctx) {
			return text(workerOutput(getStore(ctx.cwd), ctx.cwd, reader, params.intent_id));
		},
	});

	pi.registerTool({
		name: "artex_worker_trace",
		label: "ARTEX worker trace",
		description: [
			"The execution process of the worker on an intent (artex_worker_output gives only the conclusion). Thinking is excluded. Three usages:",
			"(1) intent_id only: one summary line per step (≤100 chars) with its step id;",
			"(2) intent_id + q: only the steps whose summary or full content matches q;",
			"(3) intent_id + step_ids: full content of those steps, at most 5 per call.",
			"Typical flow: find step ids with (1) or (2), then read them with (3).",
		].join("\n"),
		parameters: z.object({
			intent_id: z.string(),
			q: z.string().optional(),
			step_ids: z.array(z.number().int().min(1)).optional(),
			limit: z.number().int().min(1).max(500).optional(),
		}),
		loadMode: "essential",
		approval: "read",
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const { intent_id, ...query } = params;
			return text(workerTrace(getStore(ctx.cwd), ctx.cwd, reader, intent_id, query));
		},
	});

	pi.registerTool({
		name: "artex_worker_search",
		label: "ARTEX worker search",
		description:
			"Keyword search across the traces of every worker run in the goal. Use it when facts miss a raw detail (a path, value or error) an earlier worker saw. Returns matching step summaries with intent ids; read them with artex_worker_trace.",
		parameters: z.object({ q: z.string().min(1), limit: z.number().int().min(1).max(500).optional() }),
		loadMode: "essential",
		approval: "read",
		async execute(_id, params, _signal, _onUpdate, ctx) {
			return text(workerSearch(getStore(ctx.cwd), ctx.cwd, reader, params.q, params.limit));
		},
	});

	pi.registerTool({
		name: "artex_work_kill",
		label: "ARTEX kill work",
		description:
			"Planner or main session: stop a running (or cancel a pending) intent whose direction is wrong or no longer worth it. The intent becomes `stopped` and is not run again; a fact records who stopped it and why. Check it first with artex_worker_output or artex_worker_trace. The planner passes its run_token.",
		parameters: z.object({ intent_id: z.string(), reason: z.string().min(1).max(MAX_CONTENT), run_token: z.string().optional() }),
		loadMode: "essential",
		approval: "write",
		async execute(_id, params, signal, _onUpdate, ctx) {
			const out = await requestCommand(getStore(ctx.cwd), ctx.agent ?? {}, "kill", { ...params, text: params.reason }, signal);
			return text(out);
		},
	});

	pi.registerTool({
		name: "artex_work_steer",
		label: "ARTEX steer work",
		description:
			"Planner or main session: send a course correction into a running intent's worker without interrupting it or losing progress; it reads the message before its next action. For corrections within the intent ('stop doing X, focus on Y'); when the whole direction is wrong, use artex_work_kill and add a new intent instead. The planner passes its run_token.",
		parameters: z.object({ intent_id: z.string(), message: z.string().min(1).max(MAX_CONTENT), run_token: z.string().optional() }),
		loadMode: "essential",
		approval: "write",
		async execute(_id, params, signal, _onUpdate, ctx) {
			const out = await requestCommand(getStore(ctx.cwd), ctx.agent ?? {}, "steer", { ...params, text: params.message }, signal);
			return text(out);
		},
	});
}
