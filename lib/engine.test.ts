import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createEngine, type DispatchRequest, type DispatchResult, type Engine, type EngineSettings } from "./engine";
import { type GraphStore, openStore } from "./store";
import { addHint, answerOperator, askOperator, finishIntent, requestCommand, resolveGoal, submit } from "./tools";
import type { Question } from "./store";

const OK: DispatchResult = { ok: true, output: "", aborted: false };
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
	for (const c of cleanups.splice(0)) await c();
});

type Script = (req: DispatchRequest, store: GraphStore) => Promise<DispatchResult>;

function setup(script: Script, settings: EngineSettings = { workers: 2, heartbeatSeconds: 600 }) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "artex-engine-"));
	const store = openStore(path.join(dir, "graph.sqlite"));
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
		store.close();
		fs.rmSync(dir, { recursive: true, force: true });
	});
	return { store, engine, notes, calls, steered, asks, until, poke };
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
/** Resolve as achieved citing a worker fact (one is recorded when the scenario produced none). */
const achieve = (s: GraphStore, req: DispatchRequest, summary: string) => {
	const fact = s.listNodes({ kind: "fact" }).find(f => f.author === "worker") ?? s.addNode({ kind: "fact", author: "worker", content: "evidence" });
	resolveGoal(s, "artex-planner", { run_token: req.runToken, status: "achieved", summary, evidence_ids: [fact.id] });
};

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
		engine.start("build it");
		await until(() => notes.length > 0);
		expect(store.getGoal()?.status).toBe("achieved");
		expect(store.listNodes({ kind: "fact" })).toHaveLength(2);
		expect(done(store)).toBe(2);
		const goalId = store.getGoal()!.id;
		expect(calls.every(c => c.goalId === goalId)).toBe(true);
		expect(store.listRuns().map(r => r.agent_id)).toEqual(calls.map(c => c.id));
		// The worker's final reply is kept for artex_worker_output.
		expect(store.listRuns().filter(r => r.role === "worker").map(r => r.output)).toEqual(["final words", "final words"]);
		expect(notes.some(n => n.includes("goal achieved"))).toBe(true);
		// Workers get their graph context in the assignment (they cannot read the whole graph).
		const work = calls.find(c => !planner(c))!.assignment;
		expect(work).toContain("User hints (instructions from the user; follow them):");
		expect(work).toContain("Nodes the planner linked to your intent:");
	});

	test("refuses a second goal", async () => {
		const { engine } = setup(req => waitAbort(req.signal));
		engine.start("one");
		expect(() => engine.start("two")).toThrow(/a goal already exists/);
	});

	test("planner without intents and nothing running blocks the goal", async () => {
		const { store, engine, until } = setup(async () => OK);
		engine.start("nothing to do");
		await until(() => store.getGoal()?.status !== "running");
		expect(store.getGoal()?.status).toBe("blocked");
	});

	test("worker that never finishes leaves a failed intent with an engine fact", async () => {
		const { store, engine, until } = setup(async (req, s) => {
			if (planner(req)) {
				if (roundOf(req) === 1) add(s, req, "a");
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

	test("a worker omp aborts on its own does not leave its intent running", async () => {
		const { store, engine, until } = setup(async (req, s) => {
			if (planner(req)) {
				if (roundOf(req) === 1) add(s, req, "a");
				else resolveGoal(s, "artex-planner", { run_token: req.runToken, status: "blocked", summary: "gave up" });
				return OK;
			}
			return { ok: false, output: "", aborted: true };
		});
		engine.start("g");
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
				resolveGoal(s, "artex-planner", { run_token: req.runToken, status: "blocked", summary: "no way" });
				resolved.open();
				await until(() => !engine.agents().some(a => a.role === "worker"));
				return OK;
			}
			await resolved.promise;
			return OK;
		});
		engine.start("g");
		await until(() => notes.some(n => n.includes("goal blocked")));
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
		engine.start("g");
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
		engine.start("g");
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
		engine.start("g");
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
		engine.start("g");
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
		engine.start("g");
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
		engine.start("g");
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
					resolveGoal(s, "artex-planner", { run_token: req.runToken, status: "blocked", summary: "all stopped" });
				}
				return OK;
			}
			return waitAbort(req.signal);
		}, settings);
		engine.start("g");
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
		engine.start("g");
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
		engine.start("g");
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
		engine.start("g");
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
		engine.start("g");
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
		expect(() => engine.resume()).toThrow(/no goal/);
		engine.start("g");
		await until(() => store.getGoal()?.status === "blocked");
		expect(() => engine.resume()).toThrow(/the goal has finished \(blocked\)/);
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

	test("dispose mid-run leaves the goal for recovery instead of resolving it", async () => {
		const { store, engine, until } = setup(async (req, s) => {
			if (planner(req)) {
				if (roundOf(req) === 1) add(s, req, "slow");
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
		engine.start("g");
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

	test("hint without goal is rejected", () => {
		const { engine } = setup(async () => OK);
		expect(() => engine.hint("x")).toThrow(/no goal/);
	});
});
