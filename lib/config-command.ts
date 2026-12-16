import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import {
	applyChange,
	type ConfigChange,
	describeConfig,
	type Effort,
	formatHeartbeat,
	loadConfig,
	MAX_WORKERS,
	parseConfigArgs,
	saveConfig,
} from "./config";
import {
	effortRows,
	type ModelEntry,
	type ModelPickerState,
	modelPickerView,
	type PickerStyle,
	renderEffortPicker,
	renderModelPicker,
	SESSION_ROW,
	toModelEntry,
} from "./pickers";
import { ArtexError, type Role } from "./store";
import { fitAnsi } from "./view";

const SESSION_MODEL = "(session model)";
const DEFAULT_EFFORT = "(model default)";
const DONE = "Done";
const HEARTBEAT_CHOICES = ["1m", "2m", "5m", "10m", "15m", "30m", "60m"];

/** A model name as the user typed it → the exact `provider/id` omp resolves it to. */
function resolveModel(ctx: ExtensionContext, spec: string): string {
	const model = ctx.models.resolve(spec);
	if (!model) throw new ArtexError(`model "${spec}" not found. Use provider/id, e.g. anthropic/claude-opus-5-5.`);
	return `${model.provider}/${model.id}`;
}

function save(ctx: ExtensionContext, change: ConfigChange): void {
	const next = applyChange(loadConfig(ctx.cwd), change);
	saveConfig(ctx.cwd, next);
	ctx.ui.notify(`${describeConfig(next)} (applies from the next agent / round)`, "info");
}

const ROLE_LABEL: Record<Role, string> = { planner: "Planner", worker: "Worker" };

function modelEntries(ctx: ExtensionContext): ModelEntry[] {
	const byKey = new Map<string, ModelEntry>();
	for (const m of ctx.models.list()) {
		const e = toModelEntry(m);
		if (e) byKey.set(e.key, e);
	}
	return [...byKey.values()];
}

function pickerStyle(theme: { fg(role: string, s: string): string; bold(s: string): string; inverse(s: string): string }): PickerStyle {
	return { accent: s => theme.fg("accent", s), muted: s => theme.fg("muted", s), bold: s => theme.bold(s), select: s => theme.inverse(s) };
}

const isPrintable = (data: string) => data.length > 0 && [...data].every(ch => ch >= " " && ch !== "\x7f");

/** ARTEX's model picker (laid out like omp's /model). Resolves a `provider/id`, null for the session model, or undefined. */
async function pickModel(ctx: ExtensionContext, role: Role): Promise<ConfigChange | undefined> {
	const entries = modelEntries(ctx);
	const session = toModelEntry(ctx.models.current());
	const current = loadConfig(ctx.cwd)[role].model;
	const state: ModelPickerState = { query: "", provider: null, focus: "models", modelCursor: 0, providerCursor: 0 };
	state.modelCursor = Math.max(0, modelPickerView(entries, state).rows.indexOf(current ?? SESSION_ROW));
	const picked = await ctx.ui.custom<string | null | undefined>(
		(ui, theme, _keys, done) => ({
			render(width: number): string[] {
				const height = Math.min(40, Math.max(10, ui.size().rows - 4));
				return renderModelPicker(entries, state, { title: `ARTEX · ${ROLE_LABEL[role]} model`, current, session }, width, height, pickerStyle(theme), fitAnsi);
			},
			handleInput(data: string): void {
				const view = modelPickerView(entries, state);
				const moveBy = (d: number) => {
					if (state.focus === "providers") state.providerCursor = Math.max(0, Math.min(view.providers.length - 1, state.providerCursor + d));
					else state.modelCursor = Math.max(0, Math.min(view.rows.length - 1, state.modelCursor + d));
				};
				switch (data) {
					case "\x1b[A":
					case "\x1bOA":
						moveBy(-1);
						break;
					case "\x1b[B":
					case "\x1bOB":
						moveBy(1);
						break;
					case "\x1b[5~":
						moveBy(-10);
						break;
					case "\x1b[6~":
						moveBy(10);
						break;
					case "\x1b[D":
					case "\x1bOD":
						state.focus = "providers";
						break;
					case "\x1b[C":
					case "\x1bOC":
					case "\t":
						state.focus = "models";
						break;
					case "\r":
						if (state.focus === "providers") {
							state.provider = view.providers[state.providerCursor] ?? null;
							state.focus = "models";
							state.modelCursor = Math.min(1, modelPickerView(entries, state).rows.length - 1);
						} else {
							const row = view.rows[state.modelCursor];
							if (row !== undefined) return done(row === SESSION_ROW ? null : row);
						}
						break;
					case "\x7f":
					case "\b":
						state.query = state.query.slice(0, -1);
						state.focus = "models";
						state.modelCursor = 0;
						break;
					case "\x1b":
						if (!state.query) return done(undefined);
						state.query = "";
						state.modelCursor = 0;
						break;
					case "\x03":
						return done(undefined);
					default:
						if (!isPrintable(data)) return;
						state.query += data;
						state.focus = "models";
						state.modelCursor = Math.min(1, modelPickerView(entries, state).rows.length - 1);
				}
				ui.requestRender();
			},
		}),
		{ overlay: true },
	);
	if (picked === undefined) return undefined;
	return { kind: "model", role, value: picked ?? undefined };
}

/** ARTEX's effort picker (laid out like omp's /effort): only the levels the role's model accepts. */
async function pickEffort(ctx: ExtensionContext, role: Role): Promise<ConfigChange | undefined> {
	const cfg = loadConfig(ctx.cwd)[role];
	const model = cfg.model ? modelEntries(ctx).find(e => e.key === cfg.model) : toModelEntry(ctx.models.current());
	const rows = effortRows(model);
	let cursor = Math.max(0, rows.indexOf(cfg.effort ?? "default"));
	const title = `ARTEX · ${ROLE_LABEL[role]} effort · ${model?.key ?? "unknown model"}`;
	const picked = await ctx.ui.custom<string | undefined>(
		(ui, theme, _keys, done) => ({
			render(width: number): string[] {
				return renderEffortPicker(model, cursor, { title, current: cfg.effort }, width, pickerStyle(theme), fitAnsi);
			},
			handleInput(data: string): void {
				if (data === "\x1b[A" || data === "\x1bOA") cursor = Math.max(0, cursor - 1);
				else if (data === "\x1b[B" || data === "\x1bOB") cursor = Math.min(rows.length - 1, cursor + 1);
				else if (data === "\r") return done(rows[cursor]);
				else if (data === "\x1b" || data === "\x03") return done(undefined);
				else return;
				ui.requestRender();
			},
		}),
		{ overlay: true },
	);
	if (picked === undefined) return undefined;
	return { kind: "effort", role, value: picked === "default" ? undefined : (picked as Effort) };
}

/** Type the worker count; a wrong value is explained and asked again, Escape keeps the current one. */
async function askWorkers(ctx: ExtensionContext, current: number): Promise<ConfigChange | undefined> {
	for (;;) {
		const typed = await ctx.ui.input(`Parallel workers, 1-${MAX_WORKERS} (current: ${current})`);
		if (typed === undefined || typed.trim() === "") return undefined;
		try {
			return parseConfigArgs(["workers", typed.trim()]);
		} catch (err) {
			ctx.ui.notify(err instanceof Error ? err.message : String(err), "error");
		}
	}
}

async function interactive(ctx: ExtensionContext): Promise<void> {
	for (;;) {
		const cfg = loadConfig(ctx.cwd);
		const entries: Array<[string, () => Promise<ConfigChange | undefined>]> = [
			[
				`Parallel workers: ${cfg.workers}`,
				() => askWorkers(ctx, cfg.workers),
			],
			[
				`Planner heartbeat: ${formatHeartbeat(cfg.heartbeatSeconds)}`,
				async () => {
					const choice = await ctx.ui.select(`Planner heartbeat (current: ${formatHeartbeat(cfg.heartbeatSeconds)})`, HEARTBEAT_CHOICES);
					return choice === undefined ? undefined : { kind: "heartbeat", value: Number.parseInt(choice, 10) * 60 };
				},
			],
			[`Planner model: ${cfg.planner.model ?? SESSION_MODEL}`, () => pickModel(ctx, "planner")],
			[`Planner effort: ${cfg.planner.effort ?? DEFAULT_EFFORT}`, () => pickEffort(ctx, "planner")],
			[`Worker model: ${cfg.worker.model ?? SESSION_MODEL}`, () => pickModel(ctx, "worker")],
			[`Worker effort: ${cfg.worker.effort ?? DEFAULT_EFFORT}`, () => pickEffort(ctx, "worker")],
		];
		const choice = await ctx.ui.select("ARTEX config", [...entries.map(([label]) => label), DONE]);
		const entry = entries.find(([label]) => label === choice);
		if (!entry) return;
		const change = await entry[1]();
		if (change) save(ctx, change);
	}
}

/** `/artex config …`: no arguments opens the picker in the TUI; arguments set one value. */
export async function runConfigCommand(ctx: ExtensionContext, args: string[]): Promise<void> {
	if (args.length === 0 && ctx.mode === "tui") return interactive(ctx);
	if (args.length === 0 || (args.length === 1 && args[0] === "show")) {
		ctx.ui.notify(describeConfig(loadConfig(ctx.cwd)), "info");
		return;
	}
	const change = parseConfigArgs(args);
	if (change.kind === "model" && change.value !== undefined) change.value = resolveModel(ctx, change.value);
	save(ctx, change);
}
