// ARTEX's own model and effort pickers for `/artex config`, laid out like omp's /model and /effort (which stay
// untouched). Pure: state in, rows out; key handling lives in config-command.ts.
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

export function providerCounts(entries: ModelEntry[]): Array<{ provider: string; count: number }> {
	const counts = new Map<string, number>();
	for (const e of entries) counts.set(e.provider, (counts.get(e.provider) ?? 0) + 1);
	return [...counts].map(([provider, count]) => ({ provider, count })).sort((a, b) => a.provider.localeCompare(b.provider));
}

/** Models of `provider` (all when null) whose key or name contains every word of `query`. */
export function filterModels(entries: ModelEntry[], provider: string | null, query: string): ModelEntry[] {
	const words = query.toLowerCase().split(/\s+/).filter(Boolean);
	return entries
		.filter(e => provider === null || e.provider === provider)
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

/** Levels to offer: what the model accepts (plus off); every level when the model is unknown. */
export function effortsFor(model: ModelEntry | undefined): Effort[] {
	if (!model) return [...EFFORTS];
	if (!model.reasoning) return ["off"];
	return EFFORTS.filter(e => e === "off" || model.efforts.includes(e));
}

export interface PickerStyle {
	accent(s: string): string;
	muted(s: string): string;
	bold(s: string): string;
	select(s: string): string;
}
export type Fit = (text: string, width: number) => string;

/** Box drawn like omp's selector dialogs: rounded border, title on the top edge, footer row. */
function box(title: string, body: string[], footer: string, width: number, style: PickerStyle, fit: Fit): string[] {
	const inner = Math.max(10, width - 2);
	const top = `╭─ ${title} ${"─".repeat(Math.max(0, inner - title.length - 3))}╮`;
	const line = (s: string) => `${style.muted("│")}${fit(s, inner)}${style.muted("│")}`;
	return [style.muted(fit(top, width)), ...body.map(line), style.muted(`├${"─".repeat(inner)}┤`), line(style.muted(` ${footer}`)), style.muted(`╰${"─".repeat(inner)}╯`)];
}

export const SESSION_ROW = "session";

export interface ModelPickerState {
	query: string;
	provider: string | null;
	focus: "providers" | "models";
	/** Index into the visible model rows (row 0 is "session model"). */
	modelCursor: number;
	/** 0 is "All models", then providers in order. */
	providerCursor: number;
}

export interface ModelPickerView {
	/** Visible model rows: SESSION_ROW, then model keys. */
	rows: string[];
	providers: Array<string | null>;
}

export function modelPickerView(entries: ModelEntry[], state: ModelPickerState): ModelPickerView {
	return {
		rows: [SESSION_ROW, ...filterModels(entries, state.provider, state.query).map(e => e.key)],
		providers: [null, ...providerCounts(entries).map(p => p.provider)],
	};
}

export function renderModelPicker(
	entries: ModelEntry[],
	state: ModelPickerState,
	opts: { title: string; current?: string; session?: ModelEntry },
	width: number,
	height: number,
	style: PickerStyle,
	fit: Fit,
): string[] {
	const view = modelPickerView(entries, state);
	const byKey = new Map(entries.map(e => [e.key, e]));
	const bodyH = Math.max(4, height - 4);
	const leftW = Math.min(30, Math.max(20, Math.floor(width * 0.22)));
	const rightW = Math.max(10, width - 2 - leftW - 1);
	const sep = style.muted("│");

	const counts = providerCounts(entries);
	// Each entry is drawn after a 3-cell cursor gutter, so it has leftW - 3 cells.
	const left = [
		`${state.provider === null ? "●" : "○"} All models ${String(entries.length).padStart(Math.max(1, leftW - 16))}`,
		style.muted("─".repeat(leftW - 3)),
		...counts.map(c => `${state.provider === c.provider ? "●" : "○"} ${c.provider.padEnd(Math.max(1, leftW - 8))}${String(c.count).padStart(3)}`),
	];
	const leftRow = (i: number) => (i === 0 ? 0 : i === 1 ? -1 : i - 1); // display row → provider index (-1 = separator)
	const providerTop = Math.max(0, Math.min(state.providerCursor - Math.floor(bodyH / 2), left.length - bodyH));
	const leftCol = left.slice(providerTop, providerTop + bodyH).map((text, i) => {
		const idx = leftRow(providerTop + i);
		const chosen = state.focus === "providers" && idx === state.providerCursor;
		return chosen ? style.select(fit(` ❯ ${text}`, leftW)) : fit(`   ${text}`, leftW);
	});

	const meta = (e: ModelEntry) => {
		const parts = [e.reasoning ? "🧠" : "  ", formatTokens(e.contextWindow).padStart(5), "◫", formatCost(e.cost).padStart(11)];
		return parts.join(" ");
	};
	const listH = bodyH - 3; // search row, blank, detail row
	const modelTop = Math.max(0, Math.min(state.modelCursor - Math.floor(listH / 2), view.rows.length - listH));
	const right = [`🔍 > ${state.query}${state.focus === "models" ? "▏" : ""}`, ""];
	for (const key of view.rows.slice(modelTop, modelTop + listH)) {
		const i = view.rows.indexOf(key);
		const mark = (key === SESSION_ROW ? opts.current === undefined : key === opts.current) ? "●" : " ";
		const chosen = state.focus === "models" && i === state.modelCursor;
		const e = key === SESSION_ROW ? undefined : byKey.get(key);
		const label = key === SESSION_ROW ? `(model của session)${opts.session ? ` · ${opts.session.key}` : ""}` : key;
		const tail = e ? meta(e) : "";
		// Cursor, mark and three spaces, plus the column's leading space.
		const room = Math.max(1, rightW - 6 - tail.length);
		const text = `${chosen ? "❯" : " "} ${mark} ${label.length > room ? `${label.slice(0, room - 1)}…` : label.padEnd(room)} ${tail}`;
		right.push(chosen ? style.select(fit(text, rightW - 1)) : key === SESSION_ROW ? style.accent(text) : text);
	}
	if (view.rows.length === 1 && state.query) right.push(style.muted(`  Không có model nào khớp "${state.query}"`));
	while (right.length < bodyH - 1) right.push("");
	const hovered = state.focus === "models" ? view.rows[state.modelCursor] : undefined;
	const detailOf = hovered === SESSION_ROW ? opts.session : hovered ? byKey.get(hovered) : undefined;
	right.push(style.muted(detailOf ? modelDetail(detailOf) : ""));

	const body = Array.from({ length: bodyH }, (_, i) => `${leftCol[i] ?? " ".repeat(leftW)}${sep}${fit(` ${right[i] ?? ""}`, rightW)}`);
	return box(opts.title, body, "⏎ chọn · ↑/↓ di chuyển · ←/→ provider · gõ để tìm · ⎋ đóng", width, style, fit);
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

export const DEFAULT_EFFORT_ROW = "default";

export function effortRows(model: ModelEntry | undefined): string[] {
	return [DEFAULT_EFFORT_ROW, ...effortsFor(model)];
}

export function renderEffortPicker(
	model: ModelEntry | undefined,
	cursor: number,
	opts: { title: string; current?: Effort },
	width: number,
	style: PickerStyle,
	fit: Fit,
): string[] {
	const rows = effortRows(model);
	const body = rows.map((row, i) => {
		const mark = (row === DEFAULT_EFFORT_ROW ? opts.current === undefined : row === opts.current) ? "●" : " ";
		const label = row === DEFAULT_EFFORT_ROW ? "default" : row;
		const info = row === DEFAULT_EFFORT_ROW ? "Model's own default" : EFFORT_INFO[row as Effort];
		const text = `${i === cursor ? "❯" : " "} ${mark} ${label.padEnd(32)}${info}`;
		return i === cursor ? style.select(fit(text, Math.max(10, width - 2))) : text;
	});
	if (model && !model.reasoning) body.push(style.muted(`  ${model.key} không hỗ trợ reasoning.`));
	return box(opts.title, body, "⏎ chọn · ↑/↓ di chuyển · ⎋ đóng", width, style, fit);
}
