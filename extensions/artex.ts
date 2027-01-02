import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { loadConfig } from "../lib/config";
import { runConfigCommand } from "../lib/config-command";
import { artexCompletions } from "../lib/completions";
import { createDispatcher, createSteerer } from "../lib/dispatch";
import { parseCommand, USAGE } from "../lib/command";
import { ArtexError, type Goal, openStore, type ProjectStore } from "../lib/store";
import { TaskManager } from "../lib/tasks";
import { deniedTools, goalStartedMessage, operatorMessage, registerGraphTools } from "../lib/tools";
import { PLANNER_KEY } from "../lib/agent-state";
import { agentTranscript, TranscriptReader } from "../lib/transcript";
import { confirmRemoveTask, showHistory, showTask } from "../lib/view";
import { startWebServer, type WebServer } from "../lib/web";

/** Built web UI shipped with the package. */
const WEB_DIST = path.join(import.meta.dir, "..", "web", "dist");

const dbPath = (cwd: string) => path.join(cwd, ".omp", "artex", "graph.sqlite");

// Tool-side connections, shared by every session in this thread (main and in-process subagents).
const toolStores = new Map<string, ProjectStore>();
function toolStore(cwd: string): ProjectStore {
	let store = toolStores.get(cwd);
	if (!store) {
		if (!fs.existsSync(dbPath(cwd))) throw new ArtexError("no task. Start one with /artex <prompt>.");
		store = openStore(dbPath(cwd));
		toolStores.set(cwd, store);
	}
	return store;
}

interface MainState {
	ctx: ExtensionContext;
	/** Open only once the project has a graph database; the first task creates it. */
	tasks?: TaskManager;
	web?: WebServer;
}

/** The web server (random localhost port), started on first use; it runs while the project has a task. */
function ensureWeb(state: MainState, tasks: TaskManager): WebServer | undefined {
	if (state.web) return state.web;
	if (!fs.existsSync(path.join(WEB_DIST, "index.html"))) {
		state.ctx.ui.notify(`ARTEX: web UI is not built (${WEB_DIST}). Run BUN_BE_BUN=1 omp run build:web in the package directory.`, "warning");
		return undefined;
	}
	const reader = new TranscriptReader();
	state.web = startWebServer({
		distDir: WEB_DIST,
		payload: task => {
			const snapshot = task === null ? undefined : tasks.store(task)?.snapshot();
			return { tasks: tasks.list(), snapshot: snapshot ?? null, agents: snapshot ? tasks.agents(snapshot.goal.id) : [] };
		},
		transcript: (task, key) => {
			// Only rows of that task: a key never reaches the filesystem otherwise.
			const runs = tasks.store(task)?.listRuns();
			if (!runs || (key !== PLANNER_KEY && !runs.some(r => r.agent_id === key))) return undefined;
			return agentTranscript(state.ctx.cwd, task, key, runs, reader);
		},
		onError: err => state.ctx.ui.notify(`ARTEX: web error: ${err instanceof Error ? err.message : String(err)}`, "error"),
	});
	return state.web;
}

/** Print the address of a task's page, or of the task list. */
function announceWeb(state: MainState, tasks: TaskManager, task?: string): void {
	const web = ensureWeb(state, tasks);
	if (web) state.ctx.ui.notify(`ARTEX web: ${web.urlOf(task)}`, "info");
}

function stopWeb(state: MainState): void {
	state.web?.stop();
	state.web = undefined;
}

async function closeState(state: MainState): Promise<void> {
	stopWeb(state);
	await state.tasks?.dispose();
}

/** Tell the user about tasks that were cut off, and about those another omp process is running. */
function reportRecovery(ctx: ExtensionContext, found: ReturnType<TaskManager["recover"]>): void {
	const numbers = (tasks: Goal[]) => tasks.map(t => `#${t.number}`).join(", ");
	const [first, ...more] = found.interrupted;
	if (first && more.length === 0) {
		ctx.ui.notify(`ARTEX: task #${first.number} was interrupted; use /artex #${first.number} resume to continue.`, "warning");
	} else if (first) {
		ctx.ui.notify(`ARTEX: tasks ${numbers(found.interrupted)} were interrupted; use /artex #n resume to continue one.`, "warning");
	}
	for (const { task, pid } of found.elsewhere) {
		ctx.ui.notify(`ARTEX: task #${task.number} is running in another omp process (pid ${pid}) for this project.`, "info");
	}
}

export default function (pi: ExtensionAPI) {
	pi.setLabel("ARTEX");
	registerGraphTools(pi, toolStore);

	let main: MainState | undefined;

	const refreshStatus = () => {
		if (!main) return;
		const { tasks, ctx, web } = main;
		ctx.ui.setStatus("artex", tasks?.status());
		// The last task can also be deleted from the history view.
		if (web && tasks?.list().length === 0) stopWeb(main);
		else web?.changed();
	};

	/** The project's tasks, opened on first use. Creates the database when there is none. */
	const openTasks = (state: MainState): TaskManager => {
		if (state.tasks) return state.tasks;
		const tasks = new TaskManager(openStore(dbPath(state.ctx.cwd)), state.ctx.cwd, {
			dispatch: createDispatcher(pi, () => state.ctx),
			steer: createSteerer(pi),
			settings: () => {
				const config = loadConfig(state.ctx.cwd);
				return { workers: config.workers, heartbeatSeconds: config.heartbeatSeconds };
			},
			notify: (msg, level) => state.ctx.ui.notify(msg, level),
			changed: refreshStatus,
			// Starts a main-agent turn when idle (queued after the current one otherwise): it asks the user and coordinates.
			askOperator: (question, intent, task) =>
				pi.sendMessage(
					{ customType: "artex-question", content: operatorMessage(question, intent, task), display: true, attribution: "agent" },
					{ triggerTurn: true, deliverAs: "followUp" },
				),
		});
		state.tasks = tasks;
		reportRecovery(state.ctx, tasks.recover());
		return tasks;
	};

	/** The tasks of a project that has any, possibly created by another omp process since this session started. */
	const existingTasks = (state: MainState): TaskManager | undefined =>
		state.tasks ?? (fs.existsSync(dbPath(state.ctx.cwd)) ? openTasks(state) : undefined);

	const requireTasks = (state: MainState): TaskManager => {
		const tasks = existingTasks(state);
		if (!tasks || tasks.list().length === 0) throw new ArtexError("no task. Start one with /artex <prompt>.");
		return tasks;
	};

	const runCommand = async (state: MainState, args: string): Promise<void> => {
		const { ctx } = state;
		const command = parseCommand(args);
		const say = (msg: string) => ctx.ui.notify(`ARTEX: ${msg}`, "info");
		switch (command.kind) {
			case "usage":
				say(USAGE);
				return;
			case "config":
				await runConfigCommand(ctx, command.args);
				return;
			case "create": {
				const tasks = openTasks(state);
				const task = tasks.create(command.prompt);
				say(`task #${task.number} started.`);
				announceWeb(state, tasks, task.id);
				// The main agent learns the task and confirms ARTEX picked it up (a turn starts when idle).
				pi.sendMessage(
					{ customType: "artex-goal", content: goalStartedMessage(task), display: true, attribution: "agent" },
					{ triggerTurn: true, deliverAs: "followUp" },
				);
				return;
			}
		}
		const tasks = requireTasks(state);
		switch (command.kind) {
			case "history":
				await showHistory(ctx, tasks);
				return;
			case "show": {
				const all = tasks.list();
				const clear = command.task !== undefined || all.length === 1 || all.filter(t => t.status === "running").length === 1;
				if (clear) await showTask(ctx, tasks, tasks.find(command.task, ["running"], "use /artex #n show").id);
				else await showHistory(ctx, tasks);
				return;
			}
			case "web":
				announceWeb(state, tasks, command.task === undefined ? undefined : tasks.find(command.task, [], "").id);
				return;
			case "stop": {
				const task = tasks.find(command.task, ["running"], "use /artex #n stop");
				await tasks.stop(task.id);
				say(`task #${task.number} stopped; use /artex #${task.number} resume to continue.`);
				return;
			}
			case "resume": {
				const task = tasks.find(command.task, ["stopped", "interrupted"], "use /artex #n resume");
				tasks.resume(task.id);
				say(`task #${task.number} resumed.`);
				announceWeb(state, tasks, task.id);
				return;
			}
			case "hint": {
				const task = tasks.find(command.task, ["running"], "use /artex #n hint <text>");
				tasks.hint(task.id, command.text);
				say(`hint added to task #${task.number}.`);
				return;
			}
			case "add": {
				const task = tasks.find(command.task, ["running"], "use /artex #n --add <goal>");
				const goal = tasks.addGoal(task.id, command.goal);
				say(`goal ${goal.number} added to task #${task.number}: ${goal.content}`);
				return;
			}
			case "remove": {
				const task = tasks.find(command.task, ["running"], "use /artex #n --remove <goal number>");
				const goal = tasks.removeGoal(task.id, command.goal);
				say(`goal ${goal.number} removed from task #${task.number}: ${goal.content}`);
				return;
			}
			case "remove-task": {
				const task = tasks.find(command.task, [], "use /artex --remove-task <n>");
				if (ctx.hasUI && !(await confirmRemoveTask(ctx, task))) return;
				await tasks.remove(task.id);
				say(`task #${task.number} deleted.`);
				return;
			}
		}
	};

	pi.on("session_start", async (_event, ctx) => {
		// Each session sees only the ARTEX tools its role may call (the tools also check on every call).
		const denied = new Set(deniedTools(ctx.agent));
		const active = pi.getActiveTools();
		if (active.some(name => denied.has(name))) await pi.setActiveTools(active.filter(name => !denied.has(name)));
		if (ctx.agent.kind !== "main") return;
		const previous = main;
		main = undefined;
		if (previous) await closeState(previous);
		main = { ctx };
		existingTasks(main);
		refreshStatus();
	});

	pi.on("session_shutdown", async (_event, ctx) => {
		if (ctx.agent.kind !== "main" || !main) return;
		const state = main;
		main = undefined;
		await closeState(state);
	});

	pi.registerCommand("artex", {
		description: "ARTEX goal engine: /artex <prompt> | history | [#n] show | [#n] --add <goal> | --remove-task [n] | config",
		getArgumentCompletions: (prefix: string) =>
			artexCompletions(
				prefix,
				() => (main ? main.ctx.models.list().map(m => `${m.provider}/${m.id}`) : []),
				() => main?.tasks?.list() ?? [],
			),
		handler: async (args, ctx) => {
			if (ctx.agent.kind !== "main" || !main) {
				ctx.ui.notify("ARTEX: only available in the main session.", "error");
				return;
			}
			main.ctx = ctx;
			try {
				await runCommand(main, args);
			} catch (err) {
				if (!(err instanceof ArtexError)) throw err;
				ctx.ui.notify(err.message, "error");
			} finally {
				refreshStatus();
			}
		},
	});
}
