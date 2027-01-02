import { describe, expect, test } from "bun:test";
import { agentsPath, goalsPath, graphPath, parseRoute, tasksPath } from "../paths";
import { shellCommand, shellResult, toolSubject } from "./Steps";

describe("routes", () => {
	test("round-trip tasks and agent ids through the hash; anything else is the task list", () => {
		expect(parseRoute(agentsPath("t1", "ArtexWorker5c1cc6G0N2"))).toEqual({ page: "agents", task: "t1", agent: "ArtexWorker5c1cc6G0N2" });
		expect(parseRoute(agentsPath("t1"))).toEqual({ page: "agents", task: "t1", agent: null });
		expect(parseRoute(agentsPath("t/1", "a/b c"))).toEqual({ page: "agents", task: "t/1", agent: "a/b c" });
		expect(parseRoute(graphPath("t1"))).toEqual({ page: "graph", task: "t1" });
		expect(parseRoute(goalsPath("t1"))).toEqual({ page: "goals", task: "t1" });
		for (const hash of [tasksPath(), "", "#/graph", "#/t/t1", "#/t/t1/nope"]) expect(parseRoute(hash)).toEqual({ page: "tasks" });
	});
});

describe("tool helpers", () => {
	test("omp shell notices become the exit code and footer notes", () => {
		expect(shellResult("8\n")).toEqual({ text: "8", exitCode: null, notes: [] });
		expect(shellResult("boom\n\n[exit code 2]")).toEqual({ text: "boom", exitCode: 2, notes: [] });
		expect(shellResult("ok\n[took 4.12s]\n[exit code 1]")).toEqual({ text: "ok", exitCode: 1, notes: ["took 4.12s"] });
		// A bracketed line in the middle of the output is output.
		expect(shellResult("[a]\nb").text).toBe("[a]\nb");
	});

	test("subject prefers omp's intent, then the first text argument", () => {
		expect(toolSubject({ i: "Reading config", path: "x" })).toBe("Reading config");
		expect(toolSubject({ path: "x", limit: 3 })).toBe("x");
		expect(toolSubject({ run_token: "1f0c", kind: "fact", content: "11 files" })).toBe("fact");
		expect(toolSubject(null)).toBe("");
		expect(shellCommand({ command: "ls" })).toBe("ls");
		expect(shellCommand({ command: "" })).toBeNull();
	});
});
