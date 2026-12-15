import { describe, expect, test } from "bun:test";
import { agentsPath, graphPath, parseRoute } from "../paths";
import { shellCommand, shellResult, toolSubject } from "./Steps";

describe("routes", () => {
	test("round-trip agent ids through the hash", () => {
		expect(parseRoute(agentsPath("ArtexWorker5c1cc6G0N2"))).toEqual({ page: "agents", agent: "ArtexWorker5c1cc6G0N2" });
		expect(parseRoute(agentsPath())).toEqual({ page: "agents", agent: null });
		expect(parseRoute(graphPath())).toEqual({ page: "graph" });
		expect(parseRoute("")).toEqual({ page: "graph" });
		expect(parseRoute(agentsPath("a/b c"))).toEqual({ page: "agents", agent: "a/b c" });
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
