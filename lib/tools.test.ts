import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { type GraphStore, openStore } from "./store";
import { finishIntent, overview, resolveGoal, submit } from "./tools";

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
		resolveGoal(store, "artex-planner", { run_token: plannerRun.token, status: "achieved", summary: "done" });
		expect(store.getGoal()?.status).toBe("achieved");
		expect(overview(store)).toContain("prefer tests");
	});
});
