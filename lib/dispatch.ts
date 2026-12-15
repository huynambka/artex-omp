import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { bundledAgent, pickAgent } from "./agents";
import { loadConfig } from "./config";
import type { DispatchRequest, DispatchResult, Dispatcher } from "./engine";
import { transcriptDir } from "./transcript";

interface SubprocessProgress {
	status?: string;
	lastIntent?: string;
	recentTools?: Array<{ tool?: string; intent?: string }>;
}

interface SubprocessResult {
	exitCode: number;
	output: string;
	stderr?: string;
	error?: string;
	aborted?: boolean;
	abortReason?: string;
}

/**
 * Undocumented host exports of @oh-my-pi/pi-coding-agent (verified against omp 19.6.1 by a spike):
 * `discoverAgents`, `runSubprocess`, `settings`. The ExtensionAPI type does not declare
 * them, so the package object is viewed through this interface.
 */
interface HostApi {
	discoverAgents(cwd: string): Promise<{ agents: unknown[] }>;
	runSubprocess(options: Record<string, unknown>): Promise<SubprocessResult>;
	settings: unknown;
}

function progressLine(p: SubprocessProgress): string {
	return p.lastIntent ?? p.recentTools?.at(-1)?.intent ?? p.recentTools?.at(-1)?.tool ?? p.status ?? "running";
}

export function createDispatcher(pi: ExtensionAPI, getCtx: () => ExtensionContext): Dispatcher {
	const host = pi.pi as unknown as HostApi;
	return async (req: DispatchRequest): Promise<DispatchResult> => {
		const ctx = getCtx();
		try {
			const { agents } = await host.discoverAgents(ctx.cwd);
			const agent = pickAgent(agents, req.role, () => bundledAgent(req.role));
			// `/artex config` picks; unset keeps omp's usual choice (agent frontmatter, else the session model).
			const role = loadConfig(ctx.cwd)[req.role];
			const result = await host.runSubprocess({
				cwd: ctx.cwd,
				agent,
				task: req.assignment,
				assignment: req.assignment,
				description: `artex ${req.role}`,
				index: 0,
				id: req.id,
				taskDepth: 0,
				signal: req.signal,
				// runSubprocess writes the child session to <artifactsDir>/<id>.jsonl; /artex show reads it back.
				artifactsDir: transcriptDir(ctx.cwd, req.goalId),
				modelRegistry: ctx.modelRegistry,
				settings: host.settings,
				parentActiveModelPattern: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined,
				...(role.model ? { modelOverride: role.model } : {}),
				...(role.effort ? { thinkingLevel: role.effort } : {}),
				onProgress: (p: SubprocessProgress) => req.onProgress(progressLine(p)),
			});
			return {
				ok: result.exitCode === 0 && !result.error,
				output: result.output ?? "",
				error: result.error ?? (result.exitCode === 0 ? undefined : result.stderr || result.abortReason),
				aborted: result.aborted === true,
			};
		} catch (err) {
			return { ok: false, output: "", error: err instanceof Error ? err.message : String(err), aborted: req.signal.aborted };
		}
	};
}
