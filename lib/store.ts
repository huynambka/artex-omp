import { Database } from "bun:sqlite";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

export type GoalStatus = "running" | "stopped" | "interrupted" | "achieved" | "blocked";
export type NodeKind = "goal" | "intent" | "fact" | "hint" | "digest";
export type IntentStatus = "pending" | "running" | "done" | "failed" | "interrupted";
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
  generation INTEGER NOT NULL DEFAULT 0, summary TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE UNIQUE INDEX IF NOT EXISTS goals_single ON goals((1));
CREATE TABLE IF NOT EXISTS nodes(id TEXT PRIMARY KEY, goal_id TEXT NOT NULL REFERENCES goals(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK(kind IN ('goal','intent','fact','hint','digest')),
  content TEXT NOT NULL, status TEXT CHECK(status IS NULL OR status IN ('pending','running','done','failed','interrupted')),
  author TEXT NOT NULL CHECK(author IN ('user','planner','worker','engine')), created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS edges(goal_id TEXT NOT NULL REFERENCES goals(id) ON DELETE CASCADE,
  from_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE, to_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK(kind IN ('spawns','yields','derived_from','informs','summarizes')), PRIMARY KEY(from_id,to_id,kind));
CREATE TABLE IF NOT EXISTS runs(token TEXT PRIMARY KEY, goal_id TEXT NOT NULL REFERENCES goals(id) ON DELETE CASCADE,
  generation INTEGER NOT NULL, role TEXT NOT NULL CHECK(role IN ('planner','worker')), intent_id TEXT,
  status TEXT NOT NULL CHECK(status IN ('active','ended')), started_at INTEGER NOT NULL, ended_at INTEGER);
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
			};
			this.#db
				.query("INSERT INTO goals(id,prompt,status,generation,summary,created_at,updated_at) VALUES (?,?,?,?,?,?,?)")
				.run(goal.id, goal.prompt, goal.status, goal.generation, goal.summary, goal.created_at, goal.updated_at);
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

	endRun(token: string): void {
		this.#db.query("UPDATE runs SET status = 'ended', ended_at = ? WHERE token = ? AND status = 'active'").run(Date.now(), token);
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

	recoverInterrupted(): boolean {
		const recover = this.#db.transaction(() => {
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
	// Databases created before transcripts were recorded lack runs.agent_id.
	const runColumns = db.query("PRAGMA table_info(runs)").all() as Array<{ name: string }>;
	if (!runColumns.some(c => c.name === "agent_id")) db.exec("ALTER TABLE runs ADD COLUMN agent_id TEXT");
	return new GraphStore(db);
}
