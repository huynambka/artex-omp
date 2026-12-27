import { describe, expect, test } from "bun:test";
import { effortsFor, filterModels, formatCost, formatTokens, type ModelEntry, modelDetail, toModelEntry } from "./pickers";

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
		expect(modelDetail(entries[0]!)).toBe("Claude Opus 5.5 · 1m ctx · 128k out · $4/20 per M · reasoning (low, medium, high, xhigh, max) · vision");
	});

	test("search matches every word against key and name", () => {
		expect(filterModels(entries, "").map(e => e.key)).toEqual(["anthropic/claude-opus-5-5", "local/tiny", "opencode-go/deepseek-v4.1-flash"]);
		expect(filterModels(entries, "deep flash").map(e => e.id)).toEqual(["deepseek-v4.1-flash"]);
		expect(filterModels(entries, "Opus 5.5").map(e => e.id)).toEqual(["claude-opus-5-5"]);
		expect(filterModels(entries, "anthropic flash")).toEqual([]);
	});
});

describe("effort choices", () => {
	test("only levels the model accepts, plus off", () => {
		expect(effortsFor(entries[1])).toEqual(["off", "low", "high", "max"]);
		expect(effortsFor(entries[2])).toEqual(["off"]);
		expect(effortsFor(undefined)).toEqual(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
	});
});
