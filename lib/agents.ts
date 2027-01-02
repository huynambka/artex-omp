import * as fs from "node:fs";
import * as path from "node:path";
import type { AgentKind } from "./store";

/** Agent definition handed to omp's runSubprocess (the shape omp's agent discovery produces). */
export interface AgentSpec {
	name: string;
	description: string;
	systemPrompt: string;
	tools?: string[];
	source: "bundled" | "user" | "project";
	filePath?: string;
}

export const PROMPTS_DIR = path.join(import.meta.dir, "..", "prompts");

export function agentName(role: AgentKind): string {
	return `artex-${role}`;
}

/** Parse the small frontmatter subset our prompt files use: `name`, `description`, `tools` (CSV). */
export function parseAgentMarkdown(text: string, filePath?: string): AgentSpec {
	const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
	if (!match) throw new Error(`ARTEX: prompt file has no frontmatter${filePath ? `: ${filePath}` : ""}`);
	const fields = new Map<string, string>();
	for (const line of match[1]!.split(/\r?\n/)) {
		const kv = /^([A-Za-z-]+):\s*(.*)$/.exec(line);
		if (kv) fields.set(kv[1]!, kv[2]!.trim());
	}
	const name = fields.get("name");
	const description = fields.get("description");
	if (!name || !description) throw new Error(`ARTEX: prompt file needs name and description${filePath ? `: ${filePath}` : ""}`);
	const tools = fields.get("tools");
	return {
		name,
		description,
		systemPrompt: match[2]!.trim(),
		tools: tools ? tools.split(",").map(t => t.trim()).filter(Boolean) : undefined,
		source: "bundled",
		filePath,
	};
}

/** The prompt that ships with the extension. */
export function bundledAgent(role: AgentKind, dir = PROMPTS_DIR): AgentSpec {
	const file = path.join(dir, `${agentName(role)}.md`);
	return parseAgentMarkdown(fs.readFileSync(file, "utf8"), file);
}

function isNamedAgent(value: unknown): value is { name: string; source?: string } {
	return typeof value === "object" && value !== null && "name" in value && typeof value.name === "string";
}

/**
 * A user's own `artex-<role>` agent (project `.omp/agents/` or user `~/.omp/agent/agents/`) overrides the bundled
 * prompt; otherwise the bundled one is used.
 */
export function pickAgent(discovered: unknown[], role: AgentKind, fallback: () => AgentSpec): unknown {
	const name = agentName(role);
	const custom = discovered.find(a => isNamedAgent(a) && a.name === name && (a.source === "project" || a.source === "user"));
	return custom ?? fallback();
}
