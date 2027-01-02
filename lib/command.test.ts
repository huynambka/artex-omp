import { describe, expect, test } from "bun:test";
import { type ArtexCommand, parseCommand } from "./command";

describe("parseCommand", () => {
	const cases: Array<[string, ArtexCommand]> = [
		["  ", { kind: "usage" }],
		["map the repo", { kind: "create", prompt: "map the repo" }],
		["show me the slow tests", { kind: "create", prompt: "show me the slow tests" }],
		["history of the schema", { kind: "create", prompt: "history of the schema" }],
		["drop the old table", { kind: "create", prompt: "drop the old table" }],
		["#3fix is a branch", { kind: "create", prompt: "#3fix is a branch" }],
		["history", { kind: "history" }],
		["#2", { kind: "show", task: 2 }],
		["#2 show", { kind: "show", task: 2 }],
		["stop", { kind: "stop" }],
		["#12 resume", { kind: "resume", task: 12 }],
		["hint look  in lib", { kind: "hint", text: "look  in lib" }],
		["#1 hint use git", { kind: "hint", task: 1, text: "use git" }],
		["--add name the worst month", { kind: "add", goal: "name the worst month" }],
		["#2 --add x", { kind: "add", task: 2, goal: "x" }],
		["--remove 3", { kind: "remove", goal: 3 }],
		["#2 --remove #3", { kind: "remove", task: 2, goal: 3 }],
		["--remove-task", { kind: "remove-task" }],
		["--remove-task 4", { kind: "remove-task", task: 4 }],
		["--remove-task #4", { kind: "remove-task", task: 4 }],
		["#4 --remove-task", { kind: "remove-task", task: 4 }],
		["config workers 3", { kind: "config", args: ["workers", "3"] }],
	];
	test.each(cases)("%p", (input, command) => {
		expect(parseCommand(input)).toEqual(command);
	});

	// Each of these would otherwise start a task nobody asked for, or delete the wrong one.
	test.each([
		["--ad x", /usage/],
		["--add", /usage/],
		["--remove", /usage/],
		["--remove two", /usage/],
		["--remove-task all", /usage/],
		["#1 --remove-task 2", /usage/],
		["hint", /usage/],
		["#3 fix bug", /#3 names a task/],
		["#3 history", /#3 names a task/],
		["drop", /replaced by \/artex --remove-task/],
	])("%p is refused", (input, message) => {
		expect(() => parseCommand(input)).toThrow(message);
	});
});
