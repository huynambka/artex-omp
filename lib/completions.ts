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
	["show", "Xem agent và transcript trong TUI"],
	["web", "Mở giao diện web (graph + agents)"],
	["config", "Worker song song, model/effort cho planner và worker"],
	["hint", "Gửi gợi ý cho planner: hint <text>"],
	["stop", "Dừng goal, giữ graph"],
	["resume", "Chạy tiếp goal đã dừng"],
	["drop", "Xóa goal, graph và transcript"],
];

const CONFIG: Option[] = [
	["show", "In cấu hình hiện tại"],
	["workers", `Số worker chạy song song (1-${MAX_WORKERS})`],
	["planner", "Model / effort của planner"],
	["worker", "Model / effort của worker"],
];

const ROLE_FIELDS: Option[] = [
	["model", "provider/id, hoặc default = model của session"],
	["effort", "Mức reasoning, hoặc default = mặc định của model"],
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
	if (role !== "planner" && role !== "worker") return null;
	if (done.length === 2) return options(done, partial, ROLE_FIELDS, false);
	if (done.length !== 3) return null;
	if (field === "effort") {
		return options(done, partial, [["default", "Mặc định của model"], ...EFFORTS.map((e): Option => [e, EFFORT_INFO[e]])], true);
	}
	if (field === "model") {
		const p = partial.toLowerCase();
		const keys = [...new Set(modelKeys())].filter(k => k.toLowerCase().includes(p)).sort().slice(0, MODEL_LIMIT);
		const opts: Option[] = [...("default".startsWith(p) ? [["default", "Model của session"] as Option] : []), ...keys.map((k): Option => [k, ""])];
		if (opts.length === 0) return null;
		const lead = `${done.join(" ")} `;
		return opts.map(([label, description]) => ({ value: `${lead}${label}`, label, ...(description ? { description } : {}) }));
	}
	return null;
}
