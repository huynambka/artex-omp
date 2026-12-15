import { describe, expect, test } from "bun:test";
import { buildSteps, capItems, parseTranscript } from "./transcript-model";

const line = (message: unknown) => JSON.stringify({ type: "message", message });

// Same entry shapes as an omp subagent session file.
const SESSION = [
	JSON.stringify({ type: "session", version: 3, id: "s" }),
	line({ role: "user", content: [{ type: "text", text: "run_token: t\nIntent i1: count files" }] }),
	line({
		role: "assistant",
		content: [
			{ type: "thinking", thinking: "let me look" },
			{ type: "toolCall", name: "bash", id: "c1", arguments: { i: "Counting files", command: "ls | wc -l" } },
			{ type: "toolCall", name: "read", id: "c2", arguments: { path: "a.ts" } },
		],
	}),
	line({ role: "toolResult", toolName: "bash", toolCallId: "c1", isError: false, content: [{ type: "text", text: "8" }] }),
	line({ role: "toolResult", toolName: "read", toolCallId: "c2", isError: true, content: [{ type: "text", text: "ENOENT" }] }),
	line({ role: "assistant", content: [{ type: "thinking", thinking: "done" }, { type: "toolCall", name: "grep", id: "c3", arguments: { pattern: "x" } }] }),
	line({ role: "assistant", content: [{ type: "text", text: "**8** files" }] }),
	'{"type":"message","message":{"role":"assis', // partially written last line
].join("\n");

describe("parseTranscript", () => {
	test("keeps messages in order with full tool input; skips other entries and broken lines", () => {
		const items = parseTranscript(SESSION);
		expect(items.map(i => i.kind)).toEqual(["user", "thinking", "tool", "tool", "result", "result", "thinking", "tool", "text"]);
		expect(items[2]).toEqual({ kind: "tool", id: "c1", name: "bash", input: { i: "Counting files", command: "ls | wc -l" }, summary: "Counting files" });
		expect(items[5]).toEqual({ kind: "result", toolCallId: "c2", name: "read", text: "ENOENT", isError: true });
	});
});

describe("buildSteps", () => {
	test("pairs each call with its result; a call without a result is still running", () => {
		const { assignment, steps } = buildSteps(parseTranscript(SESSION));
		expect(assignment).toBe("run_token: t\nIntent i1: count files");
		expect(steps).toEqual([
			{ kind: "thinking", text: "let me look" },
			{ kind: "tool", id: "c1", name: "bash", input: { i: "Counting files", command: "ls | wc -l" }, output: "8", status: "completed" },
			{ kind: "tool", id: "c2", name: "read", input: { path: "a.ts" }, output: "ENOENT", status: "failed" },
			{ kind: "thinking", text: "done" },
			{ kind: "tool", id: "c3", name: "grep", input: { pattern: "x" }, output: null, status: "running" },
			{ kind: "message", text: "**8** files" },
		]);
	});

	test("consecutive text of one kind is one step", () => {
		const { steps } = buildSteps([
			{ kind: "text", text: "a" },
			{ kind: "text", text: "b" },
		]);
		expect(steps).toEqual([{ kind: "message", text: "a\n\nb" }]);
	});
});

test("capItems bounds long texts and keeps tool inputs", () => {
	const items = capItems(
		[
			{ kind: "result", toolCallId: "c", name: "read", text: "x".repeat(50), isError: false },
			{ kind: "tool", id: "c", name: "read", input: { path: "y".repeat(50) }, summary: "" },
		],
		10,
	);
	expect(items[0]).toMatchObject({ text: `${"x".repeat(10)}\n… [40 more characters]` });
	expect(items[1]).toMatchObject({ input: { path: "y".repeat(50) } });
});
