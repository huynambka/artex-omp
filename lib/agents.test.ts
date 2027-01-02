import { describe, expect, test } from "bun:test";
import { bundledAgent, parseAgentMarkdown, pickAgent } from "./agents";

describe("bundled prompts", () => {
	test("planner, worker and goal decomposer ship with the extension", () => {
		const planner = bundledAgent("planner");
		const worker = bundledAgent("worker");
		expect(planner.name).toBe("artex-planner");
		expect(planner.tools).toEqual(["read", "grep", "glob", "find"]);
		expect(planner.systemPrompt).toContain("artex_goal_prove");
		expect(worker.name).toBe("artex-worker");
		// No tools list: the worker gets omp's default toolset.
		expect(worker.tools).toBeUndefined();
		expect(worker.systemPrompt).toContain("artex_intent_finish");
		expect(worker.source).toBe("bundled");
		const goals = bundledAgent("goals");
		expect([goals.name, goals.tools]).toEqual(["artex-goals", ["read", "glob"]]);
		expect(goals.systemPrompt).toContain("artex_goals_set");
	});

	test("frontmatter is required", () => {
		expect(() => parseAgentMarkdown("just text")).toThrow(/no frontmatter/);
		expect(() => parseAgentMarkdown("---\nname: x\n---\nbody")).toThrow(/needs name and description/);
	});
});

describe("pickAgent", () => {
	const fallback = () => bundledAgent("worker");

	test("uses the bundled prompt when no custom agent exists", () => {
		const picked = pickAgent([{ name: "explore", source: "bundled" }], "worker", fallback);
		expect(picked).toMatchObject({ name: "artex-worker", source: "bundled" });
	});

	test("a project or user artex agent overrides the bundled prompt", () => {
		const project = { name: "artex-worker", source: "project", systemPrompt: "mine" };
		expect(pickAgent([project], "worker", fallback)).toBe(project);
		const user = { name: "artex-worker", source: "user", systemPrompt: "mine" };
		expect(pickAgent([user], "worker", fallback)).toBe(user);
	});

	test("an agent of the same name from another package does not override", () => {
		const other = { name: "artex-worker", source: "bundled", systemPrompt: "theirs" };
		expect(pickAgent([other], "worker", fallback)).not.toBe(other);
	});
});
