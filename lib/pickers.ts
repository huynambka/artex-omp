// What `/artex config` offers for models and efforts. omp's own selectors draw the choices (config-command.ts).
import { EFFORTS, type Effort } from "./config";

export interface ModelEntry {
	/** `provider/id` */
	key: string;
	provider: string;
	id: string;
	name: string;
	contextWindow?: number;
	maxTokens?: number;
	cost?: { input: number; output: number };
	reasoning: boolean;
	vision: boolean;
	/** Thinking levels the model accepts (omp's `model.thinking.efforts`). */
	efforts: string[];
}

function num(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** Read the fields the pickers show from an omp model object. */
export function toModelEntry(model: unknown): ModelEntry | undefined {
	if (typeof model !== "object" || model === null) return undefined;
	const m = model as Record<string, unknown>;
	if (typeof m.provider !== "string" || typeof m.id !== "string") return undefined;
	const cost = typeof m.cost === "object" && m.cost !== null ? (m.cost as Record<string, unknown>) : undefined;
	const thinking = typeof m.thinking === "object" && m.thinking !== null ? (m.thinking as Record<string, unknown>) : undefined;
	const input = num(cost?.input);
	const output = num(cost?.output);
	return {
		key: `${m.provider}/${m.id}`,
		provider: m.provider,
		id: m.id,
		name: typeof m.name === "string" && m.name ? m.name : m.id,
		contextWindow: num(m.contextWindow),
		maxTokens: num(m.maxTokens),
		cost: input !== undefined && output !== undefined ? { input, output } : undefined,
		reasoning: m.reasoning === true,
		vision: Array.isArray(m.input) && m.input.includes("image"),
		efforts: Array.isArray(thinking?.efforts) ? thinking.efforts.filter((e): e is string => typeof e === "string") : [],
	};
}

export function formatTokens(n: number | undefined): string {
	if (n === undefined) return "";
	if (n >= 1_000_000) return `${+(n / 1_000_000).toFixed(1)}m`;
	if (n >= 1000) return `${Math.round(n / 1000)}k`;
	return String(n);
}

export function formatCost(cost: ModelEntry["cost"]): string {
	return cost ? `$${+cost.input.toFixed(3)}/${+cost.output.toFixed(3)}` : "";
}

/** Models whose key or name contains every word of `query`, by key. */
export function filterModels(entries: ModelEntry[], query: string): ModelEntry[] {
	const words = query.toLowerCase().split(/\s+/).filter(Boolean);
	return entries
		.filter(e => {
			const hay = `${e.key} ${e.name}`.toLowerCase();
			return words.every(w => hay.includes(w));
		})
		.sort((a, b) => a.key.localeCompare(b.key));
}

export const EFFORT_INFO: Record<Effort, string> = {
	off: "No reasoning",
	minimal: "Minimal reasoning",
	low: "Light reasoning",
	medium: "Moderate reasoning",
	high: "Deep reasoning",
	xhigh: "Extra deep reasoning",
	max: "Maximum reasoning the model supports",
};

/** Planner heartbeats offered, in seconds; `/artex config heartbeat` takes any. */
export const HEARTBEAT_CHOICES = [60, 120, 300, 600, 900, 1800, 3600];

/** Levels to offer: what the model accepts (plus off); every level when the model is unknown. */
export function effortsFor(model: ModelEntry | undefined): Effort[] {
	if (!model) return [...EFFORTS];
	if (!model.reasoning) return ["off"];
	return EFFORTS.filter(e => e === "off" || model.efforts.includes(e));
}

export function modelDetail(e: ModelEntry): string {
	return [
		e.name,
		e.contextWindow ? `${formatTokens(e.contextWindow)} ctx` : "",
		e.maxTokens ? `${formatTokens(e.maxTokens)} out` : "",
		e.cost ? `${formatCost(e.cost)} per M` : "",
		e.reasoning ? `reasoning (${e.efforts.join(", ") || "on"})` : "no reasoning",
		e.vision ? "vision" : "",
	]
		.filter(Boolean)
		.join(" · ");
}
