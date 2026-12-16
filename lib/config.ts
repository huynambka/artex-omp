import * as fs from "node:fs";
import * as path from "node:path";
import { ArtexError, type Role } from "./store";

/** omp thinking levels an agent can be pinned to (`omp://models.md`, model selector suffixes). */
export const EFFORTS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type Effort = (typeof EFFORTS)[number];

export const MAX_WORKERS = 8;
/** Planner heartbeat bounds in seconds; ARTEX's default (and floor) is 10 minutes. */
export const HEARTBEAT = { min: 60, max: 86_400, default: 600 } as const;

export interface RoleConfig {
	/** `provider/id`; unset follows the session's current model. */
	model?: string;
	/** Unset uses the model's default. */
	effort?: Effort;
}

export interface ArtexConfig {
	workers: number;
	/** Seconds without any planner round before a heartbeat round runs. */
	heartbeatSeconds: number;
	planner: RoleConfig;
	worker: RoleConfig;
}

export const DEFAULT_CONFIG: ArtexConfig = { workers: 2, heartbeatSeconds: HEARTBEAT.default, planner: {}, worker: {} };

export function configPath(cwd: string): string {
	return path.join(cwd, ".omp", "artex", "config.json");
}

function isEffort(value: unknown): value is Effort {
	return typeof value === "string" && (EFFORTS as readonly string[]).includes(value);
}

function roleFrom(value: unknown): RoleConfig {
	if (typeof value !== "object" || value === null) return {};
	const out: RoleConfig = {};
	if ("model" in value && typeof value.model === "string" && value.model.trim()) out.model = value.model.trim();
	if ("effort" in value && isEffort(value.effort)) out.effort = value.effort;
	return out;
}

/** Read the project's config; a missing file or invalid fields fall back to the defaults. */
export function loadConfig(cwd: string): ArtexConfig {
	let raw: unknown;
	try {
		raw = JSON.parse(fs.readFileSync(configPath(cwd), "utf8"));
	} catch {
		return structuredClone(DEFAULT_CONFIG);
	}
	if (typeof raw !== "object" || raw === null) return structuredClone(DEFAULT_CONFIG);
	const workers = "workers" in raw && Number.isInteger(raw.workers) ? Number(raw.workers) : DEFAULT_CONFIG.workers;
	const heartbeat =
		"heartbeatSeconds" in raw && Number.isInteger(raw.heartbeatSeconds) ? Number(raw.heartbeatSeconds) : DEFAULT_CONFIG.heartbeatSeconds;
	return {
		workers: Math.min(MAX_WORKERS, Math.max(1, workers)),
		heartbeatSeconds: Math.min(HEARTBEAT.max, Math.max(HEARTBEAT.min, heartbeat)),
		planner: roleFrom("planner" in raw ? raw.planner : undefined),
		worker: roleFrom("worker" in raw ? raw.worker : undefined),
	};
}

export function saveConfig(cwd: string, config: ArtexConfig): void {
	const file = configPath(cwd);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, `${JSON.stringify(config, null, "\t")}\n`);
}

export type ConfigChange =
	| { kind: "workers"; value: number }
	| { kind: "heartbeat"; value: number }
	| { kind: "model"; role: Role; value: string | undefined }
	| { kind: "effort"; role: Role; value: Effort | undefined };

export const CONFIG_USAGE =
	"ARTEX: /artex config [show | workers <1-8> | heartbeat <seconds|Nm> | planner|worker model <provider/id|default> | planner|worker effort <off|minimal|low|medium|high|xhigh|max|default>]";

const RESET = new Set(["default", "reset", "inherit", "none"]);

/** Parse `/artex config …` arguments (after `config`). Model names are resolved by the caller. */
export function parseConfigArgs(args: string[]): ConfigChange {
	const [first, second, third, ...rest] = args;
	if (first === "workers" && second !== undefined && third === undefined) {
		const n = /^\d+$/.test(second) ? Number(second) : Number.NaN;
		if (!(n >= 1 && n <= MAX_WORKERS)) throw new ArtexError(`workers must be an integer from 1 to ${MAX_WORKERS}.`);
		return { kind: "workers", value: n };
	}
	if (first === "heartbeat" && second !== undefined && third === undefined) {
		const m = /^(\d+)(s|m)?$/.exec(second);
		const seconds = m ? Number(m[1]) * (m[2] === "m" ? 60 : 1) : Number.NaN;
		if (!(seconds >= HEARTBEAT.min && seconds <= HEARTBEAT.max)) {
			throw new ArtexError(`heartbeat must be ${HEARTBEAT.min}-${HEARTBEAT.max} seconds (e.g. 600 or 10m).`);
		}
		return { kind: "heartbeat", value: seconds };
	}
	if ((first === "planner" || first === "worker") && third !== undefined && rest.length === 0) {
		const role: Role = first;
		if (second === "model") return { kind: "model", role, value: RESET.has(third) ? undefined : third };
		if (second === "effort") {
			if (RESET.has(third)) return { kind: "effort", role, value: undefined };
			if (!isEffort(third)) throw new ArtexError(`effort must be one of: ${EFFORTS.join(", ")}, default.`);
			return { kind: "effort", role, value: third };
		}
	}
	throw new ArtexError(CONFIG_USAGE);
}

export function applyChange(config: ArtexConfig, change: ConfigChange): ArtexConfig {
	if (change.kind === "workers") return { ...config, workers: change.value };
	if (change.kind === "heartbeat") return { ...config, heartbeatSeconds: change.value };
	const role = { ...config[change.role] };
	if (change.value === undefined) delete role[change.kind];
	else if (change.kind === "model") role.model = change.value;
	else role.effort = change.value;
	return { ...config, [change.role]: role };
}

export function describeRole(role: RoleConfig): string {
	return `${role.model ?? "session model"} · effort ${role.effort ?? "default"}`;
}

export function describeConfig(config: ArtexConfig): string {
	return `ARTEX config: workers ${config.workers} · heartbeat ${formatHeartbeat(config.heartbeatSeconds)} · planner: ${describeRole(config.planner)} · worker: ${describeRole(config.worker)}`;
}

export function formatHeartbeat(seconds: number): string {
	return seconds % 60 === 0 ? `${seconds / 60}m` : `${seconds}s`;
}
