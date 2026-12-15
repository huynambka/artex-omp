import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { TranscriptReader, transcriptLines, wrap } from "./transcript";
import { parseTranscript } from "./transcript-model";

const plain = { accent: (s: string) => s, muted: (s: string) => s, bold: (s: string) => s, error: (s: string) => `!${s}` };

// Same entry shapes as an omp subagent session file.
const SESSION = [
	JSON.stringify({ type: "session", version: 3, id: "s" }),
	JSON.stringify({ type: "model_change", model: "x" }),
	JSON.stringify({ type: "message", message: { role: "user", content: [{ type: "text", text: "run_token: t\nIntent i1: count files" }] } }),
	JSON.stringify({
		type: "message",
		message: {
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "let me look" },
				{ type: "toolCall", name: "bash", id: "c1", arguments: { i: "Counting files", command: "ls | wc -l" } },
				{ type: "toolCall", name: "read", id: "c2", arguments: { path: "a.ts" } },
			],
		},
	}),
	JSON.stringify({ type: "message", message: { role: "toolResult", toolName: "bash", toolCallId: "c1", isError: false, content: [{ type: "text", text: "8" }] } }),
	JSON.stringify({ type: "message", message: { role: "toolResult", toolName: "read", toolCallId: "c2", isError: true, content: [{ type: "text", text: "ENOENT" }] } }),
	JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "DONE" }] } }),
	'{"type":"message","message":{"role":"assis', // partially written last line
].join("\n");

describe("transcriptLines", () => {
	test("rows never exceed the width and long tool output is cut to a few lines", () => {
		const items = parseTranscript(SESSION).concat({ kind: "result", toolCallId: "c9", name: "bash", text: Array.from({ length: 20 }, (_, i) => `line ${i}`).join("\n"), isError: false });
		const rows = transcriptLines(items, 30, plain);
		expect(rows.every(r => r.length <= 30)).toBe(true);
		expect(rows).toContain("→ bash  Counting files");
		expect(rows).toContain("!  ← error");
		expect(rows).toContain("  ← ok · 20 lines");
		expect(rows).toContain("    … 16 more");
		expect(rows).not.toContain("    line 5");
	});

	test("wrap splits words and hard-breaks long tokens", () => {
		expect(wrap("aaa bbb ccc", 7)).toEqual(["aaa bbb", "ccc"]);
		expect(wrap("abcdefghij", 4)).toEqual(["abcd", "efgh", "ij"]);
		expect(wrap("a\n\nb", 10)).toEqual(["a", "", "b"]);
	});
});

describe("TranscriptReader", () => {
	const dirs: string[] = [];
	afterEach(() => {
		for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
	});

	test("missing file is empty; re-reads when the file grows", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "artex-tr-"));
		dirs.push(dir);
		const file = path.join(dir, "A.jsonl");
		const reader = new TranscriptReader();
		expect(reader.read(file)).toEqual([]);
		fs.writeFileSync(file, `${JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "one" }] } })}\n`);
		expect(reader.read(file)).toHaveLength(1);
		fs.appendFileSync(file, `${JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "two" }] } })}\n`);
		expect(reader.read(file).map(i => (i.kind === "text" ? i.text : ""))).toEqual(["one", "two"]);
	});
});
