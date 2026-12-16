import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { type GraphStore, openStore } from "./store";
import { addHint, answerOperator, askOperator, finishIntent, nodeDetail, operatorMessage, overview, query, resolveGoal, submit } from "./tools";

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
		const run = store.beginRun("planner", 0);
		const add = (content: string) => submit(store, "artex-planner", { run_token: run.token, kind: "intent", content });
		add("Count the Go files in ARTEX/agent");
		expect(() => add("  count the go files   in ARTEX/agent. ")).toThrow(/duplicate of in-flight intent .* \[pending\]/);
		// Numbers are kept: these are different directions.
		expect(add("Read chapter 1")).toStartWith("ok: intent");
		expect(add("Read chapter 2")).toStartWith("ok: intent");
		const first = store.listNodes({ kind: "intent" })[0]!;
		store.setIntentStatus(first.id, "done");
		expect(add("Count the Go files in ARTEX/agent")).toStartWith("ok: intent");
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
