import { Database } from "bun:sqlite";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

export type GoalStatus = "running" | "stopped" | "interrupted" | "achieved" | "blocked";
export type NodeKind = "goal" | "subgoal" | "intent" | "fact" | "hint" | "digest";
export type IntentStatus = "pending" | "running" | "done" | "failed" | "interrupted" | "stopped";
/** `open` and `met` belong to goals (`subgoal` nodes), the rest to intents. */
export type NodeStatus = IntentStatus | "open" | "met";
export type Author = "user" | "planner" | "worker" | "engine";
export type EdgeKind = "spawns" | "yields" | "derived_from" | "informs" | "summarizes" | "proves";
export type Role = "planner" | "worker";
/** Agents the engine launches. The decomposer's run is recorded as a planner run (round 0), as in ARTEX. */
export type AgentKind = Role | "goals";

/** One task: the user's main goal and how far it is. Its smaller goals are `subgoal` nodes. */
export interface Goal {
	id: string;
	/** What the user calls it: `#1`, `#2`, … within the project. */
	number: number;
	prompt: string;
	status: GoalStatus;
	generation: number;
	summary: string | null;
	created_at: number;
	updated_at: number;
	/** The omp process running the goal, and when it last renewed its lease (see OWNER_LEASE_MS). */
	owner_pid: number | null;
	owner_seen_at: number | null;
	/** When the main goal was split into goals; null until the decomposer has succeeded. */
	decomposed_at: number | null;
}

/** A task as listed in the history. */
export interface TaskSummary extends Goal {
	goals_total: number;
	goals_met: number;
	intents: number;
	facts: number;
}

/** Intents one planner round may add (enforced by artex_graph_submit). */
export const MAX_INTENTS_PER_ROUND = 3;

/** A running goal whose owner has not renewed for this long is treated as orphaned. */
export const OWNER_LEASE_MS = 30_000;

/** The pid of another live process that owns this running goal, if any. */
export function liveOwner(goal: Goal, alive: (pid: number) => boolean, now = Date.now()): number | undefined {
	if (goal.status !== "running" || goal.owner_pid === null || goal.owner_seen_at === null) return undefined;
	if (now - goal.owner_seen_at >= OWNER_LEASE_MS) return undefined;
	return alive(goal.owner_pid) ? goal.owner_pid : undefined;
}

export interface GraphNode {
	id: string;
	goal_id: string;
	kind: NodeKind;
	content: string;
	status: NodeStatus | null;
	author: Author;
	created_at: number;
	/** Number of a goal within its task; null for other nodes. */
	number: number | null;
	/** Why a goal is met, in the planner's words. */
	result: string | null;
}

export interface GraphEdge {
	goal_id: string;
	from_id: string;
	to_id: string;
	kind: EdgeKind;
}

export interface Run {
	token: string;
	goal_id: string;
	generation: number;
	role: Role;
	intent_id: string | null;
	/** omp subagent id; its transcript is `<transcripts>/<goal>/<agent_id>.jsonl`. */
	agent_id: string | null;
	status: "active" | "ended";
	started_at: number;
	ended_at: number | null;
	/** The subagent's final reply (or its last output when aborted). */
	output: string | null;
}

export type CommandKind = "kill" | "steer";

/** A kill/steer request written by a tool (any session) and carried out by the engine. */
export interface Command {
	id: number;
	goal_id: string;
	kind: CommandKind;
	intent_id: string;
	body: string;
	/** Who asked: "planner" or "main". */
	author: string;
	created_at: number;
	result: string | null;
	done_at: number | null;
}

/** A worker's request for operator input (ARTEX ask_operator); answered through the main session. */
export interface Question {
	id: string;
	goal_id: string;
	intent_id: string;
	agent_id: string | null;
	question: string;
	answer: string | null;
	/** "main", "timeout" or "cancelled" once closed. */
	closed_by: string | null;
	asked_at: number;
	announced_at: number | null;
	closed_at: number | null;
}

/** Settled work folded out of the planner's overview (ARTEX cold digests). */
export interface ColdBlock {
	id: string;
	summary: string;
	created_at: number;
	members: string[];
}

export interface Snapshot {
	goal: Goal;
	nodes: GraphNode[];
	edges: GraphEdge[];
	runs: Run[];
}

export interface NewNode {
	kind: NodeKind;
	content: string;
	author: Author;
	status?: NodeStatus;
	number?: number;
}

export interface NewEdge {
	from: string;
	to: string;
	kind: EdgeKind;
}

export class ArtexError extends Error {
	constructor(message: string) {
		super(message.startsWith("ARTEX: ") ? message : `ARTEX: ${message}`);
		this.name = "ArtexError";
	}
}

const nodesTable = (name: string) => `CREATE TABLE IF NOT EXISTS ${name}(id TEXT PRIMARY KEY, goal_id TEXT NOT NULL REFERENCES goals(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK(kind IN ('goal','subgoal','intent','fact','hint','digest')),
  content TEXT NOT NULL,
  status TEXT CHECK(status IS NULL OR status IN ('pending','running','done','failed','interrupted','stopped','open','met')),
  author TEXT NOT NULL CHECK(author IN ('user','planner','worker','engine')), created_at INTEGER NOT NULL,
  number INTEGER, result TEXT);`;

const edgesTable = (name: string) => `CREATE TABLE IF NOT EXISTS ${name}(goal_id TEXT NOT NULL REFERENCES goals(id) ON DELETE CASCADE,
  from_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE, to_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK(kind IN ('spawns','yields','derived_from','informs','summarizes','proves')), PRIMARY KEY(from_id,to_id,kind));`;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS goals(id TEXT PRIMARY KEY, prompt TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('running','stopped','interrupted','achieved','blocked')),
  generation INTEGER NOT NULL DEFAULT 0, summary TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  owner_pid INTEGER, owner_seen_at INTEGER, number INTEGER, decomposed_at INTEGER);
${nodesTable("nodes")}
${edgesTable("edges")}
CREATE TABLE IF NOT EXISTS runs(token TEXT PRIMARY KEY, goal_id TEXT NOT NULL REFERENCES goals(id) ON DELETE CASCADE,
  generation INTEGER NOT NULL, role TEXT NOT NULL CHECK(role IN ('planner','worker')), intent_id TEXT,
  status TEXT NOT NULL CHECK(status IN ('active','ended')), started_at INTEGER NOT NULL, ended_at INTEGER);
CREATE TABLE IF NOT EXISTS commands(id INTEGER PRIMARY KEY AUTOINCREMENT, goal_id TEXT NOT NULL REFERENCES goals(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK(kind IN ('kill','steer')), intent_id TEXT NOT NULL, body TEXT NOT NULL, author TEXT NOT NULL,
  created_at INTEGER NOT NULL, result TEXT, done_at INTEGER);
CREATE TABLE IF NOT EXISTS questions(id TEXT PRIMARY KEY, goal_id TEXT NOT NULL REFERENCES goals(id) ON DELETE CASCADE,
  intent_id TEXT NOT NULL, agent_id TEXT, question TEXT NOT NULL, answer TEXT, closed_by TEXT,
  asked_at INTEGER NOT NULL, announced_at INTEGER, closed_at INTEGER);
CREATE TABLE IF NOT EXISTS cold_since(node_id TEXT PRIMARY KEY REFERENCES nodes(id) ON DELETE CASCADE, round INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS cold_blocks(id TEXT PRIMARY KEY, goal_id TEXT NOT NULL REFERENCES goals(id) ON DELETE CASCADE,
  summary TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS cold_members(block_id TEXT NOT NULL REFERENCES cold_blocks(id) ON DELETE CASCADE,
  node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE, PRIMARY KEY(block_id, node_id));
`;

/** Created after the migration: they name columns older databases lack. */
const INDEXES = `
CREATE UNIQUE INDEX IF NOT EXISTS goals_number ON goals(number);
CREATE INDEX IF NOT EXISTS nodes_goal ON nodes(goal_id);
CREATE INDEX IF NOT EXISTS edges_goal ON edges(goal_id);
CREATE INDEX IF NOT EXISTS edges_to ON edges(to_id);
CREATE INDEX IF NOT EXISTS runs_goal ON runs(goal_id);
CREATE INDEX IF NOT EXISTS runs_agent ON runs(agent_id);
`;

/** Every task of a project: one database holds them all, finished ones included. */
export class ProjectStore {
	readonly #db: Database;

	constructor(db: Database) {
		this.#db = db;
	}

	/** Every task, newest first. */
	tasks(): TaskSummary[] {
		return this.#db
			.query(
				`SELECT g.*, COALESCE(SUM(n.kind = 'subgoal'), 0) AS goals_total,
				COALESCE(SUM(n.kind = 'subgoal' AND n.status = 'met'), 0) AS goals_met,
				COALESCE(SUM(n.kind = 'intent'), 0) AS intents, COALESCE(SUM(n.kind = 'fact'), 0) AS facts
				FROM goals g LEFT JOIN nodes n ON n.goal_id = g.id GROUP BY g.id ORDER BY g.number DESC`,
			)
			.all() as TaskSummary[];
	}

	createTask(prompt: string): GraphStore {
		const id = crypto.randomUUID();
		this.#db
			.transaction(() => {
				const now = Date.now();
				const { next } = this.#db.query("SELECT COALESCE(MAX(number), 0) + 1 AS next FROM goals").get() as { next: number };
				this.#db
					.query(
						"INSERT INTO goals(id,number,prompt,status,generation,created_at,updated_at,owner_pid,owner_seen_at) VALUES (?,?,?,'running',0,?,?,?,?)",
					)
					.run(id, next, prompt, now, now, process.pid, now);
				this.#db
					.query("INSERT INTO nodes(id,goal_id,kind,content,status,author,created_at) VALUES (?,?,'goal',?,NULL,'user',?)")
					.run(crypto.randomUUID(), id, prompt, now);
			})
			.immediate();
		return new GraphStore(this.#db, id);
	}

	#scoped(sql: string, id: string): GraphStore | undefined {
		const row = this.#db.query(sql).get(id) as { task: string } | null;
		return row ? new GraphStore(this.#db, row.task) : undefined;
	}

	task(id: string): GraphStore | undefined {
		return this.#scoped("SELECT id AS task FROM goals WHERE id = ?", id);
	}

	/** The task a subagent was launched for. */
	ofAgent(agentId: string): GraphStore | undefined {
		return this.#scoped("SELECT goal_id AS task FROM runs WHERE agent_id = ?", agentId);
	}

	ofNode(id: string): GraphStore | undefined {
		return this.#scoped("SELECT goal_id AS task FROM nodes WHERE id = ?", id);
	}

	ofQuestion(id: string): GraphStore | undefined {
		return this.#scoped("SELECT goal_id AS task FROM questions WHERE id = ?", id);
	}

	ofBlock(id: string): GraphStore | undefined {
		return this.#scoped("SELECT goal_id AS task FROM cold_blocks WHERE id = ?", id);
	}

	/** Questions of running tasks still waiting for the user. */
	openQuestionCount(): number {
		const row = this.#db
			.query("SELECT COUNT(*) AS n FROM questions JOIN goals ON goals.id = questions.goal_id WHERE closed_at IS NULL AND goals.status = 'running'")
			.get() as { n: number };
		return row.n;
	}

	/**
	 * Mark running tasks whose owner is gone as interrupted and return them. A task another live process
	 * still owns (`alive` says yes and the lease is fresh) is left alone.
	 */
	recoverInterrupted(alive: (pid: number) => boolean = () => false): Goal[] {
		const recover = this.#db.transaction(() => {
			const interrupted: Goal[] = [];
			const now = Date.now();
			for (const goal of this.#db.query("SELECT * FROM goals ORDER BY number").all() as Goal[]) {
				if (liveOwner(goal, alive) !== undefined) continue;
				this.#db.query("UPDATE nodes SET status = 'interrupted' WHERE goal_id = ? AND kind = 'intent' AND status = 'running'").run(goal.id);
				this.#db.query("UPDATE runs SET status = 'ended', ended_at = ? WHERE goal_id = ? AND status = 'active'").run(now, goal.id);
				if (goal.status !== "running") continue;
				this.#db.query("UPDATE goals SET status = 'interrupted', updated_at = ? WHERE id = ?").run(now, goal.id);
				interrupted.push({ ...goal, status: "interrupted", updated_at: now });
			}
			return interrupted;
		});
		return recover.immediate();
	}

	close(): void {
		this.#db.close();
	}
}

/** The graph of one task. Every query is bound to it; tasks never see each other's rows. */
export class GraphStore {
	readonly #db: Database;
	readonly taskId: string;

	constructor(db: Database, taskId: string) {
		this.#db = db;
		this.taskId = taskId;
	}

	getGoal(): Goal | undefined {
		return (this.#db.query("SELECT * FROM goals WHERE id = ?").get(this.taskId) as Goal | null) ?? undefined;
	}

	#requireGoal(): Goal {
		const goal = this.getGoal();
		if (!goal) throw new ArtexError("this task was deleted.");
		return goal;
	}

	goalNode(): GraphNode | undefined {
		return (this.#db.query("SELECT * FROM nodes WHERE goal_id = ? AND kind = 'goal'").get(this.taskId) as GraphNode | null) ?? undefined;
	}

	/** The summary belongs to the verdict it comes with: a status without one clears it. */
	setGoalStatus(status: GoalStatus, summary: string | null = null): void {
		const goal = this.#requireGoal();
		this.#db.query("UPDATE goals SET status = ?, summary = ?, updated_at = ? WHERE id = ?").run(status, summary, Date.now(), goal.id);
	}

	/** Record this process as the running goal's owner and renew its lease. */
	claimGoal(): void {
		this.#db.query("UPDATE goals SET owner_pid = ?, owner_seen_at = ? WHERE id = ? AND status = 'running'").run(process.pid, Date.now(), this.taskId);
	}

	bumpGeneration(): number {
		const goal = this.#requireGoal();
		const next = goal.generation + 1;
		this.#db.query("UPDATE goals SET generation = ?, updated_at = ? WHERE id = ?").run(next, Date.now(), goal.id);
		return next;
	}

	addNode(node: NewNode, edges: NewEdge[] = []): GraphNode {
		const add = this.#db.transaction(() => {
			const goal = this.#requireGoal();
			const created: GraphNode = {
				id: crypto.randomUUID(),
				goal_id: goal.id,
				kind: node.kind,
				content: node.content,
				status: node.status ?? null,
				author: node.author,
				created_at: Date.now(),
				number: node.number ?? null,
				result: null,
			};
			this.#db
				.query("INSERT INTO nodes(id,goal_id,kind,content,status,author,created_at,number) VALUES (?,?,?,?,?,?,?,?)")
				.run(created.id, created.goal_id, created.kind, created.content, created.status, created.author, created.created_at, created.number);
			const insertEdge = this.#db.query("INSERT OR IGNORE INTO edges(goal_id,from_id,to_id,kind) VALUES (?,?,?,?)");
			for (const edge of edges) {
				const from = edge.from === "$self" ? created.id : edge.from;
				const to = edge.to === "$self" ? created.id : edge.to;
				insertEdge.run(goal.id, from, to, edge.kind);
			}
			return created;
		});
		return add.immediate();
	}

	getNode(id: string): GraphNode | undefined {
		return (this.#db.query("SELECT * FROM nodes WHERE id = ? AND goal_id = ?").get(id, this.taskId) as GraphNode | null) ?? undefined;
	}

	setIntentStatus(intentId: string, status: IntentStatus): void {
		this.#db.query("UPDATE nodes SET status = ? WHERE id = ? AND kind = 'intent'").run(status, intentId);
	}

	setIntentStatusWhere(from: IntentStatus, to: IntentStatus): void {
		this.#db.query("UPDATE nodes SET status = ? WHERE goal_id = ? AND kind = 'intent' AND status = ?").run(to, this.taskId, from);
	}

	listNodes(filter: { kind?: NodeKind; status?: NodeStatus } = {}): GraphNode[] {
		const where = ["goal_id = ?"];
		const args = [this.taskId];
		if (filter.kind) {
			where.push("kind = ?");
			args.push(filter.kind);
		}
		if (filter.status) {
			where.push("status = ?");
			args.push(filter.status);
		}
		const sql = `SELECT * FROM nodes WHERE ${where.join(" AND ")} ORDER BY created_at, rowid`;
		return this.#db.query(sql).all(...args) as GraphNode[];
	}

	/** The goals the main goal was split into, by number. */
	subgoals(): GraphNode[] {
		return this.listNodes({ kind: "subgoal" });
	}

	openSubgoals(): GraphNode[] {
		return this.listNodes({ kind: "subgoal", status: "open" });
	}

	addSubgoal(text: string, author: "user" | "planner"): GraphNode {
		return this.#db
			.transaction(() => {
				const root = this.goalNode();
				if (!root) throw new ArtexError("this task was deleted.");
				const { next } = this.#db.query("SELECT COALESCE(MAX(number), 0) + 1 AS next FROM nodes WHERE goal_id = ?").get(this.taskId) as { next: number };
				return this.addNode({ kind: "subgoal", content: text, author, status: "open", number: next }, [{ from: root.id, to: "$self", kind: "spawns" }]);
			})
			.immediate();
	}

	/** Store the decomposer's goals and, with them, the mark that the main goal has been split. */
	setSubgoals(texts: string[]): GraphNode[] {
		return this.#db
			.transaction(() => {
				const added = texts.map(text => this.addSubgoal(text, "planner"));
				this.#db.query("UPDATE goals SET decomposed_at = ? WHERE id = ?").run(Date.now(), this.taskId);
				return added;
			})
			.immediate();
	}

	proveSubgoal(id: string, result: string, evidenceIds: string[]): void {
		this.#db
			.transaction(() => {
				this.#db.query("UPDATE nodes SET status = 'met', result = ? WHERE id = ? AND goal_id = ? AND kind = 'subgoal'").run(result, id, this.taskId);
				const edge = this.#db.query("INSERT OR IGNORE INTO edges(goal_id,from_id,to_id,kind) VALUES (?,?,?,'proves')");
				for (const fact of evidenceIds) edge.run(this.taskId, fact, id);
			})
			.immediate();
	}

	/** Delete a goal; intents only it spawned hang off the main goal instead, so the graph stays connected. */
	removeSubgoal(id: string): void {
		this.#db
			.transaction(() => {
				const root = this.goalNode();
				const spawned = this.edgesOf(id).filter(e => e.kind === "spawns" && e.from_id === id);
				this.#db.query("DELETE FROM nodes WHERE id = ? AND goal_id = ? AND kind = 'subgoal'").run(id, this.taskId);
				if (!root) return;
				for (const { to_id } of spawned) {
					if (this.edgesOf(to_id).some(e => e.kind === "spawns" && e.to_id === to_id)) continue;
					this.#db.query("INSERT INTO edges(goal_id,from_id,to_id,kind) VALUES (?,?,?,'spawns')").run(this.taskId, root.id, to_id);
				}
			})
			.immediate();
	}

	snapshot(): Snapshot | undefined {
		const goal = this.getGoal();
		if (!goal) return undefined;
		return {
			goal,
			nodes: this.listNodes(),
			edges: this.#db.query("SELECT * FROM edges WHERE goal_id = ?").all(this.taskId) as GraphEdge[],
			runs: this.listRuns(),
		};
	}

	beginRun(role: Role, generation: number, intentId?: string, agentId?: string): Run {
		const goal = this.#requireGoal();
		const run: Run = {
			token: crypto.randomUUID(),
			goal_id: goal.id,
			generation,
			role,
			intent_id: intentId ?? null,
			agent_id: agentId ?? null,
			status: "active",
			started_at: Date.now(),
			ended_at: null,
			output: null,
		};
		this.#db
			.query(
				"INSERT INTO runs(token,goal_id,generation,role,intent_id,agent_id,status,started_at,ended_at) VALUES (?,?,?,?,?,?,?,?,NULL)",
			)
			.run(run.token, run.goal_id, run.generation, run.role, run.intent_id, run.agent_id, run.status, run.started_at);
		return run;
	}

	/** Runs of this task, oldest first. */
	listRuns(): Run[] {
		return this.#db.query("SELECT * FROM runs WHERE goal_id = ? ORDER BY started_at, rowid").all(this.taskId) as Run[];
	}

	endRun(token: string, output?: string): void {
		this.#db
			.query("UPDATE runs SET status = 'ended', ended_at = ?, output = COALESCE(?, output) WHERE token = ? AND status = 'active'")
			.run(Date.now(), output ?? null, token);
	}

	addQuestion(intentId: string, agentId: string | null, question: string): Question {
		const goal = this.#requireGoal();
		const id = crypto.randomUUID();
		this.#db
			.query("INSERT INTO questions(id, goal_id, intent_id, agent_id, question, asked_at) VALUES (?, ?, ?, ?, ?, ?)")
			.run(id, goal.id, intentId, agentId, question, Date.now());
		return this.getQuestion(id) as Question;
	}

	getQuestion(id: string): Question | undefined {
		return (this.#db.query("SELECT * FROM questions WHERE id = ? AND goal_id = ?").get(id, this.taskId) as Question | null) ?? undefined;
	}

	/** Questions still waiting for an answer, oldest first. */
	openQuestions(): Question[] {
		return this.#db.query("SELECT * FROM questions WHERE goal_id = ? AND closed_at IS NULL ORDER BY asked_at, rowid").all(this.taskId) as Question[];
	}

	markAnnounced(id: string): void {
		this.#db.query("UPDATE questions SET announced_at = ? WHERE id = ?").run(Date.now(), id);
	}

	/** Close an open question; false when it was already closed. */
	closeQuestion(id: string, by: string, answer: string | null): boolean {
		const res = this.#db
			.query("UPDATE questions SET answer = ?, closed_by = ?, closed_at = ? WHERE id = ? AND closed_at IS NULL")
			.run(answer, by, Date.now(), id);
		return res.changes > 0;
	}

	/** Every edge touching a node, either direction. */
	edgesOf(nodeId: string): GraphEdge[] {
		return this.#db.query("SELECT * FROM edges WHERE from_id = ? OR to_id = ?").all(nodeId, nodeId) as GraphEdge[];
	}

	/** Planner rounds run so far for this task (all launches). */
	plannerRounds(): number {
		return (this.#db.query("SELECT COUNT(*) AS n FROM runs WHERE goal_id = ? AND role = 'planner'").get(this.taskId) as { n: number }).n;
	}

	coldSince(): Map<string, number> {
		const rows = this.#db
			.query("SELECT node_id, round FROM cold_since JOIN nodes ON nodes.id = node_id WHERE nodes.goal_id = ?")
			.all(this.taskId) as Array<{ node_id: string; round: number }>;
		return new Map(rows.map(r => [r.node_id, r.round]));
	}

	coldBlocks(): ColdBlock[] {
		const blocks = this.#db
			.query("SELECT id, summary, created_at FROM cold_blocks WHERE goal_id = ? ORDER BY created_at, rowid")
			.all(this.taskId) as Array<Omit<ColdBlock, "members">>;
		const members = this.#db
			.query("SELECT block_id, node_id FROM cold_members JOIN cold_blocks ON cold_blocks.id = block_id WHERE cold_blocks.goal_id = ? ORDER BY cold_members.rowid")
			.all(this.taskId) as Array<{ block_id: string; node_id: string }>;
		return blocks.map(b => ({ ...b, members: members.filter(m => m.block_id === b.id).map(m => m.node_id) }));
	}

	/** Apply one round of cold bookkeeping atomically. */
	applyCold(change: {
		stamp: Array<[string, number]>;
		unstamp: string[];
		unfold: string[];
		dissolve: string[];
		blocks: Array<{ summary: string; members: string[] }>;
	}): void {
		const goal = this.#requireGoal();
		this.#db
			.transaction(() => {
				const stamp = this.#db.query("INSERT OR REPLACE INTO cold_since(node_id, round) VALUES (?, ?)");
				for (const [id, round] of change.stamp) stamp.run(id, round);
				const unstamp = this.#db.query("DELETE FROM cold_since WHERE node_id = ?");
				for (const id of change.unstamp) unstamp.run(id);
				const unfold = this.#db.query("DELETE FROM cold_members WHERE node_id = ?");
				for (const id of change.unfold) unfold.run(id);
				const dissolve = this.#db.query("DELETE FROM cold_blocks WHERE id = ?");
				for (const id of change.dissolve) dissolve.run(id);
				const block = this.#db.query("INSERT INTO cold_blocks(id, goal_id, summary, created_at) VALUES (?, ?, ?, ?)");
				const member = this.#db.query("INSERT INTO cold_members(block_id, node_id) VALUES (?, ?)");
				for (const b of change.blocks) {
					const id = crypto.randomUUID();
					block.run(id, goal.id, b.summary, Date.now());
					for (const m of b.members) member.run(id, m);
				}
			})
			.immediate();
	}

	/** Nodes an intent yielded (its facts), oldest first. */
	yieldsOf(intentId: string): GraphNode[] {
		return this.#db
			.query("SELECT nodes.* FROM edges JOIN nodes ON nodes.id = edges.to_id WHERE edges.from_id = ? AND edges.kind = 'yields' ORDER BY nodes.created_at, nodes.rowid")
			.all(intentId) as GraphNode[];
	}

	/** Worker runs of an intent, oldest first (an intent can run again after resume). */
	runsForIntent(intentId: string): Run[] {
		return this.#db.query("SELECT * FROM runs WHERE goal_id = ? AND intent_id = ? ORDER BY started_at, rowid").all(this.taskId, intentId) as Run[];
	}

	addCommand(kind: CommandKind, intentId: string, body: string, author: string): Command {
		const goal = this.#requireGoal();
		const id = this.#db
			.query("INSERT INTO commands(goal_id,kind,intent_id,body,author,created_at) VALUES (?,?,?,?,?,?) RETURNING id")
			.get(goal.id, kind, intentId, body, author, Date.now()) as { id: number };
		return this.getCommand(id.id) as Command;
	}

	getCommand(id: number): Command | undefined {
		return (this.#db.query("SELECT * FROM commands WHERE id = ?").get(id) as Command | null) ?? undefined;
	}

	pendingCommands(): Command[] {
		return this.#db.query("SELECT * FROM commands WHERE goal_id = ? AND done_at IS NULL ORDER BY id").all(this.taskId) as Command[];
	}

	finishCommand(id: number, result: string): void {
		this.#db.query("UPDATE commands SET result = ?, done_at = ? WHERE id = ?").run(result, Date.now(), id);
	}

	endAllRuns(): void {
		this.#db.query("UPDATE runs SET status = 'ended', ended_at = ? WHERE goal_id = ? AND status = 'active'").run(Date.now(), this.taskId);
	}

	activeRun(token: string): Run | undefined {
		const run = this.#db
			.query(
				"SELECT runs.* FROM runs JOIN goals ON goals.id = runs.goal_id WHERE runs.token = ? AND runs.goal_id = ? AND runs.status = 'active' AND runs.generation = goals.generation",
			)
			.get(token, this.taskId) as Run | null;
		return run ?? undefined;
	}

	drop(): void {
		this.#db.query("DELETE FROM goals WHERE id = ?").run(this.taskId);
	}
}

export function openStore(dbPath: string): ProjectStore {
	fs.mkdirSync(path.dirname(dbPath), { recursive: true });
	const db = new Database(dbPath, { create: true });
	db.exec("PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;");
	db.exec(SCHEMA);
	migrate(db);
	db.exec(INDEXES);
	return new ProjectStore(db);
}

const SCHEMA_VERSION = 2;

/** Bring databases written by older versions up to the current schema. */
function migrate(db: Database): void {
	const version = () => (db.query("PRAGMA user_version").get() as { user_version: number }).user_version;
	if (version() >= SCHEMA_VERSION) return;
	const missing = (table: string, column: string) =>
		!(db.query(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).some(c => c.name === column);
	const sqlOf = (table: string) => (db.query("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) as { sql: string }).sql;
	// Rebuilding a table must not cascade into the rows that point at it; the pragma is ignored inside a transaction.
	db.exec("PRAGMA foreign_keys=OFF");
	try {
		db.transaction(() => {
			// Another omp process may have migrated while this one waited for the write lock.
			if (version() >= SCHEMA_VERSION) return;
			if (missing("runs", "agent_id")) db.exec("ALTER TABLE runs ADD COLUMN agent_id TEXT");
			if (missing("runs", "output")) db.exec("ALTER TABLE runs ADD COLUMN output TEXT");
			if (missing("goals", "owner_pid")) db.exec("ALTER TABLE goals ADD COLUMN owner_pid INTEGER");
			if (missing("goals", "owner_seen_at")) db.exec("ALTER TABLE goals ADD COLUMN owner_seen_at INTEGER");
			// Older versions held at most one goal per project, enforced by this index.
			db.exec("DROP INDEX IF EXISTS goals_single");
			if (missing("goals", "number")) db.exec("ALTER TABLE goals ADD COLUMN number INTEGER; UPDATE goals SET number = 1");
			if (missing("goals", "decomposed_at")) {
				// A finished goal stays as it ended; an unfinished one is split when it resumes.
				db.exec("ALTER TABLE goals ADD COLUMN decomposed_at INTEGER");
				db.exec("UPDATE goals SET decomposed_at = updated_at WHERE status IN ('achieved','blocked')");
			}
			// SQLite cannot alter a CHECK, so tables whose allowed values grew are rebuilt.
			if (!sqlOf("nodes").includes("'subgoal'")) {
				db.exec(nodesTable("nodes_migrated"));
				db.exec(
					"INSERT INTO nodes_migrated(id,goal_id,kind,content,status,author,created_at) SELECT id,goal_id,kind,content,status,author,created_at FROM nodes ORDER BY rowid",
				);
				db.exec("DROP TABLE nodes");
				db.exec("ALTER TABLE nodes_migrated RENAME TO nodes");
			}
			if (!sqlOf("edges").includes("'proves'")) {
				db.exec(edgesTable("edges_migrated"));
				db.exec("INSERT INTO edges_migrated(goal_id,from_id,to_id,kind) SELECT goal_id,from_id,to_id,kind FROM edges ORDER BY rowid");
				db.exec("DROP TABLE edges");
				db.exec("ALTER TABLE edges_migrated RENAME TO edges");
			}
			db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
		}).immediate();
	} finally {
		db.exec("PRAGMA foreign_keys=ON");
	}
}
