import { maintainCold } from "./coldgraph";
import { goalSummary } from "./results";
import { type AgentKind, ArtexError, type Command, type Goal, type GraphNode, type GraphStore, MAX_INTENTS_PER_ROUND, type Question, type Role } from "./store";
import { clip, workerContext } from "./worker-context";

export interface DispatchRequest {
	role: AgentKind;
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
/** Deliver a message into a running subagent; resolves to omp's delivery outcome, rejects when it cannot. */
export type Steerer = (agentId: string, from: string, body: string) => Promise<string>;
export interface EngineEvents {
	notify(msg: string, level: "info" | "warning" | "error"): void;
	changed(): void;
	/** A worker asked the operator; the main session should ask the user and coordinate. */
	askOperator?(question: Question, intent: GraphNode | undefined): void;
}
export interface AgentView {
	id: string;
	/** The goal decomposer shows as the planner. */
	role: Role;
	intentId?: string;
	startedAt: number;
	lastLine: string;
}
export interface Engine {
	/** Launch a task that was just created. */
	start(): void;
	hint(text: string): void;
	/** Add a goal; a task that is not running continues. */
	addGoal(text: string): GraphNode;
	/** Delete a goal by its number; never restarts a task. */
	removeGoal(number: number): GraphNode;
	stop(): Promise<void>;
	resume(): void;
	drop(): Promise<void>;
	agents(): AgentView[];
	dispose(): Promise<void>;
}

export const LIMITS = { maxPlannerRounds: 60, stopWaitMs: 15_000 } as const;

export interface EngineSettings {
	/** Workers running at the same time; read whenever a worker slot frees up. */
	workers: number;
	/** A planner round runs when this long has passed since the last one with nothing else waking it. */
	heartbeatSeconds: number;
}

export interface EngineTiming {
	/** Wake-ups within this window are coalesced into one planner round. */
	debounceMs: number;
	/** How often queued kill/steer commands and the heartbeat are checked. */
	tickMs: number;
}

export const DEFAULT_TIMING: EngineTiming = { debounceMs: 800, tickMs: 1000 };

export interface EngineOptions {
	steer?: Steerer;
	timing?: Partial<EngineTiming>;
}

interface WorkerSlot {
	intentId: string;
	agentId: string;
	controller: AbortController;
}

/** Everything that belongs to one launch (start/resume); stop, drop and dispose discard it. */
interface Launch {
	generation: number;
	controller: AbortController;
	workers: Map<string, WorkerSlot>;
	/** Reasons collected for the next planner round; non-empty means a round is wanted. */
	wake: string[];
	debounce: ReturnType<typeof setTimeout> | undefined;
	tick: ReturnType<typeof setInterval>;
	planning: boolean;
	rounds: number;
	lastRoundAt: number;
	/** Hints seen so far; one added outside `hint()` (the main agent's tool) wakes the planner on the next tick. */
	hints: number;
}

const AGENT_PREFIX: Record<AgentKind, string> = { planner: "ArtexPlanner", worker: "ArtexWorker", goals: "ArtexGoals" };

/** The decomposer gets one more try when it answers in text instead of calling the tool (ARTEX). */
const DECOMPOSE_TRIES = 2;
const DECOMPOSE_RETRY =
	"You did not submit any goals through a structured tool call. Do not write artex_goals_set or JSON as plain text. Call artex_goals_set now with at least one non-empty goal.";

const STEER_SENDER: Record<string, string> = { planner: "ArtexPlanner", main: "ArtexUser" };

function duration(ms: number): string {
	const s = Math.max(0, Math.round(ms / 1000));
	return s >= 60 ? `${Math.floor(s / 60)}m${String(s % 60).padStart(2, "0")}s` : `${s}s`;
}

/**
 * Runs one task. Event-driven, like ARTEX: the main goal is split into goals first, then the planner runs at start, after workers finish (debounced), on hints and on a
 * heartbeat, alongside running workers; pending intents go to free worker slots as soon as they exist.
 */
class GoalEngine implements Engine {
	readonly #store: GraphStore;
	readonly #dispatch: Dispatcher;
	readonly #events: EngineEvents;
	readonly #settings: () => EngineSettings;
	readonly #steer: Steerer | undefined;
	readonly #timing: EngineTiming;
	readonly #agents = new Map<string, AgentView>();
	readonly #inflight = new Set<Promise<unknown>>();
	#launch: Launch | undefined;
	#seq = 0;

	constructor(store: GraphStore, dispatch: Dispatcher, events: EngineEvents, settings: () => EngineSettings, options: EngineOptions) {
		this.#store = store;
		this.#dispatch = dispatch;
		this.#events = events;
		this.#settings = settings;
		this.#steer = options.steer;
		this.#timing = { ...DEFAULT_TIMING, ...options.timing };
	}

	agents(): AgentView[] {
		return [...this.#agents.values()];
	}

	#requireGoal(): Goal {
		const goal = this.#store.getGoal();
		if (!goal) throw new ArtexError("this task was deleted.");
		return goal;
	}

	start(): void {
		this.#events.changed();
		this.#begin("task started");
	}

	hint(text: string): void {
		const goal = this.#requireGoal();
		const goalNode = this.#store.goalNode();
		if (!goalNode) throw new ArtexError("this task was deleted.");
		this.#store.addNode({ kind: "hint", author: "user", content: text }, [{ from: "$self", to: goalNode.id, kind: "informs" }]);
		if (this.#launch) this.#launch.hints++;
		if (goal.status === "running") this.#wake("user hint");
		else this.#events.notify(`ARTEX: hint saved; task #${goal.number} is ${goal.status}.`, "info");
		this.#events.changed();
	}

	async stop(): Promise<void> {
		this.#requireGoal();
		await this.#halt();
		this.#store.setIntentStatusWhere("running", "interrupted");
		this.#store.endAllRuns();
		this.#store.setGoalStatus("stopped");
		this.#events.changed();
	}

	resume(): void {
		const goal = this.#requireGoal();
		if (goal.status === "running") throw new ArtexError("the task is running.");
		if (goal.status === "achieved" || goal.status === "blocked") {
			throw new ArtexError(`the task has finished (${goal.status}); add a goal with /artex #${goal.number} --add <goal> to continue it.`);
		}
		this.#revive("task resumed");
	}

	addGoal(text: string): GraphNode {
		this.#requireGoal();
		const added = this.#store.addSubgoal(text, "user");
		const reason = `user added a goal: ${clip(text, 200)}`;
		if (this.#live()) {
			this.#wake(reason);
			this.#events.changed();
		} else this.#revive(reason);
		return added;
	}

	removeGoal(number: number): GraphNode {
		const task = this.#requireGoal();
		const goals = this.#store.subgoals();
		const goal = goals.find(g => g.number === number);
		if (!goal) throw new ArtexError(`task #${task.number} has no goal ${number}.`);
		if (goals.length === 1) {
			throw new ArtexError("a task needs at least one goal; add another first, or delete the task with /artex --remove-task.");
		}
		this.#store.removeSubgoal(goal.id);
		const left = goals.filter(g => g !== goal);
		if (left.some(g => g.status === "open")) this.#wake(`user removed a goal: ${clip(goal.content, 200)}`);
		else {
			this.#store.setGoalStatus("achieved", goalSummary(left));
			// A planner round in flight closes the task itself when it ends.
			if (!this.#launch) {
				if (task.status !== "achieved") this.#announce();
			} else if (!this.#launch.planning) this.#finish(this.#launch);
		}
		this.#events.changed();
		return goal;
	}

	/** Put a task that is not running back to work, whatever it ended as. */
	#revive(reason: string): void {
		this.#end();
		this.#store.setIntentStatusWhere("running", "interrupted");
		this.#store.endAllRuns();
		this.#store.setIntentStatusWhere("interrupted", "pending");
		this.#store.bumpGeneration();
		this.#store.setGoalStatus("running");
		this.#store.claimGoal();
		this.#events.changed();
		this.#begin(reason);
	}

	async drop(): Promise<void> {
		this.#requireGoal();
		await this.#halt();
		this.#store.drop();
		this.#events.changed();
	}

	async dispose(): Promise<void> {
		this.#end();
		await this.#settle();
	}

	/** Invalidate every outstanding run, abort dispatches and wait for them. */
	async #halt(): Promise<void> {
		this.#store.bumpGeneration();
		this.#end();
		await this.#settle();
		this.#agents.clear();
	}

	/** Abort the current launch and its timers without touching the goal. */
	#end(): void {
		const launch = this.#launch;
		if (!launch) return;
		this.#launch = undefined;
		launch.controller.abort();
		clearTimeout(launch.debounce);
		clearInterval(launch.tick);
	}

	/** The engine itself stops the goal: its workers are aborted, so their intents wait for a resume. */
	#abandon(): void {
		this.#store.setIntentStatusWhere("running", "interrupted");
		this.#store.setGoalStatus("stopped");
		this.#end();
	}

	async #settle(): Promise<void> {
		if (this.#inflight.size === 0) return;
		const timeout = Promise.withResolvers<void>();
		const timer = setTimeout(timeout.resolve, LIMITS.stopWaitMs);
		await Promise.race([Promise.allSettled([...this.#inflight]), timeout.promise]);
		clearTimeout(timer);
	}

	#track(promise: Promise<unknown>): void {
		this.#inflight.add(promise);
		promise.finally(() => this.#inflight.delete(promise)).catch(() => {});
	}

	/** omp refuses to reuse a subagent id within a process, so ids carry goal, generation and a counter. */
	#agentId(kind: AgentKind, generation: number): string {
		return `${AGENT_PREFIX[kind]}${this.#store.taskId.slice(0, 6)}G${generation}N${++this.#seq}`;
	}

	/** The launch, while it may still act: not ended, goal unchanged and running. */
	#live(launch: Launch | undefined = this.#launch): launch is Launch {
		if (!launch || launch !== this.#launch || launch.controller.signal.aborted) return false;
		const goal = this.#store.getGoal();
		return goal !== undefined && goal.generation === launch.generation && goal.status === "running";
	}

	#begin(reason: string): void {
		const goal = this.#store.getGoal();
		if (!goal) return;
		this.#end();
		const launch: Launch = {
			generation: goal.generation,
			controller: new AbortController(),
			workers: new Map(),
			wake: [reason],
			debounce: undefined,
			tick: setInterval(() => this.#onTick(launch), this.#timing.tickMs),
			planning: false,
			rounds: 0,
			lastRoundAt: Date.now(),
			hints: this.#store.listNodes({ kind: "hint" }).length,
		};
		this.#launch = launch;
		if (goal.decomposed_at === null) this.#track(this.#decompose(launch).catch(err => this.#fail(launch, err)));
		else this.#plan(launch);
	}

	/** The engine cannot go on: stop the task and say why. */
	#fail(launch: Launch, err: unknown): void {
		if (!this.#live(launch)) return;
		this.#abandon();
		const goal = this.#store.getGoal();
		this.#events.notify(`ARTEX: task #${goal?.number}: engine error: ${err instanceof Error ? err.message : String(err)}`, "error");
		this.#events.changed();
	}

	/** Round 0 (ARTEX goal decomposer): split the main goal into goals, then hand over to the planner. */
	async #decompose(launch: Launch): Promise<void> {
		const goal = this.#requireGoal();
		// Wake-ups only collect their reasons until the planner can run.
		launch.planning = true;
		let problem = "the decomposer submitted no goals";
		for (let attempt = 1; attempt <= DECOMPOSE_TRIES; attempt++) {
			const id = this.#agentId("goals", launch.generation);
			const run = this.#store.beginRun("planner", launch.generation, undefined, id);
			const assignment = [`run_token: ${run.token}`, "Main goal:", goal.prompt, ...(attempt > 1 ? ["", DECOMPOSE_RETRY] : [])].join("\n");
			const result = await this.#run(launch, { role: "goals", goalId: run.goal_id, runToken: run.token, assignment, id });
			this.#store.endRun(run.token, result.output || result.error || undefined);
			if (!this.#live(launch)) return;
			if (this.#store.getGoal()?.decomposed_at != null) {
				launch.planning = false;
				launch.lastRoundAt = Date.now();
				this.#plan(launch);
				return;
			}
			if (!result.ok) {
				problem = clip(result.error || result.output || "the decomposer failed", 300);
				break;
			}
		}
		this.#abandon();
		this.#events.notify(`ARTEX: task #${goal.number}: goal decomposition failed: ${problem}; use /artex #${goal.number} resume to try again.`, "error");
		this.#events.changed();
	}

	/** Ask for a planner round; bursts within the debounce window become one round. */
	#wake(reason: string, launch: Launch | undefined = this.#launch): void {
		if (!this.#live(launch)) return;
		if (!launch.wake.includes(reason)) launch.wake.push(reason);
		if (launch.planning || launch.debounce) return;
		launch.debounce = setTimeout(() => {
			launch.debounce = undefined;
			this.#plan(launch);
		}, this.#timing.debounceMs);
	}

	#plan(launch: Launch): void {
		if (!this.#live(launch) || launch.planning || launch.wake.length === 0) return;
		const reasons = launch.wake.splice(0);
		launch.planning = true;
		const round = this.#runPlanner(launch, reasons)
			.catch(err => this.#fail(launch, err))
			.finally(() => {
				launch.planning = false;
				launch.lastRoundAt = Date.now();
				this.#afterRound(launch);
				this.#events.changed();
			});
		this.#track(round);
	}

	#afterRound(launch: Launch): void {
		if (launch !== this.#launch) return;
		const goal = this.#store.getGoal();
		if (!goal || goal.generation !== launch.generation) return;
		if (goal.status !== "running") {
			this.#finish(launch);
			return;
		}
		this.#pump(launch);
		if (launch.wake.length > 0) {
			this.#wake(launch.wake[0] as string, launch);
			return;
		}
		if (launch.workers.size === 0 && this.#store.listNodes({ kind: "intent", status: "pending" }).length === 0) {
			this.#store.setGoalStatus("blocked", "Planner added no new intents");
			this.#finish(launch);
		}
	}

	/** The goal left `running` (resolved or blocked): stop remaining workers and announce it. */
	#finish(launch: Launch): void {
		for (const slot of launch.workers.values()) this.#stopIntent(slot.intentId, "goal resolved", "engine");
		this.#end();
		this.#announce();
	}

	#announce(): void {
		const goal = this.#store.getGoal();
		if (goal?.status !== "achieved" && goal?.status !== "blocked") return;
		this.#events.notify(`ARTEX: task #${goal.number} ${goal.status}: ${goal.summary ?? ""}`.trim(), goal.status === "achieved" ? "info" : "warning");
	}

	async #runPlanner(launch: Launch, reasons: string[]): Promise<void> {
		launch.rounds++;
		const goal = this.#store.getGoal();
		if (!goal) return;
		if (launch.rounds > LIMITS.maxPlannerRounds) {
			this.#abandon();
			this.#events.notify(
				`ARTEX: task #${goal.number} stopped after ${LIMITS.maxPlannerRounds} planner rounds; use /artex #${goal.number} resume to continue.`,
				"warning",
			);
			return;
		}
		// Fold settled work no live intent depends on before the planner reads the overview (ARTEX cold digests).
		maintainCold(this.#store, this.#store.plannerRounds() + 1);
		const id = this.#agentId("planner", launch.generation);
		const run = this.#store.beginRun("planner", launch.generation, undefined, id);
		const running = this.#store.listNodes({ kind: "intent", status: "running" });
		const pending = this.#store.listNodes({ kind: "intent", status: "pending" });
		const now = Date.now();
		const startedAt = new Map(Array.from(this.#agents.values(), a => [a.intentId, a.startedAt] as const));
		const asking = new Map(this.#store.openQuestions().map(q => [q.intent_id, q.question] as const));
		const waiting = (id: string) => (asking.has(id) ? ` [waiting for the operator: ${(asking.get(id) as string).replace(/\s+/g, " ").slice(0, 120)}]` : "");
		const heartbeat = reasons.includes("heartbeat");
		const assignment = [
			`run_token: ${run.token}`,
			`Main goal: ${goal.prompt}`,
			`Goals:\n${this.#store.subgoals().map(g => `- #${g.number} [${g.status}] ${g.id}: ${g.content}`).join("\n")}`,
			`Round ${launch.rounds}. Woken by: ${reasons.join("; ")}.`,
			running.length
				? `Running now (workers keep going while you plan):\n${running.map(n => `- ${n.id} (${duration(now - (startedAt.get(n.id) ?? now))})${waiting(n.id)}: ${n.content}`).join("\n")}`
				: "No intent is running.",
			`Pending intents: ${pending.length}.`,
			heartbeat
				? "This is a heartbeat round: review the running intents (artex_worker_trace), artex_work_steer the stalled or off-track ones, artex_work_kill the ones whose whole direction is wrong; then judge the goals."
				: "",
			`Read the graph, prove the goals the facts settle, then add at most ${MAX_INTENTS_PER_ROUND} intents for open goals (the most valuable next directions; more in later rounds), or add nothing when pending and running intents already cover every direction.`,
		]
			.filter(Boolean)
			.join("\n");
		const result = await this.#run(launch, { role: "planner", goalId: run.goal_id, runToken: run.token, assignment, id });
		this.#store.endRun(run.token, result.output || undefined);
		if (!result.ok && !result.aborted && this.#live(launch)) {
			throw new ArtexError(`planner failed: ${result.error ?? result.output.slice(0, 300)}`);
		}
	}

	/** Hand pending intents, oldest first, to free worker slots. */
	#pump(launch: Launch): void {
		if (!this.#live(launch)) return;
		const limit = Math.max(1, this.#settings().workers);
		for (const intent of this.#store.listNodes({ kind: "intent", status: "pending" })) {
			if (launch.workers.size >= limit) break;
			if (!launch.workers.has(intent.id)) this.#startWorker(launch, intent);
		}
	}

	#startWorker(launch: Launch, intent: GraphNode): void {
		const goal = this.#store.getGoal();
		if (!goal) return;
		this.#store.setIntentStatus(intent.id, "running");
		const id = this.#agentId("worker", launch.generation);
		const slot: WorkerSlot = { intentId: intent.id, agentId: id, controller: new AbortController() };
		launch.workers.set(intent.id, slot);
		const run = this.#store.beginRun("worker", launch.generation, intent.id, id);
		const spawnedBy = this.#store.edgesOf(intent.id).filter(e => e.kind === "spawns" && e.to_id === intent.id);
		const serves = spawnedBy.map(e => this.#store.getNode(e.from_id)).find(n => n?.kind === "subgoal");
		const assignment = [
			`run_token: ${run.token}`,
			`Intent ${intent.id} (your only job this time: do just this one, produce facts, stop when done): ${intent.content}`,
			`Main goal: ${goal.prompt}`,
			...(serves ? [`Your intent serves goal #${serves.number}: ${serves.content}`] : []),
			"",
			workerContext(this.#store, intent.id),
		].join("\n");
		const work = this.#run(launch, {
			role: "worker",
			goalId: run.goal_id,
			runToken: run.token,
			assignment,
			id,
			intentId: intent.id,
			signal: slot.controller.signal,
		}).then(result => {
			// Nobody else settles this intent once its worker is gone: also when omp aborted the worker itself, or
			// the planner resolved the goal moments ago. Our own aborts set the status first or end the launch.
			if (launch === this.#launch && this.#store.getNode(intent.id)?.status === "running") {
				this.#store.setIntentStatus(intent.id, "failed");
				const detail = (result.error || result.output || (result.aborted ? "aborted" : "no output")).slice(0, 500);
				this.#store.addNode({ kind: "fact", author: "engine", content: `[failed] worker exited without finishing: ${detail}` }, [
					{ from: intent.id, to: "$self", kind: "yields" },
				]);
			}
			this.#store.endRun(run.token, result.output || result.error || undefined);
			for (const q of this.#store.openQuestions()) if (q.agent_id === id) this.#store.closeQuestion(q.id, "cancelled", null);
			launch.workers.delete(intent.id);
			const status = this.#store.getNode(intent.id)?.status ?? "gone";
			this.#wake(`worker finished: intent ${intent.id} (${status})`, launch);
			this.#pump(launch);
			this.#events.changed();
		});
		this.#track(work);
	}

	async #run(
		launch: Launch,
		req: Omit<DispatchRequest, "onProgress" | "signal"> & { intentId?: string; signal?: AbortSignal },
	): Promise<DispatchResult> {
		const signal = req.signal ? AbortSignal.any([launch.controller.signal, req.signal]) : launch.controller.signal;
		const view: AgentView = { id: req.id, role: req.role === "goals" ? "planner" : req.role, intentId: req.intentId, startedAt: Date.now(), lastLine: "starting" };
		this.#agents.set(req.id, view);
		this.#events.changed();
		const promise = this.#dispatch({
			role: req.role,
			goalId: req.goalId,
			runToken: req.runToken,
			assignment: req.assignment,
			id: req.id,
			signal,
			onProgress: line => {
				view.lastLine = line;
				this.#events.changed();
			},
		}).catch((err): DispatchResult => ({ ok: false, output: "", error: err instanceof Error ? err.message : String(err), aborted: signal.aborted }));
		this.#track(promise);
		try {
			return await promise;
		} finally {
			this.#agents.delete(req.id);
			this.#events.changed();
		}
	}

	/** Mark an intent stopped with a fact saying who stopped it and why; abort its worker when one runs. */
	#stopIntent(intentId: string, reason: string, by: string): void {
		this.#store.setIntentStatus(intentId, "stopped");
		this.#store.addNode({ kind: "fact", author: "engine", content: `[stopped by ${by}] ${reason}` }, [
			{ from: intentId, to: "$self", kind: "yields" },
		]);
		this.#launch?.workers.get(intentId)?.controller.abort();
	}

	#onTick(launch: Launch): void {
		if (!this.#live(launch)) return;
		// Renew the owner lease so another omp process opening this project leaves the goal alone.
		this.#store.claimGoal();
		for (const command of this.#store.pendingCommands()) this.#track(this.#execute(launch, command));
		// Intents the planner adds mid-round start without waiting for the round to end.
		this.#pump(launch);
		for (const question of this.#store.openQuestions()) {
			if (question.announced_at !== null) continue;
			this.#store.markAnnounced(question.id);
			this.#events.askOperator?.(question, this.#store.getNode(question.intent_id));
			this.#events.changed();
		}
		const hints = this.#store.listNodes({ kind: "hint" }).length;
		if (hints > launch.hints) {
			launch.hints = hints;
			this.#wake("user hint", launch);
		}
		const heartbeatMs = this.#settings().heartbeatSeconds * 1000;
		if (!launch.planning && !launch.debounce && Date.now() - launch.lastRoundAt >= heartbeatMs) this.#wake("heartbeat", launch);
	}

	async #execute(launch: Launch, command: Command): Promise<void> {
		// Claim it first so the next tick does not run it again.
		this.#store.finishCommand(command.id, "processing");
		const intent = this.#store.getNode(command.intent_id);
		const result = await this.#carryOut(launch, command, intent).catch(err => `failed: ${err instanceof Error ? err.message : String(err)}`);
		this.#store.finishCommand(command.id, result);
		this.#events.changed();
	}

	async #carryOut(launch: Launch, command: Command, intent: GraphNode | undefined): Promise<string> {
		if (!intent || intent.kind !== "intent") return `failed: no intent ${command.intent_id}`;
		const slot = launch.workers.get(intent.id);
		if (command.kind === "kill") {
			if (intent.status !== "running" && intent.status !== "pending") return `failed: intent is ${intent.status}`;
			this.#stopIntent(intent.id, command.body, command.author);
			return slot ? `stopped: worker ${slot.agentId} aborted` : "stopped: pending intent cancelled";
		}
		if (!slot) return `failed: intent is ${intent.status}, no worker is running it`;
		if (!this.#steer) return "failed: steering is unavailable";
		const sender = STEER_SENDER[command.author] ?? "ArtexPlanner";
		const who = command.author === "main" ? "the user" : "the ARTEX planner";
		const body = `[ARTEX steer from ${who}] ${command.body}\n(Follow this within your intent; no reply is needed.)`;
		const outcome = await this.#steer(slot.agentId, sender, body);
		return `delivered to ${slot.agentId} (${outcome})`;
	}
}

export function createEngine(
	store: GraphStore,
	dispatch: Dispatcher,
	events: EngineEvents,
	settings: () => EngineSettings,
	options: EngineOptions = {},
): Engine {
	return new GoalEngine(store, dispatch, events, settings, options);
}
