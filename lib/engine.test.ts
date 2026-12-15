import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createEngine, type DispatchRequest, type DispatchResult, type Engine } from "./engine";
import { type GraphStore, openStore } from "./store";
import { finishIntent, resolveGoal, submit } from "./tools";

const OK: DispatchResult = { ok: true, output: "", aborted: false };
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
	for (const c of cleanups.splice(0)) await c();
});

type Script = (req: DispatchRequest, store: GraphStore) => Promise<DispatchResult>;

function setup(script: Script, settings = { workers: 2 }) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "artex-engine-"));
	const store = openStore(path.join(dir, "graph.sqlite"));
	const notes: string[] = [];
	const calls: DispatchRequest[] = [];
	const listeners = new Set<() => void>();
	/** Resolves once `cond` holds, re-checked on every engine change event. */
	const until = (cond: () => boolean): Promise<void> => {
		const { promise, resolve } = Promise.withResolvers<void>();
		const check = () => {
			if (!cond()) return;
			listeners.delete(check);
			resolve();
		};
		listeners.add(check);
		check();
		return promise;
	};
	const engine: Engine = createEngine(
		store,
		req => {
			calls.push(req);
			return script(req, store);
		},
		{
			notify: msg => {
				notes.push(msg);
				for (const l of [...listeners]) l();
			},
			changed: () => {
				for (const l of [...listeners]) l();
			},
		},
		() => settings,
	);
	cleanups.push(async () => {
		await engine.dispose();
		store.close();
		fs.rmSync(dir, { recursive: true, force: true });
	});
	/** Re-check pending `until` conditions after test-side state changes the engine does not report. */
	const poke = () => {
		for (const l of [...listeners]) l();
	};
	return { store, engine, notes, calls, until, poke };
}

function waitAbort(signal: AbortSignal): Promise<DispatchResult> {
	const { promise, resolve } = Promise.withResolvers<DispatchResult>();
	const done = () => resolve({ ok: false, output: "", aborted: true });
	if (signal.aborted) done();
	else signal.addEventListener("abort", done, { once: true });
	return promise;
}

const planner = (req: DispatchRequest) => req.role === "planner";
const roundOf = (req: DispatchRequest) => Number(/Round (\d+)/.exec(req.assignment)?.[1]);

describe("engine", () => {
	test("plans, executes intents and resolves the goal", async () => {
		const { store, engine, notes, until, calls } = setup(async (req, s) => {
			if (planner(req)) {
				if (roundOf(req) === 1) {
					submit(s, "artex-planner", { run_token: req.runToken, kind: "intent", content: "a" });
					submit(s, "artex-planner", { run_token: req.runToken, kind: "intent", content: "b" });
				} else {
					resolveGoal(s, "artex-planner", { run_token: req.runToken, status: "achieved", summary: "both done" });
				}
				return OK;
			}
			finishIntent(s, "artex-worker", { run_token: req.runToken, status: "done", summary: "did it" });
			return OK;
		});
		engine.start("build it");
		await until(() => notes.length > 0);
		expect(store.getGoal()?.status).toBe("achieved");
		expect(store.listNodes({ kind: "fact" })).toHaveLength(2);
		expect(store.listNodes({ kind: "intent", status: "done" })).toHaveLength(2);
		// Each run records the subagent id it dispatched, so /artex show can find its transcript.
		const goalId = store.getGoal()!.id;
		expect(calls.every(c => c.goalId === goalId)).toBe(true);
		expect(store.listRuns().map(r => r.agent_id)).toEqual(calls.map(c => c.id));
		expect(notes.some(n => n.includes("goal achieved"))).toBe(true);
	});

	test("refuses a second goal", async () => {
		const { engine } = setup(req => waitAbort(req.signal));
		engine.start("one");
		expect(() => engine.start("two")).toThrow(/goal đang tồn tại/);
	});

	test("planner without intents blocks the goal", async () => {
		const { store, engine, until } = setup(async () => OK);
		engine.start("nothing to do");
		await until(() => store.getGoal()?.status !== "running");
		expect(store.getGoal()?.status).toBe("blocked");
	});

	test("worker that never finishes leaves a failed intent with an engine fact", async () => {
		const { store, engine, until } = setup(async (req, s) => {
			if (planner(req)) {
				if (roundOf(req) === 1) submit(s, "artex-planner", { run_token: req.runToken, kind: "intent", content: "a" });
				else resolveGoal(s, "artex-planner", { run_token: req.runToken, status: "blocked", summary: "gave up" });
				return OK;
			}
			return { ok: true, output: "forgot to finish", aborted: false };
		});
		engine.start("g");
		await until(() => store.getGoal()?.status !== "running");
		expect(store.listNodes({ kind: "intent" })[0]?.status).toBe("failed");
		const fact = store.listNodes({ kind: "fact" })[0]!;
		expect(fact.author).toBe("engine");
		expect(fact.content).toContain("forgot to finish");
	});

	test("stop interrupts running workers, rejects late writes; resume completes", async () => {
		let lateWrite: unknown;
		let resumed = false;
		const { store, engine, until, calls } = setup(async (req, s) => {
			if (planner(req)) {
				if (!resumed && roundOf(req) === 1) submit(s, "artex-planner", { run_token: req.runToken, kind: "intent", content: "slow" });
				else if (resumed && s.listNodes({ kind: "intent", status: "done" }).length > 0) {
					resolveGoal(s, "artex-planner", { run_token: req.runToken, status: "achieved", summary: "ok" });
				}
				return OK;
			}
			if (!resumed) {
				const result = await waitAbort(req.signal);
				try {
					submit(s, "artex-worker", { run_token: req.runToken, kind: "fact", content: "late" });
				} catch (err) {
					lateWrite = err;
				}
				return result;
			}
			finishIntent(s, "artex-worker", { run_token: req.runToken, status: "done", summary: "finished" });
			return OK;
		});
		engine.start("g");
		await until(() => engine.agents().some(a => a.role === "worker"));
		await engine.stop();
		expect(store.getGoal()?.status).toBe("stopped");
		expect(store.listNodes({ kind: "intent" })[0]?.status).toBe("interrupted");
		expect(String(lateWrite)).toContain("run không còn hiệu lực");
		expect(store.listNodes({ kind: "fact" })).toHaveLength(0);

		resumed = true;
		engine.resume();
		await until(() => store.getGoal()?.status !== "running");
		expect(store.getGoal()?.status).toBe("achieved");
		expect(store.listNodes({ kind: "intent" })[0]?.status).toBe("done");
		// omp rejects a reused subagent id in the same process ("already owned by another session generation").
		expect(new Set(calls.map(c => c.id)).size).toBe(calls.length);
	});

	test("resume rules", async () => {
		const { store, engine, until } = setup(async () => OK);
		expect(() => engine.resume()).toThrow(/chưa có goal/);
		engine.start("g");
		await until(() => store.getGoal()?.status === "blocked");
		expect(() => engine.resume()).toThrow(/goal đã kết thúc \(blocked\)/);
	});

	test("drop while running removes everything", async () => {
		const { store, engine, until } = setup(req => waitAbort(req.signal));
		engine.start("g");
		await until(() => engine.agents().length > 0);
		await engine.drop();
		expect(store.getGoal()).toBeUndefined();
		expect(engine.agents()).toHaveLength(0);
		engine.start("new goal");
		expect(store.getGoal()?.prompt).toBe("new goal");
	});

	test("a hint during work triggers another planner round before remaining intents", async () => {
		const { promise: workerGate, resolve: releaseWorker } = Promise.withResolvers<void>();
		let hintSeenByPlanner = false;
		const { store, engine, calls, until } = setup(async (req, s) => {
			if (planner(req)) {
				const round = roundOf(req);
				if (round === 1) {
					for (const c of ["a", "b", "c"]) submit(s, "artex-planner", { run_token: req.runToken, kind: "intent", content: c });
				} else {
					hintSeenByPlanner = s.listNodes({ kind: "hint" }).length === 1;
					resolveGoal(s, "artex-planner", { run_token: req.runToken, status: "achieved", summary: "hint applied" });
				}
				return OK;
			}
			await workerGate;
			finishIntent(s, "artex-worker", { run_token: req.runToken, status: "done", summary: "w" });
			return OK;
		});
		engine.start("g");
		await until(() => engine.agents().filter(a => a.role === "worker").length === 2);
		engine.hint("focus on c");
		releaseWorker();
		await until(() => store.getGoal()?.status !== "running");
		expect(hintSeenByPlanner).toBe(true);
		expect(calls.filter(c => c.role === "worker")).toHaveLength(2);
		expect(store.listNodes({ kind: "intent", status: "pending" }).map(n => n.content)).toEqual(["c"]);
	});

	test("dispose mid-run leaves the goal for recovery instead of resolving it", async () => {
		const { store, engine, until } = setup(async (req, s) => {
			if (planner(req)) {
				submit(s, "artex-planner", { run_token: req.runToken, kind: "intent", content: "slow" });
				return OK;
			}
			return waitAbort(req.signal);
		});
		engine.start("g");
		await until(() => engine.agents().some(a => a.role === "worker"));
		await engine.dispose();
		expect(store.getGoal()?.status).toBe("running");
		expect(store.recoverInterrupted()).toBe(true);
		expect(store.getGoal()?.status).toBe("interrupted");
		expect(store.listNodes({ kind: "intent" })[0]?.status).toBe("interrupted");
	});

	test("the configured worker count is how many workers run at once, read each round", async () => {
		const settings = { workers: 3 };
		const gates: Array<() => void> = [];
		let round = 0;
		let running = 0;
		const peak = new Map<number, number>();
		const { store, engine, until, poke } = setup(async (req, s) => {
			if (planner(req)) {
				round = roundOf(req);
				const add = round === 1 ? ["a", "b", "c", "d"] : round === 2 ? ["e", "f"] : [];
				for (const c of add) submit(s, "artex-planner", { run_token: req.runToken, kind: "intent", content: c });
				if (add.length === 0) resolveGoal(s, "artex-planner", { run_token: req.runToken, status: "achieved", summary: "ok" });
				return OK;
			}
			running++;
			peak.set(round, Math.max(peak.get(round) ?? 0, running));
			const { promise, resolve } = Promise.withResolvers<void>();
			gates.push(resolve);
			poke();
			await promise;
			running--;
			finishIntent(s, "artex-worker", { run_token: req.runToken, status: "done", summary: "w" });
			return OK;
		}, settings);
		engine.start("g");
		await until(() => gates.length === 3);
		// A change applies from the next round; the running round keeps its workers.
		settings.workers = 1;
		while (store.getGoal()?.status === "running") {
			await until(() => gates.length > 0 || store.getGoal()?.status !== "running");
			gates.shift()?.();
		}
		expect(store.getGoal()?.status).toBe("achieved");
		expect(store.listNodes({ kind: "intent", status: "done" })).toHaveLength(6);
		expect(peak.get(1)).toBe(3);
		expect(peak.get(2)).toBe(1);
	});

	test("hint without goal is rejected", () => {
		const { engine } = setup(async () => OK);
		expect(() => engine.hint("x")).toThrow(/chưa có goal/);
	});
});
