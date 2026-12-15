import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { loadConfig } from "../lib/config";
import { runConfigCommand } from "../lib/config-command";
import { artexCompletions } from "../lib/completions";
import { createDispatcher } from "../lib/dispatch";
import { createEngine, type Engine } from "../lib/engine";
import { ArtexError, type GraphStore, openStore } from "../lib/store";
import { registerGraphTools } from "../lib/tools";
import { TranscriptReader, transcriptDir, transcriptFile } from "../lib/transcript";
import { showArtex } from "../lib/view";
import { startWebServer, type WebServer } from "../lib/web";

/** Built web UI shipped with the package. */
const WEB_DIST = path.join(import.meta.dir, "..", "web", "dist");

const USAGE = "ARTEX: dùng /artex <prompt> | show | web | config | hint <text> | stop | resume | drop";
const dbPath = (cwd: string) => path.join(cwd, ".omp", "artex", "graph.sqlite");

// Tool-side connections, shared by every session in this thread (main and in-process subagents).
const toolStores = new Map<string, GraphStore>();
function toolStore(cwd: string): GraphStore {
	let store = toolStores.get(cwd);
	if (!store) {
		store = openStore(dbPath(cwd));
		toolStores.set(cwd, store);
	}
	return store;
}

interface MainState {
	store: GraphStore;
	engine: Engine;
	ctx: ExtensionContext;
	web?: WebServer;
}

/** Start the graph web server on a random localhost port the first time /artex is used in a session. */
function ensureWeb(state: MainState): WebServer | undefined {
	if (state.web) return state.web;
	if (!fs.existsSync(path.join(WEB_DIST, "index.html"))) {
		state.ctx.ui.notify(`ARTEX: chưa build giao diện web (${WEB_DIST}). Chạy: BUN_BE_BUN=1 omp run build:web trong thư mục gói.`, "warning");
		return undefined;
	}
	const reader = new TranscriptReader();
	state.web = startWebServer({
		distDir: WEB_DIST,
		payload: () => ({ snapshot: state.store.snapshot() ?? null, agents: state.engine.agents() }),
		transcript: agentId => {
			const goal = state.store.getGoal();
			// Only agents of the current goal: the id never reaches the filesystem otherwise.
			if (!goal || !state.store.listRuns().some(r => r.agent_id === agentId)) return undefined;
			return reader.read(transcriptFile(state.ctx.cwd, goal.id, agentId));
		},
		onError: err => state.ctx.ui.notify(`ARTEX: web lỗi: ${err instanceof Error ? err.message : String(err)}`, "error"),
	});
	state.ctx.ui.notify(`ARTEX graph: ${state.web.url}`, "info");
	return state.web;
}

export default function (pi: ExtensionAPI) {
	pi.setLabel("ARTEX");
	registerGraphTools(pi, toolStore);

	let main: MainState | undefined;

	const refreshStatus = () => {
		if (!main) return;
		const goal = main.store.getGoal();
		const agents = main.engine.agents().length;
		main.ctx.ui.setStatus("artex", goal ? `ARTEX ${goal.status} · ${agents} agent` : undefined);
		main.web?.changed();
	};

	pi.on("session_start", async (_event, ctx) => {
		if (ctx.agent.kind !== "main") return;
		if (main) await main.engine.dispose();
		main?.web?.stop();
		main?.store.close();
		const store = openStore(dbPath(ctx.cwd));
		const state: MainState = {
			store,
			ctx,
			engine: createEngine(
				store,
				createDispatcher(pi, () => state.ctx),
				{
					notify: (msg, level) => state.ctx.ui.notify(msg, level),
					changed: refreshStatus,
				},
				() => ({ workers: loadConfig(state.ctx.cwd).workers }),
			),
		};
		main = state;
		if (store.recoverInterrupted()) {
			ctx.ui.notify("ARTEX: goal bị gián đoạn; dùng /artex resume để tiếp tục hoặc /artex drop để xóa.", "warning");
		}
		refreshStatus();
	});

	pi.on("session_shutdown", async (_event, ctx) => {
		if (ctx.agent.kind !== "main" || !main) return;
		const state = main;
		main = undefined;
		await state.engine.dispose();
		state.web?.stop();
		state.store.close();
	});

	pi.registerCommand("artex", {
		description: "ARTEX goal engine: /artex <prompt> | show | web | config | hint <text> | stop | resume | drop",
		getArgumentCompletions: (prefix: string) =>
			artexCompletions(prefix, () => (main ? main.ctx.models.list().map(m => `${m.provider}/${m.id}`) : [])),
		handler: async (args, ctx) => {
			if (ctx.agent.kind !== "main" || !main) {
				ctx.ui.notify("ARTEX: chỉ dùng trong session chính.", "error");
				return;
			}
			main.ctx = ctx;
			const input = args.trim();
			const [head = "", ...rest] = input.split(/\s+/);
			const tail = input.slice(head.length).trim();
			const isWeb = rest.length === 0 && head === "web";
			const hadWeb = main.web !== undefined;
			const web = ensureWeb(main);
			try {
				if (!input) {
					ctx.ui.notify(USAGE, "info");
				} else if (isWeb) {
					if (web && hadWeb) ctx.ui.notify(`ARTEX graph: ${web.url}`, "info");
				} else if (rest.length === 0 && head === "show") {
					await showArtex(ctx, main.store, main.engine);
				} else if (rest.length === 0 && head === "stop") {
					await main.engine.stop();
					ctx.ui.notify("ARTEX: đã dừng; dùng /artex resume để tiếp tục.", "info");
				} else if (rest.length === 0 && head === "resume") {
					main.engine.resume();
					ctx.ui.notify("ARTEX: tiếp tục goal.", "info");
				} else if (rest.length === 0 && head === "drop") {
					const goalId = main.store.getGoal()?.id;
					await main.engine.drop();
					if (goalId) fs.rmSync(transcriptDir(ctx.cwd, goalId), { recursive: true, force: true });
					ctx.ui.notify("ARTEX: đã xóa goal và graph.", "info");
				} else if (head === "config") {
					await runConfigCommand(ctx, rest);
				} else if (head === "hint") {
					if (!tail) throw new ArtexError(USAGE);
					main.engine.hint(tail);
					ctx.ui.notify("ARTEX: đã thêm hint.", "info");
				} else {
					main.engine.start(input);
					ctx.ui.notify("ARTEX: bắt đầu goal.", "info");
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
