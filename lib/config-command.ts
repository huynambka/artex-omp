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
import { showConfigHub } from "./config-view";
import { nativeShowSupported } from "./native-view";
import { EFFORT_INFO, effortsFor, filterModels, HEARTBEAT_CHOICES, type ModelEntry, modelDetail, toModelEntry } from "./pickers";
import { ArtexError, type Role } from "./store";

const SESSION_MODEL = "(session model)";
const DEFAULT_EFFORT = "(model default)";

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

/** Pick a role's model in omp's searchable selector: the session model and the current one first, then every model. */
async function pickModel(ctx: ExtensionContext, role: Role): Promise<ConfigChange | undefined> {
	if (!ctx.ui.searchSelect) throw new ArtexError(`this omp has no model selector; use /artex config ${role} model <provider/id>.`);
	const entries = modelEntries(ctx);
	const current = loadConfig(ctx.cwd)[role].model;
	const session = toModelEntry(ctx.models.current());
	const note = (isCurrent: boolean, text: string) => (isCurrent ? `current · ${text}` : text);
	const change = (value: string | undefined): ConfigChange => ({ kind: "model", role, value });
	return ctx.ui.searchSelect<ConfigChange>(`ARTEX · ${ROLE_LABEL[role]} model`, {
		noun: "models",
		placeholder: "Search models…",
		debounceMs: 0,
		async search(query) {
			const found = filterModels(entries, query).sort((a, b) => Number(b.key === current) - Number(a.key === current));
			const items = found.map(e => ({ label: e.key, description: note(e.key === current, modelDetail(e)), value: change(e.key) }));
			if (!query) items.unshift({ label: SESSION_MODEL, description: note(current === undefined, session?.key ?? "follows the session"), value: change(undefined) });
			return { items };
		},
	});
}

/** Pick a role's effort in omp's selector: only the levels the role's model accepts. */
async function pickEffort(ctx: ExtensionContext, role: Role): Promise<ConfigChange | undefined> {
	const cfg = loadConfig(ctx.cwd)[role];
	const model = cfg.model ? modelEntries(ctx).find(e => e.key === cfg.model) : toModelEntry(ctx.models.current());
	const levels = effortsFor(model);
	const options = [{ label: "default", description: "Model's own default" }, ...levels.map(level => ({ label: level, description: EFFORT_INFO[level] }))];
	const picked = await ctx.ui.select(`ARTEX · ${ROLE_LABEL[role]} effort · ${model?.key ?? "unknown model"} (current: ${cfg.effort ?? "default"})`, options, {
		initialIndex: Math.max(0, options.findIndex(o => o.label === (cfg.effort ?? "default"))),
		selectionMarker: "radio",
	});
	if (picked === undefined) return undefined;
	return { kind: "effort", role, value: levels.find(level => level === picked) };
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

/** The menu of terminals without native drawing. Every pick is saved at once; Escape closes it. */
async function menu(ctx: ExtensionContext): Promise<void> {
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
					const choice = await ctx.ui.select(`Planner heartbeat (current: ${formatHeartbeat(cfg.heartbeatSeconds)})`, HEARTBEAT_CHOICES.map(formatHeartbeat));
					const value = HEARTBEAT_CHOICES.find(s => formatHeartbeat(s) === choice);
					return value === undefined ? undefined : { kind: "heartbeat", value };
				},
			],
			[`Planner model: ${cfg.planner.model ?? SESSION_MODEL}`, () => pickModel(ctx, "planner")],
			[`Planner effort: ${cfg.planner.effort ?? DEFAULT_EFFORT}`, () => pickEffort(ctx, "planner")],
			[`Worker model: ${cfg.worker.model ?? SESSION_MODEL}`, () => pickModel(ctx, "worker")],
			[`Worker effort: ${cfg.worker.effort ?? DEFAULT_EFFORT}`, () => pickEffort(ctx, "worker")],
		];
		const choice = await ctx.ui.select("ARTEX config", entries.map(([label]) => label));
		const entry = entries.find(([label]) => label === choice);
		if (!entry) return;
		const change = await entry[1]();
		if (change) save(ctx, change);
	}
}

async function interactive(ctx: ExtensionContext): Promise<void> {
	if (!nativeShowSupported()) return menu(ctx);
	const before = loadConfig(ctx.cwd);
	await showConfigHub(ctx, {
		models: modelEntries(ctx),
		session: toModelEntry(ctx.models.current()),
		config: before,
		save(change) {
			const next = applyChange(loadConfig(ctx.cwd), change);
			saveConfig(ctx.cwd, next);
			return next;
		},
	});
	const after = describeConfig(loadConfig(ctx.cwd));
	if (after !== describeConfig(before)) ctx.ui.notify(`${after} (applies from the next agent / round)`, "info");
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
