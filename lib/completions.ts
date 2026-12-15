// Autocomplete for `/artex …` arguments. omp calls the command's getArgumentCompletions with everything typed
// after "/artex " and replaces that text with the chosen item's `value`.
import { EFFORTS, MAX_WORKERS } from "./config";
import { EFFORT_INFO } from "./pickers";

export interface CompletionItem {
	value: string;
	label: string;
	description?: string;
}

type Option = [label: string, description: string];

const TOP: Option[] = [
	["show", "Agents and transcripts in the TUI"],
	["web", "Open the web view (graph + agents)"],
	["config", "Parallel workers, planner heartbeat, planner/worker model and effort"],
	["hint", "Send the planner a hint: hint <text>"],
	["stop", "Stop the goal, keep the graph"],
	["resume", "Continue a stopped goal"],
	["drop", "Delete the goal, graph and transcripts"],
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
export function artexCompletions(prefix: string, modelKeys: () => string[]): CompletionItem[] | null {
	const words = prefix.trimStart().split(/\s+/);
	const partial = words.pop() ?? "";
	const done = words;
	const [first, role, field] = done;
	if (done.length === 0) return options(done, partial, TOP, false);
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
