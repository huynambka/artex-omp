import { describe, expect, test } from "bun:test";
import { artexCompletions } from "./completions";

const models = () => ["anthropic/claude-opus-5-5", "anthropic/claude-sonnet-5-5", "opencode-go/deepseek-v4.1-flash"];
const labels = (prefix: string) => artexCompletions(prefix, models)?.map(i => i.label) ?? null;
const values = (prefix: string) => artexCompletions(prefix, models)?.map(i => i.value) ?? null;

describe("/artex completions", () => {
	test("subcommands, filtered by what is typed", () => {
		expect(labels("")).toEqual(["show", "web", "config", "hint", "stop", "resume", "drop"]);
		expect(labels("s")).toEqual(["show", "stop"]);
		expect(values("con")).toEqual(["config "]);
	});

	test("config subcommands, roles, fields and values keep the earlier words", () => {
		expect(labels("config ")).toEqual(["show", "workers", "heartbeat", "planner", "worker"]);
		expect(values("config heartbeat 1")).toEqual(["config heartbeat 1m", "config heartbeat 10m", "config heartbeat 15m"]);
		expect(values("config pl")).toEqual(["config planner "]);
		expect(values("config worker e")).toEqual(["config worker effort "]);
		expect(labels("config workers ")).toEqual(["1", "2", "3", "4", "5", "6", "7", "8"]);
		expect(values("config planner effort hi")).toEqual(["config planner effort high"]);
		expect(labels("config planner effort ")?.[0]).toBe("default");
	});

	test("model values come from the session's models, matched anywhere in provider/id", () => {
		expect(values("config planner model opus")).toEqual(["config planner model anthropic/claude-opus-5-5"]);
		expect(labels("config worker model ")).toEqual(["default", ...models()]);
		expect(labels("config worker model deep")).toEqual(["opencode-go/deepseek-v4.1-flash"]);
		expect(labels("config worker model def")).toEqual(["default"]);
		expect(labels("config worker model zzz")).toBeNull();
	});

	test("free text gets no suggestions", () => {
		expect(labels("explore the repo")).toBeNull();
		expect(labels("hint try ")).toBeNull();
		expect(labels("xyz")).toBeNull();
		expect(labels("config planner effort high ")).toBeNull();
	});
});
