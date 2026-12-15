import { describe, expect, test } from "bun:test";
import {
	effortRows,
	effortsFor,
	filterModels,
	formatCost,
	formatTokens,
	type ModelEntry,
	modelPickerView,
	renderEffortPicker,
	renderModelPicker,
	SESSION_ROW,
	toModelEntry,
} from "./pickers";

const style = { accent: (s: string) => s, muted: (s: string) => s, bold: (s: string) => s, select: (s: string) => `»${s.slice(1)}` };
const fit = (s: string, w: number) => (s.length > w ? s.slice(0, w) : s.padEnd(w));

// Same shape as entries of omp's ctx.models.list().
const opus = { id: "claude-opus-5-5", name: "Claude Opus 5.5", provider: "anthropic", contextWindow: 1_000_000, maxTokens: 128_000, cost: { input: 4, output: 20 }, reasoning: true, input: ["text", "image"], thinking: { efforts: ["low", "medium", "high", "xhigh", "max"] } };
const flash = { id: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash", provider: "opencode-go", contextWindow: 1_000_000, maxTokens: 384_000, cost: { input: 0.15, output: 0.6 }, reasoning: true, input: ["text"], thinking: { efforts: ["low", "high", "max"] } };
const plain = { id: "tiny", provider: "local", reasoning: false, input: ["text"] };
const entries = [opus, flash, plain].map(m => toModelEntry(m)!) as ModelEntry[];

describe("model entries", () => {
	test("read from omp model objects; junk is skipped", () => {
		expect(entries[0]).toMatchObject({ key: "anthropic/claude-opus-5-5", vision: true, reasoning: true, efforts: ["low", "medium", "high", "xhigh", "max"] });
		expect(entries[2]).toMatchObject({ key: "local/tiny", name: "tiny", reasoning: false, efforts: [], cost: undefined });
		expect(toModelEntry(null)).toBeUndefined();
		expect(toModelEntry({ id: 1 })).toBeUndefined();
	});

	test("formatting matches omp's picker columns", () => {
		expect(formatTokens(1_000_000)).toBe("1m");
		expect(formatTokens(200_000)).toBe("200k");
		expect(formatTokens(1_500_000)).toBe("1.5m");
		expect(formatCost({ input: 0.15, output: 0.6 })).toBe("$0.15/0.6");
	});

	test("search matches every word against key and name, within the chosen provider", () => {
		expect(filterModels(entries, null, "").map(e => e.key)).toEqual(["anthropic/claude-opus-5-5", "local/tiny", "opencode-go/deepseek-v4.1-flash"]);
		expect(filterModels(entries, null, "deep flash").map(e => e.id)).toEqual(["deepseek-v4.1-flash"]);
		expect(filterModels(entries, null, "Opus 5.5").map(e => e.id)).toEqual(["claude-opus-5-5"]);
		expect(filterModels(entries, "anthropic", "flash")).toEqual([]);
	});
});

describe("effort choices", () => {
	test("only levels the model accepts, plus off and default", () => {
		expect(effortsFor(entries[1])).toEqual(["off", "low", "high", "max"]);
		expect(effortsFor(entries[2])).toEqual(["off"]);
		expect(effortsFor(undefined)).toEqual(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
		expect(effortRows(entries[1])[0]).toBe("default");
	});

	test("effort picker marks the current level and the cursor", () => {
		const rows = renderEffortPicker(entries[1], 2, { title: "ARTEX · Worker effort", current: "high" }, 80, style, fit);
		const text = rows.join("\n");
		expect(text).toContain("ARTEX · Worker effort");
		expect(rows.find(r => r.includes("low"))).toContain("»");
		expect(rows.find(r => r.includes(" high "))).toContain("● high");
		expect(text).not.toContain("medium");
		expect(renderEffortPicker(entries[2], 0, { title: "t" }, 80, style, fit).join("\n")).toContain("không hỗ trợ reasoning");
	});
});

describe("model picker", () => {
	const state = { query: "", provider: null, focus: "models" as const, modelCursor: 0, providerCursor: 0 };

	test("session model row first, then models; providers with counts on the left", () => {
		expect(modelPickerView(entries, state).rows[0]).toBe(SESSION_ROW);
		const rows = renderModelPicker(entries, { ...state, modelCursor: 1 }, { title: "ARTEX · Planner model", current: "anthropic/claude-opus-5-5", session: entries[1] }, 140, 20, style, fit);
		expect(rows).toHaveLength(20);
		expect(rows.every(r => r.length <= 140)).toBe(true);
		const text = rows.join("\n");
		expect(text).toContain("ARTEX · Planner model");
		expect(text).toContain("All models   3".slice(0, 12));
		expect(text).toContain("anthropic");
		expect(text).toContain("(model của session) · opencode-go/deepseek-v4.1-flash");
		const opusRow = rows.find(r => r.includes("anthropic/claude-opus-5-5"))!;
		expect(opusRow).toContain("● anthropic/claude-opus-5-5");
		expect(opusRow).toContain("$4/20");
		expect(opusRow).toContain("»");
		expect(text).toContain("Claude Opus 5.5 · 1m ctx · 128k out · $4/20 per M · reasoning (low, medium, high, xhigh, max) · vision");
	});

	test("a search with no match says so", () => {
		const text = renderModelPicker(entries, { ...state, query: "zzz" }, { title: "t" }, 120, 16, style, fit).join("\n");
		expect(text).toContain('Không có model nào khớp "zzz"');
	});
});
