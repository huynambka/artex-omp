import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { applyChange, type ConfigChange, describeConfig, EFFORTS, loadConfig, MAX_WORKERS, parseConfigArgs, saveConfig } from "./config";
import { ArtexError, type Role } from "./store";

const SESSION_MODEL = "(model của session)";
const DEFAULT_EFFORT = "(mặc định của model)";
const DONE = "Xong";

/** A model name as the user typed it → the exact `provider/id` omp resolves it to. */
function resolveModel(ctx: ExtensionContext, spec: string): string {
	const model = ctx.models.resolve(spec);
	if (!model) throw new ArtexError(`không tìm thấy model "${spec}". Dùng provider/id, ví dụ anthropic/claude-opus-5-5.`);
	return `${model.provider}/${model.id}`;
}

function save(ctx: ExtensionContext, change: ConfigChange): void {
	const next = applyChange(loadConfig(ctx.cwd), change);
	saveConfig(ctx.cwd, next);
	ctx.ui.notify(`${describeConfig(next)} (áp dụng từ agent / vòng tiếp theo)`, "info");
}

async function pickRole(ctx: ExtensionContext, role: Role, field: "model" | "effort"): Promise<ConfigChange | undefined> {
	const current = loadConfig(ctx.cwd)[role][field];
	const title = `${role === "planner" ? "Planner" : "Worker"} ${field} (hiện tại: ${current ?? (field === "model" ? SESSION_MODEL : DEFAULT_EFFORT)})`;
	if (field === "effort") {
		const choice = await ctx.ui.select(title, [DEFAULT_EFFORT, ...EFFORTS]);
		if (choice === undefined) return undefined;
		const effort = EFFORTS.find(e => e === choice);
		return { kind: "effort", role, value: effort };
	}
	const models = [...new Set(ctx.models.list().map(m => `${m.provider}/${m.id}`))].sort();
	const choice = await ctx.ui.select(title, [SESSION_MODEL, ...models]);
	if (choice === undefined) return undefined;
	return { kind: "model", role, value: choice === SESSION_MODEL ? undefined : choice };
}

async function interactive(ctx: ExtensionContext): Promise<void> {
	for (;;) {
		const cfg = loadConfig(ctx.cwd);
		const entries: Array<[string, () => Promise<ConfigChange | undefined>]> = [
			[
				`Worker chạy song song: ${cfg.workers}`,
				async () => {
					const choice = await ctx.ui.select(`Số worker chạy song song (hiện tại: ${cfg.workers})`, Array.from({ length: MAX_WORKERS }, (_, i) => String(i + 1)));
					return choice === undefined ? undefined : { kind: "workers", value: Number(choice) };
				},
			],
			[`Planner model: ${cfg.planner.model ?? SESSION_MODEL}`, () => pickRole(ctx, "planner", "model")],
			[`Planner effort: ${cfg.planner.effort ?? DEFAULT_EFFORT}`, () => pickRole(ctx, "planner", "effort")],
			[`Worker model: ${cfg.worker.model ?? SESSION_MODEL}`, () => pickRole(ctx, "worker", "model")],
			[`Worker effort: ${cfg.worker.effort ?? DEFAULT_EFFORT}`, () => pickRole(ctx, "worker", "effort")],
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
