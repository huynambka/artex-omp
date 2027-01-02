// Autocomplete for `/artex …` arguments. omp calls the command's getArgumentCompletions with everything typed
// after "/artex " and replaces that text with the chosen item's `value`.
import { EFFORTS, MAX_WORKERS } from "./config";
import { EFFORT_INFO } from "./pickers";
import type { TaskSummary } from "./store";
import { clip } from "./worker-context";

export interface CompletionItem {
	value: string;
	label: string;
	description?: string;
}

type Option = [label: string, description: string];

/** Commands about one task: alone, or after `#n`. */
const TASK: Option[] = [
	["show", "Goals with results, agents and graph of a task"],
	["web", "Open the web view"],
	["hint", "Send the planner a hint: hint <text>"],
	["stop", "Stop a task, keep its graph"],
	["resume", "Continue a stopped task"],
	["--add", "Add a goal: --add <goal>"],
	["--remove", "Remove a goal: --remove <goal number>"],
	["--remove-task", "Delete a task with its graph and transcripts"],
];

const TOP: Option[] = [
	...TASK.slice(0, 1),
	["history", "Every task and its results"],
	...TASK.slice(1, 2),
	["config", "Parallel workers, planner heartbeat, planner/worker model and effort"],
	...TASK.slice(2),
];

const CONFIG: Option[] = [
	["show", "Print the current config"],
	["workers", `Workers running in parallel (1-${MAX_WORKERS})`],
	["heartbeat", "Planner round when nothing else woke it for this long (seconds or Nm)"],
	["planner", "Planner model / effort"],
	["worker", "Worker model / effort"],
];

const ROLE_FIELDS: Option[] = [
	["model", "provider/id, or default = the session model"],
	["effort", "Reasoning level, or default = the model's default"],
];

const MODEL_LIMIT = 30;

function options(done: string[], partial: string, opts: Option[], terminal: boolean): CompletionItem[] | null {
	const lead = done.length > 0 ? `${done.join(" ")} ` : "";
	const p = partial.toLowerCase();
	const items = opts
		.filter(([label]) => label.toLowerCase().startsWith(p))
		.map(([label, description]) => ({ value: `${lead}${label}${terminal ? "" : " "}`, label, description }));
	return items.length > 0 ? items : null;
}

/** Suggestions for the argument text typed so far; null when nothing fits (free-form prompt or hint text). */
export function artexCompletions(prefix: string, modelKeys: () => string[], tasks: () => TaskSummary[]): CompletionItem[] | null {
	const words = prefix.trimStart().split(/\s+/);
	const partial = words.pop() ?? "";
	const done = words;
	const [first, role, field] = done;
	const numbers = (mark: string) => tasks().map((t): Option => [`${mark}${t.number}`, `[${t.status}] ${clip(t.prompt, 60)}`]);
	if (done.length === 0) return options(done, partial, partial.startsWith("#") ? numbers("#") : TOP, false);
	if (done.length === 1 && /^#\d+$/.test(first ?? "")) return options(done, partial, TASK, false);
	if (done.length === 1 && first === "--remove-task") return options(done, partial, numbers(""), true);
	if (first !== "config") return null;
	if (done.length === 1) return options(done, partial, CONFIG, false);
	if (role === "workers" && done.length === 2) {
		return options(done, partial, Array.from({ length: MAX_WORKERS }, (_, i): Option => [String(i + 1), i === 0 ? "worker" : "workers"]), true);
	}
	if (role === "heartbeat" && done.length === 2) {
		return options(done, partial, ["1m", "2m", "5m", "10m", "15m", "30m", "60m"].map((v): Option => [v, v === "10m" ? "default (ARTEX)" : ""]), true);
	}
	if (role !== "planner" && role !== "worker") return null;
	if (done.length === 2) return options(done, partial, ROLE_FIELDS, false);
	if (done.length !== 3) return null;
	if (field === "effort") {
		return options(done, partial, [["default", "The model's default"], ...EFFORTS.map((e): Option => [e, EFFORT_INFO[e]])], true);
	}
	if (field === "model") {
		const p = partial.toLowerCase();
		const keys = [...new Set(modelKeys())].filter(k => k.toLowerCase().includes(p)).sort().slice(0, MODEL_LIMIT);
		const opts: Option[] = [...("default".startsWith(p) ? [["default", "The session model"] as Option] : []), ...keys.map((k): Option => [k, ""])];
		if (opts.length === 0) return null;
		const lead = `${done.join(" ")} `;
		return opts.map(([label, description]) => ({ value: `${lead}${label}`, label, ...(description ? { description } : {}) }));
	}
	return null;
}
