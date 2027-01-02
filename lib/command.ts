// What the user typed after `/artex`, as one command. Pure, so every rule can be tested.
import { ArtexError } from "./store";

export const USAGE =
	"usage: /artex <prompt> | history | [#n] show | [#n] --add <goal> | [#n] --remove <goal number> | --remove-task [n] | [#n] stop | [#n] resume | [#n] hint <text> | [#n] web | config";

/** `task` is the number the user named, if any. */
export type ArtexCommand =
	| { kind: "usage" }
	| { kind: "create"; prompt: string }
	| { kind: "history" }
	| { kind: "config"; args: string[] }
	| { kind: "show" | "web" | "stop" | "resume" | "remove-task"; task?: number }
	| { kind: "hint"; task?: number; text: string }
	| { kind: "add"; task?: number; goal: string }
	| { kind: "remove"; task?: number; goal: number };

const BARE = ["show", "web", "stop", "resume"] as const;

function numberOf(text: string): number | undefined {
	const m = /^#?(\d+)$/.exec(text);
	return m ? Number(m[1]) : undefined;
}

/** A word and what follows it. */
function split(input: string): [head: string, tail: string] {
	const head = /^\S*/.exec(input)?.[0] ?? "";
	return [head, input.slice(head.length).trim()];
}

/** Commands that take an optional `#n` before them; undefined when the text is none of them. */
function taskCommand(input: string, task: number | undefined): ArtexCommand | undefined {
	const [head, tail] = split(input);
	const named = task === undefined ? {} : { task };
	const bare = BARE.find(name => name === head);
	if (bare && !tail) return { kind: bare, ...named };
	if (head === "hint") {
		if (!tail) throw new ArtexError(USAGE);
		return { kind: "hint", ...named, text: tail };
	}
	if (head === "--add") {
		if (!tail) throw new ArtexError(USAGE);
		return { kind: "add", ...named, goal: tail };
	}
	if (head === "--remove") {
		const goal = numberOf(tail);
		if (goal === undefined) throw new ArtexError(USAGE);
		return { kind: "remove", ...named, goal };
	}
	if (head === "--remove-task") {
		const ref = tail ? numberOf(tail) : task;
		if ((tail && ref === undefined) || (task !== undefined && ref !== task)) throw new ArtexError(USAGE);
		return { kind: "remove-task", ...(ref === undefined ? {} : { task: ref }) };
	}
	return undefined;
}

export function parseCommand(args: string): ArtexCommand {
	const input = args.trim();
	if (!input) return { kind: "usage" };
	const [head, tail] = split(input);
	if (/^#\d+$/.test(head)) {
		const task = numberOf(head) as number;
		if (!tail) return { kind: "show", task };
		const command = taskCommand(tail, task);
		if (!command) throw new ArtexError(`${head} names a task; write the prompt without it, or use /artex ${head} <command>.`);
		return command;
	}
	const command = taskCommand(input, undefined);
	if (command) return command;
	// A mistyped flag must not start a task.
	if (head.startsWith("--")) throw new ArtexError(USAGE);
	if (head === "config") return { kind: "config", args: tail.split(/\s+/).filter(Boolean) };
	if (input === "history") return { kind: "history" };
	// Old habit: without this it would start a task called "drop".
	if (input === "drop") throw new ArtexError("/artex drop was replaced by /artex --remove-task [n].");
	return { kind: "create", prompt: input };
}
