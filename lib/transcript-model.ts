// Parsing of omp subagent session files and the steps a reader follows. No Node APIs: the web bundle imports it.

export type TranscriptItem =
	| { kind: "user"; text: string }
	| { kind: "text"; text: string }
	| { kind: "thinking"; text: string }
	| { kind: "tool"; id: string; name: string; input: unknown; summary: string }
	| { kind: "result"; toolCallId: string; name: string; text: string; isError: boolean }
	/** A message delivered into the running agent (ARTEX steering arrives this way, as omp IRC). */
	| { kind: "incoming"; from: string; text: string }
	/** Start of one planner round in the merged planner transcript; replaces that round's assignment item. */
	| { kind: "round"; round: number; startedAt: number; endedAt: number | null; woken: string; assignment: string };

export type ToolStatus = "running" | "completed" | "failed";

export type Step =
	| { kind: "thinking" | "message"; text: string }
	| { kind: "tool"; id: string; name: string; input: unknown; output: string | null; status: ToolStatus }
	| { kind: "incoming"; from: string; text: string }
	| { kind: "round"; round: number; startedAt: number; endedAt: number | null; woken: string; assignment: string };

function record(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function str(value: unknown): string {
	return typeof value === "string" ? value : "";
}

/** One-line summary of tool arguments: omp's `i` intent when present, otherwise compact JSON. */
export function argSummary(args: unknown): string {
	const a = record(args);
	if (!a) return "";
	if (typeof a.i === "string" && a.i) return a.i;
	const json = JSON.stringify(a);
	return json.length > 160 ? `${json.slice(0, 159)}…` : json;
}

function blockText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map(b => record(b))
		.filter(b => b?.type === "text")
		.map(b => str(b?.text))
		.join("\n");
}

/** Parse an omp session JSONL file into display items; non-message entries and broken lines are skipped. */
export function parseTranscript(jsonl: string): TranscriptItem[] {
	const items: TranscriptItem[] = [];
	for (const line of jsonl.split("\n")) {
		if (!line.trim()) continue;
		let entry: Record<string, unknown> | undefined;
		try {
			entry = record(JSON.parse(line));
		} catch {
			continue; // a line still being written
		}
		if (entry?.type === "custom_message" && entry.customType === "irc:incoming") {
			const details = record(entry.details);
			items.push({ kind: "incoming", from: str(details?.from) || "agent", text: str(details?.message) || blockText(entry.content) });
			continue;
		}
		if (entry?.type !== "message") continue;
		const message = record(entry.message);
		const role = message?.role;
		if (role === "user") {
			items.push({ kind: "user", text: blockText(message?.content) });
		} else if (role === "assistant" && Array.isArray(message?.content)) {
			for (const raw of message.content) {
				const block = record(raw);
				if (block?.type === "text" && str(block.text).trim()) items.push({ kind: "text", text: str(block.text) });
				else if (block?.type === "thinking" && str(block.thinking).trim()) items.push({ kind: "thinking", text: str(block.thinking) });
				else if (block?.type === "toolCall") {
					items.push({ kind: "tool", id: str(block.id), name: str(block.name), input: block.arguments, summary: argSummary(block.arguments) });
				}
			}
		} else if (role === "toolResult") {
			items.push({
				kind: "result",
				toolCallId: str(message?.toolCallId),
				name: str(message?.toolName),
				text: blockText(message?.content),
				isError: message?.isError === true,
			});
		}
	}
	return items;
}

/** The agent's assignment and what it did, in order: each tool call is paired with its result by call id. */
export function buildSteps(items: TranscriptItem[]): { assignment: string | null; steps: Step[] } {
	let assignment: string | null = null;
	const steps: Step[] = [];
	const calls = new Map<string, Extract<Step, { kind: "tool" }>>();
	for (const item of items) {
		if (item.kind === "user") {
			assignment ??= item.text;
		} else if (item.kind === "incoming") {
			steps.push({ kind: "incoming", from: item.from, text: item.text });
		} else if (item.kind === "round") {
			steps.push(item);
		} else if (item.kind === "thinking" || item.kind === "text") {
			const kind = item.kind === "text" ? "message" : "thinking";
			const last = steps.at(-1);
			if (last && last.kind === kind) last.text += `\n\n${item.text}`;
			else steps.push({ kind, text: item.text });
		} else if (item.kind === "tool") {
			const step: Extract<Step, { kind: "tool" }> = { kind: "tool", id: item.id, name: item.name, input: item.input, output: null, status: "running" };
			calls.set(item.id, step);
			steps.push(step);
		} else {
			const call = calls.get(item.toolCallId);
			if (call) {
				call.output = item.text;
				call.status = item.isError ? "failed" : "completed";
			}
		}
	}
	return { assignment, steps };
}

export interface RoundSource {
	/** The goal decomposer's run, which comes before round 1. */
	decomposition: boolean;
	startedAt: number;
	endedAt: number | null;
	items: TranscriptItem[];
}

/** Heading of a planner round; 0 is the split of the main goal into goals. */
export function roundTitle(round: number): string {
	return round === 0 ? "Goal decomposition" : `Round ${round}`;
}

/** One transcript for the planner, like ARTEX's single planner agent: each round's assignment becomes a round header. */
export function mergeRounds(rounds: RoundSource[]): TranscriptItem[] {
	const out: TranscriptItem[] = [];
	let count = 0;
	for (const r of rounds) {
		const first = r.items.findIndex(item => item.kind === "user");
		const assignment = first >= 0 ? (r.items[first] as { text: string }).text : "";
		// Full intent ids are noise in a header; the first 8 characters identify them.
		const woken = (/Woken by: (.*?)\.?$/m.exec(assignment)?.[1] ?? "").replace(/\b([0-9a-f]{8})-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/g, "$1");
		out.push({ kind: "round", round: r.decomposition ? 0 : ++count, startedAt: r.startedAt, endedAt: r.endedAt, woken, assignment });
		for (let j = 0; j < r.items.length; j++) if (j !== first) out.push(r.items[j] as TranscriptItem);
	}
	return out;
}

const MAX_TEXT = 20_000;

/** Bound very large texts (whole-file reads, long logs) before sending them to a browser. */
export function capItems(items: TranscriptItem[], max = MAX_TEXT): TranscriptItem[] {
	const cut = (text: string) => (text.length > max ? `${text.slice(0, max)}\n… [${text.length - max} more characters]` : text);
	return items.map(item => {
		if (item.kind === "tool") return item;
		if (item.kind === "round") return { ...item, assignment: cut(item.assignment) };
		return { ...item, text: cut(item.text) };
	});
}
