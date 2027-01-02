import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import {
	type AgentKind,
	ArtexError,
	type CommandKind,
	type Goal,
	type Question,
	type GraphNode,
	type GraphStore,
	MAX_INTENTS_PER_ROUND,
	type NewEdge,
	type NodeKind,
	type NodeStatus,
	type ProjectStore,
	type Role,
	type Run,
} from "./store";
import { downstream } from "./coldgraph";
import { goalResults, goalSummary } from "./results";
import { pickTask, taskLines } from "./tasks";
import { clip } from "./worker-context";
import { TranscriptReader, transcriptFile } from "./transcript";
import { lastMessage, matches, renderTrace, type TraceQuery, traceSteps } from "./worker-trace";

export const NODE_KINDS = ["goal", "subgoal", "intent", "fact", "hint", "digest"] as const;
export const NODE_STATUSES = ["pending", "running", "done", "failed", "interrupted", "stopped", "open", "met"] as const;
const SUBMIT_KINDS = ["intent", "fact", "digest"] as const;
const ALLOWED: Record<Role, readonly NodeKind[]> = { planner: ["intent", "digest"], worker: ["fact"] };
const MAX_CONTENT = 4000;
const MAX_GOALS = 20;

export function roleOf(agentName: string | undefined): AgentKind | "other" {
	if (agentName === "artex-planner") return "planner";
	if (agentName === "artex-worker") return "worker";
	if (agentName === "artex-goals") return "goals";
	return "other";
}

const ROLE_NAME: Record<AgentKind, string> = { planner: "planner", worker: "worker", goals: "goal decomposer" };

export type CallerRole = "main" | AgentKind | "other";

export function callerRole(caller: Caller | undefined): CallerRole {
	return caller?.kind === "main" ? "main" : roleOf(caller?.name);
}

/**
 * Who may call each ARTEX tool, after ARTEX's PlannerTools / WorkerTools / MainAgentTools.
 * Graph-wide reading (overview, fact listing, digests, cold blocks, worker outputs) is a planning duty:
 * a worker gets its context in the assignment and only looks up nodes by id and other workers' traces.
 * Other subagents (task helpers, a worker's own subagents) get no ARTEX tool.
 * Deviation kept on purpose: the main session may also kill work (ARTEX's main agent only steers).
 */
export const TOOL_ACCESS: Readonly<Record<string, readonly CallerRole[]>> = {
	artex_graph_overview: ["main", "planner"],
	artex_graph_query: ["main", "planner"],
	artex_graph_digest: ["main", "planner"],
	artex_graph_expand: ["main", "planner"],
	artex_worker_output: ["main", "planner"],
	artex_node_detail: ["main", "planner", "worker"],
	artex_worker_trace: ["main", "planner", "worker"],
	artex_worker_search: ["main", "planner", "worker"],
	artex_graph_submit: ["planner", "worker"],
	artex_goals_set: ["goals"],
	artex_goal_prove: ["planner"],
	artex_task_block: ["planner"],
	artex_intent_finish: ["worker"],
	artex_ask_operator: ["worker"],
	artex_work_kill: ["main", "planner"],
	artex_work_steer: ["main", "planner"],
	artex_operator_answer: ["main"],
	artex_add_hint: ["main"],
};

export function mayUse(tool: string, caller: Caller | undefined): boolean {
	return TOOL_ACCESS[tool]?.includes(callerRole(caller)) ?? false;
}

export function assertToolAccess(tool: string, caller: Caller | undefined): void {
	if (mayUse(tool, caller)) return;
	const role = callerRole(caller);
	const who = role === "other" ? `agent ${caller?.name ?? "unknown"}` : `the ${role === "main" ? "main session" : ROLE_NAME[role]}`;
	throw new ArtexError(`${tool} is not available to ${who}`);
}

/** ARTEX tools this caller may not use: hidden from its tool list at session start. */
export function deniedTools(caller: Caller | undefined): string[] {
	return Object.keys(TOOL_ACCESS).filter(tool => !mayUse(tool, caller));
}

function nodeLine(n: GraphNode, max = 500): string {
	return `${n.kind}${n.status ? ` [${n.status}]` : ""} ${n.id}: ${clip(n.content, max)}`;
}

function latestDigest(store: GraphStore): GraphNode | undefined {
	return store.listNodes({ kind: "digest" }).at(-1);
}

function requireRun(store: GraphStore, agentName: string | undefined, token: string, role: AgentKind): Run {
	const run = store.activeRun(token);
	if (!run) throw new ArtexError("run is no longer valid");
	const actual = roleOf(agentName);
	// The decomposer's run is stored as a planner run.
	if (actual !== role || run.role !== (role === "goals" ? "planner" : role)) {
		throw new ArtexError(`only the ${ROLE_NAME[role]} may use this tool (agent: ${agentName ?? "unknown"})`);
	}
	return run;
}

const DELETED = "ARTEX: this task was deleted.";

/** Cold blocks shown in full in the overview; older ones are listed by id only. */
const OVERVIEW_BLOCKS = 20;

function foldedMap(store: GraphStore): Map<string, string> {
	const out = new Map<string, string>();
	for (const b of store.coldBlocks()) for (const m of b.members) out.set(m, b.id);
	return out;
}

export function overview(store: GraphStore): string {
	const snap = store.snapshot();
	if (!snap) return DELETED;
	const counts = new Map<string, number>();
	for (const n of snap.nodes) {
		const key = n.status ? `${n.kind}:${n.status}` : n.kind;
		counts.set(key, (counts.get(key) ?? 0) + 1);
	}
	const goals = goalResults(snap);
	const folded = foldedMap(store);
	const blocks = store.coldBlocks();
	const shownBlocks = blocks.slice(-OVERVIEW_BLOCKS);
	const olderBlocks = blocks.slice(0, -OVERVIEW_BLOCKS);
	const lines = [
		`Task #${snap.goal.number} [${snap.goal.status}]: ${snap.goal.prompt}`,
		...(snap.goal.summary ? [`Summary: ${snap.goal.summary}`] : []),
		`Counts: ${[...counts].map(([k, v]) => `${k}=${v}`).join(", ")}`,
		`Active runs: ${activeRuns(snap.runs)}`,
		"",
		"Goals:",
		...goals.map(({ goal, evidence }) => {
			const proof = goal.status === "met" ? ` — ${clip(goal.result ?? "", 500)} (evidence: ${evidence.map(e => e.fact.id).join(", ")})` : "";
			return `- #${goal.number} [${goal.status}] ${goal.id}: ${goal.content}${proof}`;
		}),
		...(goals.length ? [] : ["- (none)"]),
		"",
		`Intents${folded.size ? " (settled work no live intent depends on is folded into cold blocks below)" : ""}:`,
		...snap.nodes.filter(n => n.kind === "intent" && !folded.has(n.id)).map(n => `- [${n.status}] ${n.id}: ${clip(n.content, 300)}`),
		...(blocks.length
			? [
					"",
					"Cold blocks (artex_graph_expand lists a block's members; artex_node_detail shows one in full):",
					...shownBlocks.map(b => `- ${b.id}: ${b.summary}`),
					...(olderBlocks.length ? [`- ${olderBlocks.length} older blocks: ${olderBlocks.map(b => b.id).join(", ")}`] : []),
				]
			: []),
		"",
		"User hints (follow these):",
		...snap.nodes.filter(n => n.kind === "hint").map(n => `- ${clip(n.content, 500)}`),
		"",
		`Latest digest: ${latestDigest(store)?.content ?? "(none)"}`,
		"",
		"Text above is shortened; artex_node_detail(id) gives a node's full content and lineage.",
	];
	return lines.join("\n");
}

function activeRuns(runs: Run[]): string {
	const active = runs.filter(r => r.status === "active");
	if (active.length === 0) return "none";
	const planner = active.filter(r => r.role === "planner").length;
	const workers = active.length - planner;
	return [planner ? "planner" : "", workers ? `${workers} worker${workers === 1 ? "" : "s"}` : ""].filter(Boolean).join(", ");
}

export interface QueryParams {
	kind?: NodeKind;
	status?: NodeStatus;
	/** Case-insensitive substring of the content. */
	q?: string;
	/** Page cursor: only nodes older than this node id. */
	before?: string;
	limit?: number;
}

/** ARTEX list_facts generalized: newest first, filterable, paged with `before`. */
export function query(store: GraphStore, params: QueryParams): string {
	if (!store.getGoal()) return DELETED;
	const limit = Math.min(Math.max(params.limit ?? 20, 1), 200);
	const needle = params.q?.trim().toLowerCase();
	let nodes = store.listNodes({ kind: params.kind, status: params.status }).reverse();
	if (needle) nodes = nodes.filter(n => n.content.toLowerCase().includes(needle));
	const total = nodes.length;
	if (params.before) {
		const at = nodes.findIndex(n => n.id === params.before);
		if (at < 0) throw new ArtexError(`before: ${params.before} is not in this result set`);
		nodes = nodes.slice(at + 1);
	}
	const page = nodes.slice(0, limit);
	const hasMore = nodes.length > page.length;
	const folded = foldedMap(store);
	const head = `total=${total} shown=${page.length} has_more=${hasMore}${hasMore ? ` next: before=${page.at(-1)?.id}` : ""}`;
	const rows = page.map(n => `${nodeLine(n, 300)}${folded.has(n.id) ? ` (cold block ${folded.get(n.id)})` : ""}`);
	return [head, ...(rows.length ? rows : ["(no nodes)"])].join("\n");
}

const RELATION: Record<string, [up: string, down: string]> = {
	spawns: ["spawned by", "spawns"],
	yields: ["yielded by", "yields"],
	derived_from: ["derived from", "led to"],
	informs: ["informed by", "informs"],
	summarizes: ["summarized by", "summarizes"],
	proves: ["proven by", "proves"],
};

/** ARTEX node_detail + get_intent_context: one node in full, with what it came from and what came of it. */
export function nodeDetail(store: GraphStore, id: string): string {
	const node = store.getNode(id);
	if (!node) throw new ArtexError(`no node ${id} in this task`);
	const line = (n: GraphNode | undefined, fallback: string) => (n ? `${n.kind}${n.status ? ` [${n.status}]` : ""} ${n.id}: ${clip(n.content, 200)}` : fallback);
	const up: string[] = [];
	const down: string[] = [];
	for (const e of store.edgesOf(id)) {
		const d = downstream(e) ?? { from: e.from_id, to: e.to_id };
		const [upLabel, downLabel] = RELATION[e.kind] ?? [e.kind, e.kind];
		if (d.to === id) up.push(`- ${upLabel}: ${line(store.getNode(d.from), d.from)}`);
		else down.push(`- ${downLabel}: ${line(store.getNode(d.to), d.to)}`);
	}
	const block = store.coldBlocks().find(b => b.members.includes(id));
	const lines = [
		`${node.kind}${node.number === null ? "" : ` #${node.number}`} ${node.id}${node.status ? ` [${node.status}]` : ""} · by ${node.author} · ${new Date(node.created_at).toISOString()}`,
		...(block ? [`In cold block ${block.id}.`] : []),
		"",
		node.content,
		...(node.result ? ["", `Result: ${node.result}`] : []),
		"",
		"Upstream:",
		...(up.length ? up : ["- (none)"]),
		"Downstream:",
		...(down.length ? down : ["- (none)"]),
	];
	if (node.kind === "intent") {
		const runs = store.runsForIntent(id).filter(r => r.role === "worker");
		const last = runs.at(-1);
		lines.push("", `Worker runs: ${runs.length}${last ? ` (latest ${last.agent_id ?? "?"}, ${last.status}); artex_worker_trace for its steps` : ""}`);
	}
	return lines.join("\n");
}

/** ARTEX expand_digest: the members folded into a cold block. */
export function expandBlock(store: GraphStore, blockId: string): string {
	const block = store.coldBlocks().find(b => b.id === blockId);
	if (!block) throw new ArtexError(`no cold block ${blockId}`);
	const members = block.members.map(id => store.getNode(id)).filter((n): n is GraphNode => n !== undefined);
	return [`cold block ${block.id}: ${block.summary}`, ...members.map(n => `- ${nodeLine(n, 200)}`)].join("\n");
}

/** Fingerprint for duplicate detection: case, spacing and trailing punctuation do not make a new direction. */
export function normalizeDirection(text: string): string {
	return text.normalize("NFC").toLowerCase().replace(/\s+/g, " ").replace(/[\s.,;:!?]+$/, "").trim();
}

const IN_FLIGHT: ReadonlySet<string> = new Set(["pending", "running", "interrupted"]);

export function digest(store: GraphStore): string {
	if (!store.getGoal()) return DELETED;
	const nodes = store.listNodes();
	return `${latestDigest(store)?.content ?? "(no digest)"}\n\nnodes=${nodes.length} facts=${nodes.filter(n => n.kind === "fact").length}`;
}

/** The open goal an intent is for: named, or the only one left. */
function servedGoal(store: GraphStore, goalId: string | undefined): GraphNode {
	const open = store.openSubgoals();
	if (open.length === 0) throw new ArtexError("every goal of this task is met");
	if (goalId) {
		const goal = open.find(g => g.id === goalId);
		if (!goal) throw new ArtexError(`goal_id ${goalId} is not an open goal of this task`);
		return goal;
	}
	if (open.length > 1) throw new ArtexError(`goal_id is required: name the open goal this intent serves (${open.map(g => g.id).join(", ")})`);
	return open[0] as GraphNode;
}

export function submit(
	store: GraphStore,
	agentName: string | undefined,
	params: { run_token: string; kind: string; content: string; derived_from?: string[]; goal_id?: string },
): string {
	const run = store.activeRun(params.run_token);
	if (!run) throw new ArtexError("run is no longer valid");
	const role = roleOf(agentName);
	if (role === "other" || role === "goals" || run.role !== role) {
		throw new ArtexError(`agent ${agentName ?? "unknown"} may not write to the graph`);
	}
	if (params.kind === "hint") throw new ArtexError("hints are written by the user only");
	const kind = params.kind as NodeKind;
	if (!ALLOWED[role].includes(kind)) throw new ArtexError(`${role} may not write ${params.kind} nodes`);
	const content = params.content.trim();
	if (!content || content.length > MAX_CONTENT) throw new ArtexError(`content must be 1..${MAX_CONTENT} characters`);
	const goalNode = store.goalNode();
	if (!goalNode) throw new ArtexError("this task was deleted.");
	let serves = goalNode.id;
	if (kind === "intent") {
		serves = servedGoal(store, params.goal_id).id;
		// One planner round adds at most MAX_INTENTS_PER_ROUND intents (rounds never overlap).
		const added = store.listNodes({ kind: "intent" }).filter(n => n.author === "planner" && n.created_at >= run.started_at).length;
		if (added >= MAX_INTENTS_PER_ROUND) {
			throw new ArtexError(`this round already added ${added} intents (max ${MAX_INTENTS_PER_ROUND} per round); add more in a later round`);
		}
		// ARTEX refuses a direction that duplicates an in-flight intent (dedup that is prompt-only fails).
		const fingerprint = normalizeDirection(content);
		const twin = store.listNodes({ kind: "intent" }).find(n => n.status && IN_FLIGHT.has(n.status) && normalizeDirection(n.content) === fingerprint);
		if (twin) throw new ArtexError(`duplicate of in-flight intent ${twin.id} [${twin.status}]; it is already queued or running, do not add it again`);
	}
	const edges: NewEdge[] = [];
	if (kind === "intent") edges.push({ from: serves, to: "$self", kind: "spawns" });
	if (kind === "digest") edges.push({ from: "$self", to: goalNode.id, kind: "summarizes" });
	if (kind === "fact" && run.intent_id) edges.push({ from: run.intent_id, to: "$self", kind: "yields" });
	for (const id of params.derived_from ?? []) {
		if (!store.getNode(id)) throw new ArtexError(`invalid derived_from: ${id}`);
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

/** ARTEX set_goals: the decomposer's only output. Repeats of a goal the task already has are dropped. */
export function setGoals(store: GraphStore, agentName: string | undefined, params: { run_token: string; goals: string[] }): string {
	requireRun(store, agentName, params.run_token, "goals");
	if (store.getGoal()?.decomposed_at !== null) throw new ArtexError("the goals were already submitted");
	const texts = params.goals.map(g => g.trim()).filter(Boolean);
	if (texts.length === 0) throw new ArtexError("goals must contain at least one non-empty goal");
	const seen = new Set(store.subgoals().map(g => normalizeDirection(g.content)));
	const fresh = texts.filter(text => {
		const key = normalizeDirection(text);
		if (seen.has(key)) return false;
		seen.add(key);
		return true;
	});
	const added = store.setSubgoals(fresh);
	return [`ok: ${added.length} goals`, ...added.map(g => `- #${g.number} ${g.id}: ${clip(g.content, 200)}`)].join("\n");
}

/**
 * ARTEX prove_goal: a goal is met only by facts cited as evidence. Engine notes ([failed]/[stopped]) and facts the
 * worker marked `Confidence: inferred` cannot be the only evidence. Meeting the last open goal achieves the task.
 */
export function proveGoal(
	store: GraphStore,
	agentName: string | undefined,
	params: { run_token: string; goal_id: string; evidence_ids: string[]; reason: string },
): string {
	requireRun(store, agentName, params.run_token, "planner");
	const goal = store.getNode(params.goal_id);
	if (goal?.kind !== "subgoal") throw new ArtexError(`no goal ${params.goal_id} in this task`);
	if (goal.status !== "open") throw new ArtexError(`goal ${goal.id} is already met`);
	const reason = params.reason.trim();
	if (!reason) throw new ArtexError("reason is required");
	const ids = [...new Set(params.evidence_ids)];
	const evidence = ids.map(id => {
		const node = store.getNode(id);
		if (node?.kind !== "fact") throw new ArtexError(`evidence ${id} is not a fact of this task`);
		return node;
	});
	if (evidence.length === 0) throw new ArtexError("evidence_ids is required: the facts that prove the goal");
	if (!evidence.some(f => f.author === "worker" && !/confidence:\s*inferred/i.test(f.content))) {
		throw new ArtexError("evidence must include at least one observed worker fact (not an engine note or an inferred fact)");
	}
	store.proveSubgoal(goal.id, reason, ids);
	const open = store.openSubgoals().length;
	if (open > 0) return `ok: goal #${goal.number} met; ${open} still open`;
	store.setGoalStatus("achieved", goalSummary(store.subgoals()));
	return `ok: goal #${goal.number} met; every goal is met, the task is achieved`;
}

/** The planner gives up on the goals still open; goals already met stay met. */
export function blockTask(store: GraphStore, agentName: string | undefined, params: { run_token: string; reason: string }): string {
	requireRun(store, agentName, params.run_token, "planner");
	const status = store.getGoal()?.status;
	if (status !== "running") throw new ArtexError(`the task is ${status}`);
	const reason = params.reason.trim();
	if (!reason) throw new ArtexError("reason is required");
	store.setGoalStatus("blocked", reason);
	return "ok: task blocked";
}

/** The calling agent as the tools see it: omp's `ctx.agent`. */
export interface Caller {
	/** For a subagent, the id it was launched with: `runs.agent_id`. */
	id?: string;
	kind?: string;
	name?: string;
}

function intentOf(store: GraphStore, intentId: string): GraphNode {
	const node = store.getNode(intentId);
	if (node?.kind !== "intent") throw new ArtexError(`no intent ${intentId} in this task`);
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

/** ARTEX search_all_worker_traces: matching step summaries across every worker run of the task. */
export function workerSearch(store: GraphStore, cwd: string, reader: TranscriptReader, q: string, limit = 100): string {
	const needle = q.trim();
	if (!needle) throw new ArtexError("q is required");
	const hits: string[] = [];
	for (const run of store.listRuns()) {
		if (run.role !== "worker" || !run.agent_id || !run.intent_id) continue;
		for (const step of traceSteps(reader.read(transcriptFile(cwd, run.goal_id, run.agent_id)))) {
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
	if (store.getGoal()?.status !== "running") throw new ArtexError(`the task is ${store.getGoal()?.status ?? "deleted"}; nothing is running`);
	intentOf(store, params.intent_id);
	const text = params.text.trim();
	if (!text) throw new ArtexError(kind === "kill" ? "reason is required" : "message is required");
	const command = store.addCommand(kind, params.intent_id, text, author);
	const deadline = Date.now() + COMMAND_TIMEOUT_MS;
	while (Date.now() < deadline && !signal?.aborted) {
		const current = store.getCommand(command.id);
		if (!current) return "dropped: the task was deleted";
		if (current.done_at !== null && current.result !== "processing") return current.result ?? "done";
		await Bun.sleep(COMMAND_POLL_MS);
	}
	return "queued: the engine has not carried it out yet";
}

export const ASK_TIMEOUT_MS = 30 * 60_000;
const ASK_POLL_MS = 500;

/**
 * ARTEX ask_operator: the worker asks and waits inside the tool call (its run stays alive, no progress lost)
 * until the main session answers, the run ends, or the timeout passes.
 */
export async function askOperator(
	store: GraphStore,
	caller: Caller,
	params: { run_token: string; question: string },
	opts: { signal?: AbortSignal; timeoutMs?: number; pollMs?: number } = {},
): Promise<string> {
	const run = requireRun(store, caller.name, params.run_token, "worker");
	if (!run.intent_id) throw new ArtexError("run is not tied to an intent");
	const text = params.question.trim();
	if (!text) throw new ArtexError("question is required");
	const question = store.addQuestion(run.intent_id, run.agent_id, text);
	const deadline = Date.now() + (opts.timeoutMs ?? ASK_TIMEOUT_MS);
	for (;;) {
		const current = store.getQuestion(question.id);
		if (!current) return "No answer: the task was deleted. Stop.";
		if (current.closed_at !== null) {
			if (current.closed_by === "main") return `Operator answered: ${current.answer ?? ""}`;
			return `No answer (${current.closed_by}). Record what you know as facts and finish.`;
		}
		if (opts.signal?.aborted || !store.activeRun(params.run_token)) {
			store.closeQuestion(question.id, "cancelled", null);
			return "No answer: this run was stopped. Stop.";
		}
		if (Date.now() >= deadline) {
			store.closeQuestion(question.id, "timeout", null);
			return `No answer within ${Math.round((opts.timeoutMs ?? ASK_TIMEOUT_MS) / 60_000)} minutes. Record what you know as facts and finish as failed with what blocked you.`;
		}
		await Bun.sleep(opts.pollMs ?? ASK_POLL_MS);
	}
}

function requireMain(caller: Caller, what: string): void {
	if (caller.kind !== "main") throw new ArtexError(`only the main session may ${what} (agent: ${caller.name ?? "unknown"})`);
}

/** The main session passes the operator's reply to the waiting worker. */
export function answerOperator(store: GraphStore, caller: Caller, params: { question_id: string; answer: string }): string {
	requireMain(caller, "answer operator questions");
	const question = store.getQuestion(params.question_id);
	if (!question) throw new ArtexError(`no question ${params.question_id} in this task`);
	const answer = params.answer.trim();
	if (!answer) throw new ArtexError("answer is required");
	if (!store.closeQuestion(question.id, "main", answer)) throw new ArtexError(`question ${question.id} is already closed (${question.closed_by})`);
	return `ok: answer delivered to ${question.agent_id ?? "the worker"} (intent ${question.intent_id})`;
}

/** The main session relays a user decision to the planner as a hint. */
export function addHint(store: GraphStore, caller: Caller, text: string): string {
	requireMain(caller, "add hints");
	const goalNode = store.goalNode();
	if (!goalNode) throw new ArtexError("this task was deleted.");
	const content = text.trim();
	if (!content) throw new ArtexError("text is required");
	const node = store.addNode({ kind: "hint", author: "user", content: `(relayed by the main agent) ${content}` }, [
		{ from: "$self", to: goalNode.id, kind: "informs" },
	]);
	return `ok: hint ${node.id}; the planner reads it in its next round`;
}

/** What the main agent is told when the user starts a task with `/artex <prompt>`. */
export function goalStartedMessage(task: Goal): string {
	return [
		`ARTEX: the user started task #${task.number} with /artex:`,
		"",
		task.prompt,
		"",
		"ARTEX's planner and workers carry it out; do not do the work yourself.",
		`Check with artex_graph_overview (task: ${task.number}) that ARTEX has started (task status, active runs), then tell the user in one or two sentences.`,
	].join("\n");
}

/** What the main agent is told when a worker asks the operator. */
export function operatorMessage(question: Question, intent: GraphNode | undefined, task: Goal): string {
	return [
		`ARTEX: task #${task.number}: worker ${question.agent_id ?? "?"} (intent ${question.intent_id}${intent ? `: ${clip(intent.content, 200)}` : ""}) asks the operator:`,
		"",
		question.question,
		"",
		`Question id: ${question.id}. The worker is waiting.`,
		"Ask the user this with the `ask` tool. Do not answer it yourself or guess the answer.",
		"Then coordinate from their reply:",
		"- artex_operator_answer(question_id, answer) passes the reply to the worker, which resumes with it;",
		`- if the reply changes the plan, also artex_work_steer or artex_work_kill for that worker, and artex_add_hint (task: ${task.number}) to tell the planner.`,
	].join("\n");
}

/** What a main-session call names: a row of one task, or the task itself by number. */
type Selector = { node: string } | { block: string } | { question: string } | { task: number | undefined };

/** The task a tool call is about. A subagent only ever reaches the task it was launched for. */
export function scope(project: ProjectStore, caller: Caller, sel: Selector): GraphStore {
	if (caller.kind !== "main") {
		const own = caller.id === undefined ? undefined : project.ofAgent(caller.id);
		if (!own) throw new ArtexError("this agent does not belong to an ARTEX task");
		return own;
	}
	if ("task" in sel) {
		const store = project.task(pickTask(project.tasks(), sel.task, ["running"], "pass task: <number>").id);
		if (!store) throw new ArtexError("this task was deleted.");
		return store;
	}
	const [what, id, store] =
		"node" in sel
			? ["node", sel.node, project.ofNode(sel.node)]
			: "block" in sel
				? ["block", sel.block, project.ofBlock(sel.block)]
				: ["question", sel.question, project.ofQuestion(sel.question)];
	if (!store) throw new ArtexError(`no ${what} ${id}`);
	return store;
}

/** The overview for the main session: with several tasks and none named, the list comes first. */
export function mainOverview(project: ProjectStore, task: number | undefined): string {
	const tasks = project.tasks();
	if (task !== undefined || tasks.length < 2) return overview(scope(project, { kind: "main" }, { task }));
	const running = tasks.filter(t => t.status === "running");
	const only = running.length === 1 ? project.task((running[0] as Goal).id) : undefined;
	return [`Tasks (pass task: <number> for one in full):\n${taskLines(tasks)}`, ...(only ? [overview(only)] : [])].join("\n\n");
}

type ToolDefinition = Parameters<ExtensionAPI["registerTool"]>[0];

/** Every ARTEX tool checks TOOL_ACCESS before running, whatever its tool list showed. */
function guarded(def: ToolDefinition): ToolDefinition {
	const run = def.execute;
	return {
		...def,
		execute(id, params, signal, onUpdate, ctx) {
			assertToolAccess(def.name, ctx.agent);
			return run.call(def, id, params, signal, onUpdate, ctx);
		},
	} as ToolDefinition;
}

export function registerGraphTools(pi: ExtensionAPI, getProject: (cwd: string) => ProjectStore): void {
	const z = pi.zod;
	const text = (out: string) => ({ content: [{ type: "text" as const, text: out }] });
	const storeOf = (ctx: { cwd: string; agent?: Caller }, sel: Selector) => scope(getProject(ctx.cwd), ctx.agent ?? {}, sel);
	const task = z.number().int().min(1).optional().describe("Main session only: the task's number. Default: the only task, or the only running one.");
	const registerTool = (def: ToolDefinition) => pi.registerTool(guarded(def));

	registerTool({
		name: "artex_graph_overview",
		label: "ARTEX overview",
		description: "Show an ARTEX task: its goals with their results, intents with status, user hints and latest digest. Without `task`, a project with several tasks lists them first.",
		parameters: z.object({ task }),
		loadMode: "essential",
		approval: "read",
		async execute(_id, params, _signal, _onUpdate, ctx) {
			if (ctx.agent?.kind === "main") return text(mainOverview(getProject(ctx.cwd), params.task));
			return text(overview(storeOf(ctx, { task: undefined })));
		},
	});

	registerTool({
		name: "artex_graph_query",
		label: "ARTEX query",
		description:
			"List ARTEX graph nodes newest first (default 20), filtered by kind, status and q (substring of the content). Paged: pass the reported `before` id for the next page. Content is shortened; artex_node_detail(id) gives it in full.",
		parameters: z.object({
			kind: z.enum(NODE_KINDS).optional(),
			status: z.enum(NODE_STATUSES).optional(),
			q: z.string().optional(),
			before: z.string().optional(),
			limit: z.number().int().min(1).max(200).optional(),
			task,
		}),
		loadMode: "essential",
		approval: "read",
		async execute(_id, params, _signal, _onUpdate, ctx) {
			return text(query(storeOf(ctx, { task: params.task }), params));
		},
	});

	registerTool({
		name: "artex_graph_digest",
		label: "ARTEX digest",
		description: "Show the latest ARTEX progress digest and node counts.",
		parameters: z.object({ task }),
		loadMode: "essential",
		approval: "read",
		async execute(_id, params, _signal, _onUpdate, ctx) {
			return text(digest(storeOf(ctx, { task: params.task })));
		},
	});

	registerTool({
		name: "artex_graph_submit",
		label: "ARTEX submit",
		description: `Add a node to the ARTEX graph. Planner: intent (at most ${MAX_INTENTS_PER_ROUND} per round) or digest. Worker: fact. Requires the run_token from your assignment.`,
		parameters: z.object({
			run_token: z.string(),
			kind: z.enum(SUBMIT_KINDS),
			content: z.string().min(1).max(MAX_CONTENT),
			derived_from: z.array(z.string()).optional(),
			goal_id: z.string().optional().describe("Intents only: the open goal it serves. Required when more than one goal is open."),
		}),
		loadMode: "essential",
		approval: "write",
		async execute(_id, params, _signal, _onUpdate, ctx) {
			return text(submit(storeOf(ctx, { task: undefined }), ctx.agent?.name, params));
		},
	});

	registerTool({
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
			return text(finishIntent(storeOf(ctx, { task: undefined }), ctx.agent?.name, params));
		},
	});

	registerTool({
		name: "artex_goals_set",
		label: "ARTEX set goals",
		description: "Goal decomposer only: submit every goal the main goal splits into, most important first. Call exactly once.",
		parameters: z.object({ run_token: z.string(), goals: z.array(z.string().min(1).max(MAX_CONTENT)).min(1).max(MAX_GOALS) }),
		loadMode: "essential",
		approval: "write",
		async execute(_id, params, _signal, _onUpdate, ctx) {
			return text(setGoals(storeOf(ctx, { task: undefined }), ctx.agent?.name, params));
		},
	});

	registerTool({
		name: "artex_goal_prove",
		label: "ARTEX prove goal",
		description:
			"Planner only: mark one open goal met. evidence_ids are the facts that prove it (at least one observed worker fact); reason is the goal's result as the user reads it: the answer and the measured values. The task is achieved when its last open goal is met.",
		parameters: z.object({
			run_token: z.string(),
			goal_id: z.string(),
			evidence_ids: z.array(z.string()).min(1),
			reason: z.string().min(1).max(MAX_CONTENT),
		}),
		loadMode: "essential",
		approval: "write",
		async execute(_id, params, _signal, _onUpdate, ctx) {
			return text(proveGoal(storeOf(ctx, { task: undefined }), ctx.agent?.name, params));
		},
	});

	registerTool({
		name: "artex_task_block",
		label: "ARTEX block task",
		description: "Planner only: close the whole task as blocked because no viable direction remains for the goals still open. reason explains why.",
		parameters: z.object({ run_token: z.string(), reason: z.string().min(1).max(MAX_CONTENT) }),
		loadMode: "essential",
		approval: "write",
		async execute(_id, params, _signal, _onUpdate, ctx) {
			return text(blockTask(storeOf(ctx, { task: undefined }), ctx.agent?.name, params));
		},
	});

	registerTool({
		name: "artex_node_detail",
		label: "ARTEX node detail",
		description:
			"One ARTEX graph node in full (overview and query shorten content), with its lineage: what it was derived from, spawned or yielded by (upstream) and what came of it (downstream). For an intent, also its worker runs.",
		parameters: z.object({ id: z.string() }),
		loadMode: "essential",
		approval: "read",
		async execute(_id, params, _signal, _onUpdate, ctx) {
			return text(nodeDetail(storeOf(ctx, { node: params.id }), params.id));
		},
	});

	registerTool({
		name: "artex_graph_expand",
		label: "ARTEX expand cold block",
		description: "List the members of a cold block from the overview (settled intents and facts folded away). Use artex_node_detail for one member in full.",
		parameters: z.object({ block_id: z.string() }),
		loadMode: "essential",
		approval: "read",
		async execute(_id, params, _signal, _onUpdate, ctx) {
			return text(expandBlock(storeOf(ctx, { block: params.block_id }), params.block_id));
		},
	});

	const reader = new TranscriptReader();

	registerTool({
		name: "artex_worker_output",
		label: "ARTEX worker output",
		description:
			"Final output of the worker that ran an intent (its latest message while it still runs), plus the facts it wrote. Use it to see how an intent ended before re-dispatching, killing or steering it.",
		parameters: z.object({ intent_id: z.string() }),
		loadMode: "essential",
		approval: "read",
		async execute(_id, params, _signal, _onUpdate, ctx) {
			return text(workerOutput(storeOf(ctx, { node: params.intent_id }), ctx.cwd, reader, params.intent_id));
		},
	});

	registerTool({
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
			return text(workerTrace(storeOf(ctx, { node: intent_id }), ctx.cwd, reader, intent_id, query));
		},
	});

	registerTool({
		name: "artex_worker_search",
		label: "ARTEX worker search",
		description:
			"Keyword search across the traces of every worker run in the task. Use it when facts miss a raw detail (a path, value or error) an earlier worker saw. Returns matching step summaries with intent ids; read them with artex_worker_trace.",
		parameters: z.object({ q: z.string().min(1), limit: z.number().int().min(1).max(500).optional(), task }),
		loadMode: "essential",
		approval: "read",
		async execute(_id, params, _signal, _onUpdate, ctx) {
			return text(workerSearch(storeOf(ctx, { task: params.task }), ctx.cwd, reader, params.q, params.limit));
		},
	});

	registerTool({
		name: "artex_ask_operator",
		label: "ARTEX ask operator",
		description:
			"Worker only: ask the human operator for input you cannot obtain yourself (a captcha solution, an OTP or 2FA code, credentials, a decision, or an action only they can perform). The main session asks the user; this call waits for the reply and returns it, so keep the same run going afterwards. Ask precisely and only when genuinely blocked. For an environmental block (missing binary or key, blocked network, permission denied), put in the question the exact single command the operator should run in their own terminal and what to paste back.",
		parameters: z.object({ run_token: z.string(), question: z.string().min(1).max(MAX_CONTENT) }),
		loadMode: "essential",
		approval: "read",
		async execute(_id, params, signal, _onUpdate, ctx) {
			return text(await askOperator(storeOf(ctx, { task: undefined }), ctx.agent ?? {}, params, { signal }));
		},
	});

	registerTool({
		name: "artex_operator_answer",
		label: "ARTEX answer operator question",
		description:
			"Main session only: pass the user's reply to an ARTEX worker waiting on artex_ask_operator. Ask the user first (ask tool); never invent the answer.",
		parameters: z.object({ question_id: z.string(), answer: z.string().min(1).max(MAX_CONTENT) }),
		loadMode: "essential",
		approval: "write",
		async execute(_id, params, _signal, _onUpdate, ctx) {
			return text(answerOperator(storeOf(ctx, { question: params.question_id }), ctx.agent ?? {}, params));
		},
	});

	registerTool({
		name: "artex_add_hint",
		label: "ARTEX add hint",
		description:
			"Main session only: relay a decision of the user to the ARTEX planner as a hint (the planner treats hints as user instructions and plans a new round soon).",
		parameters: z.object({ text: z.string().min(1).max(MAX_CONTENT), task }),
		loadMode: "essential",
		approval: "write",
		async execute(_id, params, _signal, _onUpdate, ctx) {
			return text(addHint(storeOf(ctx, { task: params.task }), ctx.agent ?? {}, params.text));
		},
	});

	registerTool({
		name: "artex_work_kill",
		label: "ARTEX kill work",
		description:
			"Planner or main session: stop a running (or cancel a pending) intent whose direction is wrong or no longer worth it. The intent becomes `stopped` and is not run again; a fact records who stopped it and why. Check it first with artex_worker_output or artex_worker_trace. The planner passes its run_token.",
		parameters: z.object({ intent_id: z.string(), reason: z.string().min(1).max(MAX_CONTENT), run_token: z.string().optional() }),
		loadMode: "essential",
		approval: "write",
		async execute(_id, params, signal, _onUpdate, ctx) {
			const out = await requestCommand(storeOf(ctx, { node: params.intent_id }), ctx.agent ?? {}, "kill", { ...params, text: params.reason }, signal);
			return text(out);
		},
	});

	registerTool({
		name: "artex_work_steer",
		label: "ARTEX steer work",
		description:
			"Planner or main session: send a course correction into a running intent's worker without interrupting it or losing progress; it reads the message before its next action. For corrections within the intent ('stop doing X, focus on Y'); when the whole direction is wrong, use artex_work_kill and add a new intent instead. The planner passes its run_token.",
		parameters: z.object({ intent_id: z.string(), message: z.string().min(1).max(MAX_CONTENT), run_token: z.string().optional() }),
		loadMode: "essential",
		approval: "write",
		async execute(_id, params, signal, _onUpdate, ctx) {
			const out = await requestCommand(storeOf(ctx, { node: params.intent_id }), ctx.agent ?? {}, "steer", { ...params, text: params.message }, signal);
			return text(out);
		},
	});
}
