import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { openStore } from "./store";
import { workerOutput, workerSearch, workerTrace } from "./tools";
import { TranscriptReader, transcriptFile } from "./transcript";
import { parseTranscript } from "./transcript-model";
import { renderTrace, traceSteps } from "./worker-trace";

const dirs: string[] = [];
afterEach(() => {
	for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});
const tmp = () => {
	const d = fs.mkdtempSync(path.join(os.tmpdir(), "artex-trace-"));
	dirs.push(d);
	return d;
};

/** Lines in the shape omp writes subagent sessions. */
function session(): string {
	const line = (o: unknown) => JSON.stringify(o);
	return [
		line({ type: "message", message: { role: "user", content: [{ type: "text", text: "run_token: t\nIntent i: find the config" }] } }),
		line({
			type: "message",
			message: {
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "secret reasoning" },
					{ type: "text", text: "Looking for config files." },
					{ type: "toolCall", id: "c1", name: "grep", arguments: { i: "Searching config loader", pattern: "loadConfig" } },
				],
			},
		}),
		line({ type: "message", message: { role: "toolResult", toolCallId: "c1", toolName: "grep", content: [{ type: "text", text: "lib/config.ts:42: export function loadConfig" }] } }),
		line({ type: "custom_message", customType: "irc:incoming", content: "<irc>…</irc>", details: { from: "ArtexPlanner", message: "focus on lib/" } }),
		line({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "Found it in lib/config.ts:42." }] } }),
	].join("\n");
}

describe("traceSteps / renderTrace", () => {
	const steps = traceSteps(parseTranscript(session()));

	test("messages, tool calls with results and incoming steering; no thinking", () => {
		expect(steps.map(s => s.summary)).toEqual([
			"said: Looking for config files.",
			"grep: Searching config loader [completed]",
			"message from ArtexPlanner: focus on lib/",
			"said: Found it in lib/config.ts:42.",
		]);
		expect(steps.some(s => s.detail.includes("secret reasoning"))).toBe(false);
		expect(steps[1]?.detail).toContain("lib/config.ts:42: export function loadConfig");
	});

	test("three usages: summaries, keyword filter over full content, full detail of at most 5 steps", () => {
		expect(renderTrace(steps, {}).split("\n")[0]).toBe("1. said: Looking for config files.");
		// "export function" is only in the tool output, not in any summary.
		expect(renderTrace(steps, { q: "export function" })).toBe("2. grep: Searching config loader [completed]");
		expect(renderTrace(steps, { q: "nothing like this" })).toContain("no step matches");
		const detail = renderTrace(steps, { step_ids: [2, 9] });
		expect(detail).toContain("── step 2\ntool: grep (completed)");
		expect(detail).toContain("(no such step; this run has 4)");
		// Duplicates are dropped first: 1,2,3,4,9 are shown and 8 is reported as omitted.
		expect(renderTrace(steps, { step_ids: [1, 2, 3, 4, 1, 2, 9, 8] })).toContain("omitted_step_ids: 8");
	});
});

describe("worker tools", () => {
	function seeded() {
		const cwd = tmp();
		const project = openStore(path.join(cwd, ".omp", "artex", "graph.sqlite"));
		const store = project.createTask("find config");
		const goalNode = store.goalNode()!;
		const intent = store.addNode({ kind: "intent", author: "planner", content: "find the config", status: "done" }, [
			{ from: goalNode.id, to: "$self", kind: "spawns" },
		]);
		const run = store.beginRun("worker", 0, intent.id, "ArtexWorkerX");
		const file = transcriptFile(cwd, store.taskId, "ArtexWorkerX");
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, session());
		store.addNode({ kind: "fact", author: "worker", content: "Config loader is lib/config.ts:42" }, [{ from: intent.id, to: "$self", kind: "yields" }]);
		return { cwd, project, store, intent, run };
	}

	test("output: live latest message while running, final output after, plus the intent's facts", () => {
		const { cwd, project, store, intent, run } = seeded();
		const reader = new TranscriptReader();
		const live = workerOutput(store, cwd, reader, intent.id);
		expect(live).toContain("ArtexWorkerX · active");
		expect(live).toContain("Latest message (still running):\nFound it in lib/config.ts:42.");
		expect(live).toContain("Config loader is lib/config.ts:42");
		store.endRun(run.token, "Final: lib/config.ts");
		expect(workerOutput(store, cwd, reader, intent.id)).toContain("Final output:\nFinal: lib/config.ts");
		expect(() => workerOutput(store, cwd, reader, "nope")).toThrow(/no intent nope/);
		project.close();
	});

	test("trace and search read the recorded transcript", () => {
		const { cwd, project, store, intent } = seeded();
		const reader = new TranscriptReader();
		expect(workerTrace(store, cwd, reader, intent.id, { q: "loadConfig" })).toContain("2. grep");
		expect(workerSearch(store, cwd, reader, "lib/config.ts")).toBe(
			[`intent ${intent.id} step 2: grep: Searching config loader [completed]`, `intent ${intent.id} step 4: said: Found it in lib/config.ts:42.`].join("\n"),
		);
		expect(workerSearch(store, cwd, reader, "zzz")).toContain("no worker step matches");
		project.close();
	});
});

describe("store migration", () => {
	test("an old database becomes task #1 with its graph, and takes more tasks", () => {
		const file = path.join(tmp(), "old.sqlite");
		const old = new Database(file, { create: true });
		old.exec(`
CREATE TABLE goals(id TEXT PRIMARY KEY, prompt TEXT NOT NULL, status TEXT NOT NULL, generation INTEGER NOT NULL DEFAULT 0, summary TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE nodes(id TEXT PRIMARY KEY, goal_id TEXT NOT NULL REFERENCES goals(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK(kind IN ('goal','intent','fact','hint','digest')),
  content TEXT NOT NULL, status TEXT CHECK(status IS NULL OR status IN ('pending','running','done','failed','interrupted')),
  author TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE edges(goal_id TEXT NOT NULL REFERENCES goals(id) ON DELETE CASCADE, from_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  to_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE, kind TEXT NOT NULL, PRIMARY KEY(from_id,to_id,kind));
CREATE TABLE runs(token TEXT PRIMARY KEY, goal_id TEXT NOT NULL REFERENCES goals(id) ON DELETE CASCADE, generation INTEGER NOT NULL, role TEXT NOT NULL,
  intent_id TEXT, status TEXT NOT NULL, started_at INTEGER NOT NULL, ended_at INTEGER);
INSERT INTO goals VALUES ('g','p','running',0,NULL,1,1);
INSERT INTO nodes VALUES ('goal','g','goal','p',NULL,'user',1), ('i1','g','intent','x','running','planner',2);
INSERT INTO edges VALUES ('g','goal','i1','spawns');`);
		old.close();
		const project = openStore(file);
		expect(project.tasks()).toMatchObject([{ id: "g", number: 1, prompt: "p", decomposed_at: null }]);
		const store = project.task("g")!;
		expect(store.listNodes().map(n => [n.id, n.content])).toEqual([["goal", "p"], ["i1", "x"]]);
		expect(store.addSubgoal("added", "user")).toMatchObject({ number: 1, status: "open" });
		expect(project.createTask("second").getGoal()?.number).toBe(2);
		store.setIntentStatus("i1", "stopped");
		expect(store.getNode("i1")?.status).toBe("stopped");
		expect(store.snapshot()?.edges).toHaveLength(2);
		const run = store.beginRun("worker", 0, "i1", "W1");
		store.endRun(run.token, "out");
		expect(store.runsForIntent("i1")[0]?.output).toBe("out");
		// Opening it again migrates nothing twice.
		const again = openStore(file);
		expect(again.tasks().map(t => t.number)).toEqual([2, 1]);
		again.close();
		// Deleting the task still cascades through the rebuilt table.
		store.drop();
		expect(store.snapshot()).toBeUndefined();
		expect(store.listNodes()).toHaveLength(0);
		project.close();
	});
});
