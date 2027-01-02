import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { DispatchRequest, DispatchResult } from "./engine";
import { type GoalStatus, openStore, type TaskSummary } from "./store";
import { pickTask, statusLine, TaskManager } from "./tasks";
import { transcriptDir } from "./transcript";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
	for (const c of cleanups.splice(0).reverse()) await c();
});

/** Agents that run until they are aborted. */
function manager(alive?: (pid: number) => boolean) {
	const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "artex-tasks-"));
	cleanups.push(() => fs.rmSync(cwd, { recursive: true, force: true }));
	const project = openStore(path.join(cwd, "graph.sqlite"));
	const calls: DispatchRequest[] = [];
	const tasks = new TaskManager(
		project,
		cwd,
		{
			dispatch: req => {
				calls.push(req);
				const { promise, resolve } = Promise.withResolvers<DispatchResult>();
				req.signal.addEventListener("abort", () => resolve({ ok: false, output: "", aborted: true }), { once: true });
				return promise;
			},
			settings: () => ({ workers: 1, heartbeatSeconds: 600 }),
			notify() {},
			changed() {},
		},
		alive,
	);
	cleanups.push(() => tasks.dispose());
	return { cwd, project, tasks, calls };
}

const task = (number: number, status: GoalStatus) => ({ number, status, prompt: `p${number}`, goals_met: 0, goals_total: 1 }) as TaskSummary;

describe("TaskManager", () => {
	test("tasks run side by side; stopping one leaves the other running", async () => {
		const { tasks, calls } = manager();
		const one = tasks.create("one");
		const two = tasks.create("two");
		expect(calls.map(c => c.goalId)).toEqual([one.id, two.id]);
		expect(new Set(calls.map(c => c.id)).size).toBe(2);
		expect(tasks.status()).toBe("ARTEX 2 tasks running · 2 agents");
		await tasks.stop(one.id);
		expect(calls.map(c => c.signal.aborted)).toEqual([true, false]);
		expect(tasks.list().map(t => t.status)).toEqual(["running", "stopped"]);
		expect(tasks.agents(two.id)).toHaveLength(1);
		expect(tasks.agents()).toHaveLength(1);
	});

	test("removing a task deletes its transcripts and nothing of the others", async () => {
		const { cwd, tasks } = manager();
		const one = tasks.create("one");
		const two = tasks.create("two");
		for (const t of [one, two]) fs.mkdirSync(transcriptDir(cwd, t.id), { recursive: true });
		await tasks.remove(one.id);
		expect(tasks.list().map(t => t.number)).toEqual([2]);
		expect([one, two].map(t => fs.existsSync(transcriptDir(cwd, t.id)))).toEqual([false, true]);
	});

	test("a task another live process runs accepts hints but no control", async () => {
		const { project, tasks } = manager(() => true);
		const store = project.createTask("elsewhere");
		expect(tasks.recover()).toMatchObject({ interrupted: [], elsewhere: [{ task: { number: 1 }, pid: process.pid }] });
		await expect(tasks.stop(store.taskId)).rejects.toThrow(/task #1 is running in another omp process/);
		await expect(tasks.remove(store.taskId)).rejects.toThrow(/another omp process/);
		expect(() => tasks.addGoal(store.taskId, "x")).toThrow(/another omp process/);
		tasks.hint(store.taskId, "look here");
		expect(store.listNodes({ kind: "hint" })).toHaveLength(1);
		expect(store.getGoal()?.status).toBe("running");
	});
});

describe("pickTask", () => {
	const all = [task(3, "stopped"), task(2, "running"), task(1, "achieved")];
	test("the named, the only, or the only fitting task; otherwise the list", () => {
		expect(pickTask(all, 1, ["running"], "").number).toBe(1);
		expect(pickTask(all, undefined, ["running"], "").number).toBe(2);
		expect(pickTask([task(1, "achieved")], undefined, [], "").number).toBe(1);
		expect(() => pickTask(all, undefined, [], "use --remove-task <n>")).toThrow(/several tasks; use --remove-task <n>\n#3 \[stopped\] 0\/1 goals · p3\n#2/);
		expect(() => pickTask(all, 9, [], "")).toThrow(/no task #9/);
		expect(() => pickTask([], undefined, [], "")).toThrow(/no task\. Start one/);
	});
});

test("the status line names what runs, then what waits; finished tasks leave it empty", () => {
	expect(statusLine([task(2, "running"), task(1, "stopped")], 3, 1)).toBe("ARTEX #2 running · 3 agents · 1 question for you");
	expect(statusLine([task(1, "interrupted")], 0, 0)).toBe("ARTEX #1 interrupted");
	expect(statusLine([task(2, "interrupted"), task(1, "stopped")], 0, 0)).toBe("ARTEX 2 tasks paused");
	expect(statusLine([task(1, "achieved")], 0, 0)).toBeUndefined();
});
