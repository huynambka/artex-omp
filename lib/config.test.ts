import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { applyChange, configPath, DEFAULT_CONFIG, loadConfig, parseConfigArgs, saveConfig } from "./config";
import { ArtexError } from "./store";

const dirs: string[] = [];
function tmp(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "artex-cfg-"));
	dirs.push(dir);
	return dir;
}
afterEach(() => {
	for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe("config file", () => {
	test("missing file gives defaults; saved config reads back", () => {
		const cwd = tmp();
		expect(loadConfig(cwd)).toEqual(DEFAULT_CONFIG);
		const cfg = { workers: 4, heartbeatSeconds: 300, planner: { model: "anthropic/claude-opus-5-5", effort: "high" as const }, worker: { effort: "low" as const } };
		saveConfig(cwd, cfg);
		expect(loadConfig(cwd)).toEqual(cfg);
	});

	test("hand-edited invalid values fall back field by field", () => {
		const cwd = tmp();
		fs.mkdirSync(path.dirname(configPath(cwd)), { recursive: true });
		fs.writeFileSync(configPath(cwd), JSON.stringify({ workers: 99, heartbeatSeconds: 5, planner: { model: "", effort: "turbo" }, worker: { model: "x/y" } }));
		expect(loadConfig(cwd)).toEqual({ workers: 8, heartbeatSeconds: 60, planner: {}, worker: { model: "x/y" } });
		fs.writeFileSync(configPath(cwd), "{not json");
		expect(loadConfig(cwd)).toEqual(DEFAULT_CONFIG);
	});
});

describe("parseConfigArgs / applyChange", () => {
	test("heartbeat takes seconds or minutes within 60s-24h", () => {
		expect(parseConfigArgs(["heartbeat", "600"])).toEqual({ kind: "heartbeat", value: 600 });
		expect(parseConfigArgs(["heartbeat", "15m"])).toEqual({ kind: "heartbeat", value: 900 });
		expect(() => parseConfigArgs(["heartbeat", "30"])).toThrow(/60-86400/);
		expect(() => parseConfigArgs(["heartbeat", "soon"])).toThrow(ArtexError);
		expect(applyChange(DEFAULT_CONFIG, { kind: "heartbeat", value: 120 }).heartbeatSeconds).toBe(120);
	});

	test("workers must be 1-8", () => {
		expect(parseConfigArgs(["workers", "3"])).toEqual({ kind: "workers", value: 3 });
		expect(() => parseConfigArgs(["workers", "0"])).toThrow(ArtexError);
		expect(() => parseConfigArgs(["workers", "9"])).toThrow(/from 1 to 8/);
		expect(() => parseConfigArgs(["workers", "2.5"])).toThrow(ArtexError);
		expect(() => parseConfigArgs(["workers", "1e0"])).toThrow(ArtexError);
		expect(() => parseConfigArgs(["workers", "abc"])).toThrow(ArtexError);
		expect(parseConfigArgs(["workers", "8"])).toEqual({ kind: "workers", value: 8 });
	});

	test("model and effort per role, with default to reset", () => {
		expect(parseConfigArgs(["planner", "model", "openai/gpt-6"])).toEqual({ kind: "model", role: "planner", value: "openai/gpt-6" });
		expect(parseConfigArgs(["worker", "effort", "high"])).toEqual({ kind: "effort", role: "worker", value: "high" });
		expect(parseConfigArgs(["worker", "effort", "default"])).toEqual({ kind: "effort", role: "worker", value: undefined });
		expect(() => parseConfigArgs(["worker", "effort", "turbo"])).toThrow(/effort must be/);
		expect(() => parseConfigArgs(["boss", "model", "x"])).toThrow(/\/artex config/);
	});

	test("applying a reset removes the field", () => {
		let cfg = applyChange(DEFAULT_CONFIG, { kind: "model", role: "worker", value: "openai/gpt-6" });
		cfg = applyChange(cfg, { kind: "effort", role: "worker", value: "max" });
		expect(cfg.worker).toEqual({ model: "openai/gpt-6", effort: "max" });
		cfg = applyChange(cfg, { kind: "model", role: "worker", value: undefined });
		expect(cfg.worker).toEqual({ effort: "max" });
		expect(DEFAULT_CONFIG.worker).toEqual({});
	});
});
