import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { type GraphStore, MAX_INTENTS_PER_ROUND, openStore } from "./store";
import {
	addHint,
	answerOperator,
	askOperator,
	deniedTools,
	finishIntent,
	mayUse,
	nodeDetail,
	operatorMessage,
	overview,
	query,
	registerGraphTools,
	resolveGoal,
	submit,
	TOOL_ACCESS,
} from "./tools";
import { WORKER_CONTEXT, workerContext } from "./worker-context";

const opened: Array<{ dir: string; store: GraphStore }> = [];
function fresh(): GraphStore {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "artex-tools-"));
	const store = openStore(path.join(dir, "graph.sqlite"));
	opened.push({ dir, store });
	store.createGoal("goal");
	return store;
}
afterEach(() => {
	for (const { dir, store } of opened.splice(0)) {
		store.close();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

function workerRun(store: GraphStore) {
	const intent = store.addNode({ kind: "intent", content: "do it", author: "planner", status: "running" });
	return { intent, run: store.beginRun("worker", 0, intent.id) };
}

describe("graph tools permissions", () => {
	test("worker fact is linked to its intent", () => {
		const store = fresh();
		const { intent, run } = workerRun(store);
		expect(submit(store, "artex-worker", { run_token: run.token, kind: "fact", content: "found x" })).toStartWith("ok: fact");
		const fact = store.listNodes({ kind: "fact" })[0]!;
		expect(fact.author).toBe("worker");
		expect(store.snapshot()!.edges).toContainEqual(expect.objectContaining({ from_id: intent.id, to_id: fact.id, kind: "yields" }));
	});

	test("roles can only write their own kinds", () => {
		const store = fresh();
		const { run } = workerRun(store);
		expect(() => submit(store, "artex-worker", { run_token: run.token, kind: "intent", content: "x" })).toThrow(/worker may not write intent nodes/);
		const plannerRun = store.beginRun("planner", 0);
		expect(() => submit(store, "artex-planner", { run_token: plannerRun.token, kind: "fact", content: "x" })).toThrow(/planner may not write fact nodes/);
		expect(submit(store, "artex-planner", { run_token: plannerRun.token, kind: "intent", content: "next" })).toStartWith("ok: intent");
		expect(store.listNodes({ kind: "intent", status: "pending" })).toHaveLength(1);
	});

	test("agents can never create hints", () => {
		const store = fresh();
		const plannerRun = store.beginRun("planner", 0);
		expect(() => submit(store, "artex-planner", { run_token: plannerRun.token, kind: "hint", content: "x" })).toThrow(/hints are written by the user only/);
		expect(store.listNodes({ kind: "hint" })).toHaveLength(0);
	});

	test("stale token after generation bump is rejected", () => {
		const store = fresh();
		const { run } = workerRun(store);
		store.bumpGeneration();
		expect(() => submit(store, "artex-worker", { run_token: run.token, kind: "fact", content: "late" })).toThrow("ARTEX: run is no longer valid");
		expect(() => finishIntent(store, "artex-worker", { run_token: run.token, status: "done", summary: "s" })).toThrow(/run is no longer valid/);
	});

	test("other agents and role mismatch cannot write", () => {
		const store = fresh();
		const { run } = workerRun(store);
		expect(() => submit(store, "explore", { run_token: run.token, kind: "fact", content: "x" })).toThrow(/may not write/);
		expect(() => submit(store, "artex-planner", { run_token: run.token, kind: "digest", content: "x" })).toThrow(/may not write/);
		expect(() => resolveGoal(store, "artex-worker", { run_token: run.token, status: "achieved", summary: "s" })).toThrow(/only the planner/);
		expect(store.getGoal()?.status).toBe("running");
	});

	test("derived_from must reference nodes of the goal", () => {
		const store = fresh();
		const { run } = workerRun(store);
		expect(() =>
			submit(store, "artex-worker", { run_token: run.token, kind: "fact", content: "x", derived_from: ["nope"] }),
		).toThrow(/invalid derived_from/);
	});

	test("finish and resolve update statuses; overview lists hints", () => {
		const store = fresh();
		const { intent, run } = workerRun(store);
		finishIntent(store, "artex-worker", { run_token: run.token, status: "done", summary: "ok" });
		expect(store.getNode(intent.id)?.status).toBe("done");
		store.addNode({ kind: "hint", content: "prefer tests", author: "user" });
		const plannerRun = store.beginRun("planner", 0);
		const fact = store.yieldsOf(intent.id)[0]!;
		resolveGoal(store, "artex-planner", { run_token: plannerRun.token, status: "achieved", summary: "done", evidence_ids: [fact.id] });
		expect(store.getGoal()?.status).toBe("achieved");
		expect(store.getGoal()?.summary).toBe(`done\nEvidence: ${fact.id}`);
		expect(overview(store)).toContain("prefer tests");
	});

	test("overview tells which runs are active", () => {
		const store = fresh();
		expect(overview(store)).toContain("Active runs: none");
		store.beginRun("planner", 0);
		workerRun(store);
		expect(overview(store)).toContain("Active runs: planner, 1 worker");
	});
});

describe("duplicate intents (refused server-side, like ARTEX add_intent)", () => {
	test("an intent equal to an in-flight one is refused; finished or different ones are not", () => {
		const store = fresh();
		let run = store.beginRun("planner", 0);
		const add = (content: string) => submit(store, "artex-planner", { run_token: run.token, kind: "intent", content });
		add("Count the Go files in ARTEX/agent");
		expect(() => add("  count the go files   in ARTEX/agent. ")).toThrow(/duplicate of in-flight intent .* \[pending\]/);
		// Numbers are kept: these are different directions.
		expect(add("Read chapter 1")).toStartWith("ok: intent");
		expect(add("Read chapter 2")).toStartWith("ok: intent");
		const first = store.listNodes({ kind: "intent" })[0]!;
		store.setIntentStatus(first.id, "done");
		store.endRun(run.token);
		run = store.beginRun("planner", 0);
		expect(add("Count the Go files in ARTEX/agent")).toStartWith("ok: intent");
	});
});

describe(`a planner round adds at most ${MAX_INTENTS_PER_ROUND} intents`, () => {
	test("the fourth intent of a round is refused; the next round may add again; digests are not counted", () => {
		const store = fresh();
		let run = store.beginRun("planner", 0);
		const add = (content: string) => submit(store, "artex-planner", { run_token: run.token, kind: "intent", content });
		expect(MAX_INTENTS_PER_ROUND).toBe(3);
		add("direction one");
		add("direction two");
		expect(submit(store, "artex-planner", { run_token: run.token, kind: "digest", content: "so far" })).toStartWith("ok: digest");
		add("direction three");
		expect(() => add("direction four")).toThrow(/already added 3 intents \(max 3 per round\)/);
		expect(store.listNodes({ kind: "intent" })).toHaveLength(3);
		store.endRun(run.token);
		run = store.beginRun("planner", 0);
		expect(add("direction four")).toStartWith("ok: intent");
	});
});

describe("tool rules follow ARTEX PlannerTools / WorkerTools / MainAgentTools", () => {
	const main = { kind: "main", name: "main" };
	const planner = { kind: "sub", name: "artex-planner" };
	const worker = { kind: "sub", name: "artex-worker" };
	const helper = { kind: "sub", name: "task" };
	const ALL = Object.keys(TOOL_ACCESS).sort();
	const allowed = (caller: { kind: string; name: string }) => ALL.filter(t => mayUse(t, caller));

	test("each role gets exactly its set", () => {
		expect(allowed(worker)).toEqual(
			["artex_ask_operator", "artex_graph_submit", "artex_intent_finish", "artex_node_detail", "artex_worker_search", "artex_worker_trace"].sort(),
		);
		expect(allowed(planner)).toEqual(
			[
				"artex_goal_resolve",
				"artex_graph_digest",
				"artex_graph_expand",
				"artex_graph_overview",
				"artex_graph_query",
				"artex_graph_submit",
				"artex_node_detail",
				"artex_work_kill",
				"artex_work_steer",
				"artex_worker_output",
				"artex_worker_search",
				"artex_worker_trace",
			].sort(),
		);
		expect(allowed(main)).toEqual(
			[
				"artex_add_hint",
				"artex_graph_digest",
				"artex_graph_expand",
				"artex_graph_overview",
				"artex_graph_query",
				"artex_node_detail",
				"artex_operator_answer",
				"artex_work_kill",
				"artex_work_steer",
				"artex_worker_output",
				"artex_worker_search",
				"artex_worker_trace",
			].sort(),
		);
		expect(allowed(helper)).toEqual([]);
		expect(deniedTools(worker).sort()).toEqual(ALL.filter(t => !allowed(worker).includes(t)));
	});

	function registered(store: GraphStore) {
		const defs = new Map<string, { execute: (...args: unknown[]) => unknown }>();
		// Any zod call chains to itself: the schemas are not exercised here.
		const chain: unknown = new Proxy(() => {}, { get: () => chain, apply: () => chain });
		const pi = { zod: chain, registerTool: (def: { name: string; execute: (...args: unknown[]) => unknown }) => defs.set(def.name, def) };
		registerGraphTools(pi as unknown as ExtensionAPI, () => store);
		const call = (tool: string, agent: object, params: object = {}) => defs.get(tool)!.execute("call", params, undefined, undefined, { cwd: "/tmp", agent });
		return { defs, call };
	}

	test("every registered tool has a rule, and calls are checked whatever the tool list showed", async () => {
		const store = fresh();
		const { defs, call } = registered(store);
		expect([...defs.keys()].sort()).toEqual(ALL);
		for (const tool of ["artex_graph_overview", "artex_graph_query", "artex_graph_digest", "artex_worker_output"]) {
			expect(() => call(tool, worker, { intent_id: "x" })).toThrow(`${tool} is not available to the worker`);
		}
		expect(() => call("artex_graph_expand", worker, { block_id: "x" })).toThrow("artex_graph_expand is not available to the worker");
		expect(() => call("artex_graph_overview", helper)).toThrow("is not available to agent task");
		expect(() => call("artex_add_hint", planner, { text: "x" })).toThrow("is not available to the planner");
		expect(() => call("artex_graph_submit", main, { run_token: "x", kind: "fact", content: "x" })).toThrow("is not available to the main session");
		// Allowed calls reach the tool itself.
		expect(((await call("artex_graph_overview", planner)) as { content: Array<{ text: string }> }).content[0]!.text).toContain("Goal [running]");
		const goalNode = store.goalNode()!;
		expect(((await call("artex_node_detail", worker, { id: goalNode.id })) as { content: Array<{ text: string }> }).content[0]!.text).toContain(goalNode.id);
	});
});

describe("worker launch context (ARTEX worker intent projection)", () => {
	test("hints, the linked nodes, and the facts of the intent's lineage; not the rest of the graph", () => {
		const store = fresh();
		store.addNode({ kind: "hint", author: "user", content: "prefer the CLI" });
		const root = store.addNode({ kind: "intent", author: "planner", status: "done", content: "map the repo" });
		const rootFact = store.addNode({ kind: "fact", author: "worker", content: "repo has lib/ and web/" }, [{ from: root.id, to: "$self", kind: "yields" }]);
		const unrelated = store.addNode({ kind: "fact", author: "worker", content: "UNRELATED fact" });
		const linked = store.addNode({ kind: "fact", author: "worker", content: "lib/store.ts holds the schema" }, [{ from: "$self", to: root.id, kind: "derived_from" }]);
		const intent = store.addNode({ kind: "intent", author: "planner", status: "pending", content: "read the schema" }, [
			{ from: "$self", to: linked.id, kind: "derived_from" },
		]);
		const earlier = store.addNode({ kind: "fact", author: "worker", content: "half read before resume" }, [{ from: intent.id, to: "$self", kind: "yields" }]);
		const ctx = workerContext(store, intent.id);
		expect(ctx).toContain("- prefer the CLI");
		expect(ctx).toMatch(new RegExp(`linked to your intent:\\n- fact ${linked.id}: lib/store.ts holds the schema`));
		expect(ctx).toContain(`fact ${earlier.id}: half read before resume`);
		expect(ctx).toContain(`fact ${rootFact.id}: repo has lib/ and web/`);
		expect(ctx.indexOf(earlier.id)).toBeLessThan(ctx.indexOf(rootFact.id));
		expect(ctx).not.toContain(unrelated.id);
		expect(ctx).toContain("artex_node_detail(id)");
	});

	test("bounded: long content is shortened, extra facts are counted; no lineage falls back to the latest facts", () => {
		const store = fresh();
		const parent = store.addNode({ kind: "intent", author: "planner", status: "done", content: "parent" });
		for (let i = 0; i < WORKER_CONTEXT.facts + 3; i++) {
			store.addNode({ kind: "fact", author: "worker", content: `fact ${i} ${"x".repeat(400)}` }, [{ from: parent.id, to: "$self", kind: "yields" }]);
		}
		const child = store.addNode({ kind: "intent", author: "planner", status: "pending", content: "child" }, [{ from: "$self", to: parent.id, kind: "derived_from" }]);
		const ctx = workerContext(store, child.id);
		expect(ctx).toContain("- (3 more not shown)");
		expect(ctx).not.toContain("x".repeat(WORKER_CONTEXT.clip));
		const orphan = store.addNode({ kind: "intent", author: "planner", status: "pending", content: "fresh direction" });
		const fallback = workerContext(store, orphan.id);
		expect(fallback).toContain(`Latest facts of the goal:`);
		expect(fallback.match(/^- fact /gm)).toHaveLength(WORKER_CONTEXT.fallbackFacts);
		expect(fallback).toContain("User hints (instructions from the user; follow them):\n- (none)");
	});
});

describe("goal resolution needs evidence (ARTEX prove_goal)", () => {
	function scene() {
		const store = fresh();
		const { intent, run } = workerRun(store);
		submit(store, "artex-worker", { run_token: run.token, kind: "fact", content: "Inferred guess.\nConfidence: inferred" });
		submit(store, "artex-worker", { run_token: run.token, kind: "fact", content: "Seen it.\nConfidence: observed" });
		const [inferred, observed] = store.listNodes({ kind: "fact" });
		const engineNote = store.addNode({ kind: "fact", author: "engine", content: "[failed] worker exited" }, [{ from: intent.id, to: "$self", kind: "yields" }]);
		const planner = store.beginRun("planner", 0);
		const resolve = (status: "achieved" | "blocked", evidence_ids?: string[]) =>
			resolveGoal(store, "artex-planner", { run_token: planner.token, status, summary: "s", evidence_ids });
		return { store, intent, inferred: inferred!, observed: observed!, engineNote, resolve };
	}

	test("achieved without evidence, with only weak evidence, or citing a non-fact is refused", () => {
		const { store, intent, inferred, engineNote, resolve } = scene();
		expect(() => resolve("achieved")).toThrow(/needs evidence_ids/);
		expect(() => resolve("achieved", [inferred.id, engineNote.id])).toThrow(/at least one observed worker fact/);
		expect(() => resolve("achieved", [intent.id])).toThrow(/is not a fact of this goal/);
		expect(store.getGoal()?.status).toBe("running");
	});

	test("an observed worker fact proves it; blocked needs none", () => {
		const a = scene();
		a.resolve("achieved", [a.inferred.id, a.observed.id]);
		expect(a.store.getGoal()?.status).toBe("achieved");
		const b = scene();
		b.resolve("blocked");
		expect(b.store.getGoal()?.status).toBe("blocked");
	});
});

describe("asking the operator", () => {
	test("the worker waits in the call until the main session answers", async () => {
		const store = fresh();
		const { intent, run } = workerRun(store);
		const asked = askOperator(store, { kind: "sub", name: "artex-worker" }, { run_token: run.token, question: "OTP code?" }, { pollMs: 5 });
		await Bun.sleep(20);
		const [question] = store.openQuestions();
		expect(question).toMatchObject({ intent_id: intent.id, question: "OTP code?", closed_at: null });
		const message = operatorMessage(question!, intent);
		expect(message).toContain(`Question id: ${question!.id}`);
		expect(message).toContain("Do not answer it yourself");
		expect(() => answerOperator(store, { kind: "sub", name: "artex-planner" }, { question_id: question!.id, answer: "1" })).toThrow(/only the main session/);
		expect(answerOperator(store, { kind: "main" }, { question_id: question!.id, answer: "123456" })).toContain("ok: answer delivered");
		expect(await asked).toBe("Operator answered: 123456");
		expect(() => answerOperator(store, { kind: "main" }, { question_id: question!.id, answer: "again" })).toThrow(/already closed \(main\)/);
	});

	test("no answer: timeout, abort or a stopped run end the wait and close the question", async () => {
		const store = fresh();
		const { run } = workerRun(store);
		const worker = { kind: "sub", name: "artex-worker" };
		expect(await askOperator(store, worker, { run_token: run.token, question: "a" }, { timeoutMs: 30, pollMs: 5 })).toContain("No answer within");
		const abort = new AbortController();
		const aborted = askOperator(store, worker, { run_token: run.token, question: "b" }, { signal: abort.signal, pollMs: 5 });
		abort.abort();
		expect(await aborted).toContain("this run was stopped");
		const stale = askOperator(store, worker, { run_token: run.token, question: "c" }, { pollMs: 5 });
		store.endRun(run.token);
		expect(await stale).toContain("this run was stopped");
		expect(store.openQuestions()).toHaveLength(0);
		await expect(askOperator(store, { kind: "sub", name: "artex-planner" }, { run_token: run.token, question: "d" })).rejects.toThrow();
	});

	test("the main session can relay a decision to the planner as a hint; nobody else can", () => {
		const store = fresh();
		expect(addHint(store, { kind: "main" }, "use the staging server")).toStartWith("ok: hint");
		expect(store.listNodes({ kind: "hint" })[0]?.content).toBe("(relayed by the main agent) use the staging server");
		expect(() => addHint(store, { kind: "sub", name: "artex-planner" }, "x")).toThrow(/only the main session/);
	});
});

describe("query paging and node detail", () => {
	test("newest first, filtered by q, paged with before", () => {
		const store = fresh();
		const { run } = workerRun(store);
		for (let i = 1; i <= 5; i++) submit(store, "artex-worker", { run_token: run.token, kind: "fact", content: `fact ${i} ${i % 2 ? "odd" : "even"}` });
		const first = query(store, { kind: "fact", limit: 2 });
		expect(first.split("\n")[0]).toMatch(/^total=5 shown=2 has_more=true next: before=\S+$/);
		expect(first).toContain("fact 5");
		const before = /before=(\S+)/.exec(first)![1]!;
		const second = query(store, { kind: "fact", limit: 2, before });
		expect(second).toContain("fact 3");
		expect(second).not.toContain("fact 5");
		expect(query(store, { kind: "fact", q: "ODD" }).split("\n")[0]).toBe("total=3 shown=3 has_more=false");
		expect(() => query(store, { kind: "fact", before: "nope" })).toThrow(/not in this result set/);
	});

	test("detail gives full content and lineage both ways", () => {
		const store = fresh();
		const { intent, run } = workerRun(store);
		const long = `${"x".repeat(900)} END`;
		submit(store, "artex-worker", { run_token: run.token, kind: "fact", content: long });
		const fact = store.listNodes({ kind: "fact" })[0]!;
		const planner = store.beginRun("planner", 0);
		submit(store, "artex-planner", { run_token: planner.token, kind: "intent", content: "follow up", derived_from: [fact.id] });
		const follow = store.listNodes({ kind: "intent" }).find(n => n.content === "follow up")!;
		const detail = nodeDetail(store, fact.id);
		expect(detail).toContain(long);
		expect(detail).toContain(`yielded by: intent [running] ${intent.id}`);
		expect(detail).toContain(`led to: intent [pending] ${follow.id}`);
		expect(nodeDetail(store, follow.id)).toContain(`derived from: fact ${fact.id}`);
		expect(nodeDetail(store, intent.id)).toContain("Worker runs: 1");
		expect(() => nodeDetail(store, "nope")).toThrow(/no node nope/);
	});
});
