// Every task of a project, each with its own engine, so several run at once. No omp imports: the host passes in
// what the engines need.
import * as fs from "node:fs";
import { type AgentView, createEngine, type Dispatcher, type Engine, type EngineSettings, type EngineTiming, type Steerer } from "./engine";
import { ArtexError, type Goal, type GoalStatus, type GraphNode, type GraphStore, liveOwner, type ProjectStore, type Question, type TaskSummary } from "./store";
import { transcriptDir } from "./transcript";
import { clip } from "./worker-context";

/** One line per task, newest first: `#2 [running] 1/3 goals · <prompt>`. */
export function taskLine(task: TaskSummary): string {
	return `#${task.number} [${task.status}] ${task.goals_met}/${task.goals_total} goals · ${clip(task.prompt, 80)}`;
}

export function taskLines(tasks: TaskSummary[]): string {
	return tasks.map(taskLine).join("\n");
}

/**
 * The task a command is about: the one named, the only one there is, or the only one whose status suits the
 * command. Anything else is refused with the list; there is no hidden "current task".
 */
export function pickTask(tasks: TaskSummary[], ref: number | undefined, eligible: readonly GoalStatus[], how: string): TaskSummary {
	if (tasks.length === 0) throw new ArtexError("no task. Start one with /artex <prompt>.");
	if (ref !== undefined) {
		const named = tasks.find(t => t.number === ref);
		if (!named) throw new ArtexError(`no task #${ref}.\n${taskLines(tasks)}`);
		return named;
	}
	const fitting = tasks.length === 1 ? tasks : tasks.filter(t => eligible.includes(t.status));
	if (fitting.length !== 1) throw new ArtexError(`several tasks; ${how}\n${taskLines(tasks)}`);
	return fitting[0] as TaskSummary;
}

/** What omp's status line says about ARTEX; finished tasks leave it empty. */
export function statusLine(tasks: TaskSummary[], agents: number, questions: number): string | undefined {
	const running = tasks.filter(t => t.status === "running");
	if (running.length > 0) {
		const what = running.length === 1 ? `#${running[0]?.number} running` : `${running.length} tasks running`;
		const asking = questions ? ` · ${questions} question${questions === 1 ? "" : "s"} for you` : "";
		return `ARTEX ${what} · ${agents} agent${agents === 1 ? "" : "s"}${asking}`;
	}
	const paused = tasks.filter(t => t.status === "stopped" || t.status === "interrupted");
	if (paused.length === 0) return undefined;
	return paused.length === 1 ? `ARTEX #${paused[0]?.number} ${paused[0]?.status}` : `ARTEX ${paused.length} tasks paused`;
}

/** What the engines need from omp. */
export interface TaskHost {
	dispatch: Dispatcher;
	steer?: Steerer;
	settings(): EngineSettings;
	notify(msg: string, level: "info" | "warning" | "error"): void;
	changed(): void;
	/** A worker asked the operator; the main session should ask the user and coordinate. */
	askOperator?(question: Question, intent: GraphNode | undefined, task: Goal): void;
	timing?: Partial<EngineTiming>;
}

/** Another live process (never this one: a session restart here has already disposed its engines). */
function otherProcessAlive(pid: number): boolean {
	if (pid === process.pid) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		return (err as NodeJS.ErrnoException).code === "EPERM";
	}
}

export class TaskManager {
	readonly #project: ProjectStore;
	readonly #cwd: string;
	readonly #host: TaskHost;
	readonly #alive: (pid: number) => boolean;
	readonly #engines = new Map<string, Engine>();

	constructor(project: ProjectStore, cwd: string, host: TaskHost, alive: (pid: number) => boolean = otherProcessAlive) {
		this.#project = project;
		this.#cwd = cwd;
		this.#host = host;
		this.#alive = alive;
	}

	/** Every task, newest first. */
	list(): TaskSummary[] {
		return this.#project.tasks();
	}

	find(ref: number | undefined, eligible: readonly GoalStatus[], how: string): TaskSummary {
		return pickTask(this.list(), ref, eligible, how);
	}

	store(id: string): GraphStore | undefined {
		return this.#project.task(id);
	}

	/** Live agents of one task, or of all. */
	agents(id?: string): AgentView[] {
		if (id !== undefined) return this.#engines.get(id)?.agents() ?? [];
		return [...this.#engines.values()].flatMap(e => e.agents());
	}

	status(): string | undefined {
		return statusLine(this.list(), this.agents().length, this.#project.openQuestionCount());
	}

	#engine(id: string): Engine {
		const known = this.#engines.get(id);
		if (known) return known;
		const store = this.#project.task(id);
		if (!store) throw new ArtexError("this task was deleted.");
		const host = this.#host;
		const engine = createEngine(
			store,
			host.dispatch,
			{
				notify: (msg, level) => host.notify(msg, level),
				changed: () => host.changed(),
				askOperator: (question, intent) => {
					const task = store.getGoal();
					if (task) host.askOperator?.(question, intent, task);
				},
			},
			() => host.settings(),
			{ steer: host.steer, timing: host.timing },
		);
		this.#engines.set(id, engine);
		return engine;
	}

	/** The engine of a task this process may control: not one another omp process is running. */
	#owned(id: string): Engine {
		const goal = this.#project.task(id)?.getGoal();
		const pid = goal && liveOwner(goal, this.#alive);
		if (pid !== undefined) throw new ArtexError(`task #${goal?.number} is running in another omp process (pid ${pid}); control it from there.`);
		return this.#engine(id);
	}

	create(prompt: string): Goal {
		const store = this.#project.createTask(prompt);
		this.#engine(store.taskId).start();
		return store.getGoal() as Goal;
	}

	async stop(id: string): Promise<void> {
		await this.#owned(id).stop();
	}

	resume(id: string): void {
		this.#owned(id).resume();
	}

	/** Allowed on a task another process runs: its engine reads new hints on its next tick. */
	hint(id: string, text: string): void {
		this.#engine(id).hint(text);
	}

	addGoal(id: string, text: string): GraphNode {
		return this.#owned(id).addGoal(text);
	}

	removeGoal(id: string, number: number): GraphNode {
		return this.#owned(id).removeGoal(number);
	}

	/** Stop the task and delete it with its graph and transcripts. */
	async remove(id: string): Promise<void> {
		await this.#owned(id).drop();
		this.#engines.delete(id);
		fs.rmSync(transcriptDir(this.#cwd, id), { recursive: true, force: true });
	}

	/** After opening the database: tasks found interrupted, and tasks other omp processes are running. */
	recover(): { interrupted: Goal[]; elsewhere: Array<{ task: Goal; pid: number }> } {
		const interrupted = this.#project.recoverInterrupted(this.#alive);
		const elsewhere = this.list().flatMap(task => {
			const pid = liveOwner(task, this.#alive);
			return pid === undefined ? [] : [{ task, pid }];
		});
		return { interrupted, elsewhere };
	}

	async dispose(): Promise<void> {
		await Promise.all([...this.#engines.values()].map(e => e.dispose()));
		this.#project.close();
	}
}
