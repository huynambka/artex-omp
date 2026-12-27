import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { loadConfig } from "../lib/config";
import { runConfigCommand } from "../lib/config-command";
import { artexCompletions } from "../lib/completions";
import { createDispatcher, createSteerer } from "../lib/dispatch";
import { createEngine, type Engine } from "../lib/engine";
import { ArtexError, type GraphStore, liveOwner, openStore } from "../lib/store";
import { deniedTools, goalStartedMessage, operatorMessage, registerGraphTools } from "../lib/tools";
import { PLANNER_KEY } from "../lib/agent-state";
import { agentTranscript, TranscriptReader, transcriptDir } from "../lib/transcript";
import { showArtex } from "../lib/view";
import { startWebServer, type WebServer } from "../lib/web";

/** Built web UI shipped with the package. */
const WEB_DIST = path.join(import.meta.dir, "..", "web", "dist");

const USAGE = "ARTEX: usage: /artex <prompt> | show | web | config | hint <text> | stop | resume | drop";
const dbPath = (cwd: string) => path.join(cwd, ".omp", "artex", "graph.sqlite");

/** Another live process (never this one: a session restart here has already disposed its engine). */
function otherProcessAlive(pid: number): boolean {
	if (pid === process.pid) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		return (err as NodeJS.ErrnoException).code === "EPERM";
	}
}

/** Refuse controls that would disturb a goal another omp process is running in this project. */
function assertOwned(store: GraphStore): void {
	const goal = store.getGoal();
	const pid = goal && liveOwner(goal, otherProcessAlive);
	if (pid !== undefined) throw new ArtexError(`the goal is running in another omp process (pid ${pid}); control it from there.`);
}

// Tool-side connections, shared by every session in this thread (main and in-process subagents).
const toolStores = new Map<string, GraphStore>();
function toolStore(cwd: string): GraphStore {
	let store = toolStores.get(cwd);
	if (!store) {
		if (!fs.existsSync(dbPath(cwd))) throw new ArtexError("no active goal.");
		store = openStore(dbPath(cwd));
		toolStores.set(cwd, store);
	}
	return store;
}

interface Graph {
	store: GraphStore;
	engine: Engine;
}

interface MainState {
	ctx: ExtensionContext;
	/** Open only once the project has a graph database; the first goal creates it. */
	graph?: Graph;
	web?: WebServer;
}

/** Start the graph web server (random localhost port) while a goal exists; announce the URL once. */
function ensureWeb(state: MainState): WebServer | undefined {
	if (state.web) return state.web;
	const graph = state.graph;
	if (!graph?.store.getGoal()) return undefined;
	if (!fs.existsSync(path.join(WEB_DIST, "index.html"))) {
		state.ctx.ui.notify(`ARTEX: web UI is not built (${WEB_DIST}). Run BUN_BE_BUN=1 omp run build:web in the package directory.`, "warning");
		return undefined;
	}
	const reader = new TranscriptReader();
	state.web = startWebServer({
		distDir: WEB_DIST,
		payload: () => ({ snapshot: graph.store.snapshot() ?? null, agents: graph.engine.agents() }),
		transcript: key => {
			const goal = graph.store.getGoal();
			if (!goal) return undefined;
			// Only rows of the current goal: a key never reaches the filesystem otherwise.
			const runs = graph.store.listRuns();
			if (key !== PLANNER_KEY && !runs.some(r => r.agent_id === key)) return undefined;
			return agentTranscript(state.ctx.cwd, goal.id, key, runs, reader);
		},
		onError: err => state.ctx.ui.notify(`ARTEX: web error: ${err instanceof Error ? err.message : String(err)}`, "error"),
	});
	state.ctx.ui.notify(`ARTEX web: ${state.web.url}`, "info");
	return state.web;
}

function stopWeb(state: MainState): void {
	state.web?.stop();
	state.web = undefined;
}

async function closeState(state: MainState): Promise<void> {
	await state.graph?.engine.dispose();
	stopWeb(state);
	state.graph?.store.close();
}

/** `/artex web`: print the web view's address, starting the server if it is not running. */
function showWebUrl(state: MainState): void {
	if (!state.graph?.store.getGoal()) throw new ArtexError("no goal; the web view runs while a goal exists. Start one with /artex <prompt>.");
	const running = state.web !== undefined;
	const web = ensureWeb(state);
	// A freshly started server already announced its URL.
	if (web && running) state.ctx.ui.notify(`ARTEX web: ${web.url}`, "info");
}

export default function (pi: ExtensionAPI) {
	pi.setLabel("ARTEX");
	registerGraphTools(pi, toolStore);

	let main: MainState | undefined;

	const refreshStatus = () => {
		if (!main) return;
		const { graph, ctx, web } = main;
		const goal = graph?.store.getGoal();
		if (graph && goal) {
			const questions = graph.store.openQuestions().length;
			const asking = questions ? ` · ${questions} question${questions === 1 ? "" : "s"} for you` : "";
			ctx.ui.setStatus("artex", `ARTEX ${goal.status} · ${graph.engine.agents().length} agent${asking}`);
		} else {
			ctx.ui.setStatus("artex", undefined);
		}
		web?.changed();
	};

	/** The project's graph, opened on first use. Creates the database when there is none. */
	const openGraph = (state: MainState): Graph => {
		if (state.graph) return state.graph;
		const store = openStore(dbPath(state.ctx.cwd));
		const engine = createEngine(
			store,
			createDispatcher(pi, () => state.ctx),
			{
				notify: (msg, level) => state.ctx.ui.notify(msg, level),
				changed: refreshStatus,
				// Starts a main-agent turn when idle (queued after the current one otherwise): it asks the user and coordinates.
				askOperator: (question, intent) =>
					pi.sendMessage(
						{ customType: "artex-question", content: operatorMessage(question, intent), display: true, attribution: "agent" },
						{ triggerTurn: true, deliverAs: "followUp" },
					),
			},
			() => {
				const config = loadConfig(state.ctx.cwd);
				return { workers: config.workers, heartbeatSeconds: config.heartbeatSeconds };
			},
			{ steer: createSteerer(pi) },
		);
		state.graph = { store, engine };
		if (store.recoverInterrupted(otherProcessAlive)) {
			state.ctx.ui.notify("ARTEX: the goal was interrupted; use /artex resume to continue or /artex drop to delete it.", "warning");
		} else {
			const goal = store.getGoal();
			const owner = goal && liveOwner(goal, otherProcessAlive);
			if (owner !== undefined) state.ctx.ui.notify(`ARTEX: a goal is running in another omp process (pid ${owner}) for this project.`, "info");
		}
		return state.graph;
	};

	/** The graph of a project that has one, possibly created by another omp process since this session started. */
	const existingGraph = (state: MainState): Graph | undefined =>
		state.graph ?? (fs.existsSync(dbPath(state.ctx.cwd)) ? openGraph(state) : undefined);

	const requireGraph = (state: MainState): Graph => {
		const graph = existingGraph(state);
		if (!graph) throw new ArtexError("no goal. Start one with /artex <prompt>.");
		return graph;
	};

	pi.on("session_start", async (_event, ctx) => {
		// Each session sees only the ARTEX tools its role may call (the tools also check on every call).
		const denied = new Set(deniedTools(ctx.agent));
		const active = pi.getActiveTools();
		if (active.some(name => denied.has(name))) await pi.setActiveTools(active.filter(name => !denied.has(name)));
		if (ctx.agent.kind !== "main") return;
		if (main) await closeState(main);
		main = { ctx };
		existingGraph(main);
		refreshStatus();
	});

	pi.on("session_shutdown", async (_event, ctx) => {
		if (ctx.agent.kind !== "main" || !main) return;
		const state = main;
		main = undefined;
		await closeState(state);
	});

	pi.registerCommand("artex", {
		description: "ARTEX goal engine: /artex <prompt> | show | web | config | hint <text> | stop | resume | drop",
		getArgumentCompletions: (prefix: string) =>
			artexCompletions(prefix, () => (main ? main.ctx.models.list().map(m => `${m.provider}/${m.id}`) : [])),
		handler: async (args, ctx) => {
			if (ctx.agent.kind !== "main" || !main) {
				ctx.ui.notify("ARTEX: only available in the main session.", "error");
				return;
			}
			main.ctx = ctx;
			const input = args.trim();
			const [head = "", ...rest] = input.split(/\s+/);
			const tail = input.slice(head.length).trim();
			try {
				if (!input) {
					ctx.ui.notify(USAGE, "info");
				} else if (rest.length === 0 && head === "web") {
					existingGraph(main);
					showWebUrl(main);
				} else if (rest.length === 0 && head === "show") {
					const { store, engine } = requireGraph(main);
					await showArtex(ctx, store, engine);
				} else if (rest.length === 0 && head === "stop") {
					const { store, engine } = requireGraph(main);
					assertOwned(store);
					await engine.stop();
					ctx.ui.notify("ARTEX: stopped; use /artex resume to continue.", "info");
				} else if (rest.length === 0 && head === "resume") {
					const { store, engine } = requireGraph(main);
					assertOwned(store);
					engine.resume();
					ctx.ui.notify("ARTEX: goal resumed.", "info");
					ensureWeb(main);
				} else if (rest.length === 0 && head === "drop") {
					const { store, engine } = requireGraph(main);
					assertOwned(store);
					const goalId = store.getGoal()?.id;
					await engine.drop();
					stopWeb(main);
					if (goalId) fs.rmSync(transcriptDir(ctx.cwd, goalId), { recursive: true, force: true });
					ctx.ui.notify("ARTEX: goal and graph deleted.", "info");
				} else if (head === "config") {
					await runConfigCommand(ctx, rest);
				} else if (head === "hint") {
					if (!tail) throw new ArtexError(USAGE);
					requireGraph(main).engine.hint(tail);
					ctx.ui.notify("ARTEX: hint added.", "info");
				} else {
					openGraph(main).engine.start(input);
					ctx.ui.notify("ARTEX: goal started.", "info");
					ensureWeb(main);
					// The main agent learns the goal and confirms ARTEX picked it up (a turn starts when idle).
					pi.sendMessage(
						{ customType: "artex-goal", content: goalStartedMessage(input), display: true, attribution: "agent" },
						{ triggerTurn: true, deliverAs: "followUp" },
					);
				}
			} catch (err) {
				if (!(err instanceof ArtexError)) throw err;
				ctx.ui.notify(err.message, "error");
			} finally {
				refreshStatus();
			}
		},
	});
}
