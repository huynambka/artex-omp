import { ArtexError, type GraphNode, type GraphStore, type Role } from "./store";

export interface DispatchRequest {
	role: Role;
	goalId: string;
	runToken: string;
	assignment: string;
	id: string;
	signal: AbortSignal;
	onProgress: (line: string) => void;
}
export interface DispatchResult {
	ok: boolean;
	output: string;
	error?: string;
	aborted: boolean;
}
export type Dispatcher = (req: DispatchRequest) => Promise<DispatchResult>;
export interface EngineEvents {
	notify(msg: string, level: "info" | "warning" | "error"): void;
	changed(): void;
}
export interface AgentView {
	id: string;
	role: Role;
	intentId?: string;
	startedAt: number;
	lastLine: string;
}
export interface Engine {
	start(prompt: string): void;
	hint(text: string): void;
	stop(): Promise<void>;
	resume(): void;
	drop(): Promise<void>;
	agents(): AgentView[];
	dispose(): Promise<void>;
}

export const LIMITS = { maxIntentsPerRound: 5, maxPlannerRounds: 20, stopWaitMs: 15_000 } as const;

export interface EngineSettings {
	/** Workers running at the same time; read at the start of every round. */
	workers: number;
}

class GoalEngine implements Engine {
	readonly #store: GraphStore;
	readonly #dispatch: Dispatcher;
	readonly #events: EngineEvents;
	readonly #settings: () => EngineSettings;
	readonly #agents = new Map<string, AgentView>();
	readonly #inflight = new Set<Promise<unknown>>();
	#controller: AbortController | undefined;
	#hintPending = false;
	#seq = 0;

	constructor(store: GraphStore, dispatch: Dispatcher, events: EngineEvents, settings: () => EngineSettings) {
		this.#store = store;
		this.#dispatch = dispatch;
		this.#events = events;
		this.#settings = settings;
	}

	agents(): AgentView[] {
		return [...this.#agents.values()];
	}

	start(prompt: string): void {
		this.#store.createGoal(prompt);
		this.#events.changed();
		this.#launch();
	}

	hint(text: string): void {
		const goal = this.#store.getGoal();
		const goalNode = this.#store.goalNode();
		if (!goal || !goalNode) throw new ArtexError("no goal.");
		this.#store.addNode({ kind: "hint", author: "user", content: text }, [{ from: "$self", to: goalNode.id, kind: "informs" }]);
		this.#hintPending = true;
		if (goal.status !== "running") this.#events.notify(`ARTEX: hint saved; the goal is ${goal.status}.`, "info");
		this.#events.changed();
	}

	async stop(): Promise<void> {
		if (!this.#store.getGoal()) throw new ArtexError("no goal.");
		await this.#halt();
		this.#store.setIntentStatusWhere("running", "interrupted");
		this.#store.endAllRuns();
		this.#store.setGoalStatus("stopped");
		this.#events.changed();
	}

	resume(): void {
		const goal = this.#store.getGoal();
		if (!goal) throw new ArtexError("no goal.");
		if (goal.status === "running") throw new ArtexError("the goal is running.");
		if (goal.status === "achieved" || goal.status === "blocked") {
			throw new ArtexError(`the goal has finished (${goal.status}); use /artex drop.`);
		}
		this.#store.setIntentStatusWhere("interrupted", "pending");
		this.#store.bumpGeneration();
		this.#store.setGoalStatus("running");
		this.#events.changed();
		this.#launch();
	}

	async drop(): Promise<void> {
		if (!this.#store.getGoal()) throw new ArtexError("no goal.");
		await this.#halt();
		this.#store.drop();
		this.#events.changed();
	}

	async dispose(): Promise<void> {
		this.#controller?.abort();
		await this.#settle();
	}

	/** Invalidate every outstanding run, abort dispatches and wait for them. */
	async #halt(): Promise<void> {
		this.#store.bumpGeneration();
		this.#controller?.abort();
		await this.#settle();
		this.#agents.clear();
	}

	async #settle(): Promise<void> {
		if (this.#inflight.size === 0) return;
		const timeout = Promise.withResolvers<void>();
		const timer = setTimeout(timeout.resolve, LIMITS.stopWaitMs);
		await Promise.race([Promise.allSettled([...this.#inflight]), timeout.promise]);
		clearTimeout(timer);
	}

	/** omp refuses to reuse a subagent id within a process, so ids carry goal, generation and a counter. */
	#agentId(role: Role, generation: number): string {
		const goal = this.#store.getGoal()?.id.slice(0, 6) ?? "none";
		return `Artex${role === "planner" ? "Planner" : "Worker"}${goal}G${generation}N${++this.#seq}`;
	}

	/** True while this loop may still write: not aborted (stop/drop/dispose) and goal unchanged and running. */
	#live(generation: number, signal?: AbortSignal): boolean {
		if (signal?.aborted) return false;
		const goal = this.#store.getGoal();
		return goal !== undefined && goal.generation === generation && goal.status === "running";
	}

	#launch(): void {
		const goal = this.#store.getGoal();
		if (!goal) return;
		const generation = goal.generation;
		const controller = new AbortController();
		this.#controller = controller;
		this.#hintPending = false;
		const loop = this.#loop(generation, controller.signal)
			.catch(err => {
				if (!this.#live(generation, controller.signal)) return;
				this.#store.setGoalStatus("stopped");
				this.#events.notify(`ARTEX: engine error: ${err instanceof Error ? err.message : String(err)}`, "error");
			})
			.finally(() => this.#events.changed());
		this.#track(loop);
	}

	#track(promise: Promise<unknown>): void {
		this.#inflight.add(promise);
		promise.finally(() => this.#inflight.delete(promise)).catch(() => {});
	}

	async #loop(generation: number, signal: AbortSignal): Promise<void> {
		const prompt = this.#store.getGoal()?.prompt ?? "";
		for (let round = 1; round <= LIMITS.maxPlannerRounds; round++) {
			if (!this.#live(generation, signal)) return;
			this.#hintPending = false;
			await this.#runPlanner(generation, round, prompt, signal);
			if (signal.aborted) return;
			if (!this.#live(generation)) {
				this.#announce(generation);
				return;
			}
			const pending = this.#store.listNodes({ kind: "intent", status: "pending" });
			if (pending.length === 0) {
				this.#store.setGoalStatus("blocked", "Planner added no new intents");
				this.#announce(generation);
				return;
			}
			const workers = Math.max(1, this.#settings().workers);
			await this.#runWorkers(generation, pending.slice(0, Math.max(LIMITS.maxIntentsPerRound, workers)), workers, prompt, signal);
		}
		if (this.#live(generation, signal)) {
			this.#store.setGoalStatus("stopped");
			this.#events.notify(
				`ARTEX: stopped after ${LIMITS.maxPlannerRounds} planner rounds; use /artex resume to continue.`,
				"warning",
			);
		}
	}

	#announce(generation: number): void {
		const goal = this.#store.getGoal();
		if (!goal || goal.generation !== generation) return;
		if (goal.status === "achieved" || goal.status === "blocked") {
			const level = goal.status === "achieved" ? "info" : "warning";
			this.#events.notify(`ARTEX: goal ${goal.status}: ${goal.summary ?? ""}`.trim(), level);
		}
	}

	async #runPlanner(generation: number, round: number, prompt: string, signal: AbortSignal): Promise<void> {
		const id = this.#agentId("planner", generation);
		const run = this.#store.beginRun("planner", generation, undefined, id);
		const assignment = [
			`run_token: ${run.token}`,
			`Goal: ${prompt}`,
			`Round ${round}. Read the graph, add up to ${LIMITS.maxIntentsPerRound} intents or resolve the goal.`,
		].join("\n");
		const result = await this.#run({ role: "planner", goalId: run.goal_id, runToken: run.token, assignment, id, signal });
		this.#store.endRun(run.token);
		if (!result.ok && !result.aborted && this.#live(generation, signal)) {
			throw new ArtexError(`planner failed: ${result.error ?? result.output.slice(0, 300)}`);
		}
	}

	async #runWorkers(generation: number, intents: GraphNode[], workers: number, prompt: string, signal: AbortSignal): Promise<void> {
		const queue = [...intents];
		const lane = async (): Promise<void> => {
			while (queue.length > 0 && this.#live(generation, signal) && !this.#hintPending) {
				const intent = queue.shift();
				if (intent) await this.#runWorker(generation, intent, prompt, signal);
			}
		};
		await Promise.all(Array.from({ length: Math.min(workers, queue.length) }, lane));
	}

	async #runWorker(generation: number, intent: GraphNode, prompt: string, signal: AbortSignal): Promise<void> {
		this.#store.setIntentStatus(intent.id, "running");
		const id = this.#agentId("worker", generation);
		const run = this.#store.beginRun("worker", generation, intent.id, id);
		const assignment = [`run_token: ${run.token}`, `Intent ${intent.id}: ${intent.content}`, `Goal: ${prompt}`].join("\n");
		const result = await this.#run({
			role: "worker",
			goalId: run.goal_id,
			runToken: run.token,
			assignment,
			id,
			intentId: intent.id,
			signal,
		});
		const stillCurrent = this.#store.getGoal()?.generation === generation && !signal.aborted;
		if (stillCurrent && !result.aborted && this.#store.getNode(intent.id)?.status === "running") {
			this.#store.setIntentStatus(intent.id, "failed");
			const detail = (result.error ?? result.output).slice(0, 500);
			this.#store.addNode({ kind: "fact", author: "engine", content: `[failed] worker exited without finishing: ${detail}` }, [
				{ from: intent.id, to: "$self", kind: "yields" },
			]);
		}
		this.#store.endRun(run.token);
		this.#events.changed();
	}

	async #run(req: Omit<DispatchRequest, "onProgress"> & { intentId?: string }): Promise<DispatchResult> {
		const view: AgentView = { id: req.id, role: req.role, intentId: req.intentId, startedAt: Date.now(), lastLine: "starting" };
		this.#agents.set(req.id, view);
		this.#events.changed();
		const promise = this.#dispatch({
			role: req.role,
			goalId: req.goalId,
			runToken: req.runToken,
			assignment: req.assignment,
			id: req.id,
			signal: req.signal,
			onProgress: line => {
				view.lastLine = line;
				this.#events.changed();
			},
		}).catch(
			(err): DispatchResult => ({ ok: false, output: "", error: err instanceof Error ? err.message : String(err), aborted: req.signal.aborted }),
		);
		this.#track(promise);
		try {
			return await promise;
		} finally {
			this.#agents.delete(req.id);
			this.#events.changed();
		}
	}
}

export function createEngine(store: GraphStore, dispatch: Dispatcher, events: EngineEvents, settings: () => EngineSettings): Engine {
	return new GoalEngine(store, dispatch, events, settings);
}
