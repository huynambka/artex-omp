import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createEngine, type DispatchRequest, type DispatchResult, type Engine, type EngineSettings } from "./engine";
import { type GraphNode, type GraphStore, openStore } from "./store";
import { addHint, answerOperator, askOperator, blockTask, finishIntent, proveGoal, requestCommand, setGoals, submit } from "./tools";
import type { Question } from "./store";

const OK: DispatchResult = { ok: true, output: "", aborted: false };
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
	for (const c of cleanups.splice(0)) await c();
});

type Script = (req: DispatchRequest, store: GraphStore) => Promise<DispatchResult>;

function setup(script: Script, settings: EngineSettings = { workers: 2, heartbeatSeconds: 600 }, goals: string[] | null = ["g"]) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "artex-engine-"));
	const project = openStore(path.join(dir, "graph.sqlite"));
	const store = project.createTask("main goal");
	// Already split, so scenarios start with planner round 1; `null` leaves that to the decomposer.
	if (goals) store.setSubgoals(goals);
	const notes: string[] = [];
	const calls: DispatchRequest[] = [];
	const steered: Array<{ agentId: string; from: string; body: string }> = [];
	const asks: Question[] = [];
	const listeners = new Set<() => void>();
	const poke = () => {
		for (const l of [...listeners]) l();
	};
	/** Resolves once `cond` holds, re-checked on every engine event and every few milliseconds. */
	const until = (cond: () => boolean, ms = 6000): Promise<void> => {
		const { promise, resolve, reject } = Promise.withResolvers<void>();
		const timer = setTimeout(() => {
			listeners.delete(check);
			clearInterval(poll);
			reject(new Error("condition not reached"));
		}, ms);
		const poll = setInterval(() => check(), 5);
		const check = () => {
			if (!cond()) return;
			listeners.delete(check);
			clearTimeout(timer);
			clearInterval(poll);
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
				poke();
			},
			changed: poke,
			askOperator: question => {
				asks.push(question);
				poke();
			},
		},
		() => settings,
		{
			timing: { debounceMs: 5, tickMs: 10 },
			steer: async (agentId, from, body) => {
				steered.push({ agentId, from, body });
				return "injected";
			},
		},
	);
	cleanups.push(async () => {
		await engine.dispose();
		project.close();
		fs.rmSync(dir, { recursive: true, force: true });
	});
	return { project, store, engine, notes, calls, steered, asks, until, poke };
}

function waitAbort(signal: AbortSignal): Promise<DispatchResult> {
	const { promise, resolve } = Promise.withResolvers<DispatchResult>();
	const done = () => resolve({ ok: false, output: "", aborted: true });
	if (signal.aborted) done();
	else signal.addEventListener("abort", done, { once: true });
	return promise;
}

function gate() {
	const { promise, resolve } = Promise.withResolvers<void>();
	return { promise, open: resolve };
}

const planner = (req: DispatchRequest) => req.role === "planner";
const roundOf = (req: DispatchRequest) => Number(/Round (\d+)/.exec(req.assignment)?.[1]);
const intentOf = (req: DispatchRequest) => /^Intent ([0-9a-f-]{36})/m.exec(req.assignment)?.[1] as string;
const add = (s: GraphStore, req: DispatchRequest, ...contents: string[]) => {
	for (const content of contents) submit(s, "artex-planner", { run_token: req.runToken, kind: "intent", content });
};
const done = (s: GraphStore) => s.listNodes({ kind: "intent", status: "done" }).length;
/** Prove every open goal citing a worker fact (one is recorded when the scenario produced none). */
const achieve = (s: GraphStore, req: DispatchRequest, reason: string, goals: GraphNode[] = s.openSubgoals()) => {
	const fact = s.listNodes({ kind: "fact" }).find(f => f.author === "worker") ?? s.addNode({ kind: "fact", author: "worker", content: "evidence" });
	for (const goal of goals) proveGoal(s, "artex-planner", { run_token: req.runToken, goal_id: goal.id, evidence_ids: [fact.id], reason });
};
const block = (s: GraphStore, req: DispatchRequest, reason: string) => blockTask(s, "artex-planner", { run_token: req.runToken, reason });

describe("engine", () => {
	test("plans, executes intents and resolves the goal", async () => {
		const { store, engine, notes, until, calls } = setup(async (req, s) => {
			if (planner(req)) {
				if (roundOf(req) === 1) add(s, req, "a", "b");
				else if (done(s) === 2) achieve(s, req, "both done");
				return OK;
			}
			finishIntent(s, "artex-worker", { run_token: req.runToken, status: "done", summary: "did it" });
			return { ok: true, output: "final words", aborted: false };
		});
		engine.start();
		await until(() => notes.length > 0);
		expect(store.getGoal()?.status).toBe("achieved");
		expect(store.listNodes({ kind: "fact" })).toHaveLength(2);
		expect(done(store)).toBe(2);
		const goalId = store.getGoal()!.id;
		expect(calls.every(c => c.goalId === goalId)).toBe(true);
		expect(store.listRuns().map(r => r.agent_id)).toEqual(calls.map(c => c.id));
		// The worker's final reply is kept for artex_worker_output.
		expect(store.listRuns().filter(r => r.role === "worker").map(r => r.output)).toEqual(["final words", "final words"]);
		expect(notes.some(n => n.startsWith("ARTEX: task #1 achieved: The goal is met.\n1. g: both done"))).toBe(true);
		// Workers get their graph context in the assignment (they cannot read the whole graph).
		const work = calls.find(c => !planner(c))!.assignment;
		expect(work).toContain("User hints (instructions from the user; follow them):");
		expect(work).toContain("Nodes the planner linked to your intent:");
	});

	test("planner without intents and nothing running blocks the goal", async () => {
		const { store, engine, until } = setup(async () => OK);
		engine.start();
		await until(() => store.getGoal()?.status !== "running");
		expect(store.getGoal()?.status).toBe("blocked");
	});

	test("worker that never finishes leaves a failed intent with an engine fact", async () => {
		const { store, engine, until } = setup(async (req, s) => {
			if (planner(req)) {
				if (roundOf(req) === 1) add(s, req, "a");
				else block(s, req, "gave up");
				return OK;
			}
			return { ok: true, output: "forgot to finish", aborted: false };
		});
		engine.start();
		await until(() => store.getGoal()?.status !== "running");
		expect(store.listNodes({ kind: "intent" })[0]?.status).toBe("failed");
		const fact = store.listNodes({ kind: "fact" })[0]!;
		expect(fact.author).toBe("engine");
		expect(fact.content).toContain("forgot to finish");
	});

	test("a worker omp aborts on its own does not leave its intent running", async () => {
		const { store, engine, until } = setup(async (req, s) => {
			if (planner(req)) {
				if (roundOf(req) === 1) add(s, req, "a");
				else block(s, req, "gave up");
				return OK;
			}
			return { ok: false, output: "", aborted: true };
		});
		engine.start();
		await until(() => store.getGoal()?.status === "blocked");
		const intent = store.listNodes({ kind: "intent" })[0]!;
		expect(intent.status).toBe("failed");
		expect(store.yieldsOf(intent.id).map(f => f.content)).toEqual(["[failed] worker exited without finishing: aborted"]);
	});

	test("a worker that exits between the goal's resolution and the end of the round does not stay running", async () => {
		const resolved = gate();
		const { store, engine, notes, until } = setup(async (req, s) => {
			if (planner(req)) {
				add(s, req, "a");
				await until(() => engine.agents().some(a => a.role === "worker"));
				block(s, req, "no way");
				resolved.open();
				await until(() => !engine.agents().some(a => a.role === "worker"));
				return OK;
			}
			await resolved.promise;
			return OK;
		});
		engine.start();
		await until(() => notes.some(n => n.includes("task #1 blocked")));
		expect(store.listNodes({ kind: "intent" })[0]?.status).toBe("failed");
	});

	test("a planner failure interrupts running intents; resume runs them again", async () => {
		let broken = true;
		const { store, engine, notes, until } = setup(async (req, s) => {
			if (planner(req)) {
				if (s.listNodes({ kind: "intent" }).length === 0) add(s, req, "a");
				else if (broken) return { ok: false, output: "", error: "model down", aborted: false };
				else if (done(s) === 1) achieve(s, req, "ok");
				return OK;
			}
			if (broken) return waitAbort(req.signal);
			finishIntent(s, "artex-worker", { run_token: req.runToken, status: "done", summary: "w" });
			return OK;
		});
		engine.start();
		await until(() => engine.agents().some(a => a.role === "worker"));
		engine.hint("wake up");
		await until(() => notes.some(n => n.includes("model down")));
		expect(store.getGoal()?.status).toBe("stopped");
		expect(store.listNodes({ kind: "intent" })[0]?.status).toBe("interrupted");
		broken = false;
		engine.resume();
		await until(() => store.getGoal()?.status === "achieved");
		expect(done(store)).toBe(1);
	});

	test("a finished worker wakes the planner while other workers keep running", async () => {
		const slow = gate();
		let roundsWhileSlowRuns = 0;
		const { store, engine, until } = setup(async (req, s) => {
			if (planner(req)) {
				if (roundOf(req) === 1) add(s, req, "fast", "slow");
				else if (s.listNodes({ kind: "intent", status: "running" }).length === 1) roundsWhileSlowRuns++;
				if (done(s) === 2) achieve(s, req, "ok");
				return OK;
			}
			if (s.getNode(intentOf(req))?.content === "slow") await slow.promise;
			finishIntent(s, "artex-worker", { run_token: req.runToken, status: "done", summary: "w" });
			return OK;
		});
		engine.start();
		await until(() => roundsWhileSlowRuns > 0);
		slow.open();
		await until(() => store.getGoal()?.status === "achieved");
	});

	test("workers finishing together are coalesced into one planner round", async () => {
		const both = gate();
		const { store, engine, calls, until } = setup(async (req, s) => {
			if (planner(req)) {
				if (roundOf(req) === 1) add(s, req, "a", "b");
				else achieve(s, req, "ok");
				return OK;
			}
			await both.promise;
			finishIntent(s, "artex-worker", { run_token: req.runToken, status: "done", summary: "w" });
			return OK;
		});
		engine.start();
		await until(() => calls.filter(c => !planner(c)).length === 2);
		both.open();
		await until(() => store.getGoal()?.status === "achieved");
		const second = calls.filter(planner)[1]!;
		expect(calls.filter(planner)).toHaveLength(2);
		expect(second.assignment).toMatch(/Woken by: worker finished: intent .*; worker finished: intent /);
	});

	test("intents added mid-round start before the planner round ends", async () => {
		const { store, engine, calls, until } = setup(async (req, s) => {
			if (planner(req)) {
				if (roundOf(req) === 1) {
					add(s, req, "a");
					await until(() => calls.some(c => !planner(c)));
				} else achieve(s, req, "ok");
				return OK;
			}
			finishIntent(s, "artex-worker", { run_token: req.runToken, status: "done", summary: "w" });
			return OK;
		});
		engine.start();
		await until(() => store.getGoal()?.status === "achieved");
	});

	test("the heartbeat wakes the planner while a long worker runs", async () => {
		const settings = { workers: 1, heartbeatSeconds: 0.05 };
		const { store, engine, calls, until } = setup(async (req, s) => {
			if (planner(req)) {
				if (roundOf(req) === 1) add(s, req, "long");
				else if (req.assignment.includes("heartbeat")) achieve(s, req, "seen");
				return OK;
			}
			return waitAbort(req.signal);
		}, settings);
		engine.start();
		// Resolving the goal stops the worker that was still running.
		await until(() => store.getGoal()?.status === "achieved" && store.listNodes({ kind: "intent" })[0]?.status === "stopped");
		const beat = calls.find(c => planner(c) && c.assignment.includes("Woken by: heartbeat"))!;
		expect(beat.assignment).toContain("This is a heartbeat round");
		expect(beat.assignment).toContain(": long");
	});

	test("a hint wakes the planner at once, without waiting for running workers", async () => {
		let hintSeenWhileWorking = false;
		const { store, engine, until } = setup(async (req, s) => {
			if (planner(req)) {
				if (roundOf(req) === 1) add(s, req, "a", "b", "c");
				else if (s.listNodes({ kind: "hint" }).length === 1) {
					hintSeenWhileWorking = s.listNodes({ kind: "intent", status: "running" }).length === 2;
					achieve(s, req, "hint applied");
				}
				return OK;
			}
			return waitAbort(req.signal);
		});
		engine.start();
		await until(() => engine.agents().filter(a => a.role === "worker").length === 2);
		engine.hint("focus on c");
		// The goal closes while both workers still run; closing it stops them.
		await until(() => store.listNodes({ kind: "intent", status: "stopped" }).length === 2);
		expect(store.getGoal()?.status).toBe("achieved");
		expect(hintSeenWhileWorking).toBe(true);
		expect(store.listNodes({ kind: "intent", status: "pending" }).map(n => n.content)).toEqual(["c"]);
	});

	test("kill stops a running worker and cancels a pending intent; the planner hears about it", async () => {
		const settings = { workers: 1, heartbeatSeconds: 600 };
		const { store, engine, calls, until } = setup(async (req, s) => {
			if (planner(req)) {
				if (roundOf(req) === 1) add(s, req, "wrong way", "queued");
				else if (s.listNodes({ kind: "intent", status: "stopped" }).length === 2) {
					block(s, req, "all stopped");
				}
				return OK;
			}
			return waitAbort(req.signal);
		}, settings);
		engine.start();
		await until(() => engine.agents().some(a => a.role === "worker"));
		const [running, queued] = store.listNodes({ kind: "intent" });
		// Cancel the queued one first: freeing the only slot would otherwise start it at once.
		expect(await requestCommand(store, { kind: "main" }, "kill", { intent_id: queued!.id, text: "not needed" })).toBe(
			"stopped: pending intent cancelled",
		);
		const out = await requestCommand(store, { kind: "main" }, "kill", { intent_id: running!.id, text: "off track" });
		expect(out).toMatch(/^stopped: worker ArtexWorker\S+ aborted$/);
		expect(store.getNode(running!.id)?.status).toBe("stopped");
		expect(store.yieldsOf(running!.id).map(f => f.content)).toEqual(["[stopped by main] off track"]);
		await until(() => store.getGoal()?.status === "blocked");
		const woke = calls.filter(planner).map(c => c.assignment).join("\n");
		expect(woke).toContain(`worker finished: intent ${running!.id} (stopped)`);
		expect(calls.filter(c => !planner(c))).toHaveLength(1);
	});

	test("steer reaches the running worker through the steerer; refusals are explained", async () => {
		const { store, engine, steered, until } = setup(async (req, s) => {
			if (planner(req)) {
				if (roundOf(req) === 1) add(s, req, "a");
				return OK;
			}
			return waitAbort(req.signal);
		});
		engine.start();
		await until(() => engine.agents().some(a => a.role === "worker"));
		const intent = store.listNodes({ kind: "intent" })[0]!;
		const worker = engine.agents().find(a => a.role === "worker")!;
		const out = await requestCommand(store, { kind: "main" }, "steer", { intent_id: intent.id, text: "use ripgrep" });
		expect(out).toBe(`delivered to ${worker.id} (injected)`);
		expect(steered).toEqual([{ agentId: worker.id, from: "ArtexUser", body: expect.stringContaining("use ripgrep") }]);

		const plannerRun = store.beginRun("planner", store.getGoal()!.generation);
		const viaPlanner = await requestCommand(store, { kind: "sub", name: "artex-planner" }, "steer", {
			intent_id: intent.id,
			text: "narrow it",
			run_token: plannerRun.token,
		});
		expect(viaPlanner).toContain("delivered");
		expect(steered[1]?.from).toBe("ArtexPlanner");
		await expect(requestCommand(store, { kind: "sub", name: "artex-planner" }, "steer", { intent_id: intent.id, text: "x" })).rejects.toThrow(
			/run_token is required/,
		);
		await expect(requestCommand(store, { kind: "sub", name: "artex-worker" }, "kill", { intent_id: intent.id, text: "x" })).rejects.toThrow(
			/only the planner or the main session/,
		);
	});

	test("a worker's question reaches the main session once; the answer resumes the worker; the planner sees it waiting", async () => {
		let reply = "";
		const { store, engine, calls, asks, until } = setup(async (req, s) => {
			if (planner(req)) {
				if (roundOf(req) === 1) add(s, req, "log in");
				else if (done(s) === 1) achieve(s, req, "ok");
				return OK;
			}
			reply = await askOperator(s, { kind: "sub", name: "artex-worker" }, { run_token: req.runToken, question: "2FA code?" }, { pollMs: 5 });
			finishIntent(s, "artex-worker", { run_token: req.runToken, status: "done", summary: reply });
			return OK;
		});
		engine.start();
		await until(() => asks.length === 1);
		const intent = store.listNodes({ kind: "intent" })[0]!;
		expect(asks[0]).toMatchObject({ intent_id: intent.id, question: "2FA code?" });
		// A planner round while the worker waits shows it as waiting.
		engine.hint("check on progress");
		await until(() => calls.filter(planner).length === 2);
		expect(calls.filter(planner)[1]!.assignment).toContain("[waiting for the operator: 2FA code?]");
		answerOperator(store, { kind: "main" }, { question_id: asks[0]!.id, answer: "424242" });
		await until(() => store.getGoal()?.status === "achieved");
		expect(reply).toBe("Operator answered: 424242");
		expect(asks).toHaveLength(1);
	});

	test("a hint the main agent adds through its tool wakes the planner", async () => {
		const { store, engine, calls, until } = setup(async (req, s) => {
			if (planner(req)) {
				if (roundOf(req) === 1) add(s, req, "long");
				else if (s.listNodes({ kind: "hint" }).length === 1) achieve(s, req, "hint seen");
				return OK;
			}
			return waitAbort(req.signal);
		});
		engine.start();
		await until(() => engine.agents().some(a => a.role === "worker"));
		addHint(store, { kind: "main" }, "switch to plan B");
		await until(() => store.getGoal()?.status === "achieved");
		expect(calls.filter(planner)[1]!.assignment).toContain("Woken by: user hint");
	});

	test("stop interrupts running workers, rejects late writes; resume completes", async () => {
		let lateWrite: unknown;
		let resumed = false;
		const { store, engine, until, calls } = setup(async (req, s) => {
			if (planner(req)) {
				if (!resumed && roundOf(req) === 1) add(s, req, "slow");
				else if (resumed && done(s) > 0) achieve(s, req, "ok");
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
		engine.start();
		await until(() => engine.agents().some(a => a.role === "worker"));
		await engine.stop();
		expect(store.getGoal()?.status).toBe("stopped");
		expect(store.listNodes({ kind: "intent" })[0]?.status).toBe("interrupted");
		expect(String(lateWrite)).toContain("run is no longer valid");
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
		expect(() => engine.resume()).toThrow(/the task is running/);
		engine.start();
		await until(() => store.getGoal()?.status === "blocked");
		expect(() => engine.resume()).toThrow(/the task has finished \(blocked\); add a goal/);
	});

	test("drop while running removes everything", async () => {
		const { store, engine, until } = setup(req => waitAbort(req.signal));
		engine.start();
		await until(() => engine.agents().length > 0);
		await engine.drop();
		expect(store.getGoal()).toBeUndefined();
		expect(engine.agents()).toHaveLength(0);
		expect(() => engine.hint("x")).toThrow(/this task was deleted/);
	});

	test("dispose mid-run leaves the goal for recovery instead of resolving it", async () => {
		const { project, store, engine, until } = setup(async (req, s) => {
			if (planner(req)) {
				if (roundOf(req) === 1) add(s, req, "slow");
				return OK;
			}
			return waitAbort(req.signal);
		});
		engine.start();
		await until(() => engine.agents().some(a => a.role === "worker"));
		await engine.dispose();
		expect(store.getGoal()?.status).toBe("running");
		expect(project.recoverInterrupted().map(g => g.number)).toEqual([1]);
		expect(store.getGoal()?.status).toBe("interrupted");
		expect(store.listNodes({ kind: "intent" })[0]?.status).toBe("interrupted");
	});

	test("the configured worker count caps workers at once, re-read when a slot frees", async () => {
		const settings = { workers: 2, heartbeatSeconds: 600 };
		const gates: Array<() => void> = [];
		let running = 0;
		let peakBefore = 0;
		let peakAfter = 0;
		let lowered = false;
		const { store, engine, until } = setup(async (req, s) => {
			if (planner(req)) {
				// At most three intents per round: the rest come in round 2.
				if (roundOf(req) === 1) add(s, req, "a", "b", "c");
				else if (roundOf(req) === 2) add(s, req, "d", "e");
				else if (done(s) === 5) achieve(s, req, "ok");
				return OK;
			}
			running++;
			if (lowered) peakAfter = Math.max(peakAfter, running);
			else peakBefore = Math.max(peakBefore, running);
			const g = gate();
			gates.push(g.open);
			// Opening on abort too, so a failed run does not leave cleanup waiting on a closed gate.
			req.signal.addEventListener("abort", g.open, { once: true });
			await g.promise;
			running--;
			finishIntent(s, "artex-worker", { run_token: req.runToken, status: "done", summary: "w" });
			return OK;
		}, settings);
		engine.start();
		await until(() => gates.length === 2);
		settings.workers = 1;
		lowered = true;
		while (store.getGoal()?.status === "running") {
			await until(() => gates.length > 0 || store.getGoal()?.status !== "running");
			gates.shift()?.();
		}
		expect(store.getGoal()?.status).toBe("achieved");
		expect(done(store)).toBe(5);
		// Three pending, two slots: the third waited.
		expect(peakBefore).toBe(2);
		// After lowering to one, nothing new starts until both running ones finished, then one at a time.
		expect(peakAfter).toBe(1);
		expect(running).toBe(0);
	});
});

describe("goals", () => {
	const both: EngineSettings = { workers: 2, heartbeatSeconds: 600 };
	const split = (s: GraphStore, req: DispatchRequest, ...goals: string[]) => setGoals(s, "artex-goals", { run_token: req.runToken, goals });

	test("the main goal is split before the first planner round, which sees the goals", async () => {
		const { store, engine, calls, until } = setup(
			async (req, s) => {
				if (req.role === "goals") split(s, req, "best month", "worst month");
				else achieve(s, req, "ok");
				return OK;
			},
			both,
			null,
		);
		engine.start();
		await until(() => store.getGoal()?.status === "achieved");
		expect(calls.map(c => c.role)).toEqual(["goals", "planner"]);
		expect(calls[0]!.assignment).toContain("Main goal:\nmain goal");
		expect(calls[1]!.assignment).toMatch(/Main goal: main goal\nGoals:\n- #1 \[open\] \S+: best month\n- #2 \[open\] \S+: worst month/);
		expect(calls[1]!.assignment).toContain("Round 1. Woken by: task started.");
	});

	test("a decomposer that submits nothing is asked once more, then the task stops; resume splits again", async () => {
		let works = false;
		const { store, engine, calls, notes, until } = setup(
			async (req, s) => {
				if (req.role === "goals") {
					if (works) split(s, req, "only goal");
				} else achieve(s, req, "ok");
				return OK;
			},
			both,
			null,
		);
		engine.start();
		await until(() => notes.length > 0);
		expect(calls.map(c => c.role)).toEqual(["goals", "goals"]);
		expect(calls[0]!.assignment).not.toContain("You did not submit any goals");
		expect(calls[1]!.assignment).toContain("You did not submit any goals");
		expect(notes[0]).toContain("task #1: goal decomposition failed");
		expect(store.getGoal()?.status).toBe("stopped");
		expect(store.subgoals()).toEqual([]);
		works = true;
		engine.resume();
		await until(() => store.getGoal()?.status === "achieved");
		expect(calls[2]!.role).toBe("goals");
	});

	test("a decomposer that fails is not retried", async () => {
		const { store, engine, calls, notes, until } = setup(async () => ({ ok: false, output: "", error: "model down", aborted: false }), both, null);
		engine.start();
		await until(() => notes.length > 0);
		expect(calls).toHaveLength(1);
		expect(notes[0]).toContain("model down");
		expect(store.getGoal()?.status).toBe("stopped");
	});

	test("proving one of two goals keeps the task running; the worker is told which goal it serves", async () => {
		const { store, engine, calls, until } = setup(
			async (req, s) => {
				if (planner(req)) {
					const [first, second] = s.subgoals();
					if (roundOf(req) === 1) {
						achieve(s, req, "first answer", [first!]);
						submit(s, "artex-planner", { run_token: req.runToken, kind: "intent", content: "work on two" });
					} else achieve(s, req, "second answer", [second!]);
					return OK;
				}
				expect(s.getGoal()?.status).toBe("running");
				finishIntent(s, "artex-worker", { run_token: req.runToken, status: "done", summary: "w" });
				return OK;
			},
			both,
			["one", "two"],
		);
		engine.start();
		await until(() => store.getGoal()?.status === "achieved");
		expect(calls.find(c => c.role === "worker")!.assignment).toContain("Your intent serves goal #2: two");
		expect(store.getGoal()?.summary).toBe("All 2 goals met.\n1. one: first answer\n2. two: second answer");
	});

	test("adding a goal to an achieved task runs it again until that goal is met too", async () => {
		const { store, engine, calls, notes, until } = setup(async (req, s) => {
			await Bun.sleep(1);
			achieve(s, req, "ok");
			return OK;
		});
		engine.start();
		await until(() => notes.length === 1);
		engine.addGoal("one more");
		expect(store.getGoal()).toMatchObject({ status: "running", summary: null });
		await until(() => notes.length === 2);
		expect(calls.at(-1)!.assignment).toContain("Woken by: user added a goal: one more.");
		expect(store.getGoal()?.status).toBe("achieved");
		expect(store.subgoals().map(g => [g.number, g.status])).toEqual([[1, "met"], [2, "met"]]);
	});

	test("removing the last open goal achieves the task and stops its worker", async () => {
		const { store, engine, notes, until } = setup(
			async (req, s) => {
				if (!planner(req)) return waitAbort(req.signal);
				achieve(s, req, "answer", [s.subgoals()[0]!]);
				add(s, req, "work on two");
				return OK;
			},
			both,
			["one", "two"],
		);
		engine.start();
		await until(() => engine.agents().length === 1 && engine.agents()[0]!.role === "worker");
		engine.removeGoal(2);
		await until(() => engine.agents().length === 0);
		expect(store.getGoal()).toMatchObject({ status: "achieved", summary: "The goal is met.\n1. one: answer" });
		expect(store.listNodes({ kind: "intent" })[0]?.status).toBe("stopped");
		expect(notes.at(-1)).toContain("task #1 achieved");
	});

	test("the only goal cannot be removed, and removing one never restarts a stopped task", async () => {
		const { store, engine, calls } = setup(req => waitAbort(req.signal), both, ["one", "two"]);
		engine.start();
		await engine.stop();
		expect(() => engine.removeGoal(7)).toThrow("task #1 has no goal 7");
		expect(engine.removeGoal(1).content).toBe("one");
		expect(store.getGoal()?.status).toBe("stopped");
		expect(() => engine.removeGoal(2)).toThrow(/a task needs at least one goal/);
		await Bun.sleep(30);
		expect(calls).toHaveLength(1);
	});
});
