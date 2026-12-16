import { Database } from "bun:sqlite";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

export type GoalStatus = "running" | "stopped" | "interrupted" | "achieved" | "blocked";
export type NodeKind = "goal" | "intent" | "fact" | "hint" | "digest";
export type IntentStatus = "pending" | "running" | "done" | "failed" | "interrupted" | "stopped";
export type Author = "user" | "planner" | "worker" | "engine";
export type EdgeKind = "spawns" | "yields" | "derived_from" | "informs" | "summarizes";
export type Role = "planner" | "worker";

export interface Goal {
	id: string;
	prompt: string;
	status: GoalStatus;
	generation: number;
	summary: string | null;
	created_at: number;
	updated_at: number;
	/** The omp process running the goal, and when it last renewed its lease (see OWNER_LEASE_MS). */
	owner_pid: number | null;
	owner_seen_at: number | null;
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
	status: IntentStatus | null;
	author: Author;
	created_at: number;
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
	status?: IntentStatus;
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

const SCHEMA = `
CREATE TABLE IF NOT EXISTS goals(id TEXT PRIMARY KEY, prompt TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('running','stopped','interrupted','achieved','blocked')),
  generation INTEGER NOT NULL DEFAULT 0, summary TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  owner_pid INTEGER, owner_seen_at INTEGER);
CREATE UNIQUE INDEX IF NOT EXISTS goals_single ON goals((1));
CREATE TABLE IF NOT EXISTS nodes(id TEXT PRIMARY KEY, goal_id TEXT NOT NULL REFERENCES goals(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK(kind IN ('goal','intent','fact','hint','digest')),
  content TEXT NOT NULL, status TEXT CHECK(status IS NULL OR status IN ('pending','running','done','failed','interrupted','stopped')),
  author TEXT NOT NULL CHECK(author IN ('user','planner','worker','engine')), created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS edges(goal_id TEXT NOT NULL REFERENCES goals(id) ON DELETE CASCADE,
  from_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE, to_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK(kind IN ('spawns','yields','derived_from','informs','summarizes')), PRIMARY KEY(from_id,to_id,kind));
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

export class GraphStore {
	readonly #db: Database;

	constructor(db: Database) {
		this.#db = db;
	}

	getGoal(): Goal | undefined {
		return (this.#db.query("SELECT * FROM goals LIMIT 1").get() as Goal | null) ?? undefined;
	}

	#requireGoal(): Goal {
		const goal = this.getGoal();
		if (!goal) throw new ArtexError("no goal.");
		return goal;
	}

	goalNode(): GraphNode | undefined {
		return (this.#db.query("SELECT * FROM nodes WHERE kind = 'goal' LIMIT 1").get() as GraphNode | null) ?? undefined;
	}

	createGoal(prompt: string): Goal {
		const create = this.#db.transaction(() => {
			const existing = this.getGoal();
			if (existing) throw new ArtexError(`a goal already exists (${existing.status}). Use /artex drop before creating a new one.`);
			const now = Date.now();
			const goal: Goal = {
				id: crypto.randomUUID(),
				prompt,
				status: "running",
				generation: 0,
				summary: null,
				created_at: now,
				updated_at: now,
				owner_pid: process.pid,
				owner_seen_at: now,
			};
			this.#db
				.query(
					"INSERT INTO goals(id,prompt,status,generation,summary,created_at,updated_at,owner_pid,owner_seen_at) VALUES (?,?,?,?,?,?,?,?,?)",
				)
				.run(goal.id, goal.prompt, goal.status, goal.generation, goal.summary, goal.created_at, goal.updated_at, goal.owner_pid, goal.owner_seen_at);
			this.#db
				.query("INSERT INTO nodes(id,goal_id,kind,content,status,author,created_at) VALUES (?,?,'goal',?,NULL,'user',?)")
				.run(crypto.randomUUID(), goal.id, prompt, now);
			return goal;
		});
		try {
			return create.immediate();
		} catch (err) {
			if (err instanceof ArtexError) throw err;
			if (String((err as Error).message).includes("UNIQUE")) {
				throw new ArtexError("a goal already exists. Use /artex drop before creating a new one.");
			}
			throw err;
		}
	}

	setGoalStatus(status: GoalStatus, summary?: string): void {
		const goal = this.#requireGoal();
		this.#db
			.query("UPDATE goals SET status = ?, summary = COALESCE(?, summary), updated_at = ? WHERE id = ?")
			.run(status, summary ?? null, Date.now(), goal.id);
	}

	/** Record this process as the running goal's owner and renew its lease. */
	claimGoal(): void {
		this.#db.query("UPDATE goals SET owner_pid = ?, owner_seen_at = ? WHERE status = 'running'").run(process.pid, Date.now());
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
			};
			this.#db
				.query("INSERT INTO nodes(id,goal_id,kind,content,status,author,created_at) VALUES (?,?,?,?,?,?,?)")
				.run(created.id, created.goal_id, created.kind, created.content, created.status, created.author, created.created_at);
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
		return (this.#db.query("SELECT * FROM nodes WHERE id = ?").get(id) as GraphNode | null) ?? undefined;
	}

	setIntentStatus(intentId: string, status: IntentStatus): void {
		this.#db.query("UPDATE nodes SET status = ? WHERE id = ? AND kind = 'intent'").run(status, intentId);
	}

	setIntentStatusWhere(from: IntentStatus, to: IntentStatus): void {
		this.#db.query("UPDATE nodes SET status = ? WHERE kind = 'intent' AND status = ?").run(to, from);
	}

	listNodes(filter: { kind?: NodeKind; status?: IntentStatus } = {}): GraphNode[] {
		const where: string[] = [];
		const args: string[] = [];
		if (filter.kind) {
			where.push("kind = ?");
			args.push(filter.kind);
		}
		if (filter.status) {
			where.push("status = ?");
			args.push(filter.status);
		}
		const sql = `SELECT * FROM nodes${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at, rowid`;
		return this.#db.query(sql).all(...args) as GraphNode[];
	}

	snapshot(): Snapshot | undefined {
		const goal = this.getGoal();
		if (!goal) return undefined;
		return {
			goal,
			nodes: this.listNodes(),
			edges: this.#db.query("SELECT * FROM edges").all() as GraphEdge[],
			runs: this.#db.query("SELECT * FROM runs ORDER BY started_at").all() as Run[],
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

	/** Runs of the current goal, oldest first. */
	listRuns(): Run[] {
		return this.#db.query("SELECT * FROM runs ORDER BY started_at, rowid").all() as Run[];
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
		return (this.#db.query("SELECT * FROM questions WHERE id = ?").get(id) as Question | null) ?? undefined;
	}

	/** Questions still waiting for an answer, oldest first. */
	openQuestions(): Question[] {
		return this.#db.query("SELECT * FROM questions WHERE closed_at IS NULL ORDER BY asked_at, rowid").all() as Question[];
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

	/** Planner rounds run so far for the current goal (all launches). */
	plannerRounds(): number {
		return (this.#db.query("SELECT COUNT(*) AS n FROM runs WHERE role = 'planner'").get() as { n: number }).n;
	}

	coldSince(): Map<string, number> {
		const rows = this.#db.query("SELECT node_id, round FROM cold_since").all() as Array<{ node_id: string; round: number }>;
		return new Map(rows.map(r => [r.node_id, r.round]));
	}

	coldBlocks(): ColdBlock[] {
		const blocks = this.#db.query("SELECT id, summary, created_at FROM cold_blocks ORDER BY created_at, rowid").all() as Array<
			Omit<ColdBlock, "members">
		>;
		const members = this.#db.query("SELECT block_id, node_id FROM cold_members").all() as Array<{ block_id: string; node_id: string }>;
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
		return this.#db.query("SELECT * FROM runs WHERE intent_id = ? ORDER BY started_at, rowid").all(intentId) as Run[];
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
		return this.#db.query("SELECT * FROM commands WHERE done_at IS NULL ORDER BY id").all() as Command[];
	}

	finishCommand(id: number, result: string): void {
		this.#db.query("UPDATE commands SET result = ?, done_at = ? WHERE id = ?").run(result, Date.now(), id);
	}

	endAllRuns(): void {
		this.#db.query("UPDATE runs SET status = 'ended', ended_at = ? WHERE status = 'active'").run(Date.now());
	}

	activeRun(token: string): Run | undefined {
		const run = this.#db
			.query(
				"SELECT runs.* FROM runs JOIN goals ON goals.id = runs.goal_id WHERE runs.token = ? AND runs.status = 'active' AND runs.generation = goals.generation",
			)
			.get(token) as Run | null;
		return run ?? undefined;
	}

	/**
	 * Mark a running goal whose owner is gone as interrupted. A goal another live process
	 * still owns (`alive` says yes and the lease is fresh) is left alone.
	 */
	recoverInterrupted(alive: (pid: number) => boolean = () => false): boolean {
		const recover = this.#db.transaction(() => {
			const goal = this.getGoal();
			if (goal && liveOwner(goal, alive) !== undefined) return false;
			const goals = this.#db.query("UPDATE goals SET status = 'interrupted', updated_at = ? WHERE status = 'running'").run(Date.now());
			const intents = this.#db.query("UPDATE nodes SET status = 'interrupted' WHERE kind = 'intent' AND status = 'running'").run();
			const runs = this.#db.query("UPDATE runs SET status = 'ended', ended_at = ? WHERE status = 'active'").run(Date.now());
			return goals.changes + intents.changes + runs.changes > 0;
		});
		return recover.immediate();
	}

	drop(): void {
		this.#db.run("DELETE FROM goals");
	}

	close(): void {
		this.#db.close();
	}
}

export function openStore(dbPath: string): GraphStore {
	fs.mkdirSync(path.dirname(dbPath), { recursive: true });
	const db = new Database(dbPath, { create: true });
	db.exec("PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;");
	db.exec(SCHEMA);
	migrate(db);
	return new GraphStore(db);
}

/** Bring databases written by older versions up to the current schema. */
function migrate(db: Database): void {
	const runColumns = db.query("PRAGMA table_info(runs)").all() as Array<{ name: string }>;
	if (!runColumns.some(c => c.name === "agent_id")) db.exec("ALTER TABLE runs ADD COLUMN agent_id TEXT");
	if (!runColumns.some(c => c.name === "output")) db.exec("ALTER TABLE runs ADD COLUMN output TEXT");
	const goalColumns = db.query("PRAGMA table_info(goals)").all() as Array<{ name: string }>;
	if (!goalColumns.some(c => c.name === "owner_pid")) db.exec("ALTER TABLE goals ADD COLUMN owner_pid INTEGER");
	if (!goalColumns.some(c => c.name === "owner_seen_at")) db.exec("ALTER TABLE goals ADD COLUMN owner_seen_at INTEGER");
	// The intent status CHECK gained 'stopped'; SQLite cannot alter a CHECK, so the table is rebuilt.
	const nodes = db.query("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'nodes'").get() as { sql: string } | null;
	if (nodes && !nodes.sql.includes("'stopped'")) {
		db.exec("PRAGMA foreign_keys=OFF");
		try {
			db.transaction(() => {
				db.exec(nodes.sql.replace(/CREATE TABLE (IF NOT EXISTS )?nodes/, "CREATE TABLE nodes_migrated").replace("'interrupted')", "'interrupted','stopped')"));
				db.exec("INSERT INTO nodes_migrated SELECT * FROM nodes");
				db.exec("DROP TABLE nodes");
				db.exec("ALTER TABLE nodes_migrated RENAME TO nodes");
			}).immediate();
		} finally {
			db.exec("PRAGMA foreign_keys=ON");
		}
	}
}
