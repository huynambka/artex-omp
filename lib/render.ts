import type { AgentView } from "./engine";
import type { EdgeKind, GraphEdge, GraphNode, Snapshot } from "./store";

export interface ViewStyle {
	accent(s: string): string;
	muted(s: string): string;
	bold(s: string): string;
	select(s: string): string;
}
export type Fit = (text: string, width: number) => string;

export interface GraphRow {
	nodeId?: string;
	/** Styled text. */
	text: string;
	/** Same text without styling, used under the selection highlight. */
	plain: string;
}

export interface Rendered {
	rows: string[];
	/** Cursor clamped to the selectable nodes. */
	cursor: number;
}

const FOOTER = " ↑↓/jk select · g/G first/last · q/esc close";
const EMPTY = " ARTEX: chưa có goal. Dùng /artex <prompt>";
const ICON: Record<GraphNode["kind"], string> = { goal: "◎", intent: "▸", fact: "•", hint: "✎", digest: "◇" };
/** Edges drawn as tree branches: parent → child. `informs`/`summarizes` point at their parent. */
const DOWN: Record<EdgeKind, "out" | "in" | null> = {
	spawns: "out",
	yields: "out",
	informs: "in",
	summarizes: "in",
	derived_from: null,
};
const CHILD_ORDER: Record<GraphNode["kind"], number> = { goal: 0, intent: 1, fact: 2, hint: 3, digest: 4 };

function oneLine(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

function short(text: string, max = 48): string {
	const flat = oneLine(text);
	return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function label(n: GraphNode): string {
	return `${ICON[n.kind]} ${n.status ? `[${n.status}] ` : ""}${oneLine(n.content)}`;
}

function paint(n: GraphNode, text: string, style: ViewStyle): string {
	if (n.kind === "goal") return style.bold(text);
	if (n.kind === "intent") return style.accent(text);
	if (n.kind === "hint" || n.kind === "digest") return style.muted(text);
	return text;
}

/** Lay the graph out as a tree (goal at the root) with box-drawing branches; derived_from edges become ↳ lines. */
export function graphRows(snap: Snapshot, style: ViewStyle): GraphRow[] {
	const byId = new Map(snap.nodes.map(n => [n.id, n]));
	const children = new Map<string, GraphNode[]>();
	const derived = new Map<string, GraphNode[]>();
	const push = (map: Map<string, GraphNode[]>, key: string, node: GraphNode | undefined) => {
		if (!node) return;
		const list = map.get(key) ?? [];
		list.push(node);
		map.set(key, list);
	};
	for (const e of snap.edges) {
		const dir = DOWN[e.kind];
		if (dir === "out") push(children, e.from_id, byId.get(e.to_id));
		else if (dir === "in") push(children, e.to_id, byId.get(e.from_id));
		else push(derived, e.from_id, byId.get(e.to_id));
	}
	for (const list of children.values()) {
		list.sort((a, b) => CHILD_ORDER[a.kind] - CHILD_ORDER[b.kind] || a.created_at - b.created_at);
	}

	const rows: GraphRow[] = [];
	const seen = new Set<string>();
	const walk = (node: GraphNode, lead: string, branch: string) => {
		seen.add(node.id);
		rows.push({ nodeId: node.id, text: style.muted(lead + branch) + paint(node, label(node), style), plain: lead + branch + label(node) });
		const below = lead + (branch === "" ? "" : branch === "└─ " ? "   " : "│  ");
		const kids = (children.get(node.id) ?? []).filter(k => !seen.has(k.id));
		const refs = derived.get(node.id) ?? [];
		for (const ref of refs) {
			const bar = kids.length > 0 ? "│ " : "  ";
			const line = `${below}${bar}↳ từ ${ref.kind}: ${short(ref.content)}`;
			rows.push({ text: style.muted(line), plain: line });
		}
		kids.forEach((kid, i) => walk(kid, below, i === kids.length - 1 ? "└─ " : "├─ "));
	};
	const root = snap.nodes.find(n => n.kind === "goal");
	if (root) walk(root, "", "");
	const orphans = snap.nodes.filter(n => !seen.has(n.id));
	if (orphans.length) {
		rows.push({ text: "", plain: "" }, { text: style.muted("(không nối với goal)"), plain: "(không nối với goal)" });
		orphans.forEach((n, i) => walk(n, "", i === orphans.length - 1 ? "└─ " : "├─ "));
	}
	return rows;
}

function wrap(text: string, width: number): string[] {
	const out: string[] = [];
	let line = "";
	for (const word of oneLine(text).split(" ")) {
		for (let w = word; w.length > 0; ) {
			const room = width - (line ? line.length + 1 : 0);
			if (w.length <= room) {
				line = line ? `${line} ${w}` : w;
				w = "";
			} else if (line) {
				out.push(line);
				line = "";
			} else {
				out.push(w.slice(0, width));
				w = w.slice(width);
			}
		}
	}
	if (line) out.push(line);
	return out;
}

function edgeLines(node: GraphNode, edges: GraphEdge[], byId: Map<string, GraphNode>): string[] {
	const lines: string[] = [];
	for (const e of edges) {
		if (e.from_id === node.id) {
			const to = byId.get(e.to_id);
			if (to) lines.push(`→ ${e.kind} ${to.kind}: ${short(to.content, 36)}`);
		} else if (e.to_id === node.id) {
			const from = byId.get(e.from_id);
			if (from) lines.push(`← ${e.kind} ${from.kind}: ${short(from.content, 36)}`);
		}
	}
	return lines;
}

function sideLines(snap: Snapshot, selected: GraphNode | undefined, agents: AgentView[], width: number, style: ViewStyle, now: number): string[] {
	const lines = [style.bold(`Agents (${agents.length})`)];
	if (agents.length === 0) lines.push(style.muted("(no agents)"));
	for (const a of agents) {
		lines.push(`${style.accent(a.role)} ${a.id} ${Math.round((now - a.startedAt) / 1000)}s`, style.muted(`  ${oneLine(a.lastLine)}`));
	}
	if (!selected) return lines;
	const byId = new Map(snap.nodes.map(n => [n.id, n]));
	lines.push(
		"",
		style.bold(`${ICON[selected.kind]} ${selected.kind}${selected.status ? ` [${selected.status}]` : ""}`),
		style.muted(`id ${selected.id.slice(0, 8)} · by ${selected.author}`),
		...wrap(selected.content, Math.max(10, width - 1)),
	);
	const edges = edgeLines(selected, snap.edges, byId);
	if (edges.length) lines.push("", style.bold("Edges"), ...edges.map(e => style.muted(e)));
	return lines;
}

export function renderRows(
	snap: Snapshot | undefined,
	agents: AgentView[],
	width: number,
	height: number,
	cursor: number,
	style: ViewStyle,
	fit: Fit,
	now = Date.now(),
): Rendered {
	const rows: string[] = [];
	const bodyH = Math.max(0, height - 2);
	if (!snap) {
		rows.push(fit(style.bold(" ARTEX"), width), fit(EMPTY, width));
		while (rows.length < height - 1) rows.push(fit("", width));
		rows.push(fit(style.muted(FOOTER), width));
		return { rows: rows.slice(0, height), cursor: 0 };
	}
	const rightW = Math.min(60, Math.max(28, Math.floor(width * 0.35)));
	const leftW = Math.max(0, width - rightW - 1);
	const graph = graphRows(snap, style);
	const selectable = graph.flatMap((r, i) => (r.nodeId ? [i] : []));
	const sel = Math.max(0, Math.min(cursor, selectable.length - 1));
	const selRow = selectable[sel] ?? 0;
	const selected = snap.nodes.find(n => n.id === graph[selRow]?.nodeId);
	const top = Math.max(0, Math.min(selRow - Math.floor(bodyH / 2), graph.length - bodyH));
	const side = sideLines(snap, selected, agents, rightW - 1, style, now);
	const sep = style.muted("│");
	rows.push(fit(style.bold(` Exploration graph · ${snap.nodes.length} nodes · ${snap.edges.length} edges`), leftW) + sep + fit("", rightW));
	for (let i = 0; i < bodyH; i++) {
		const row = graph[top + i];
		const left = !row ? fit("", leftW) : top + i === selRow ? style.select(fit(` ${row.plain}`, leftW)) : fit(` ${row.text}`, leftW);
		rows.push(left + sep + fit(` ${side[i] ?? ""}`, rightW));
	}
	rows.push(fit(style.muted(FOOTER), width));
	return { rows: rows.slice(0, height), cursor: sel };
}
