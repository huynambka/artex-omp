import { afterEach, describe, expect, mock, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { openStore } from "./store";

// The views import @oh-my-pi/pi-tui, which only omp itself provides, so they are stubbed. The extension is
// imported dynamically because a static import would load the real views before the stubs are in place.
mock.module("./view", () => ({ showTask: async () => {}, showHistory: async () => {}, confirmRemoveTask: async () => true }));
mock.module("./native-view", () => ({ nativeShowSupported: () => false }));
mock.module("./config-view", () => ({ showConfigHub: async () => {} }));
const { default: artex } = await import("../extensions/artex");

type Handler = (event: unknown, ctx: unknown) => Promise<void>;
type Tool = { name: string; execute: (...args: unknown[]) => Promise<unknown> };

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function project(): { cwd: string; db: string } {
	const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "artex-ext-"));
	cleanups.push(() => fs.rmSync(cwd, { recursive: true, force: true }));
	return { cwd, db: path.join(cwd, ".omp", "artex", "graph.sqlite") };
}

/** The extension in a main session. Its host has no subagent API, so a started goal's planner fails to launch. */
function host() {
	const events = new Map<string, Handler>();
	const tools = new Map<string, Tool>();
	const notices: string[] = [];
	const status: { text?: string } = {};
	let command: ((args: string, ctx: unknown) => Promise<void>) | undefined;
	const chain: unknown = new Proxy(() => {}, { get: () => chain, apply: () => chain });
	artex({
		zod: chain,
		setLabel() {},
		getActiveTools: () => [],
		setActiveTools: async () => {},
		sendMessage() {},
		registerTool: (def: Tool) => tools.set(def.name, def),
		registerCommand: (_name: string, def: { handler: typeof command }) => (command = def.handler),
		on: (event: string, handler: Handler) => events.set(event, handler),
	} as unknown as ExtensionAPI);
	const context = (cwd: string) => ({
		cwd,
		mode: "print",
		agent: { kind: "main", name: "main" },
		ui: {
			notify: (msg: string) => notices.push(msg),
			setStatus: (_key: string, text?: string) => (status.text = text),
		},
	});
	const start = async (cwd: string) => {
		const ctx = context(cwd);
		await events.get("session_start")!({}, ctx);
		return {
			run: (args: string) => command!(args, ctx),
			tool: (name: string) => tools.get(name)!.execute("call", {}, undefined, undefined, ctx),
		};
	};
	cleanups.push(() => events.get("session_shutdown")!({}, context("")));
	return { start, notices, status };
}

describe("graph database lifetime", () => {
	test("a project without a task gets no .omp directory from a session, a command or a tool", async () => {
		const { cwd } = project();
		const { start, notices } = host();
		const session = await start(cwd);
		for (const args of ["", "show", "web", "stop", "resume", "history", "#1", "--add x", "--remove 1", "--remove-task", "hint look here", "config show"]) await session.run(args);
		expect(notices.filter(n => n.startsWith("ARTEX: no task"))).toHaveLength(10);
		await expect(session.tool("artex_graph_overview")).rejects.toThrow("no task");
		expect(fs.readdirSync(cwd)).toEqual([]);
	});

	test("the first task creates the database", async () => {
		const { cwd, db } = project();
		const { start, notices, status } = host();
		const session = await start(cwd);
		await session.run("map the repo");
		expect(fs.existsSync(db)).toBe(true);
		expect(status.text).toStartWith("ARTEX #1 ");
		await session.run("drop");
		expect(notices.at(-1)).toContain("replaced by /artex --remove-task");
		await session.run("--remove-task 1");
		expect(status.text).toBeUndefined();
	});

	test("a database left by an earlier process is opened at session start and its task reported", async () => {
		const { cwd, db } = project();
		const store = openStore(db);
		store.createTask("left running");
		store.close();
		const { start, notices, status } = host();
		await start(cwd);
		expect(notices.join("\n")).toContain("task #1 was interrupted");
		expect(status.text).toContain("interrupted");
	});

	test("a task another process created after this session started is found", async () => {
		const { cwd, db } = project();
		const { start, notices } = host();
		const session = await start(cwd);
		const other = openStore(db);
		other.createTask("from elsewhere").setGoalStatus("stopped");
		await session.run("--remove-task");
		expect(notices).toContain("ARTEX: task #1 deleted.");
		expect(other.tasks()).toEqual([]);
		other.close();
	});

	test("moving to a project without a database clears the previous project's status", async () => {
		const from = project();
		const to = project();
		const store = openStore(from.db);
		store.createTask("stay here").setGoalStatus("stopped");
		store.close();
		const { start, status } = host();
		await start(from.cwd);
		expect(status.text).toContain("stopped");
		await start(to.cwd);
		expect(status.text).toBeUndefined();
		expect(fs.readdirSync(to.cwd)).toEqual([]);
	});
});
